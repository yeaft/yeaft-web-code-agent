// Windows equivalent of opening one child at a time relative to a held directory.
// Node exposes neither RootDirectory nor FILE_OPEN_REPARSE_POINT. Use the host
// Node's libuv to transfer each validated native handle to a normal Node fd.
import { closeSync, fstatSync, openSync, readSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fail } from './constants.js';

const require = createRequire(import.meta.url);
const invalid = () => fail('INVALID_PATH', 'Expected a canonical local Windows path without reparse points');
const occupied = () => fail('CONFLICT', 'A planned workspace output is occupied or has changed');
const ATTR = 0x80, READ = 1, WRITE = 2, SYNCHRONIZE = 0x100000;
const FILE_OPEN = 1, FILE_CREATE = 2, FILE_OPEN_IF = 3;
const DIRECTORY = 1, NON_DIRECTORY = 0x40, NO_REPARSE = 0x200000, SYNCHRONOUS = 0x20;
const SHARE_READ = 1, SHARE_WRITE = 2, SHARE_DELETE = 4;
const DELETE = 0x10000, READ_CONTROL = 0x20000, WRITE_DAC = 0x40000, WRITE_OWNER = 0x80000, WRITE_ATTRIBUTES = 0x100;

/** Access and share masks for {@link openWindowsChild}. */
export const WINDOWS_ACCESS = Object.freeze({ READ, WRITE, DELETE, READ_CONTROL, WRITE_DAC, WRITE_OWNER, WRITE_ATTRIBUTES });
export const WINDOWS_SHARE = Object.freeze({ READ: SHARE_READ, WRITE: SHARE_WRITE, DELETE: SHARE_DELETE,
  ALL: SHARE_READ | SHARE_WRITE | SHARE_DELETE });

let native;
function api() {
  if (native) return native;
  try {
    const ffi = require('koffi');
    const nt = ffi.load('ntdll.dll'), win = ffi.load('kernel32.dll'), adv = ffi.load('advapi32.dll'), uv = ffi.load(process.execPath);
    const Unicode = ffi.struct({ Length: 'uint16', MaximumLength: 'uint16', Buffer: 'str16' });
    const Attributes = ffi.struct({ Length: 'uint32', RootDirectory: 'void *', ObjectName: ffi.pointer(Unicode),
      Attributes: 'uint32', SecurityDescriptor: 'void *', SecurityQualityOfService: 'void *' });
    native = {
      ffi, attributesSize: ffi.sizeof(Attributes), pointerSize: ffi.sizeof('void *'),
      open: nt.func('__stdcall', 'NtCreateFile', 'int32', [ffi.out(ffi.pointer('void *')), 'uint32', ffi.pointer(Attributes),
        'void *', 'void *', 'uint32', 'uint32', 'uint32', 'uint32', 'void *', 'uint32']),
      setInfo: nt.func('int32 __stdcall NtSetInformationFile(void *h, void *iosb, void *buf, uint32 size, int cls)'),
      queryInfo: nt.func('int32 __stdcall NtQueryInformationFile(void *h, void *iosb, void *buf, uint32 size, int cls)'),
      getSecurity: adv.func('int __stdcall GetKernelObjectSecurity(void *h, uint32 info, void *buf, uint32 size, _Out_ uint32 *needed)'),
      setSecurity: adv.func('int __stdcall SetKernelObjectSecurity(void *h, uint32 info, void *buf)'),
      driveType: win.func('uint32 __stdcall GetDriveTypeW(str16 root)'),
      device: win.func('uint32 __stdcall QueryDosDeviceW(str16 name, void *target, uint32 size)'),
      info: win.func('int __stdcall GetFileInformationByHandleEx(void *h, int cls, void *buf, uint32 size)'),
      finalPath: win.func('uint32 __stdcall GetFinalPathNameByHandleW(void *h, void *buf, uint32 size, uint32 flags)'),
      close: win.func('int __stdcall CloseHandle(void *h)'),
      toFd: uv.func('int uv_open_osfhandle(void *h)'),
      fromFd: uv.func('void *uv_get_osfhandle(int fd)'),
    };
    return native;
  } catch (cause) {
    throw Object.assign(new Error('Windows Creation initialization requires the bundled koffi native dependency and Node libuv', { cause }), { code: 'UNSUPPORTED' });
  }
}

