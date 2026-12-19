import assert from 'node:assert/strict';
import test from 'node:test';
import { importFileHeaderOversized } from '../src/scanner.js';
import { decodeImage, decodePlan, readImageHeader } from '../src/vision.js';

const MAX_SIDE = 4096;
const MAX_PIXELS = 8 * 1024 * 1024;

function webpVp8(width, height, {
  chunkSize = 10,
  frameTag0 = 0x00,
  signature = [0x9d, 0x01, 0x2a],
  widthScaleBits = 0,
  heightScaleBits = 0,
  length = 30,
} = {}) {
  const bytes = new Uint8Array(length);
  bytes.set([
    0x52, 0x49, 0x46, 0x46,
    0x16, 0x00, 0x00, 0x00,
    0x57, 0x45, 0x42, 0x50,
    0x56, 0x50, 0x38, 0x20,
  ]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, chunkSize, true);
  if (length > 20) bytes[20] = frameTag0;
  if (length >= 26) bytes.set(signature, 23);
  if (length >= 30) {
    view.setUint16(26, (width & 0x3fff) | ((widthScaleBits & 0x03) << 14), true);
    view.setUint16(28, (height & 0x3fff) | ((heightScaleBits & 0x03) << 14), true);
  }
  return bytes;
}

function webpVp8l(width, height, {
  chunkSize = 5,
  signature = 0x2f,
  alphaUsed = 0,
  version = 0,
  length = 25,
} = {}) {
  const bytes = new Uint8Array(length);
  bytes.set([
    0x52, 0x49, 0x46, 0x46,
    0x11, 0x00, 0x00, 0x00,
    0x57, 0x45, 0x42, 0x50,
    0x56, 0x50, 0x38, 0x4c,
  ]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, chunkSize, true);
  if (length > 20) bytes[20] = signature;
  if (length >= 25) {
    const bits = ((width - 1) & 0x3fff) |
      (((height - 1) & 0x3fff) << 14) |
      ((alphaUsed & 0x01) << 28) |
      ((version & 0x07) << 29);
    view.setUint32(21, bits >>> 0, true);
  }
  return bytes;
}

function webpVp8x(width, height) {
  const bytes = new Uint8Array(30);
  bytes.set([
    0x52, 0x49, 0x46, 0x46, 0x16, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    0x56, 0x50, 0x38, 0x58, 0x0a, 0x00, 0x00, 0x00,
  ]);
  const canvasWidth = width - 1;
  const canvasHeight = height - 1;
  bytes[24] = canvasWidth;
  bytes[25] = canvasWidth >> 8;
  bytes[26] = canvasWidth >> 16;
  bytes[27] = canvasHeight;
  bytes[28] = canvasHeight >> 8;
  bytes[29] = canvasHeight >> 16;
  return bytes;
}

function fileFromBytes(name, bytes) {
  return new File([bytes], name, { type: 'image/webp' });
}

function assertResizeWithinBudget(plan) {
  assert.equal(plan.mode, 'resize');
  assert.ok(Math.max(plan.width, plan.height) <= MAX_SIDE);
  assert.ok(plan.width * plan.height <= MAX_PIXELS);
}

test('valid WebP VP8 keyframe headers are parsed with scale bits masked off', () => {
  const info = readImageHeader(webpVp8(640, 480, { widthScaleBits: 2, heightScaleBits: 3 }));
  assert.deepEqual(info, { width: 640, height: 480, orientation: 1 });
  assert.deepEqual(decodePlan(info), { mode: 'full' });
});

test('valid WebP VP8L headers are parsed from minimal 25-byte and 30-byte buffers', () => {
  assert.deepEqual(readImageHeader(webpVp8l(320, 240, { length: 25 })), {
    width: 320,
    height: 240,
    orientation: 1,
  });
  assert.deepEqual(readImageHeader(webpVp8l(1024, 768, { alphaUsed: 1, length: 30 })), {
    width: 1024,
    height: 768,
    orientation: 1,
  });
});

test('medium-large WebP VP8 and VP8L images plan a bounded resize', () => {
  for (const bytes of [webpVp8(8000, 6000), webpVp8l(8000, 6000)]) {
    const info = readImageHeader(bytes);
    assert.deepEqual(info, { width: 8000, height: 6000, orientation: 1 });
    assertResizeWithinBudget(decodePlan(info));
  }
});

