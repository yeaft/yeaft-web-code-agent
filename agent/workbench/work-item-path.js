import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { resolveCreationWorkspaceBinding } from '../yeaft/creations/bridge.js';
import { supportsWindowsNativeFiles } from '../yeaft/creations/windows-directory.js';
import { withWindowsCreationBinding } from './creation-files-windows.js';

function outsideWorkspace(message) {
  return Object.assign(new Error(message), { code: 'FILE_OUTSIDE_WORKSPACE' });
}

function assertWithin(root, candidate, message = 'File is outside the WorkItem workspace.') {
  const path = relative(root, candidate);
  if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) throw outsideWorkspace(message);
}

export const hasCreationScope = msg => msg.creationId !== undefined;

async function lookupCreationRoot(msg, lookupRoot = resolveCreationWorkspaceBinding) {
  const unavailable = 'Creation workspace is unavailable.';
  const creationId = typeof msg.creationId === 'string' && msg.creationId.trim();
  if (!creationId || typeof msg._requestUserId !== 'string' || !msg._requestUserId.trim()) {
    throw outsideWorkspace(unavailable);
  }
  const expectedBindingRevision = msg.expectedBindingRevision;
  if (expectedBindingRevision !== undefined && (typeof expectedBindingRevision !== 'string'
    || !/^[A-Za-z0-9._:-]{1,128}$/.test(expectedBindingRevision))) {
    throw Object.assign(new Error('Invalid expectedBindingRevision.'), { code: 'INVALID_REQUEST' });
  }
  try {
    const result = await lookupRoot(msg._requestUserId, creationId);
    const { rootDir, boundRootIdentity = null, bindingRevision = null } = typeof result === 'string'
      ? { rootDir: result }
      : (result ?? {});
    // The Agent records canonical paths; do not accept a replaced ancestor.
    if (typeof rootDir !== 'string' || !isAbsolute(rootDir) || !(await lstat(rootDir)).isDirectory()
      || await realpath(rootDir) !== rootDir) throw outsideWorkspace(unavailable);
    if (expectedBindingRevision !== undefined && bindingRevision !== expectedBindingRevision) {
      throw Object.assign(new Error('Creation workspace binding changed.'), { code: 'FILE_CONFLICT' });
    }
    return { rootDir, boundRootIdentity, bindingRevision };
  } catch (error) {
    if (error?.code === 'FILE_CONFLICT' || error?.code === 'INVALID_REQUEST') throw error;
    throw outsideWorkspace(unavailable);
  }
}

function creationTarget(root, filePath, strictDescendant) {
  const candidate = resolve(root, filePath);
  assertWithin(root, candidate, 'File is outside the Creation workspace.');
  if (strictDescendant && candidate === root) throw outsideWorkspace('Operation cannot target the Creation workspace root.');
  return candidate;
}

async function resolveCreationPath(msg, filePath, { resolveCreationWorkspaceRoot: lookupRoot, strictDescendant }) {
  const { rootDir: canonicalRoot } = await lookupCreationRoot(msg, lookupRoot);
  const candidate = creationTarget(canonicalRoot, filePath, strictDescendant);
  const outside = 'File is outside the Creation workspace.';
  assertWithin(canonicalRoot, candidate, outside);
  let ancestor = canonicalRoot;
  for (const part of relative(canonicalRoot, candidate).split(sep).filter(Boolean)) {
    const path = join(ancestor, part);
    try {
      if ((await lstat(path)).isSymbolicLink()) {
        throw outsideWorkspace('Symlinks are not allowed inside a Creation workspace.');
      }
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
    ancestor = path;
  }
  assertWithin(canonicalRoot, await realpath(ancestor), outside);
  return candidate;
}

/**
 * Confine Creation and WorkItem file operations to the Agent-resolved root.
 * Creations disallow all symlinks; new destinations validate the nearest
 * existing ancestor. Use withCreationFiles for descriptor-backed I/O.
 */
export async function resolveWorkItemPath(msg, filePath, workDir, deps = {}) {
  if (hasCreationScope(msg)) {
    return resolveCreationPath(msg, filePath, deps);
  }
  const candidate = resolve(workDir, filePath);
  if (msg.workbenchRoute?.runtimeProvider !== 'work-center') return candidate;
  if (!isAbsolute(workDir)) throw new Error('WorkItem workspace must be absolute.');
  const root = await realpath(workDir);
  // Check both lexical and canonical ownership. Return the original path so a
  // delete/rename still operates on a symlink itself, not on its target.
  assertWithin(resolve(workDir), candidate);
  let ancestor = candidate;
  for (;;) {
    try {
      await lstat(ancestor);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw error;
      ancestor = parent;
      continue;
    }
    assertWithin(root, await realpath(ancestor));
    return candidate;
  }
}

const inodeOptions = { bigint: true };
const sameInode = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const changed = () => outsideWorkspace('Creation workspace path changed or contains a symbolic link.');
const saveConflict = cause => Object.assign(new Error('File changed on disk during save validation.', { cause }), { code: 'FILE_CONFLICT' });
const sameFileVersion = (a, b) => a?.isFile() && sameInode(a, b)
  && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

// Use Linux fd-based xattr syscalls via the Agent image's Python. Restore
// visible user attributes and the access ACL (chmod alone does not remove
// inherited named entries). Never grant capabilities or reattach signatures
// to new content. Any other visible attributes must already match.
const restoreFileMetadata = `
import errno, os, stat

name = 'system.posix_acl_access'
def access_acl(fd):
    try:
        return os.getxattr(fd, name)
    except OSError as error:
        if error.errno != errno.ENODATA:
            raise

def attributes(fd):
    return {key: os.getxattr(fd, key) for key in os.listxattr(fd) if key != name}

original = attributes(3)
staged = attributes(4)
protected = {'security.capability', 'security.ima', 'security.evm'}
if protected.intersection(original.keys() | staged.keys()):
    raise RuntimeError('Cannot replace a file with capabilities or integrity metadata')

for key in original.keys() | staged.keys():
    if original.get(key) == staged.get(key):
        continue
    if not key.startswith('user.'):
        raise RuntimeError('Cannot preserve non-user file metadata')
    if key in original:
        os.setxattr(4, key, original[key])
    else:
        os.removexattr(4, key)

acl = access_acl(3)
if acl is None:
    if access_acl(4) is not None:
        os.removexattr(4, name)
    os.fchmod(4, stat.S_IMODE(os.fstat(3).st_mode))
else:
    os.setxattr(4, name, acl)
if access_acl(4) != acl or attributes(4) != original:
    raise RuntimeError('File metadata did not round-trip')
`;

function preserveFileMetadata(original, staged) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/python3', ['-I', '-S', '-c', restoreFileMetadata], {
      stdio: ['ignore', 'ignore', 'pipe', original.fd, staged.fd],
    });
    const fail = cause => reject(Object.assign(new Error('Cannot preserve file metadata during atomic save.', { cause }), {
      code: 'FILE_METADATA_UNAVAILABLE',
    }));
    const timer = setTimeout(() => {
      // Cleanup can unlink the unpublished inode even if the child has not
      // exited yet: the helper never has the ability to publish either name.
      fail(new Error('Metadata helper timed out'));
      child.kill('SIGKILL');
    }, 5000);
    let stderr = '';
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
    child.on('error', fail);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      fail(new Error(stderr.trim() || `Metadata helper exited with ${signal ?? code}`));
    });
  });
}

