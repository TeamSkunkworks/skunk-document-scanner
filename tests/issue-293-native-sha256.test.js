import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { importFileFingerprint } from '../src/scanner.js';

function createTrackedFile(name, bytes, { size = bytes.length, chunkSize = 64 * 1024 } = {}) {
  return {
    name,
    size,
    lastModified: 1000,
    type: 'image/jpeg',
    fullReads: 0,
    streamCalls: 0,
    async arrayBuffer() {
      this.fullReads += 1;
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    stream() {
      this.streamCalls += 1;
      let offset = 0;
      return new ReadableStream({
        start(controller) {
          while (offset < bytes.length) {
            const end = Math.min(offset + chunkSize, bytes.length);
            controller.enqueue(bytes.subarray(offset, end));
            offset = end;
          }
          controller.close();
        },
      });
    },
  };
}

function expectedFingerprint(name, bytes) {
  return `sha256:${name}:${createHash('sha256').update(bytes).digest('hex')}`;
}

function makePatternBytes(length) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = (i * 37 + 13) & 0xff;
  return bytes;
}

test('native SHA-256 is preferred for files up to 32MB and matches streaming JS fallback', async () => {
  const bytes = makePatternBytes(128 * 1024);
  const expected = expectedFingerprint('photo.jpg', bytes);
  const nativeFile = createTrackedFile('photo.jpg', bytes);
  const nativeResult = await importFileFingerprint(nativeFile);
  assert.equal(nativeResult, expected);
  assert.equal(nativeFile.fullReads, 1);
  assert.equal(nativeFile.streamCalls, 0);

  const originalCrypto = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  try {
    const fallbackFile = createTrackedFile('photo.jpg', bytes);
    const fallbackResult = await importFileFingerprint(fallbackFile);
    assert.equal(fallbackResult, expected);
    assert.equal(fallbackResult, nativeResult);
    assert.equal(fallbackFile.fullReads, 0);
    assert.equal(fallbackFile.streamCalls, 1);
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: originalCrypto, configurable: true });
  }
});

test('files larger than 32MB bypass native SHA-256 and stream without a full read', async () => {
  const bytes = makePatternBytes(256 * 1024);
  const expected = expectedFingerprint('huge.png', bytes);
  const oversized = createTrackedFile('huge.png', bytes, { size: 32 * 1024 * 1024 + 1 });
  const result = await importFileFingerprint(oversized);
  assert.equal(result, expected);
  assert.equal(oversized.fullReads, 0);
  assert.equal(oversized.streamCalls, 1);
});

test('exact 32MB boundary still qualifies for native SHA-256 path', async () => {
  const bytes = makePatternBytes(1024);
  const originalCrypto = globalThis.crypto;
  let digestCalls = 0;
  Object.defineProperty(globalThis, 'crypto', {
    value: {
      subtle: {
        async digest(algorithm, buffer) {
          digestCalls += 1;
          assert.equal(algorithm, 'SHA-256');
          return originalCrypto.subtle.digest(algorithm, buffer);
        },
      },
    },
    configurable: true,
  });
  try {
    const boundary = createTrackedFile('boundary.jpg', bytes, { size: 32 * 1024 * 1024 });
    assert.equal(await importFileFingerprint(boundary), expectedFingerprint('boundary.jpg', bytes));
    assert.equal(digestCalls, 1);
    assert.equal(boundary.fullReads, 1);
    assert.equal(boundary.streamCalls, 0);
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: originalCrypto, configurable: true });
  }
});