test('decodeImage requests a bounded resize for medium-large WebP VP8 and VP8L headers', async () => {
  const original = globalThis.createImageBitmap;
  const calls = [];
  globalThis.createImageBitmap = async (_blob, options) => {
    calls.push(options);
    return {
      width: options.resizeWidth,
      height: options.resizeHeight,
      close() {},
    };
  };
  try {
    for (const [name, bytes] of [
      ['medium.webp', webpVp8(8000, 6000)],
      ['medium-lossless.webp', webpVp8l(8000, 6000)],
    ]) {
      calls.length = 0;
      const expected = decodePlan(readImageHeader(bytes));
      assertResizeWithinBudget(expected);
      const bitmap = await decodeImage(fileFromBytes(name, bytes));
      assert.equal(calls.length, 1);
      assert.equal(calls[0].imageOrientation, 'from-image');
      assert.equal(calls[0].resizeWidth, expected.width);
      assert.equal(calls[0].resizeHeight, expected.height);
      assert.equal(calls[0].resizeQuality, 'high');
      assert.equal(bitmap.width, expected.width);
      assert.equal(bitmap.height, expected.height);
    }
  } finally {
    if (original === undefined) delete globalThis.createImageBitmap;
    else globalThis.createImageBitmap = original;
  }
});

test('oversized WebP VP8 and VP8L images are refused by decodePlan and importFileHeaderOversized', async () => {
  const cases = [
    ['lossy.webp', webpVp8(16000, 16000), 16000, 16000],
    ['lossless.webp', webpVp8l(16384, 16384), 16384, 16384],
  ];
  for (const [name, bytes, width, height] of cases) {
    const info = readImageHeader(bytes);
    assert.deepEqual(info, { width, height, orientation: 1 });
    assert.deepEqual(decodePlan(info), { mode: 'refuse' });
    assert.equal(await importFileHeaderOversized(fileFromBytes(name, bytes)), true);
  }

  assert.equal(await importFileHeaderOversized(fileFromBytes('small.webp', webpVp8(320, 240))), false);
  assert.equal(await importFileHeaderOversized(fileFromBytes('small-lossless.webp', webpVp8l(320, 240))), false);
  assert.equal(await importFileHeaderOversized(fileFromBytes('medium.webp', webpVp8(8000, 6000))), false);
  assert.equal(await importFileHeaderOversized(fileFromBytes('medium-lossless.webp', webpVp8l(8000, 6000))), false);
});

test('corrupted or mismatched WebP VP8 headers return null', () => {
  const invalid = [
    webpVp8(16000, 16000, { length: 29 }),
    webpVp8(16000, 16000, { chunkSize: 9 }),
    webpVp8(16000, 16000, { frameTag0: 0x01 }),
    webpVp8(16000, 16000, { signature: [0x9d, 0x01, 0x2b] }),
    webpVp8(0, 480),
    webpVp8(640, 0),
  ];
  for (const bytes of invalid) {
    assert.equal(readImageHeader(bytes), null);
    assert.deepEqual(decodePlan(readImageHeader(bytes)), { mode: 'full' });
  }
});

test('corrupted or mismatched WebP VP8L headers return null', () => {
  const invalid = [
    webpVp8l(16384, 16384, { length: 24 }),
    webpVp8l(16384, 16384, { chunkSize: 4 }),
    webpVp8l(16384, 16384, { signature: 0x2e }),
    webpVp8l(16384, 16384, { version: 1 }),
  ];
  for (const bytes of invalid) {
    assert.equal(readImageHeader(bytes), null);
    assert.deepEqual(decodePlan(readImageHeader(bytes)), { mode: 'full' });
  }
});

test('WebP VP8X untrusted orientation policy remains intact', () => {
  const medium = readImageHeader(webpVp8x(8000, 6000));
  assert.deepEqual(medium, { width: 8000, height: 6000, orientation: 1, orientationTrusted: false });
  assert.deepEqual(decodePlan(medium), { mode: 'full' });

  const oversized = readImageHeader(webpVp8x(20000, 20000));
  assert.deepEqual(decodePlan(oversized), { mode: 'refuse' });
  assert.deepEqual(decodePlan(oversized, { allowOversizedResize: true }), { mode: 'refuse' });
});