// Atomically exchange two entries across pinned directories (srcDirfd/src <->
// dstDirfd/dst) via Linux `renameat2(..., RENAME_EXCHANGE)`. Loading the
// current process's own C library via `ctypes.CDLL(None, use_errno=True)` works
// across both glibc and musl Linux hosts without assuming `libc.so.6`.
const exchangeDirEntriesScript = `
import ctypes, errno, os, platform, sys
src_dirfd = 3
dst_dirfd = 4
src = sys.argv[1].encode('utf-8')
dst = sys.argv[2].encode('utf-8')
libc = ctypes.CDLL(None, use_errno=True)
RENAME_EXCHANGE = 2
if hasattr(libc, 'renameat2'):
    libc.renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    libc.renameat2.restype = ctypes.c_int
    ret = libc.renameat2(src_dirfd, src, dst_dirfd, dst, RENAME_EXCHANGE)
else:
    nr = {'x86_64': 316, 'aarch64': 276, 'arm64': 276}.get(platform.machine())
    if nr is None:
        sys.stderr.write('UNSUPPORTED:renameat2 syscall unavailable on this architecture\\n')
        sys.exit(2)
    libc.syscall.argtypes = [ctypes.c_long, ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    libc.syscall.restype = ctypes.c_long
    ret = libc.syscall(nr, src_dirfd, src, dst_dirfd, dst, RENAME_EXCHANGE)
if ret != 0:
    err = ctypes.get_errno()
    if err in (errno.ENOSYS, errno.EINVAL, errno.EOPNOTSUPP):
        sys.stderr.write(f'UNSUPPORTED:renameat2 unsupported ({errno.errorcode.get(err, err)})\\n')
        sys.exit(2)
    raise OSError(err, os.strerror(err))
`;

export function exchangePinnedDirEntries(srcDirHandle, srcName, dstName, dstDirHandle = srcDirHandle) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/python3', ['-I', '-S', '-c', exchangeDirEntriesScript, srcName, dstName], {
      stdio: ['ignore', 'ignore', 'pipe', srcDirHandle.fd, dstDirHandle.fd],
    });
    const fail = (cause, code = 'FILE_CONFLICT', message = 'Could not atomically exchange file entries.') => reject(
      Object.assign(new Error(message, { cause }), { code }),
    );
    const timer = setTimeout(() => {
      fail(new Error('Exchange helper timed out'));
      child.kill('SIGKILL');
    }, 5000);
    let stderr = '';
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
    child.on('error', err => fail(
      err,
      err?.code === 'ENOENT' ? 'UNSUPPORTED' : 'FILE_CONFLICT',
      err?.code === 'ENOENT'
        ? 'Atomic version apply is not supported on this Agent host (python3 unavailable).'
        : 'Could not atomically exchange file entries.',
    ));
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      const trimmed = stderr.trim();
      if (code === 2 || trimmed.startsWith('UNSUPPORTED:')) {
        fail(
          new Error(trimmed.replace(/^UNSUPPORTED:/, '') || 'Atomic exchange unsupported on this filesystem'),
          'UNSUPPORTED',
          'Atomic version apply is not supported on this filesystem.',
        );
        return;
      }
      fail(new Error(trimmed || `Exchange helper exited with ${signal ?? code}`));
    });
  });
}

// Atomically rename `srcDirHandle/srcName` -> `dstDirHandle/dstName` with Linux
// `renameat2(..., RENAME_NOREPLACE)` so recovery promotion NEVER follows a
// symlink, NEVER truncates an existing file, and NEVER escapes the pinned dir.
const renameNoReplaceScript = `
import ctypes, errno, os, platform, sys
src_dirfd = 3
dst_dirfd = 4
src = sys.argv[1].encode('utf-8')
dst = sys.argv[2].encode('utf-8')
libc = ctypes.CDLL(None, use_errno=True)
RENAME_NOREPLACE = 1
if hasattr(libc, 'renameat2'):
    libc.renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    libc.renameat2.restype = ctypes.c_int
    ret = libc.renameat2(src_dirfd, src, dst_dirfd, dst, RENAME_NOREPLACE)
else:
    nr = {'x86_64': 316, 'aarch64': 276, 'arm64': 276}.get(platform.machine())
    if nr is None:
        raise RuntimeError('renameat2 syscall unavailable on this architecture')
    libc.syscall.argtypes = [ctypes.c_long, ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    libc.syscall.restype = ctypes.c_long
    ret = libc.syscall(nr, src_dirfd, src, dst_dirfd, dst, RENAME_NOREPLACE)
if ret != 0:
    err = ctypes.get_errno()
    raise OSError(err, os.strerror(err))
`;

