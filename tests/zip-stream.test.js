import assert from 'node:assert/strict';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { createBackupBlob, parseBackupBlob } from '../src/backup.js';
import { ZIP_STREAM_CHUNK_BYTES, createZipPassThroughWriter } from '../src/zip-stream.js';

function createTrackedBlob(bytes, onRead) {
  const raw = new Blob([bytes]);
  let reads = 0;
  return {
    blob: {
      size: raw.size,
      type: raw.type,
      slice(start, end, contentType) {
        const part = raw.slice(start, end, contentType);
        return {
          size: part.size,
          type: part.type,
          slice: (...args) => part.slice(...args),
          async arrayBuffer() {
            reads += 1;
            const buffer = await part.arrayBuffer();
            onRead?.(reads, start, end);
            return buffer;
          },
        };
      },
      async arrayBuffer() {
        reads += 1;
        const buffer = await raw.arrayBuffer();
        onRead?.(reads, 0, raw.size);
        return buffer;
      },
    },
    getReads() {
      return reads;
    },
  };
}

test('createZipPassThroughWriter exports 1 MiB default chunk size and streams multi-chunk blobs and bytes', async () => {
  assert.equal(ZIP_STREAM_CHUNK_BYTES, 1024 * 1024);

  const blobBytes = Uint8Array.from({ length: 11 }, (_, index) => index + 1);
  const rawBytes = Uint8Array.from({ length: 9 }, (_, index) => 100 + index);
  const tracked = createTrackedBlob(blobBytes);
  const seenChunks = [];

  const writer = await createZipPassThroughWriter({ chunkBytes: 4 });
  await writer.addBlob('pages/001.jpg', tracked.blob, {
    onChunk(chunk) {
      seenChunks.push(Array.from(chunk));
    },
  });
  writer.addBytes('manifest.json', rawBytes);
  const zipBlob = writer.finish();

  assert.equal(zipBlob.type, 'application/zip');
  assert.equal(tracked.getReads(), 3);
  assert.deepEqual(seenChunks, [
    [1, 2, 3, 4],
    [5, 6, 7, 8],
    [9, 10, 11],
  ]);

  const entries = unzipSync(new Uint8Array(await zipBlob.arrayBuffer()));
  assert.deepEqual(Object.keys(entries), ['pages/001.jpg', 'manifest.json']);
  assert.deepEqual(entries['pages/001.jpg'], blobBytes);
  assert.deepEqual(entries['manifest.json'], rawBytes);
});

test('createZipPassThroughWriter handles empty blobs and empty byte arrays', async () => {
  const emptyBlob = createTrackedBlob(new Uint8Array(0));
  let onChunkCalls = 0;

  const writer = await createZipPassThroughWriter({ chunkBytes: 4 });
  await writer.addBlob('empty-blob.bin', emptyBlob.blob, {
    onChunk() {
      onChunkCalls += 1;
    },
  });
  writer.addBytes('empty-bytes.bin', new Uint8Array(0));
  const zipBlob = writer.finish();

  assert.equal(emptyBlob.getReads(), 0);
  assert.equal(onChunkCalls, 0);

  const entries = unzipSync(new Uint8Array(await zipBlob.arrayBuffer()));
  assert.deepEqual(Object.keys(entries), ['empty-blob.bin', 'empty-bytes.bin']);
  assert.equal(entries['empty-blob.bin'].length, 0);
  assert.equal(entries['empty-bytes.bin'].length, 0);
});

test('createZipPassThroughWriter stops immediately when already aborted or aborted mid-chunk', async () => {
  const controller = new AbortController();
  const checkAborted = () => {
    if (controller.signal.aborted) {
      throw new DOMException('백업 파일 만들기를 중단했어요.', 'AbortError');
    }
  };

  controller.abort();
  await assert.rejects(
    createZipPassThroughWriter({ checkAborted }),
    (error) => error?.name === 'AbortError' && error.message === '백업 파일 만들기를 중단했어요.',
  );

  const midController = new AbortController();
  const checkMidAborted = () => {
    if (midController.signal.aborted) {
      throw new DOMException('파일 만들기를 중단했어요.', 'AbortError');
    }
  };
  const tracked = createTrackedBlob(new Uint8Array(12), (readCount) => {
    if (readCount === 1) midController.abort();
  });
  let onChunkCalls = 0;
  const writer = await createZipPassThroughWriter({
    checkAborted: checkMidAborted,
    chunkBytes: 4,
  });

  await assert.rejects(
    writer.addBlob('large.jpg', tracked.blob, {
      onChunk() {
        onChunkCalls += 1;
      },
    }),
    (error) => error?.name === 'AbortError' && error.message === '파일 만들기를 중단했어요.',
  );
  assert.equal(tracked.getReads(), 1);
  assert.equal(onChunkCalls, 0);
});

