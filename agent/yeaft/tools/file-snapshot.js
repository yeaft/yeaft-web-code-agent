/** Recheck a ctime-only drift on an already-open Windows file. Some filters
 * update metadata on reads. Never reopen the path or follow growth past EOF. */
export async function matchesSnapshot(file, bytes) {
  const chunk = Buffer.alloc(Math.min(bytes.length, 64 * 1024));
  for (let offset = 0; offset < bytes.length;) {
    const length = Math.min(chunk.length, bytes.length - offset);
    const { bytesRead } = await file.read(chunk, 0, length, offset);
    if (!bytesRead || !chunk.subarray(0, bytesRead).equals(bytes.subarray(offset, offset + bytesRead))) return false;
    offset += bytesRead;
  }
  return (await file.stat()).size === bytes.length;
}