export function renamePinnedNoReplace(srcDirHandle, srcName, dstName, dstDirHandle = srcDirHandle) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/python3', ['-I', '-S', '-c', renameNoReplaceScript, srcName, dstName], {
      stdio: ['ignore', 'ignore', 'pipe', srcDirHandle.fd, dstDirHandle.fd],
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('No-replace rename helper timed out'));
    }, 5000);
    let stderr = '';
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-1024); });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      reject(new Error(stderr.trim() || `No-replace rename failed (${signal ?? code})`));
    });
  });
}

// Acquire and hold a Linux `F_RDLCK` read lease on fd 3 (optional pinned staging
// dirfd on fd 4 and parent dirfd on fd 5) across snapshot read, backup persistence,
// and final disposition.
//
// Crucially:
// 1. `on_sigio` sets `broken = True` WITHOUT releasing the lease early, so the
//    kernel keeps any conflicting writer `open()` blocked until disposition runs.
// 2. `UNLINK_IF_INTACT` verifies `lstat(slot_name, dir_fd=stage_fd)` still refers
//    to the EXACT leased inode (`fstat(3)` dev+ino). If the leaf was replaced by a
//    different inode, it NEVER unlinks the replacement and reports `REPLACED`.
// 3. Before unlinking `slot_name`, it creates a private second hardlink (`guard`)
//    inside the 0o700 staging dir (`nlink` 1 -> 2), unlinks `slot_name` (removing
//    the name while keeping `nlink == 1` via `guard`), and RE-CHECKS `broken` &
//    `F_GETLEASE` AFTER `slot_name` is gone. If a late writer resolved `slot_name`
//    in the micro-window before `unlink`, `guard` is STILL linkable and is promoted
//    into `parent_fd` via `RENAME_NOREPLACE` BEFORE releasing the lease, so the
//    exact same inode stays durably named and receives all subsequent writes!
const holdReadLeaseScript = `
import ctypes, errno, fcntl, os, platform, signal, stat, sys
F_SETLEASE = 1024
F_GETLEASE = 1025
F_RDLCK = 0
F_UNLCK = 2
RENAME_NOREPLACE = 1
broken = False
def on_sigio(_signum, _frame):
    global broken
    broken = True
def rename_noreplace(src_dirfd, src, dst_dirfd, dst):
    libc = ctypes.CDLL(None, use_errno=True)
    sb = src.encode('utf-8')
    db = dst.encode('utf-8')
    if hasattr(libc, 'renameat2'):
        libc.renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        libc.renameat2.restype = ctypes.c_int
        ret = libc.renameat2(src_dirfd, sb, dst_dirfd, db, RENAME_NOREPLACE)
    else:
        nr = {'x86_64': 316, 'aarch64': 276, 'arm64': 276}.get(platform.machine())
        if nr is None:
            raise OSError(errno.ENOSYS, 'renameat2 unavailable')
        libc.syscall.argtypes = [ctypes.c_long, ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        libc.syscall.restype = ctypes.c_long
        ret = libc.syscall(nr, src_dirfd, sb, dst_dirfd, db, RENAME_NOREPLACE)
    if ret != 0:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))
def lease_is_intact():
    try:
        cur = fcntl.fcntl(3, F_GETLEASE)
    except OSError:
        cur = -1
    return (not broken) and (cur == F_RDLCK), cur
def release_lease():
    try:
        fcntl.fcntl(3, F_SETLEASE, F_UNLCK)
    except OSError:
        pass
signal.signal(signal.SIGIO, on_sigio)
try:
    fcntl.fcntl(3, fcntl.F_SETOWN, os.getpid())
except OSError:
    pass
try:
    fcntl.fcntl(3, F_SETLEASE, F_RDLCK)
except OSError as e:
    name = errno.errorcode.get(e.errno, str(e.errno))
    if e.errno in (errno.EAGAIN, errno.EACCES):
        sys.stdout.write(f'CONTENDED:{e.errno}:{name}\\n')
    elif e.errno in (errno.ENOSYS, errno.EOPNOTSUPP, errno.EINVAL, errno.EPERM):
        sys.stdout.write(f'UNSUPPORTED:{e.errno}:{name}\\n')
    else:
        sys.stdout.write(f'ERROR:{e.errno}:{name}\\n')
    sys.stdout.flush()
    sys.exit(1)
leased_st = os.fstat(3)
sys.stdout.write('ACQUIRED\\n')
sys.stdout.flush()
for raw in sys.stdin:
    parts = raw.rstrip('\\r\\n').split('\\t')
    cmd = parts[0]
    if cmd == 'CHECK':
        ok, cur = lease_is_intact()
        sys.stdout.write('INTACT\\n' if ok else f'BROKEN:{broken}:{cur}\\n')
        sys.stdout.flush()
    elif cmd == 'UNLINK_IF_INTACT' and len(parts) >= 4:
        slot_name, guard_name, rec_name = parts[1], parts[2], parts[3]
        # Verify the directory entry STILL points to the exact leased inode.
        try:
            cur_st = os.stat(slot_name, dir_fd=4, follow_symlinks=False)
        except OSError:
            cur_st = None
        if (cur_st is None or not stat.S_ISREG(cur_st.st_mode)
                or cur_st.st_dev != leased_st.st_dev or cur_st.st_ino != leased_st.st_ino):
            # The leaf was replaced by a different inode! NEVER unlink the new leaf.
            if cur_st is not None:
                try:
                    rename_noreplace(4, slot_name, 5, rec_name)
                    out = f'REPLACED_RECOVERED:{rec_name}\\n'
                except OSError:
                    out = f'REPLACED_RETAINED:{slot_name}\\n'
            else:
                out = f'REPLACED_RETAINED:{slot_name}\\n'
            release_lease()
            sys.stdout.write(out)
            sys.stdout.flush()
            break
        ok, _ = lease_is_intact()
        if not ok:
            try:
                rename_noreplace(4, slot_name, 5, rec_name)
                out = f'RECOVERED:{rec_name}\\n'
            except OSError:
                out = f'RETAINED:{slot_name}\\n'
            release_lease()
            sys.stdout.write(out)
            sys.stdout.flush()
            break
        # Guarded unlink protocol:
        # 1) Create private guard hardlink (nlink 1 -> 2) inside 0o700 stage dir.
        # 2) Verify guard inode == leased inode, then unlink slot_name (nlink 2 -> 1).
        # 3) Re-check lease AFTER slot_name is gone! If a late writer resolved
        #    slot_name right before unlink, it is blocked on our lease and broke it;
        #    promote the EXACT SAME INODE via guard -> parent_fd/rec_name before
        #    releasing the lease!
        # 4) Only if lease is STILL intact after slot_name is gone, unlink guard.
        try:
            os.link(slot_name, guard_name, src_dir_fd=4, dst_dir_fd=4)
        except OSError:
            try:
                rename_noreplace(4, slot_name, 5, rec_name)
                out = f'RECOVERED:{rec_name}\\n'
            except OSError:
                out = f'RETAINED:{slot_name}\\n'
            release_lease()
            sys.stdout.write(out)
            sys.stdout.flush()
            break
        try:
            guard_st = os.stat(guard_name, dir_fd=4, follow_symlinks=False)
        except OSError:
            guard_st = None
        if guard_st is None or guard_st.st_dev != leased_st.st_dev or guard_st.st_ino != leased_st.st_ino:
            try:
                os.unlink(guard_name, dir_fd=4)
            except OSError:
                pass
            try:
                rename_noreplace(4, slot_name, 5, rec_name)
                out = f'REPLACED_RECOVERED:{rec_name}\\n'
            except OSError:
                out = f'REPLACED_RETAINED:{slot_name}\\n'
            release_lease()
            sys.stdout.write(out)
            sys.stdout.flush()
            break
        # Optional test-only sync hook right AFTER branch selection and BEFORE os.unlink(slot_name).
        if len(parts) >= 5 and parts[4] == 'SYNC_BEFORE_SLOT_UNLINK':
            sys.stdout.write('READY_TO_UNLINK_SLOT\\n')
            sys.stdout.flush()
            for ack in sys.stdin:
                if ack.strip() == 'CONTINUE':
                    break
        try:
            os.unlink(slot_name, dir_fd=4)
        except OSError:
            try:
                rename_noreplace(4, guard_name, 5, rec_name)
                out = f'RECOVERED:{rec_name}\\n'
            except OSError:
                out = f'RETAINED:{guard_name}\\n'
            release_lease()
            sys.stdout.write(out)
            sys.stdout.flush()
            break
        ok_after, _ = lease_is_intact()
        if not ok_after:
            try:
                rename_noreplace(4, guard_name, 5, rec_name)
                out = f'RECOVERED:{rec_name}\\n'
            except OSError:
                out = f'RETAINED:{guard_name}\\n'
        else:
            try:
                os.unlink(guard_name, dir_fd=4)
                out = 'UNLINKED\\n'
            except OSError:
                out = f'RETAINED:{guard_name}\\n'
        release_lease()
        sys.stdout.write(out)
        sys.stdout.flush()
        break
    elif cmd == 'RELEASE':
        release_lease()
        sys.stdout.write('RELEASED\\n')
        sys.stdout.flush()
        break
`;