test('createZipPassThroughWriter propagates fflate Zip errors across addBlob, addBytes, and finish', async () => {
  function createFailingFflate(failOn) {
    return async () => {
      class FakeZipPassThrough {
        constructor(name) {
          this.name = name;
        }
        push(chunk, final) {
          this.onPush?.(chunk, final);
        }
      }
      class FakeZip {
        constructor(callback) {
          this.callback = callback;
        }
        add(entry) {
          entry.onPush = () => {
            if (failOn === entry.name) {
              this.callback(new Error(`zip failed on ${entry.name}`), null);
            }
          };
        }
        end() {
          if (failOn === 'end') {
            this.callback(new Error('zip failed on end'), null);
          }
        }
      }
      return { Zip: FakeZip, ZipPassThrough: FakeZipPassThrough };
    };
  }

  const blobWriter = await createZipPassThroughWriter({
    chunkBytes: 4,
    loadFflate: createFailingFflate('blob.jpg'),
  });
  let failedBlobChunks = 0;
  await assert.rejects(
    blobWriter.addBlob('blob.jpg', new Blob([new Uint8Array([1, 2, 3])]), {
      onChunk() {
        failedBlobChunks += 1;
      },
    }),
    /zip failed on blob\.jpg/,
  );
  assert.equal(failedBlobChunks, 0);

  const bytesWriter = await createZipPassThroughWriter({
    chunkBytes: 4,
    loadFflate: createFailingFflate('manifest.json'),
  });
  assert.throws(
    () => bytesWriter.addBytes('manifest.json', new Uint8Array([1, 2, 3])),
    /zip failed on manifest\.json/,
  );

  const finishWriter = await createZipPassThroughWriter({
    chunkBytes: 4,
    loadFflate: createFailingFflate('end'),
  });
  finishWriter.addBytes('ok.txt', new Uint8Array([1]));
  assert.throws(() => finishWriter.finish(), /zip failed on end/);
});

test('createZipPassThroughWriter rejects non-positive or non-integer chunkBytes', async () => {
  let loadCalls = 0;
  const loadFflate = async () => {
    loadCalls += 1;
    return import('fflate');
  };

  for (const invalid of [0, -1, -1024, 1.5, Number.NaN, Number.POSITIVE_INFINITY, null, '4']) {
    await assert.rejects(
      createZipPassThroughWriter({ chunkBytes: invalid, loadFflate }),
      (error) => error instanceof RangeError,
    );
  }
  assert.equal(loadCalls, 0);
});

test('createZipPassThroughWriter streams blobs over 1 MiB using the default chunk size', async () => {
  const payload = new Uint8Array(ZIP_STREAM_CHUNK_BYTES + 1);
  for (let index = 0; index < payload.length; index += 1) {
    payload[index] = (index * 29 + 7) & 0xff;
  }
  const tracked = createTrackedBlob(payload);
  const chunkLengths = [];

  const writer = await createZipPassThroughWriter();
  await writer.addBlob('large.bin', tracked.blob, {
    onChunk(chunk) {
      chunkLengths.push(chunk.length);
    },
  });
  const zipBlob = writer.finish();

  assert.equal(tracked.getReads(), 2);
  assert.deepEqual(chunkLengths, [ZIP_STREAM_CHUNK_BYTES, 1]);

  const entries = unzipSync(new Uint8Array(await zipBlob.arrayBuffer()));
  assert.deepEqual(entries['large.bin'], payload);
});

test('createBackupBlob and parseBackupBlob preserve multi-chunk CRC32 and size for 2 MiB blobs', async () => {
  const sourceBytes = new Uint8Array(2 * 1024 * 1024);
  for (let index = 0; index < sourceBytes.length; index += 1) {
    sourceBytes[index] = (index * 31 + 17) & 0xff;
  }
  const pageBytes = new Uint8Array([11, 22, 33, 44]);
  const trackedSource = createTrackedBlob(sourceBytes);
  const sourceBlob = {
    ...trackedSource.blob,
    type: 'image/png',
  };
  const pageBlob = new Blob([pageBytes], { type: 'image/jpeg' });

  const { blob } = await createBackupBlob([{
    doc: {
      id: 'doc-multi-chunk',
      title: '대용량 백업 문서',
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      revision: 1,
      pages: [{
        id: 'page-1',
        sourceId: 'source-1',
        side: 0,
        width: 800,
        height: 1200,
        image: pageBlob,
        ocr: null,
        preservedOcr: null,
      }],
    },
    sources: [{
      id: 'source-1',
      blob: sourceBlob,
      settings: {
        mode: 'document',
        corners: [
          { x: 0, y: 0 },
          { x: 1, y: 0 },
          { x: 1, y: 1 },
          { x: 0, y: 1 },
        ],
        split: null,
        straighten: true,
        filter: 'auto',
        turns: 0,
        erasures: [],
      },
    }],
  }], { exportedAt: 1700000002000 });

  assert.equal(trackedSource.getReads(), 2);

  const entries = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  const manifest = JSON.parse(new TextDecoder().decode(entries['manifest.json']));
  assert.equal(manifest.documents[0].sources[0].size, sourceBytes.length);
  assert.match(manifest.documents[0].sources[0].crc32, /^[0-9a-f]{8}$/);

  const parsed = await parseBackupBlob(blob);
  assert.equal(parsed.documents.length, 1);
  assert.deepEqual(
    new Uint8Array(await parsed.documents[0].sources[0].blob.arrayBuffer()),
    sourceBytes,
  );
  assert.deepEqual(
    new Uint8Array(await parsed.documents[0].doc.pages[0].image.arrayBuffer()),
    pageBytes,
  );
});
