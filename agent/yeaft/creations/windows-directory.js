// Windows equivalent of opening one child at a time relative to a held directory.
// Node exposes neither RootDirectory nor FILE_OPEN_REPARSE_POINT. Use the host
// Node's libuv to transfer each validated native handle to a normal Node fd.
import { closeSync, fstatSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fail } from './constants.js';

const require = createRequire(import.meta.url);
const invalid = () => fail('INVALID_PATH', 'Expected a canonical local Windows path without reparse points');
const occupied = () => fail('CONFLICT', 'A planned workspace output is occupied or has changed');
const ATTR = 0x80, READ = 1, WRITE = 2, SYNCHRONIZE = 0x100000;
const FILE_OPEN = 1, FILE_CREATE = 2, FILE_OPEN_IF = 3;
const DIRECTORY = 1, NON_DIRECTORY = 0x40, NO_REPARSE = 0x200000, SYNCHRONOUS = 0x20;
const SHARE_READ = 1, SHARE_WRITE = 2;

let native;
function api() {
  if (native) return native;
  try {
    const ffi = require('koffi');
    const nt = ffi.load('ntdll.dll'), win = ffi.load('kernel32.dll'), uv = ffi.load(process.execPath);
    const Unicode = ffi.struct({ Length: 'uint16', MaximumLength: 'uint16', Buffer: 'str16' });
    const Attributes = ffi.struct({ Length: 'uint32', RootDirectory: 'void *', ObjectName: ffi.pointer(Unicode),
      Attributes: 'uint32', SecurityDescriptor: 'void *', SecurityQualityOfService: 'void *' });
    native = {
      attributesSize: ffi.sizeof(Attributes), pointerSize: ffi.sizeof('void *'),
      open: nt.func('__stdcall', 'NtCreateFile', 'int32', [ffi.out(ffi.pointer('void *')), 'uint32', ffi.pointer(Attributes),
        'void *', 'void *', 'uint32', 'uint32', 'uint32', 'uint32', 'void *', 'uint32']),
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
    return use(dir.fd, check, canonical, stat);
  } finally { for (const { fd } of dirs.reverse()) closeSync(fd); }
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