/**
 * Hold an active Linux read lease (`F_SETLEASE / F_RDLCK`) on `handle` across
 * snapshot read, backup persistence, and final disposition. When `stageHandle`
 * (fd 4) and `parentHandle` (fd 5) are passed, `unlinkIfIntact` verifies the
 * leaf inode matches the leased FD, executes the guarded-unlink protocol, and
 * promotes the exact inode via `RENAME_NOREPLACE` before releasing the lease on
 * any contention or leaf swap.
 */
export function acquireReadLease(handle, stageHandle = null, parentHandle = null) {
  return new Promise(resolve => {
    const stdio = stageHandle && parentHandle
      ? ['pipe', 'pipe', 'pipe', handle.fd, stageHandle.fd, parentHandle.fd]
      : ['pipe', 'pipe', 'pipe', handle.fd];
    const child = spawn('/usr/bin/python3', ['-I', '-S', '-c', holdReadLeaseScript], {
      stdio,
    });
    let settled = false;
    let closed = false;
    let stdinBroken = false;
    let stdoutBuf = '';
    let stderr = '';
    const pendingLines = [];

    const failAll = reason => {
      while (pendingLines.length) {
        const waiter = pendingLines.shift();
        clearTimeout(waiter.timer);
        waiter.resolve(`CLOSED:${reason}`);
      }
    };
    // Never let an async EPIPE on child.stdin become an uncaught Agent error.
    child.stdin?.on('error', err => {
      stdinBroken = true;
      failAll(err?.code || 'stdin_error');
    });
    const writeCmd = line => {
      if (closed || stdinBroken || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
        return false;
      }
      try {
        child.stdin.write(line);
        return true;
      } catch {
        stdinBroken = true;
        return false;
      }
    };
    const nextLine = (timeoutMs = 3000) => new Promise(res => {
      const nl = stdoutBuf.indexOf('\n');
      if (nl >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        return res(line);
      }
      if (closed) return res('CLOSED');
      const timer = setTimeout(() => {
        const idx = pendingLines.findIndex(p => p.timer === timer);
        if (idx >= 0) pendingLines.splice(idx, 1);
        res('TIMEOUT');
      }, timeoutMs);
      pendingLines.push({ resolve: res, timer });
    });

    child.stdout?.setEncoding('utf8').on('data', chunk => {
      stdoutBuf += chunk;
      for (;;) {
        const nl = stdoutBuf.indexOf('\n');
        if (nl < 0) break;
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (pendingLines.length) {
          const waiter = pendingLines.shift();
          clearTimeout(waiter.timer);
          waiter.resolve(line);
        }
      }
    });
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-512); });

    const settleAcquire = result => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.on('error', err => {
      closed = true;
      failAll(err?.code || 'spawn_error');
      settleAcquire({
        status: err?.code === 'ENOENT' ? 'unsupported' : 'error',
        reason: err?.code || 'spawn_error',
      });
    });
    child.once('close', code => {
      closed = true;
      failAll(`exit_${code}`);
      settleAcquire({ status: 'error', reason: stderr.trim() || `exit_${code}` });
    });

    const release = async () => {
      if (closed) return;
      if (writeCmd('RELEASE\n')) {
        await nextLine(1000);
      }
      if (!closed) {
        try { child.kill('SIGKILL'); } catch {}
      }
    };

    const checkIntact = async () => {
      if (closed || stdinBroken) return false;
      if (!writeCmd('CHECK\n')) return false;
      const line = await nextLine(2000);
      return line === 'INTACT';
    };

    const unlinkIfIntact = async (slotName, guardName, recoveryName) => {
      if (closed || stdinBroken) return { status: 'unknown', name: slotName };
      if (!writeCmd(`UNLINK_IF_INTACT\t${slotName}\t${guardName}\t${recoveryName}\n`)) {
        return { status: 'unknown', name: slotName };
      }
      const line = await nextLine(3000);
      if (line === 'UNLINKED') return { status: 'unlinked' };
      if (line.startsWith('RECOVERED:')) return { status: 'recovered', name: line.slice('RECOVERED:'.length) };
      if (line.startsWith('REPLACED_RECOVERED:')) return { status: 'replaced_recovered', name: line.slice('REPLACED_RECOVERED:'.length) };
      if (line.startsWith('RETAINED:')) return { status: 'retained', name: line.slice('RETAINED:'.length) };
      if (line.startsWith('REPLACED_RETAINED:')) return { status: 'replaced_retained', name: line.slice('REPLACED_RETAINED:'.length) };
      return { status: 'unknown', name: slotName };
    };

    void nextLine(3000).then(line => {
      if (line === 'ACQUIRED') {
        settleAcquire({ status: 'acquired', checkIntact, unlinkIfIntact, release });
        return;
      }
      // Helper exits immediately after printing a terminal status (`CONTENDED`,
      // `UNSUPPORTED`, `ERROR`). Never write `RELEASE` to a closing pipe; only
      // kill if the helper somehow failed to exit cleanly.
      if (line === 'TIMEOUT' && !closed) {
        try { child.kill('SIGKILL'); } catch {}
      }
      if (line.startsWith('CONTENDED:')) {
        settleAcquire({ status: 'contended', reason: line.slice('CONTENDED:'.length) });
      } else if (line.startsWith('UNSUPPORTED:')) {
        settleAcquire({ status: 'unsupported', reason: line.slice('UNSUPPORTED:'.length) });
      } else {
        settleAcquire({ status: 'error', reason: line || stderr.trim() || 'lease_failed' });
      }
    });
  });
}