/** True when this Agent can use handle-relative, no-reparse Windows file access. */
export function supportsWindowsNativeFiles() {
  if (process.platform !== 'win32') return false;
  try { return Boolean(api()); } catch { return false; }
}

// Pass exactly one relative component. Reject DOS device aliases, alternate
// streams and Win32-normalized spellings even for old, persisted plans.
export function validateWindowsName(name) {
  if (typeof name !== 'string' || !name || name.length > 255 || /[\\/<>:"|?*\x00-\x1f]|[. ]$/u.test(name)
    || /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:\.|$)/iu.test(name)) invalid();
}

function ntError(status) {
  switch (status >>> 0) {
    case 0xc0000034: case 0xc000003a: throw Object.assign(new Error('Windows workspace entry not found'), { code: 'ENOENT' });
    case 0xc0000035: occupied(); break;
    case 0xc0000022: fail('EACCES', 'Access denied to the Windows workspace entry'); break;
    case 0xc0000043: fail('CONFLICT', 'The Windows workspace entry is locked by another process'); break;
    default: fail('INVALID_PATH', `Cannot safely open Windows workspace entry (NTSTATUS 0x${(status >>> 0).toString(16)})`);
  }
}

function handlePath(h, byVolume = false) {
  const buf = Buffer.alloc(65536);
  const n = api().finalPath(h, buf, buf.length / 2, byVolume ? 1 : 0);
  if (!n || n >= buf.length / 2) invalid();
  const path = buf.toString('utf16le', 0, n * 2);
  if (byVolume) {
    if (!/^\\\\\?\\Volume\{[0-9a-f-]+\}\\/i.test(path)) invalid();
    return path;
  }
  if (!path.startsWith('\\\\?\\') || !/^[a-z]:\\/i.test(path.slice(4))) invalid();
  return path.slice(4);
}

// Compare protected storage with the target on its volume, not just by drive
// letter. A disk can have more than one drive letter or mount name.
export function windowsVolumePath(fdOrPrivatePath) {
  const own = typeof fdOrPrivatePath === 'string';
  const fd = own ? openSync(fdOrPrivatePath, 'r') : fdOrPrivatePath;
  try { return handlePath(api().fromFd(fd), true); } finally { if (own) closeSync(fd); }
}

function openEntry(parent, name, access, options, disposition = FILE_OPEN, share = SHARE_READ | SHARE_WRITE) {
  const n = api();
  if (parent !== null) validateWindowsName(name);
  const obj = { Length: n.attributesSize, RootDirectory: parent === null ? null : n.fromFd(parent),
    ObjectName: { Length: name.length * 2, MaximumLength: name.length * 2, Buffer: name },
    Attributes: 0x40 | (parent === null ? 0 : 0x1000) }; // OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE
  const out = [null], iosb = Buffer.alloc(16);
  const status = n.open(out, ATTR | SYNCHRONIZE | access, obj, iosb, null, 0, share, disposition,
    options | NO_REPARSE | SYNCHRONOUS, null, 0);
  if (status !== 0) ntError(status);
  const h = out[0];
  try {
    const tag = Buffer.alloc(8); // FILE_ATTRIBUTE_TAG_INFO
    if (!n.info(h, 9, tag, tag.length) || (tag.readUInt32LE() & 0x400)) invalid();
    if (options === DIRECTORY) {
      const flags = Buffer.alloc(4); // FILE_CASE_SENSITIVE_INFO; the planner folds names.
      if (!n.info(h, 23, flags, flags.length) || flags.readUInt32LE() !== 0) {
        fail('UNSUPPORTED', 'Windows Creation initialization requires case-insensitive directories');
      }
    }
    const path = handlePath(h), fd = n.toFd(h);
    if (fd < 0) fail('EMFILE', 'Cannot allocate a Windows workspace file descriptor');
    return { fd, path, created: iosb.readUInt32LE(n.pointerSize) === 2 };
  } catch (error) { n.close(h); throw error; }
}

