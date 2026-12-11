// Windows implementation of the Creation-scoped Workbench file layer.
//
// It offers the same operations and error codes as CreationFiles in
// work-item-path.js, built on Windows primitives instead of /proc/self/fd:
// - every ancestor of the workspace, from the drive root down, is held open
//   without delete sharing, so no directory on the path can be renamed or
//   replaced by a junction while an operation runs;
// - each child is opened relative to its held parent with NtCreateFile,
//   OBJ_DONT_REPARSE and FILE_OPEN_REPARSE_POINT, and reparse points are refused;
// - a save holds the original with read-only sharing from validation until
//   replacement, so no other program can write, rename or replace it.
import { closeSync, fstat, fstatSync, fsync, fsyncSync, ftruncate, read, readdirSync, write, writeSync, close } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  WINDOWS_ACCESS, WINDOWS_SHARE, copyWindowsFileMetadata, deleteWindowsEntry, inspectWindowsChild,
  openWindowsChild, renameWindowsEntry, windowsFileId, withWindowsDirectory,
} from '../yeaft/creations/windows-directory.js';

const { READ, WRITE, DELETE, READ_CONTROL, WRITE_DAC, WRITE_OWNER, WRITE_ATTRIBUTES } = WINDOWS_ACCESS;
const readAsync = promisify(read), writeAsync = promisify(write), fstatAsync = promisify(fstat);
const ftruncateAsync = promisify(ftruncate), fsyncAsync = promisify(fsync), closeAsync = promisify(close);

const outsideWorkspace = message => Object.assign(new Error(message), { code: 'FILE_OUTSIDE_WORKSPACE' });
const changed = () => outsideWorkspace('Creation workspace path changed or contains a symbolic link.');
const notDirectory = () => outsideWorkspace('Expected a Creation workspace directory.');
const notRegularFile = () => outsideWorkspace('Expected a regular file in the Creation workspace.');
const missingFile = () => Object.assign(new Error('File no longer exists on disk.'), { code: 'FILE_CONFLICT' });
const saveConflict = (cause, message = 'File changed on disk during save validation.') => Object.assign(
  new Error(message, { cause }), { code: 'FILE_CONFLICT' });

function statOf(fd) {
  const stat = fstatSync(fd, { bigint: true });
  stat.windowsFileId = windowsFileId(fd);
  return stat;
}

// Same file and same content version. ChangeTime is deliberately not compared:
// filters such as Microsoft Purview Endpoint DLP stamp an extended attribute
// (a ChangeTime-only change) the first time a modified file is opened for data
// access, i.e. by the locked open itself. Content is re-validated under the lock.
const sameFileVersion = (a, b) => a?.isFile() && b?.isFile() && a.windowsFileId === b.windowsFileId
  && a.size === b.size && a.mtimeNs === b.mtimeNs;

/**
 * The subset of fs/promises FileHandle that Creation file operations use,
 * backed by a descriptor that was opened relative to a held directory.
 */
class WindowsFileHandle {
  #closed = false;

  constructor(fd) { this.fd = fd; }

  read(buffer, offset = 0, length = buffer.byteLength - offset, position = null) {
    return readAsync(this.fd, buffer, offset, length, position);
  }

  write(buffer, offset = 0, length = buffer.byteLength - offset, position = null) {
    return writeAsync(this.fd, buffer, offset, length, position);
  }

  stat(options) { return fstatAsync(this.fd, options); }

  truncate(length = 0) { return ftruncateAsync(this.fd, length); }

  sync() { return fsyncAsync(this.fd); }

  async readFile(options) {
    const chunks = [];
    const chunk = Buffer.alloc(64 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await this.read(chunk, 0, chunk.length, total);
      if (!bytesRead) break;
      chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
      total += bytesRead;
    }
    const buffer = Buffer.concat(chunks, total);
    const encoding = typeof options === 'string' ? options : options?.encoding;
    return encoding ? buffer.toString(encoding) : buffer;
  }