async function noLinkStat(path) {
  const info = await lstat(path, inodeOptions).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (info?.isSymbolicLink()) throw changed();
  return info;
}

// Node has no openat/renameat API. Linux procfs provides paths relative to
// *held* directory descriptors (not mutable, unchecked ancestor paths).
// Fail closed where this primitive or O_NOFOLLOW is unavailable.
function fdPath(handle) { return `/proc/self/fd/${handle.fd}`; }
function dirFlags() { return constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_DIRECTORY ?? 0); }

async function verifyNamed(path, handle, expected) {
  const info = await handle.stat(inodeOptions);
  if ((expected && !sameInode(expected, info)) || await realpath(fdPath(handle)) !== path
    || !sameInode(info, await noLinkStat(path))) throw changed();
  return info;
}

async function withDirectory(path, anchor, expected, action, verifyParent) {
  if (!expected?.isDirectory()) throw outsideWorkspace('Expected a Creation workspace directory.');
  const handle = await open(anchor, dirFlags());
  try {
    await verifyNamed(path, handle, expected);
    await verifyParent?.();
    return await action(handle);
  } finally { await handle.close(); }
}

class CreationFiles {
  constructor(root, handle) {
    this.root = root;
    this.handle = handle;
  }

  target(filePath, { strictDescendant = false } = {}) {
    return creationTarget(this.root, filePath, strictDescendant);
  }

