import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { launchChromium } from './launch-chromium.js';
import { IMPORT_HEADER_TOO_LARGE_MESSAGE, importFileFingerprint, importFileHeaderOversized } from '../src/scanner.js';

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function pngCrc(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const bytes = new Uint8Array(12 + data.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i += 1) bytes[4 + i] = type.charCodeAt(i);
  bytes.set(data, 8);
  view.setUint32(8 + data.length, pngCrc(bytes.subarray(4, 8 + data.length)));
  return bytes;
}

function pngHeader(width, height) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8;
  data[9] = 2;
  return Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...pngChunk('IHDR', data),
    ...pngChunk('IDAT', Uint8Array.from([0])),
    ...pngChunk('IEND', new Uint8Array(0)),
  ]);
}

function jpegHeader(width, height) {
  return Uint8Array.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    height >> 8, height & 0xff,
    width >> 8, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]);
}

function webpHeader(width, height) {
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

function trackedFile(name, bytes, type = 'image/png') {
  return {
    name,
    size: bytes.length,
    lastModified: 1000,
    type,
    fullReads: 0,
    sliceCalls: [],
    streamCalls: 0,
    slice(start, end) {
      this.sliceCalls.push([start, end]);
      const part = bytes.subarray(start, end).slice();
      return { arrayBuffer: async () => part.buffer };
    },
    async arrayBuffer() {
      this.fullReads += 1;
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    stream() {
      this.streamCalls += 1;
      const sizes = [1, 7, 63, 64, 65, 1000, 8191];
      let offset = 0;
      let index = 0;
      return new ReadableStream({
        start(controller) {
          while (offset < bytes.length) {
            const size = sizes[index % sizes.length];
            index += 1;
            controller.enqueue(bytes.subarray(offset, offset + size));
            offset += size;
          }
          controller.close();
        },
      });
    },
  };
}

function expectedFingerprint(file, bytes) {
  return `sha256:${file.name}:${createHash('sha256').update(bytes).digest('hex')}`;
}

test('oversized PNG header is refused without a full read or stream fingerprint', async () => {
  const bytes = pngHeader(20000, 20000);
  const file = trackedFile('oversize.png', bytes);
  assert.equal(await importFileHeaderOversized(file), true);
  assert.deepEqual(file.sliceCalls, [[0, 256 * 1024]]);
  assert.equal(file.fullReads, 0);
  assert.equal(file.streamCalls, 0);
});

test('decode refuse limits are mirrored exactly', async () => {
  assert.equal(await importFileHeaderOversized(trackedFile('a.png', pngHeader(16384, 3072))), false);
  assert.equal(await importFileHeaderOversized(trackedFile('b.png', pngHeader(16384, 3073))), true);
  assert.equal(await importFileHeaderOversized(trackedFile('c.png', pngHeader(16385, 100))), true);
  assert.equal(await importFileHeaderOversized(trackedFile('d.png', pngHeader(16384, 100))), false);
  assert.equal(await importFileHeaderOversized(trackedFile('e.png', pngHeader(8000, 6000))), false);
  assert.equal(await importFileHeaderOversized(trackedFile('f.jpg', jpegHeader(20000, 20000), 'image/jpeg')), true);
  assert.equal(await importFileHeaderOversized(trackedFile('g.jpg', jpegHeader(100, 100), 'image/jpeg')), false);
  assert.equal(await importFileHeaderOversized(trackedFile('h.webp', webpHeader(20000, 20000), 'image/webp')), true);
  assert.equal(await importFileHeaderOversized(trackedFile('i.webp', webpHeader(320, 240), 'image/webp')), false);
});

test('unparseable and truncated headers fall through to the existing path', async () => {
  const junk = trackedFile('junk.png', Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9]));
  assert.equal(await importFileHeaderOversized(junk), false);
  assert.equal(junk.fullReads, 0);
  const truncated = trackedFile('truncated.jpg', jpegHeader(20000, 20000).subarray(0, 8), 'image/jpeg');
  assert.equal(await importFileHeaderOversized(truncated), false);
  const noSlice = { name: 'noslice.png', size: 3, lastModified: 1000, arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer };
  assert.equal(await importFileHeaderOversized(noSlice), false);
  const throwingSlice = {
    name: 'throw.png',
    size: 3,
    lastModified: 1000,
    slice() { throw new Error('읽기 실패'); },
    arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer,
  };
  assert.equal(await importFileHeaderOversized(throwingSlice), false);
  assert.equal(await importFileFingerprint(noSlice), expectedFingerprint(noSlice, Uint8Array.from([1, 2, 3])));
});