  async writeFile(data, options) {
    const encoding = typeof options === 'string' ? options : options?.encoding;
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, encoding || 'utf8');
    for (let offset = 0; offset < buffer.length;) {
      const { bytesWritten } = await this.write(buffer, offset, buffer.length - offset, offset);
      if (!bytesWritten) throw new Error('Could not finish writing the file.');
      offset += bytesWritten;
    }
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    await closeAsync(this.fd);
  }
}

class WindowsCreationFiles {
  /**
   * @param {string} root canonical workspace root
   * @param {number} rootFd held root directory (its ancestors are held by the caller)
   * @param {() => void} checkRoot throws when the root's final path changed
   */
  constructor(root, rootFd, checkRoot) {
    this.root = root;
    this.rootFd = rootFd;
    this.checkRoot = checkRoot;
  }

  target(filePath, { strictDescendant = false } = {}) {
    const candidate = resolve(this.root, filePath);
    const path = relative(this.root, candidate);
    if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) {
      throw outsideWorkspace('File is outside the Creation workspace.');
    }
    if (strictDescendant && !path) throw outsideWorkspace('Operation cannot target the Creation workspace root.');
    return candidate;
  }

  /** Walk to `path` one held directory at a time; `action(fd, canonicalPath)`. */
  async directory(path, action, { create = false } = {}) {
    const parts = relative(this.root, this.target(path)).split(sep).filter(Boolean);
    const held = [];
    try {
      let fd = this.rootFd;
      let canonical = this.root;
      for (const part of parts) {
        let child;
        try {
          child = openWindowsChild(fd, part, {
            directory: true, access: READ, share: WINDOWS_SHARE.READ | WINDOWS_SHARE.WRITE, create,
          });
        } catch (error) {
          if (error.code === 'ELOOP') throw changed();
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw notDirectory();
          throw error;
        }
        held.push(child.fd);
        fd = child.fd;
        canonical = join(canonical, part);
      }
      this.checkRoot();
      return await action(fd, canonical);
    } finally {
      for (const fd of held.reverse()) closeSync(fd);
    }
  }

  /** `action(name, statOrNull, verifyParent, parentFd)` for one entry; links are refused. */
  async leaf(path, action, options) {
    const target = this.target(path, { strictDescendant: true });
    return this.directory(dirname(target), async parentFd => {
      const name = basename(target);
      const info = inspectWindowsChild(parentFd, name);
      if (info?.reparse) throw changed();
      return action(name, info?.stat ?? null, async () => this.checkRoot(), parentFd);
    }, options);
  }

  async file(path, action, { write = false, exclusive = false, createParents = false, allowCreate = true } = {}) {
    return this.leaf(path, async (name, existing, _verifyParent, parentFd) => {
      if (!existing && !allowCreate) throw missingFile();
      if ((existing && !existing.isFile()) || (!existing && !write)) throw notRegularFile();
      if (existing && exclusive) throw Object.assign(new Error('File already exists.'), { code: 'EEXIST' });
      let fd;
      try {
        ({ fd } = openWindowsChild(parentFd, name, {
          access: write ? READ | WRITE : READ,
          // Readers share delete so that a concurrent save can still move the file aside.
          share: write ? WINDOWS_SHARE.READ : WINDOWS_SHARE.ALL,
          exclusive: !existing,
        }));
      } catch (error) {
        if (error.code === 'ENOENT' && !allowCreate) throw missingFile();
        if (error.code === 'ELOOP') throw changed();
        if (error.code === 'EISDIR') throw notRegularFile();
        throw error;
      }
      const handle = new WindowsFileHandle(fd);
      try {
        if (existing && windowsFileId(fd) !== existing.windowsFileId) throw changed();
        return await action(handle);
      } finally { await handle.close(); }
    }, { create: createParents });
  }

  /**
   * Atomically replace (or create) a file. `validate(handle, stat)` runs on the
   * original while it is locked against other writers; it may persist backups.
   * The published file keeps the original's permissions, owner, streams and
   * attributes, or the save is refused and the original stays untouched.
   */
  async save(path, bytes, validate, { allowCreate } = {}) {
    const target = this.target(path, { strictDescendant: true });
    return this.leaf(target, async (name, existing, _verifyParent, parentFd) => {
      if (!existing && !allowCreate) throw missingFile();
      if (existing && !existing.isFile()) throw notRegularFile();
      const stagedName = `.creation-save-${randomUUID()}`;
      let original = null;
      let staged = null;
      let published = false;
      try {
        if (existing) {
          try {
            ({ fd: original } = openWindowsChild(parentFd, name, {
              access: READ | WRITE | DELETE | READ_CONTROL, share: WINDOWS_SHARE.READ,
            }));
          } catch (error) {
            if (error.code === 'ENOENT' && !allowCreate) throw missingFile();
            if (error.code === 'ELOOP') throw changed();
            if (error.code === 'EBUSY') throw saveConflict(error, 'File is open in another program; close it and save again.');
            throw error;
          }
          const info = statOf(original);
          if (!sameFileVersion(info, existing)) throw saveConflict();
          if (info.nlink !== 1n) {
            throw outsideWorkspace('Cannot atomically save a hard-linked file or a file with special mode bits.');
          }
        }
        ({ fd: staged } = openWindowsChild(parentFd, stagedName, {
          access: READ | WRITE | DELETE | READ_CONTROL | WRITE_DAC | WRITE_ATTRIBUTES,
          share: WINDOWS_SHARE.READ, exclusive: true,
        }));
        for (let offset = 0; offset < bytes.length;) {
          const count = writeSync(staged, bytes, offset, bytes.length - offset, offset);
          if (!count) throw new Error('Could not finish writing the file.');
          offset += count;
        }
        if (original !== null) {
          copyWindowsFileMetadata(original, staged, () => openWindowsChild(parentFd, stagedName, {
            access: WRITE_OWNER, share: WINDOWS_SHARE.ALL,
          }).fd);
        }
        fsyncSync(staged);
        const result = fstatSync(staged);
        if (original !== null) await validate(new WindowsFileHandle(original), statOf(original));
        this.checkRoot();
        if (original === null) {
          // The name was absent at lookup; never replace a new arrival.
          renameWindowsEntry(staged, parentFd, name);
          published = true;
          return result;
        }
        // Windows has no RENAME_EXCHANGE. Move the still-locked original aside,
        // then publish without replacing: an external program that creates the
        // name in between keeps its file, and the original is preserved too.
        const displacedName = `.creation-displaced-${randomUUID()}`;
        renameWindowsEntry(original, parentFd, displacedName);
        try {
          renameWindowsEntry(staged, parentFd, name);
          published = true;
        } catch (error) {
          try {
            renameWindowsEntry(original, parentFd, name);
          } catch {
            const recoveryName = `${name}.concurrent-backup-${Date.now()}-${randomUUID().slice(0, 8)}`;
            let kept = displacedName;
            try {
              renameWindowsEntry(original, parentFd, recoveryName);
              kept = recoveryName;
            } catch { /* keep the displaced name */ }
            throw Object.assign(new Error(
              `Another program created "${name}" during the save; the original file was preserved at "${kept}".`,
              { cause: error },
            ), { code: 'FILE_CONFLICT', recoveryPath: join(dirname(target), kept) });
          }
          throw error.code === 'EEXIST' ? saveConflict(error) : error;
        }
        // The original was validated (and backed up when required) while locked.
        try { deleteWindowsEntry(original); } catch (error) {
          console.warn(`[Creation] Kept replaced file "${displacedName}" after save: ${error.message}`);
        }
        return result;
      } finally {
        if (staged !== null) {
          if (!published) { try { deleteWindowsEntry(staged); } catch { /* removed with its handle below */ } }
          closeSync(staged);
        }
        // Only a published save deleted the original; every other path keeps it.
        if (original !== null) closeSync(original);
      }
    });
  }

  async list(path, action) {
    // The listed directory and all of its ancestors stay held during `action`.
    return this.directory(path, (_fd, canonical) => action(canonical));
  }

  async #children(path) {
    return this.directory(path, (_fd, canonical) => readdirSync(canonical));
  }

  async checkTree(path) {
    return this.leaf(path, async (_name, info) => {
      if (info?.isDirectory()) {
        for (const name of await this.#children(path)) await this.checkTree(join(path, name));
      } else if (!info?.isFile()) throw outsideWorkspace('Expected a regular file or directory.');
    });
  }

  async remove(path) {
    return this.leaf(path, async (name, info, _verifyParent, parentFd) => {
      if (info?.isDirectory()) {
        for (const child of await this.#children(path)) await this.remove(join(path, child));
      } else if (!info?.isFile()) throw outsideWorkspace('Expected a regular file or directory.');
      let fd;
      try {
        ({ fd } = openWindowsChild(parentFd, name, { directory: info.isDirectory(), access: DELETE, share: WINDOWS_SHARE.ALL }));
      } catch (error) {
        if (error.code === 'ELOOP') throw changed();
        throw error;
      }
      try {
        if (windowsFileId(fd) !== info.windowsFileId) throw changed();
        deleteWindowsEntry(fd);
      } finally { closeSync(fd); }
    });
  }

  async move() {
    // Same contract as Linux: Creation-scoped moves stay disabled.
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
    return this.leaf(source, async (_name, info) => {
      if (info?.isDirectory()) {
        await this.directory(target, () => {}, { create: true });
        for (const name of await this.#children(source)) await this.copyTree(join(source, name), join(target, name));
        return;
      }
      await this.file(source, input => this.file(target, async output => {
        if (windowsFileId(input.fd) === windowsFileId(output.fd)) {
          throw new Error('Source and destination refer to the same file.');
        }
        await output.truncate(0);
        const chunk = Buffer.alloc(1024 * 1024);
        for (let position = 0; ;) {
          const { bytesRead } = await input.read(chunk, 0, chunk.length, position);
          if (!bytesRead) break;
          for (let offset = 0; offset < bytesRead;) {
            const { bytesWritten } = await output.write(chunk, offset, bytesRead - offset, position + offset);
            if (!bytesWritten) throw new Error('Could not finish copying the file.');
            offset += bytesWritten;
          }
          position += bytesRead;
        }
      }, { write: true }));
    });
  }
}

/**
 * Pin the canonical workspace root (and every ancestor) and run `action` with
 * a Windows Creation file scope. Root failures surface as FILE_OUTSIDE_WORKSPACE.
 * @param {{ rootDir: string, boundRootIdentity?: { dev: string, ino: string, windowsFileId?: string } | null }} binding
 * @param {(files: WindowsCreationFiles) => Promise<any>} action
 */
export async function withWindowsCreationBinding(binding, action) {
  const { rootDir, boundRootIdentity = null } = binding ?? {};
  if (typeof rootDir !== 'string' || !isAbsolute(rootDir)) throw outsideWorkspace('Creation workspace is unavailable.');
  let pinned = false;
  try {
    return await withWindowsDirectory(rootDir, rootDir, { rootIdentity: boundRootIdentity ?? undefined }, (fd, check) => {
      pinned = true;
      return action(new WindowsCreationFiles(rootDir, fd, check));
    });
  } catch (error) {
    if (pinned) throw error;
    if (error?.code === 'UNSUPPORTED') {
      throw outsideWorkspace(`Safe Creation workspace file access is unavailable: ${error.message}`);
    }
    throw changed();
  }
}