  async directory(path, action, { create = false } = {}) {
    const parts = relative(this.root, this.target(path)).split(sep).filter(Boolean);
    const walk = async (index, canonical, handle) => {
      await verifyNamed(canonical, handle);
      if (index === parts.length) return action(handle);
      const anchor = join(fdPath(handle), parts[index]);
      const next = join(canonical, parts[index]);
      let info = await noLinkStat(anchor);
      let createdNow = false;
      const verifyParent = async () => {
        await verifyNamed(this.root, this.handle);
        if (handle !== this.handle) await verifyNamed(canonical, handle);
      };
      if (!info && create) {
        await verifyParent();
        try {
          await mkdir(anchor);
          createdNow = true;
        } catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      let verified = false;
      try {
        if (!info) info = await noLinkStat(anchor);
        return await withDirectory(next, anchor, info, child => {
          verified = true;
          return walk(index + 1, next, child);
        }, verifyParent);
      } catch (error) {
        // Only undo this mkdir, not a pre-existing directory or a later operation.
        if (!createdNow || verified) throw error;
        await rmdir(anchor).catch(() => {});
        throw changed();
      }
    };
    return walk(0, this.root, this.handle);
  }

  async leaf(path, action, options) {
    this.target(path, { strictDescendant: true });
    const parent = dirname(path);
    return this.directory(parent, async handle => {
      const anchor = join(fdPath(handle), basename(path));
      const info = await noLinkStat(anchor);
      const verifyParent = async () => {
        await verifyNamed(this.root, this.handle);
        await verifyNamed(parent, handle);
      };
      await verifyParent();
      return action(anchor, info, verifyParent, handle);
    }, options);
  }

  async file(path, action, { write = false, exclusive = false, createParents = false, allowCreate = true } = {}) {
    const missing = () => Object.assign(new Error('File no longer exists on disk.'), { code: 'FILE_CONFLICT' });
    return this.leaf(path, async (anchor, existing, verifyParent) => {
      if (!existing && !allowCreate) throw missing();
      if ((existing && !existing.isFile()) || (!existing && !write)) {
        throw outsideWorkspace('Expected a regular file in the Creation workspace.');
      }
      if (existing && exclusive) throw Object.assign(new Error('File already exists.'), { code: 'EEXIST' });
      const flags = (write ? (existing ? constants.O_RDWR : constants.O_WRONLY) : constants.O_RDONLY) | constants.O_NOFOLLOW
        | (constants.O_NONBLOCK ?? 0) | (existing ? 0 : constants.O_CREAT | constants.O_EXCL);
      const handle = await open(anchor, flags).catch(error => {
        if (!allowCreate && error.code === 'ENOENT') throw missing();
        throw error;
      });
      try {
        const info = await verifyNamed(path, handle, existing);
        if (!info.isFile()) throw changed();
        await verifyParent();
      } catch {
        const info = !existing && await handle.stat(inodeOptions).catch(() => null);
        await handle.close().catch(() => {});
        if (info && sameInode(info, await noLinkStat(anchor).catch(() => null))) await unlink(anchor).catch(() => {});
        throw changed();
      }
      try { return await action(handle); }
      finally { await handle.close(); }
    }, { create: createParents });
  }

  async save(path, bytes, validate, { allowCreate, onAfterPublish, exchangeImpl = exchangePinnedDirEntries } = {}) {
    return this.leaf(path, async (anchor, existing, verifyParent, parent) => {
      const missing = () => Object.assign(new Error('File no longer exists on disk.'), { code: 'FILE_CONFLICT' });
      if (!existing && !allowCreate) throw missing();
      if (existing && !existing.isFile()) throw outsideWorkspace('Expected a regular file in the Creation workspace.');
      const usePrivateStage = Boolean(existing && typeof onAfterPublish === 'function');
      const stageDirName = usePrivateStage ? `.creation-stage-${randomUUID()}` : null;
      const stageDirAnchor = usePrivateStage ? join(dirname(anchor), stageDirName) : null;
      let stageDirHandle = null;
      let stageDirCreated = false;
      let temp = join(dirname(anchor), `.creation-save-${randomUUID()}`);
      let original, staged, stagedInode, published;
      let exchangedDisplaced = false;
      let displacedCleared = false;
      try {
        if (existing) {
          // Retain the old write-permission check, without mutating the inode.
          original = await open(anchor, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
            if (!allowCreate && error.code === 'ENOENT') throw missing();
            throw error;
          });
          if (!sameFileVersion(await verifyNamed(path, original, existing), existing)) throw saveConflict();
          if (existing.nlink !== 1n || (existing.mode & 0o7000n)) {
            throw outsideWorkspace('Cannot atomically save a hard-linked file or a file with special mode bits.');
          }
        }
        await verifyParent();
        if (usePrivateStage) {
          // Create a private `0o700` staging directory inside the pinned parent so
          // staged/displaced entries are isolated from the shared directory namespace.
          await mkdir(stageDirAnchor, { mode: 0o700 });
          stageDirCreated = true;
          stageDirHandle = await open(stageDirAnchor, dirFlags());
          const stageStat = await stageDirHandle.stat(inodeOptions);
          if (!stageStat.isDirectory() || (stageStat.mode & 0o777n) !== 0o700n) {
            throw changed();
          }
          temp = join(fdPath(stageDirHandle), `slot-${randomUUID()}`);
        }
        // A new file gets its final permissions from the kernel in this parent.
        // Applying an umask-derived chmod later could widen its inherited ACL.
        staged = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          original ? 0o600 : 0o666);
        stagedInode = await staged.stat(inodeOptions);
        await verifyParent();
        if (existing && (stagedInode.uid !== existing.uid || stagedInode.gid !== existing.gid)) {
          throw outsideWorkspace('Cannot preserve file ownership during atomic save.');
        }
        for (let offset = 0; offset < bytes.length;) {
          const { bytesWritten } = await staged.write(bytes, offset, bytes.length - offset, offset);
          if (!bytesWritten) throw new Error('Could not finish writing the file.');
          offset += bytesWritten;
        }
        const written = await staged.stat(inodeOptions);
        const mode = (existing?.mode ?? stagedInode.mode) & 0o777n;
        if (original) {
          try {
            await preserveFileMetadata(original, staged);
          } catch (metaErr) {
            if (typeof onAfterPublish === 'function' && metaErr?.cause?.code === 'ENOENT') {
              throw Object.assign(
                new Error('Atomic version apply is not supported on this Agent host (python3 unavailable).', { cause: metaErr }),
                { code: 'UNSUPPORTED' },
              );
            }
            throw metaErr;
          }
        }
        await staged.sync();
        const stagedVersion = await staged.stat(inodeOptions);
        const result = await staged.stat();

        if (original && typeof onAfterPublish === 'function') {
          // Preflight BEFORE `validate` (before backups) and BEFORE `exchangeImpl`
          // (before touching the live file): verify this filesystem/kernel supports
          // `F_SETLEASE` on a read-only handle to the staged file.
          await staged.close().catch(() => {});
          staged = null;
          let preflightHandle = null;
          try {
            preflightHandle = await open(temp, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            const leaseSupport = await acquireReadLease(preflightHandle);
            if (leaseSupport.status === 'acquired') {
              await leaseSupport.release();
            } else if (leaseSupport.status === 'unsupported' || leaseSupport.status === 'error') {
              throw Object.assign(
                new Error(`Atomic version apply is not supported on this filesystem (file leases unavailable: ${leaseSupport.reason}).`),
                { code: 'UNSUPPORTED' },
              );
            }
          } finally {
            await preflightHandle?.close().catch(() => {});
          }
        }

        if (original) await validate(original, existing);
        await verifyParent();
        if (stagedVersion.nlink !== 1n || stagedVersion.size !== BigInt(bytes.length)
          || stagedVersion.mtimeNs !== written.mtimeNs || (stagedVersion.mode & 0o7777n) !== mode
          || stagedVersion.uid !== stagedInode.uid || stagedVersion.gid !== stagedInode.gid
          || !sameFileVersion(await noLinkStat(temp), stagedVersion)) throw changed();
        if (original) {
          try {
            if (!sameFileVersion(await verifyNamed(path, original, existing), existing)
              || !sameFileVersion(await noLinkStat(anchor), existing)) throw changed();
          } catch (error) { throw saveConflict(error); }
          if (typeof onAfterPublish === 'function') {
            // Atomically exchange `stageDirHandle/slot` and `parent/anchor` via
            // `RENAME_EXCHANGE`: `anchor` receives the new candidate, and the
            // private `0o700` staging slot receives the EXACT displaced entry.
            const slotName = basename(temp);
            const guardName = `guard-${randomUUID()}`;
            await exchangeImpl(stageDirHandle, slotName, basename(anchor), parent);
            published = true;
            exchangedDisplaced = true;
            // Close our own O_RDWR descriptor on `original` before probing for
            // any remaining open external writers on the displaced inode.
            const originalAfter = await original.stat(inodeOptions).catch(() => null);
            await original.close().catch(() => {});
            original = null;
            const displacedStat = await noLinkStat(temp).catch(() => null);
            let displacedReadHandle = null;
            let displacedLease = null;
            const recoveryName = `${basename(path)}.concurrent-backup-${Date.now()}-${randomUUID().slice(0, 8)}`;
            const promoteToRecovery = async () => {
              try {
                await renamePinnedNoReplace(stageDirHandle, slotName, recoveryName, parent);
                return join(dirname(path), recoveryName);
              } catch {
                return join(dirname(path), stageDirName, slotName);
              }
            };
            try {
              try {
                displacedReadHandle = await open(temp, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
              } catch (openErr) {
                // Cannot read the displaced inode (e.g. external replacement with
                // restrictive mode -> EACCES). Retain the exact displaced inode under
                // a non-clobbering sibling name and surface FILE_CONFLICT.
                const keptPath = await promoteToRecovery();
                throw Object.assign(
                  new Error(`Displaced file could not be read for backup; preserved intact at "${basename(keptPath)}".`, { cause: openErr }),
                  { code: 'FILE_CONFLICT', recoveryPath: keptPath },
                );
              }
              displacedLease = await acquireReadLease(displacedReadHandle, stageDirHandle, parent);
              const displacedOpenWriter = displacedLease.status !== 'acquired';
              const displacedStatUnderLease = displacedLease.status === 'acquired'
                ? await displacedReadHandle.stat(inodeOptions).catch(() => null)
                : displacedStat;
              const displacedChanged = !displacedStat
                || !displacedStatUnderLease
                || !sameFileVersion(displacedStat, existing)
                || !sameFileVersion(displacedStatUnderLease, existing)
                || (originalAfter && !sameFileVersion(originalAfter, existing))
                || displacedOpenWriter;
              if (displacedChanged) {
                await onAfterPublish({
                  displacedPath: temp,
                  displacedName: slotName,
                  recoveryName,
                  displacedHandle: displacedReadHandle,
                  displacedStat: displacedStatUnderLease || displacedStat,
                  originalAfter,
                  displacedOpenWriter,
                  displacedLease,
                  parentHandle: parent,
                  anchorName: basename(anchor),
                  targetPath: path,
                  promoteToRecovery,
                });
              }
              // Guarded final disposition inside the read-lease helper: verifies
              // inode identity (never deletes a replaced leaf), unlinks `slotName`
              // while `guardName` preserves `nlink >= 1`, re-checks the lease AFTER
              // `slotName` is gone, and promotes `guardName` via `RENAME_NOREPLACE`
              // before releasing the lease if any late writer raced the unlink.
              if (displacedLease?.status === 'acquired') {
                const disp = await displacedLease.unlinkIfIntact(slotName, guardName, recoveryName);
                if (disp.status === 'unlinked') {
                  displacedCleared = true;
                } else if (disp.status === 'unknown') {
                  // Helper reply timed out or closed: reconcile pinned dir state so
                  // we never report a nonexistent recovery path.
                  const recAnchor = join(dirname(anchor), recoveryName);
                  const recExists = Boolean(await noLinkStat(recAnchor).catch(() => null));
                  const slotExists = Boolean(await noLinkStat(temp).catch(() => null));
                  const keptPath = recExists
                    ? join(dirname(path), recoveryName)
                    : (slotExists ? await promoteToRecovery() : null);
                  throw Object.assign(
                    new Error(keptPath
                      ? `Could not confirm displaced file cleanup; preserved recovery file at "${basename(keptPath)}".`
                      : 'Could not confirm displaced file cleanup; refresh and inspect workspace versions.'),
                    { code: 'FILE_CONFLICT', ...(keptPath ? { recoveryPath: keptPath } : {}) },
                  );
                } else {
                  const isInParent = disp.status === 'recovered' || disp.status === 'replaced_recovered';
                  const keptPath = isInParent
                    ? join(dirname(path), disp.name)
                    : join(dirname(path), stageDirName, disp.name || slotName);
                  throw Object.assign(
                    new Error(`An external process opened or replaced the displaced file before cleanup; preserved recovery file at "${basename(keptPath)}".`),
                    { code: 'FILE_CONFLICT', recoveryPath: keptPath },
                  );
                }
              }
            } catch (err) {
              if (err?.code) throw err;
              const keptPath = await promoteToRecovery();
              throw Object.assign(new Error(`Could not verify displaced file safety; preserved recovery copy at "${basename(keptPath)}".`, { cause: err }), {
                code: 'FILE_CONFLICT',
                recoveryPath: keptPath,
              });
            } finally {
              if (displacedLease?.status === 'acquired') {
                await displacedLease.release().catch(() => {});
              }
              await displacedReadHandle?.close().catch(() => {});
            }
          } else {
            // Both names resolve under the held parent. Rename replaces the leaf
            // without following links. This is not a CAS against external writers.
            await rename(temp, anchor);
            published = true;
          }
        } else {
          // The path was absent at lookup; publish without replacing a new arrival.
          await link(temp, anchor);
          published = true;
        }
        return result;
      } finally {
        if (exchangedDisplaced) {
          // After RENAME_EXCHANGE, `temp` holds the displaced inode. Never unlink
          // it here on error/recovery paths — clean disposal already unlinked it
          // inside `unlinkIfIntact` while holding the read lease.
          void displacedCleared;
        } else if (staged && (!published || !existing)) {
          const info = stagedInode ?? await staged.stat(inodeOptions).catch(() => null);
          if (sameInode(info, await noLinkStat(temp).catch(() => null))) await unlink(temp).catch(() => {});
        } else if (!published && stagedInode) {
          if (sameInode(stagedInode, await noLinkStat(temp).catch(() => null))) await unlink(temp).catch(() => {});
        }
        await stageDirHandle?.close().catch(() => {});
        if (stageDirCreated && stageDirAnchor) {
          // Only removes the private staging directory when empty (rmdir fails with
          // ENOTEMPTY if any retained recovery entry lives inside, preserving it).
          await rmdir(stageDirAnchor).catch(() => {});
        }
        // A directory sync failure after publication cannot undo the save.
        if (published) await parent.sync().catch(() => {});
        await staged?.close().catch(() => {});
        await original?.close().catch(() => {});
      }
    });
  }

  async list(path, action) {
    return this.directory(path, async handle => {
      await verifyNamed(this.root, this.handle);
      return action(fdPath(handle));
    });
  }

  // Check trees before changing them, then use only pinned parents for each
  // actual operation. Do not hand a recursive path to rm or cp.
  async checkTree(path) {
    return this.leaf(path, async (anchor, info) => {
      if (info?.isDirectory()) {
        await withDirectory(path, anchor, info, async handle => {
          for (const name of await readdir(fdPath(handle))) await this.checkTree(join(path, name));
        });
      } else if (!info?.isFile()) throw outsideWorkspace('Expected a regular file or directory.');
    });
  }

  async remove(path) {
    return this.leaf(path, async (anchor, info, verifyParent) => {
      if (info?.isDirectory()) {
        await withDirectory(path, anchor, info, async handle => {
          for (const name of await readdir(fdPath(handle))) await this.remove(join(path, name));
        });
      } else if (!info?.isFile()) throw outsideWorkspace('Expected a regular file or directory.');
      await verifyParent();
      if (!sameInode(info, await noLinkStat(anchor))) throw changed();
      await (info.isDirectory() ? rmdir(anchor) : unlink(anchor));
    });
  }

  async move() {
    // Node does not expose an atomic no-replace rename on pinned directories.
    throw outsideWorkspace('Creation-scoped move requires atomic no-replace rename support.');
  }

  async copy(source, target) {
    const nested = relative(source, target);
    if (!nested || (nested !== '..' && !nested.startsWith(`..${sep}`) && !isAbsolute(nested))) {
      throw outsideWorkspace('Cannot copy a directory into itself.');
    }
    await this.checkTree(source);
    await this.copyTree(source, target);
  }

  async copyTree(source, target) {
    return this.leaf(source, async (anchor, info) => {
      if (info?.isDirectory()) {
        await withDirectory(source, anchor, info, async handle => {
          await this.directory(target, () => {}, { create: true });
          for (const name of await readdir(fdPath(handle))) await this.copyTree(join(source, name), join(target, name));
        });
      } else {
        await this.file(source, input => this.file(target, async output => {
          // Equivalent to copyFile without reopening either pathname.
          if (sameInode(await input.stat(inodeOptions), await output.stat(inodeOptions))) {
            throw new Error('Source and destination refer to the same file.');
          }
          const chunk = Buffer.alloc(1024 * 1024);
          await output.truncate(0);
          for (;;) {
            const { bytesRead } = await input.read(chunk, 0, chunk.length, null);
            if (!bytesRead) break;
            for (let offset = 0; offset < bytesRead;) {
              const { bytesWritten } = await output.write(chunk, offset, bytesRead - offset, null);
              if (!bytesWritten) throw new Error('Could not finish copying the file.');
              offset += bytesWritten;
            }
          }
        }, { write: true }));
      }
    });
  }
}

/**
 * Linux pins directories through /proc/self/fd; Windows uses handle-relative
 * NtCreateFile opens (creation-files-windows.js). Other platforms fail closed.
 */
export function supportsCreationWorkbenchFiles() {
  if (process.platform === 'win32') return supportsWindowsNativeFiles();
  return Boolean(constants.O_NOFOLLOW) && process.platform === 'linux' && existsSync('/proc/self/fd');
}

/** Run a scoped file operation, holding the canonical workspace root open. */
export async function withPinnedCreationBinding(binding, action) {
  if (!supportsCreationWorkbenchFiles()) {
    throw outsideWorkspace('Safe Creation workspace file access is not supported on this platform.');
  }
  if (process.platform === 'win32') return withWindowsCreationBinding(binding, action);
  const { rootDir, boundRootIdentity = null } = binding ?? {};
  if (typeof rootDir !== 'string' || !isAbsolute(rootDir)) {
    throw outsideWorkspace('Creation workspace is unavailable.');
  }
  let handle;
  try {
    try {
      const expected = await noLinkStat(rootDir);
      if (!expected?.isDirectory()) throw changed();
      handle = await open(rootDir, dirFlags());
      const stat = await verifyNamed(rootDir, handle, expected);
      // A replacement may already have been in place when expected was read.
      if (boundRootIdentity != null && (String(stat.dev) !== boundRootIdentity.dev
        || String(stat.ino) !== boundRootIdentity.ino)) throw changed();
    } catch {
      throw changed();
    }
    return await action(new CreationFiles(rootDir, handle));
  } finally { await handle?.close(); }
}

/** Run a scoped file operation, holding the canonical workspace root open. */
export async function withCreationFiles(msg, action) {
  if (!supportsCreationWorkbenchFiles()) {
    throw outsideWorkspace('Safe Creation workspace file access is not supported on this platform.');
  }
  const binding = await lookupCreationRoot(msg);
  return withPinnedCreationBinding(binding, action);
}