test('fingerprint uses native SHA-256 for normal files and streams without a full read past the limit', async () => {
  const bytes = new Uint8Array(70000);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 31 + 7) & 0xff;
  const normal = trackedFile('same.png', bytes, 'application/octet-stream');
  const oversized = {
    ...trackedFile('same.png', bytes, 'application/octet-stream'),
    size: 32 * 1024 * 1024 + 1,
  };
  const buffered = { name: 'same.png', size: bytes.length, lastModified: 2000, arrayBuffer: async () => bytes.buffer.slice(0) };
  const expected = expectedFingerprint(normal, bytes);
  assert.equal(await importFileFingerprint(normal), expected);
  assert.equal(normal.fullReads, 1);
  assert.equal(normal.streamCalls, 0);
  assert.equal(await importFileFingerprint(oversized), expected);
  assert.equal(oversized.fullReads, 0);
  assert.ok(oversized.streamCalls >= 1);
  assert.equal(await importFileFingerprint(buffered), expected);
});

test('fallback hasher matches native hashes at padding boundaries', async () => {
  const originalCrypto = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  try {
    for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 120, 127, 128, 70000]) {
      const payload = new Uint8Array(length);
      for (let i = 0; i < length; i += 1) payload[i] = (i * 31 + 7) & 0xff;
      const buffered = { name: `len-${length}.bin`, size: length, lastModified: 1000, arrayBuffer: async () => payload.buffer.slice(0) };
      assert.equal(await importFileFingerprint(buffered), expectedFingerprint(buffered, payload));
      const streamed = trackedFile(`len-${length}.bin`, payload, 'application/octet-stream');
      assert.equal(await importFileFingerprint(streamed), expectedFingerprint(streamed, payload));
      assert.equal(streamed.fullReads, 0);
    }
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: originalCrypto, configurable: true });
  }
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) {
      crc = (crc & 1) ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunkOf(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([len, typeBytes, data, crc]);
}

function validPngBuffer(color) {
  const hex = color.replace('#', '');
  const r = Number.parseInt(hex.slice(0, 2), 16);
  const g = Number.parseInt(hex.slice(2, 4), 16);
  const b = Number.parseInt(hex.slice(4, 6), 16);
  const width = 40;
  const height = 40;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowSize;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunkOf('IHDR', ihdr),
    chunkOf('IDAT', deflateSync(raw)),
    chunkOf('IEND', Buffer.alloc(0)),
  ]);
}

function oversizedPngBuffer(totalSize) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(20000, 0);
  ihdr.writeUInt32BE(20000, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const base = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunkOf('IHDR', ihdr),
    chunkOf('IDAT', deflateSync(Buffer.from([0]))),
    chunkOf('IEND', Buffer.alloc(0)),
  ]);
  return Buffer.concat([base, Buffer.alloc(totalSize - base.length)]);
}

const distDir = resolve('dist');
const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
};

function startDistServer() {
  return new Promise((resolvePromise) => {
    const server = createServer(async (req, res) => {
      const cleanPath = (req.url || '/').split('?')[0];
      const rel = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '');
      const target = join(distDir, rel);
      try {
        const body = await readFile(target);
        res.writeHead(200, { 'Content-Type': mimeTypes[extname(target)] || 'application/octet-stream' });
        res.end(body);
      } catch {
        res.writeHead(404);
        res.end('Not found');
      }
    });
    server.listen(0, '127.0.0.1', () => {
      resolvePromise({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test('import skips an oversized header without a full read and saves the next valid file', async () => {
  const { server, url } = await startDistServer();
  const dir = await mkdtemp(join(tmpdir(), 'skunk-issue-140-'));
  const oversizePath = join(dir, 'oversize.png');
  const validPath = join(dir, 'valid.png');
  const oversizeSize = 700000;
  await writeFile(oversizePath, oversizedPngBuffer(oversizeSize));
  await writeFile(validPath, validPngBuffer('#224466'));
  const browser = await launchChromium();
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => {
      window.__blobReads = [];
      const original = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = function () {
        window.__blobReads.push(this.size);
        return original.call(this);
      };
    });
    await page.goto(url, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: '사진·PDF 가져오기' }).first().click();
    await page.locator('dialog.scanner-dialog input[type="file"]').setInputFiles([oversizePath, validPath]);
    await page.getByText(/파일 2개 중 1개를 저장했어요/).waitFor();
    const failureText = await page.locator('.import-failure-list').textContent();
    assert.match(failureText, /oversize\.png/);
    assert.match(failureText, new RegExp(IMPORT_HEADER_TOO_LARGE_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    const blobReads = await page.evaluate(() => window.__blobReads);
    assert.equal(blobReads.includes(oversizeSize), false);
    await page.locator('dialog.scanner-dialog [data-done]').click();
    await page.locator('.page-thumb').first().waitFor();
    assert.equal(await page.locator('.page-thumb').count(), 1);
  } finally {
    await browser.close();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