export function windowsFileId(fd) {
  const buf = Buffer.alloc(24); // FILE_ID_INFO: volume serial + 128-bit file ID (including ReFS).
  if (!api().info(api().fromFd(fd), 18, buf, buf.length) || buf.subarray(8).every(b => b === 0)) invalid();
  return buf.toString('hex');
}

function checkedName(entry, parent, requested, matchCase) {
  if (dirname(entry.path) !== parent || basename(entry.path).toLowerCase() !== requested.toLowerCase()) invalid();
  if (!matchCase && basename(entry.path) !== requested) occupied();
}

export function withWindowsDirectory(root, path, { rootIdentity, onCreate, allowMissing, matchCase, writeAccess = 0 }, use) {
  if (!/^[a-z]:\\/i.test(root) || api().driveType(root.slice(0, 3)) !== 3) {
    fail('UNSUPPORTED', 'Windows Creation initialization requires a local fixed drive');
  }
  const dirs = [];
  const keep = entry => { dirs.push(entry); return entry; };
  const close = () => { for (const { fd } of dirs.reverse()) closeSync(fd); };
  // An async `use` keeps the whole pinned chain open until it settles.
  let deferred = false;
  try {
    const drive = root.slice(0, 3);
    const device = Buffer.alloc(8192);
    if (!api().device(drive.slice(0, 2), device, device.length / 2)
      || !/^\\Device\\HarddiskVolume[0-9]+$/i.test(device.toString('utf16le').split('\0')[0])) invalid();
    let dir = keep(openEntry(null, `\\??\\${drive}`, path.length === 3 ? READ | writeAccess : READ, DIRECTORY));
    if (dir.path.toLowerCase() !== drive.toLowerCase()) invalid();
    const ancestors = root.slice(3).split(sep).filter(Boolean), children = relative(root, path).split(sep).filter(Boolean);
    for (const [i, part] of ancestors.entries()) {
      const access = !children.length && i === ancestors.length - 1 ? READ | writeAccess : READ;
      const child = keep(openEntry(dir.fd, part, access, DIRECTORY));
      checkedName(child, dir.path, part, true);
      dir = child;
    }
    if (dir.path.toLowerCase() !== root.toLowerCase()) invalid();
    const stat = fstatSync(dir.fd, { bigint: true });
    stat.windowsFileId = windowsFileId(dir.fd);
    if (rootIdentity && (String(stat.dev) !== rootIdentity.dev || String(stat.ino) !== rootIdentity.ino
      || (rootIdentity.windowsFileId && stat.windowsFileId !== rootIdentity.windowsFileId))) invalid();
    let canonical = root;
    for (const [i, part] of children.entries()) {
      let child;
      try { child = keep(openEntry(dir.fd, part, i === children.length - 1 ? READ | writeAccess : READ, DIRECTORY, onCreate ? FILE_OPEN_IF : FILE_OPEN)); }
      catch (error) { if (allowMissing && error.code === 'ENOENT') return; throw error; }
      if (child.created) onCreate();
      checkedName(child, dir.path, part, matchCase);
      canonical = join(canonical, basename(child.path));
      dir = child;
    }
    const check = () => { if (handlePath(api().fromFd(dir.fd)) !== dir.path) invalid(); };
    check();
    const result = use(dir.fd, check, canonical, stat);
    if (typeof result?.then === 'function') {
      deferred = true;
      return Promise.resolve(result).finally(close);
    }
    return result;
  } finally { if (!deferred) close(); }
}

// Return a descriptor referring to the entry itself. No delete sharing means
// that the name can't be moved out from under a write or the binding commit.
export function openWindowsOutput(dirFd, name, mode, matchCase = false) {
  const write = mode === 'create' || mode === 'resume';
  const entry = openEntry(dirFd, name, mode === 'inspect' ? 0 : READ | (write ? WRITE : 0), NON_DIRECTORY,
    mode === 'create' ? FILE_CREATE : FILE_OPEN, write ? 0 : SHARE_READ);
  try {
    checkedName(entry, handlePath(api().fromFd(dirFd)), name, matchCase);
    return entry;
  } catch (error) { closeSync(entry.fd); throw error; }
}