test('streaming fallback yields by time budget instead of every 64KB chunk', async () => {
  const bytes = makePatternBytes(1024 * 1024);
  const expected = expectedFingerprint('stream.jpg', bytes);
  const originalCrypto = globalThis.crypto;
  const originalSetTimeout = globalThis.setTimeout;
  const originalPerformance = globalThis.performance;
  let yields = 0;
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  globalThis.setTimeout = (fn, ms, ...args) => {
    yields += 1;
    return originalSetTimeout(fn, ms, ...args);
  };
  Object.defineProperty(globalThis, 'performance', {
    value: {
      now() {
        return 0;
      },
    },
    configurable: true,
  });
  try {
    const file = createTrackedFile('stream.jpg', bytes, { chunkSize: 64 * 1024 });
    assert.equal(await importFileFingerprint(file), expected);
    assert.equal(yields, 0);
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: originalCrypto, configurable: true });
    globalThis.setTimeout = originalSetTimeout;
    Object.defineProperty(globalThis, 'performance', { value: originalPerformance, configurable: true });
  }

  let elapsedYields = 0;
  let slowClock = 0;
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  globalThis.setTimeout = (fn, ms, ...args) => {
    elapsedYields += 1;
    return originalSetTimeout(fn, ms, ...args);
  };
  Object.defineProperty(globalThis, 'performance', {
    value: {
      now() {
        slowClock += 20;
        return slowClock;
      },
    },
    configurable: true,
  });
  try {
    const file = createTrackedFile('stream.jpg', bytes, { chunkSize: 64 * 1024 });
    assert.equal(await importFileFingerprint(file), expected);
    assert.ok(elapsedYields >= 1);
    assert.ok(elapsedYields < bytes.length / (64 * 1024));
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: originalCrypto, configurable: true });
    globalThis.setTimeout = originalSetTimeout;
    Object.defineProperty(globalThis, 'performance', { value: originalPerformance, configurable: true });
  }
});

test('crypto.subtle.digest rejection reuses the buffer even when streaming is unavailable', async () => {
  const bytes = makePatternBytes(4096);
  const expected = expectedFingerprint('retry.jpg', bytes);
  const originalCrypto = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', {
    value: {
      subtle: {
        async digest() {
          throw new Error('subtle unavailable');
        },
      },
    },
    configurable: true,
  });
  try {
    const streamed = createTrackedFile('retry.jpg', bytes);
    streamed.stream = () => {
      throw new Error('stream unavailable');
    };
    assert.equal(await importFileFingerprint(streamed), expected);
    assert.equal(streamed.fullReads, 1);
    assert.equal(streamed.streamCalls, 0);

    const buffered = {
      name: 'retry.jpg',
      size: bytes.length,
      lastModified: 1000,
      async arrayBuffer() {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
    };
    assert.equal(await importFileFingerprint(buffered), expected);
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: originalCrypto, configurable: true });
  }
});

test('file.arrayBuffer rejection falls back to streaming without failing the import', async () => {
  const bytes = makePatternBytes(4096);
  const expected = expectedFingerprint('read-fallback.jpg', bytes);
  const streamed = {
    ...createTrackedFile('read-fallback.jpg', bytes),
    async arrayBuffer() {
      this.fullReads += 1;
      throw new Error('arrayBuffer unavailable');
    },
  };
  assert.equal(await importFileFingerprint(streamed), expected);
  assert.equal(streamed.fullReads, 1);
  assert.equal(streamed.streamCalls, 1);

  let noStreamReads = 0;
  const noStream = {
    name: 'read-fail.jpg',
    size: bytes.length,
    lastModified: 1000,
    async arrayBuffer() {
      noStreamReads += 1;
      throw new Error('arrayBuffer unavailable');
    },
  };
  await assert.rejects(() => importFileFingerprint(noStream), /arrayBuffer unavailable/);
  assert.equal(noStreamReads, 1);
});

test('10MB file fingerprint uses native SHA-256 without streaming fallback', async () => {
  const bytes = new Uint8Array(10 * 1024 * 1024);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[bytes.length - 1] = 0xd9;
  const file = createTrackedFile('large-10mb.jpg', bytes);
  const expected = expectedFingerprint('large-10mb.jpg', bytes);
  const actual = await importFileFingerprint(file);
  assert.equal(actual, expected);
  assert.equal(file.fullReads, 1);
  assert.equal(file.streamCalls, 0);
});
