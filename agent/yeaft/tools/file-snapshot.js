/** Read only the size observed on the descriptor; don't follow concurrent growth. */
export async function readSnapshotBytes(file, size, check) {
  const bytes = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < size;) {
    check();
    const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
    if (!bytesRead) return null;
    offset += bytesRead;
  }
  return bytes;
}

/** Compare bytes on the original descriptor without reopening the path or following growth. */
export async function matchesSnapshot(file, bytes, check) {
  const chunk = Buffer.alloc(Math.min(bytes.length, 64 * 1024));
  for (let offset = 0; offset < bytes.length;) {
    check?.();
    const length = Math.min(chunk.length, bytes.length - offset);
    const { bytesRead } = await file.read(chunk, 0, length, offset);
    if (!bytesRead || !chunk.subarray(0, bytesRead).equals(bytes.subarray(offset, offset + bytesRead))) return false;
    offset += bytesRead;
  }
  return (await file.stat()).size === bytes.length;
}