// ---------------------------------------------------------------------------
// Handle-relative child operations used by the Creation workbench file layer.
// Each one opens, renames or deletes exactly one entry of a held directory
// without following reparse points, and reports POSIX-style error codes.
// ---------------------------------------------------------------------------

const FILE_ATTRIBUTE_DIRECTORY = 0x10, FILE_ATTRIBUTE_REPARSE_POINT = 0x400, FILE_ATTRIBUTE_ENCRYPTED = 0x4000;
// Hidden, system, archive and not-content-indexed describe the file, not its storage.
const COPIED_ATTRIBUTES = 0x2 | 0x4 | 0x20 | 0x2000;
const OWNER_SECURITY_INFORMATION = 1, DACL_SECURITY_INFORMATION = 4;
const SE_DACL_AUTO_INHERIT_REQ = 0x0100, SE_DACL_AUTO_INHERITED = 0x0400;
const MAX_COPIED_STREAM_BYTES = 16 * 1024 * 1024;

const coded = (code, message) => Object.assign(new Error(message), { code });

function childError(status, name) {
  const hex = (status >>> 0).toString(16);
  switch (status >>> 0) {
    case 0xc0000034: case 0xc000003a: case 0xc0000056:
      return coded('ENOENT', `Workspace entry "${name}" does not exist`);
    case 0xc0000035: return coded('EEXIST', `Workspace entry "${name}" already exists`);
    case 0xc0000022: return coded('EACCES', `Access to workspace entry "${name}" was denied`);
    case 0xc0000043: return coded('EBUSY', `Workspace entry "${name}" is in use by another program`);
    case 0xc0000103: return coded('ENOTDIR', `Workspace entry "${name}" is not a directory`);
    case 0xc00000ba: return coded('EISDIR', `Workspace entry "${name}" is a directory`);
    case 0xc000050b: return coded('ELOOP', `Workspace entry "${name}" is a reparse point`);
    case 0xc0000101: return coded('ENOTEMPTY', `Workspace directory "${name}" is not empty`);
    case 0xc0000121: return coded('EPERM', `Workspace entry "${name}" cannot be deleted`);
    case 0xc000007f: return coded('ENOSPC', 'Not enough disk space');
    default: return coded('EIO', `Windows file operation on "${name}" failed (NTSTATUS 0x${hex})`);
  }
}

function ntOpen(parentFd, name, access, options, disposition, share, { related = false, follow = false } = {}) {
  const n = api();
  const obj = { Length: n.attributesSize, RootDirectory: parentFd === null ? null : n.fromFd(parentFd),
    ObjectName: { Length: name.length * 2, MaximumLength: name.length * 2, Buffer: name },
    // OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE (a stream open is relative to its file).
    Attributes: 0x40 | (related || follow ? 0 : 0x1000) };
  const out = [null], iosb = Buffer.alloc(16);
  const status = n.open(out, ATTR | SYNCHRONIZE | access, obj, iosb, null, 0, share, disposition,
    options | (follow ? 0 : NO_REPARSE) | SYNCHRONOUS, null, 0);
  return { status, handle: out[0], created: status === 0 && iosb.readUInt32LE(n.pointerSize) === 2 };
}

function attributesOf(handle) {
  const tag = Buffer.alloc(8); // FILE_ATTRIBUTE_TAG_INFO
  if (!api().info(handle, 9, tag, tag.length)) invalid();
  return tag.readUInt32LE();
}

// Hand a native handle to libuv; afterwards closeSync(fd) owns it.
function adopt(handle) {
  const fd = api().toFd(handle);
  if (fd < 0) {
    api().close(handle);
    fail('EMFILE', 'Cannot allocate a Windows workspace file descriptor');
  }
  return fd;
}

/**
 * Inspect one child without following a reparse point, like lstat relative to
 * a held directory. Returns null when absent.
 * @returns {null | { reparse: boolean, directory: boolean, stat?: import('node:fs').BigIntStats }}
 */
