export const ZIP_STREAM_CHUNK_BYTES = 1024 * 1024;

export async function createZipPassThroughWriter({
  checkAborted,
  chunkBytes = ZIP_STREAM_CHUNK_BYTES,
  loadFflate = () => import('fflate'),
} = {}) {
  if (!Number.isInteger(chunkBytes) || chunkBytes < 1) {
    throw new RangeError('chunkBytes는 1 이상의 정수여야 합니다.');
  }
  const ensureActive = checkAborted ?? (() => {});
  ensureActive();
  const { Zip, ZipPassThrough } = await loadFflate();
  ensureActive();
  const chunks = [];
  let zipError;
  const archive = new Zip((error, data) => {
    if (error) {
      zipError = error;
      return;
    }
    if (data) chunks.push(new Blob([data]));
  });

  const throwIfZipError = () => {
    if (zipError) throw zipError;
  };

  return {
    async addBlob(name, blob, { onChunk } = {}) {
      ensureActive();
      const entry = new ZipPassThrough(name);
      archive.add(entry);
      throwIfZipError();
      if (blob.size === 0) {
        entry.push(new Uint8Array(0), true);
        throwIfZipError();
        return;
      }
      for (let offset = 0; offset < blob.size; offset += chunkBytes) {
        ensureActive();
        const end = Math.min(blob.size, offset + chunkBytes);
        const bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
        ensureActive();
        entry.push(bytes, end >= blob.size);
        throwIfZipError();
        onChunk?.(bytes);
      }
    },
    addBytes(name, bytes) {
      ensureActive();
      const entry = new ZipPassThrough(name);
      archive.add(entry);
      throwIfZipError();
      if (bytes.length === 0) {
        entry.push(new Uint8Array(0), true);
        throwIfZipError();
        return;
      }
      for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
        ensureActive();
        const end = Math.min(bytes.length, offset + chunkBytes);
        entry.push(bytes.subarray(offset, end), end >= bytes.length);
        throwIfZipError();
      }
    },
    finish() {
      ensureActive();
      archive.end();
      throwIfZipError();
      ensureActive();
      return new Blob(chunks, { type: 'application/zip' });
    },
  };
}