export function inspectWindowsChild(dirFd, name) {
  validateWindowsName(name);
  const { status, handle } = ntOpen(dirFd, name, 0, 0, FILE_OPEN, SHARE_READ | SHARE_WRITE | SHARE_DELETE);
  if (status !== 0) {
    const error = childError(status, name);
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let attributes;
  try { attributes = attributesOf(handle); } catch (error) { api().close(handle); throw error; }
  if (attributes & FILE_ATTRIBUTE_REPARSE_POINT) {
    api().close(handle);
    return { reparse: true, directory: Boolean(attributes & FILE_ATTRIBUTE_DIRECTORY) };
  }
  const fd = adopt(handle);
  try {
    const stat = fstatSync(fd, { bigint: true });
    stat.windowsFileId = windowsFileId(fd);
    return { reparse: false, directory: stat.isDirectory(), stat };
  } finally { closeSync(fd); }
}

/**
 * Open exactly one child of a held directory. Reparse points fail with ELOOP.
 * @param {number} dirFd held directory descriptor
 * @param {string} name single path component
 * @param {{ directory?: boolean, access?: number, share?: number, create?: boolean, exclusive?: boolean }} [options]
 * @returns {{ fd: number, created: boolean }}
 */
export function openWindowsChild(dirFd, name, { directory = false, access = READ, share = SHARE_READ | SHARE_WRITE,
  create = false, exclusive = false } = {}) {
  validateWindowsName(name);
  const disposition = exclusive ? FILE_CREATE : create ? FILE_OPEN_IF : FILE_OPEN;
  const { status, handle, created } = ntOpen(dirFd, name, access, directory ? DIRECTORY : NON_DIRECTORY, disposition, share);
  if (status !== 0) throw childError(status, name);
  let attributes;
  try { attributes = attributesOf(handle); } catch (error) { api().close(handle); throw error; }
  if (attributes & FILE_ATTRIBUTE_REPARSE_POINT) {
    api().close(handle);
    throw coded('ELOOP', `Workspace entry "${name}" is a reparse point`);
  }
  return { fd: adopt(handle), created };
}

/**
 * Open an absolute local directory, following reparse points in the path the
 * user chose, and hold it without delete sharing so it cannot be renamed.
 * @returns {{ fd: number, path: string }} path is the final (canonical) path
 */
export function openWindowsDirectoryPath(absolutePath) {
  if (typeof absolutePath !== 'string' || !/^[a-z]:\\/i.test(absolutePath) || absolutePath.includes('\0')) {
    throw coded('EINVAL', 'Expected an absolute local Windows directory path');
  }
  const { status, handle } = ntOpen(null, `\\??\\${absolutePath}`, READ, DIRECTORY, FILE_OPEN, SHARE_READ | SHARE_WRITE,
    { follow: true });
  if (status !== 0) throw childError(status, basename(absolutePath) || absolutePath);
  const fd = adopt(handle);
  try { return { fd, path: windowsFinalPath(fd) }; } catch (error) { closeSync(fd); throw error; }
}

/** Canonical drive-letter path of an open entry. */
export function windowsFinalPath(fd) {
  return handlePath(api().fromFd(fd));
}

function setInformation(fd, buffer, infoClass, fallback) {
  const n = api();
  let status = n.setInfo(n.fromFd(fd), Buffer.alloc(16), buffer, buffer.length, infoClass);
  // INVALID_PARAMETER / INVALID_INFO_CLASS / NOT_SUPPORTED: no POSIX semantics on this volume.
  if (fallback && [0xc000000d, 0xc0000003, 0xc00000bb].includes(status >>> 0)) status = fallback();
  return status;
}

/**
 * Rename an open entry (opened with DELETE access) into a held directory. By
 * default the target must not exist; a collision fails with EEXIST.
 */
export function renameWindowsEntry(fd, dirFd, name, { replace = false } = {}) {
  validateWindowsName(name);
  const n = api(), size = n.pointerSize;
  const nameBytes = Buffer.from(name, 'utf16le');
  const info = flags => {
    // FILE_RENAME_INFORMATION(_EX): Flags/ReplaceIfExists, RootDirectory, FileNameLength, FileName.
    const buffer = Buffer.alloc(2 * size + 4 + nameBytes.length + 2);
    buffer.writeUInt32LE(flags, 0);
    const root = BigInt(n.ffi.address(n.fromFd(dirFd)));
    if (size === 8) buffer.writeBigUInt64LE(root, size); else buffer.writeUInt32LE(Number(root), size);
    buffer.writeUInt32LE(nameBytes.length, 2 * size);
    nameBytes.copy(buffer, 2 * size + 4);
    return buffer;
  };
  // FILE_RENAME_POSIX_SEMANTICS (2) lets the rename proceed while other handles stay open.
  const status = setInformation(fd, info((replace ? 1 : 0) | 2), 65, () => {
    const classic = info(replace ? 1 : 0); // FileRenameInformation: BOOLEAN ReplaceIfExists
    return n.setInfo(n.fromFd(fd), Buffer.alloc(16), classic, classic.length, 10);
  });
  if (status !== 0) throw childError(status, name);
}

/** Delete an open entry (opened with DELETE access); the name goes away when the handle closes. */
export function deleteWindowsEntry(fd) {
  const n = api();
  const posix = Buffer.alloc(4);
  posix.writeUInt32LE(0x1 | 0x2, 0); // FILE_DISPOSITION_DELETE | FILE_DISPOSITION_POSIX_SEMANTICS
  const status = setInformation(fd, posix, 64, () => {
    const classic = Buffer.alloc(4);
    classic.writeUInt8(1, 0);
    return n.setInfo(n.fromFd(fd), Buffer.alloc(16), classic, classic.length, 13);
  });
  if (status !== 0) throw childError(status, 'entry');
}

function queryBasicInformation(handle) {
  const buffer = Buffer.alloc(40); // FILE_BASIC_INFORMATION
  const status = api().queryInfo(handle, Buffer.alloc(16), buffer, buffer.length, 4);
  if (status !== 0) throw childError(status, 'entry');
  return buffer;
}

function securityOf(handle, information) {
  const n = api(), needed = [0];
  n.getSecurity(handle, information, null, 0, needed);
  const buffer = Buffer.alloc(needed[0] || 64);
  if (!n.getSecurity(handle, information, buffer, buffer.length, needed)) {
    throw coded('FILE_METADATA_UNAVAILABLE', 'Cannot read file security during atomic save.');
  }
  return buffer.subarray(0, needed[0] || buffer.length);
}

function namedStreams(handle) {
  for (let size = 1024; size <= 1024 * 1024; size *= 2) {
    const buffer = Buffer.alloc(size);
    const status = api().queryInfo(handle, Buffer.alloc(16), buffer, size, 22) >>> 0; // FileStreamInformation
    if (status === 0x80000005 || status === 0xc0000023) continue;
    if (status === 0xc0000011 || status === 0xc000000d) return []; // no streams / not supported
    if (status !== 0) throw childError(status, 'entry');
    const streams = [];
    for (let offset = 0; ;) {
      const next = buffer.readUInt32LE(offset), length = buffer.readUInt32LE(offset + 4);
      const name = buffer.toString('utf16le', offset + 24, offset + 24 + length);
      if (name && name !== '::$DATA') streams.push({ name, size: buffer.readBigUInt64LE(offset + 8) });
      if (!next) break;
      offset += next;
    }
    return streams.sort((a, b) => a.name.localeCompare(b.name));
  }
  throw coded('FILE_METADATA_UNAVAILABLE', 'Too many alternate data streams to preserve.');
}

function openStream(fd, name, access, disposition) {
  const { status, handle } = ntOpen(fd, name, access, NON_DIRECTORY, disposition, SHARE_READ | SHARE_WRITE | SHARE_DELETE,
    { related: true });
  if (status !== 0) throw childError(status, name);
  return adopt(handle);
}

/**
 * Give a staged replacement the replaced file's DACL (including its
 * auto-inheritance state), owner, alternate data streams, descriptive
 * attributes and creation time. Fails with FILE_METADATA_UNAVAILABLE when the
 * result does not round-trip, so the caller keeps the original file.
 * @param {number} sourceFd original; needs READ_CONTROL
 * @param {number} targetFd staged file; needs READ_CONTROL, WRITE_DAC and WRITE_ATTRIBUTES
 * @param {() => number} openTargetForOwner opens the staged file with WRITE_OWNER when owners differ
 */
export function copyWindowsFileMetadata(sourceFd, targetFd, openTargetForOwner) {
  const n = api(), source = n.fromFd(sourceFd), target = n.fromFd(targetFd);
  const unavailable = message => coded('FILE_METADATA_UNAVAILABLE', message);
  const streams = namedStreams(source);
  if (streams.reduce((total, stream) => total + stream.size, 0n) > BigInt(MAX_COPIED_STREAM_BYTES)) {
    throw unavailable('Alternate data streams are too large to preserve during atomic save.');
  }
  for (const { name } of streams) {
    const input = openStream(sourceFd, name, READ, FILE_OPEN);
    let output;
    try {
      output = openStream(targetFd, name, WRITE, FILE_CREATE);
      const chunk = Buffer.alloc(64 * 1024);
      for (let position = 0; ;) {
        const count = readSync(input, chunk, 0, chunk.length, position);
        if (!count) break;
        for (let offset = 0; offset < count;) offset += writeSync(output, chunk, offset, count - offset, position + offset);
        position += count;
      }
    } finally {
      if (output !== undefined) closeSync(output);
      closeSync(input);
    }
  }
  const dacl = securityOf(source, DACL_SECURITY_INFORMATION);
  const request = Buffer.from(dacl);
  const control = request.readUInt16LE(2);
  // Without the request bit the kernel drops SE_DACL_AUTO_INHERITED from the copy.
  if (control & SE_DACL_AUTO_INHERITED) request.writeUInt16LE(control | SE_DACL_AUTO_INHERIT_REQ, 2);
  if (!n.setSecurity(target, DACL_SECURITY_INFORMATION, request)) throw unavailable('Cannot preserve file permissions during atomic save.');
  const owner = securityOf(source, OWNER_SECURITY_INFORMATION);
  if (!securityOf(target, OWNER_SECURITY_INFORMATION).equals(owner)) {
    let ownerFd;
    try {
      ownerFd = openTargetForOwner();
      if (!n.setSecurity(n.fromFd(ownerFd), OWNER_SECURITY_INFORMATION, owner)) throw new Error('SetKernelObjectSecurity failed');
    } catch (cause) {
      throw Object.assign(unavailable('Cannot preserve file ownership during atomic save.'), { cause });
    } finally { if (ownerFd !== undefined) closeSync(ownerFd); }
  }
  const basic = queryBasicInformation(source);
  const attributes = basic.readUInt32LE(32);
  const update = Buffer.alloc(40); // zero times mean "unchanged", except the copied creation time
  basic.copy(update, 0, 0, 8);
  update.writeUInt32LE((attributes & COPIED_ATTRIBUTES) || 0x80, 32);
  const status = n.setInfo(target, Buffer.alloc(16), update, update.length, 4);
  if (status !== 0) throw unavailable('Cannot preserve file attributes during atomic save.');
  const after = queryBasicInformation(target);
  const copiedStreams = namedStreams(target);
  if ((after.readUInt32LE(32) & COPIED_ATTRIBUTES) !== (attributes & COPIED_ATTRIBUTES)
    || ((attributes & FILE_ATTRIBUTE_ENCRYPTED) && !(after.readUInt32LE(32) & FILE_ATTRIBUTE_ENCRYPTED))
    || !after.subarray(0, 8).equals(basic.subarray(0, 8))
    || !securityOf(target, DACL_SECURITY_INFORMATION).equals(dacl)
    || !securityOf(target, OWNER_SECURITY_INFORMATION).equals(owner)
    || copiedStreams.length !== streams.length
    || copiedStreams.some((stream, index) => stream.name !== streams[index].name || stream.size !== streams[index].size)) {
    throw unavailable('File metadata did not round-trip during atomic save.');
  }
}
