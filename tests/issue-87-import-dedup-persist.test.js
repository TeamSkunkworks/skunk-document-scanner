import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { importFileFingerprint, importFileKey, partitionImport } from '../src/scanner.js';
import { buildModeChangePages } from '../src/mode-change.js';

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
      const { port } = server.address();
      resolvePromise({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([len, typeBytes, data, crc]);
}

function pngBuffer(color) {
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
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

test('importFileFingerprint hashes file contents and falls back when crypto.subtle is unavailable', async () => {
  const bytesA = new Uint8Array([1, 2, 3, 4, 5, 6]);
  const bytesB = new Uint8Array([1, 2, 3, 4, 5, 7]);
  const fileA1 = { name: 'same.png', size: 6, lastModified: 1000, arrayBuffer: async () => bytesA.buffer.slice(0) };
  const fileA1Mtime = { name: 'same.png', size: 6, lastModified: 2000, arrayBuffer: async () => bytesA.buffer.slice(0) };
  const fileA2 = { name: 'renamed.png', size: 6, lastModified: 2000, arrayBuffer: async () => bytesA.buffer.slice(0) };
  const fileB = { name: 'same.png', size: 6, lastModified: 1000, arrayBuffer: async () => bytesB.buffer.slice(0) };

  const expectedA1 = `sha256:${fileA1.name}:${createHash('sha256').update(bytesA).digest('hex')}`;
  const expectedA2 = `sha256:${fileA2.name}:${createHash('sha256').update(bytesA).digest('hex')}`;
  const expectedB = `sha256:${fileB.name}:${createHash('sha256').update(bytesB).digest('hex')}`;

  assert.equal(await importFileFingerprint(fileA1), expectedA1);
  assert.equal(await importFileFingerprint(fileA1Mtime), expectedA1);
  assert.equal(await importFileFingerprint(fileA2), expectedA2);
  assert.equal(await importFileFingerprint(fileB), expectedB);
  assert.notEqual(expectedA1, expectedA2);
  assert.notEqual(expectedA1, expectedB);

  const originalCrypto = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  try {
    assert.equal(await importFileFingerprint(fileA1), expectedA1);
    assert.equal(await importFileFingerprint(fileB), expectedB);
    for (const length of [0, 50, 55, 56, 63, 64, 65, 70000]) {
      const payload = new Uint8Array(length);
      for (let i = 0; i < length; i += 1) payload[i] = (i * 31 + 7) & 0xff;
      const file = { name: `len-${length}.bin`, size: length, lastModified: 1000, arrayBuffer: async () => payload.buffer.slice(0) };
      const expected = `sha256:${file.name}:${createHash('sha256').update(payload).digest('hex')}`;
      assert.equal(await importFileFingerprint(file), expected);
    }
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: originalCrypto, configurable: true });
  }
});

test('partitionImport skips persisted fingerprints from existing pages and handles legacy docs without importedFileKey', async () => {
  const bytesA = new Uint8Array([1, 2, 3]);
  const bytesB = new Uint8Array([4, 5, 6]);
  const fileA = { name: 'a.png', size: 3, lastModified: 1000, arrayBuffer: async () => bytesA.buffer.slice(0) };
  const fileB = { name: 'b.png', size: 3, lastModified: 2000, arrayBuffer: async () => bytesB.buffer.slice(0) };
  const keyMap = new Map([
    [fileA, await importFileFingerprint(fileA)],
    [fileB, await importFileFingerprint(fileB)],
  ]);
  const legacyDoc = { pages: [{ id: 'p1' }, { id: 'p2', importedFileKey: keyMap.get(fileA) }] };
  const initialSavedKeys = legacyDoc.pages.map((page) => page.importedFileKey).filter(Boolean);
  const savedKeys = new Set(initialSavedKeys);
  const { pending, skipped } = partitionImport([fileA, fileB], savedKeys, (file) => keyMap.get(file));
  assert.deepEqual(skipped, [fileA]);
  assert.deepEqual(pending, [fileB]);
});

test('buildModeChangePages preserves importedFileKey across document and book mode changes', () => {
  const fileKey = importFileKey({ name: 'spread.png', size: 512, lastModified: 3000 });
  const makeId = (() => {
    let seq = 0;
    return () => `new-${++seq}`;
  })();

  const toBook = buildModeChangePages({
    pages: [{ id: 'p1', sourceId: 's1', side: 0, ocr: null, importedFileKey: fileKey }],
    sourceId: 's1',
    mode: 'book',
    renders: [
      { width: 100, height: 200, image: null },
      { width: 100, height: 200, image: null },
    ],
    makeId,
    savedAt: 1000,
  });
  assert.equal(toBook.length, 2);
  assert.equal(toBook[0].importedFileKey, fileKey);
  assert.equal(toBook[1].importedFileKey, fileKey);

  const toDocument = buildModeChangePages({
    pages: toBook,
    sourceId: 's1',
    mode: 'document',
    renders: [{ width: 200, height: 200, image: null }],
    makeId,
    savedAt: 2000,
  });
  assert.equal(toDocument.length, 1);
  assert.equal(toDocument[0].importedFileKey, fileKey);

  const withoutKey = buildModeChangePages({
    pages: [{ id: 'cam1', sourceId: 's2', side: 0, ocr: null }],
    sourceId: 's2',
    mode: 'book',
    renders: [
      { width: 100, height: 200, image: null },
      { width: 100, height: 200, image: null },
    ],
    makeId,
    savedAt: 3000,
  });
  assert.equal('importedFileKey' in withoutKey[0], false);
  assert.equal('importedFileKey' in withoutKey[1], false);
});

test('reopening import dialog for the same document skips already-imported files', async () => {
  const { server, url } = await startDistServer();
  const dir = await mkdtemp(join(tmpdir(), 'skunk-issue-87-'));
  const firstPath = join(dir, 'page-1.png');
  const secondPath = join(dir, 'page-2.png');
  await writeFile(firstPath, await pngBuffer('#224466'));
  await writeFile(secondPath, await pngBuffer('#884422'));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'networkidle' });

    await page.getByRole('button', { name: '사진 가져오기' }).first().click();
    await page.locator('dialog.scanner-dialog input[type="file"]').setInputFiles([firstPath]);
    await page.getByText('파일 1개 중 1개를 저장했어요.').waitFor();
    await page.locator('dialog.scanner-dialog [data-done]').click();
    await page.locator('.page-thumb').first().waitFor();

    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('.page-thumb').first().waitFor();

    await page.getByRole('button', { name: '사진 추가' }).click();
    await page.locator('dialog.scanner-dialog input[type="file"]').setInputFiles([firstPath]);
    await page.getByText('이미 저장한 파일 1개(page-1.png)는 다시 추가하지 않았어요.').waitFor();
    assert.equal(await page.locator('.page-thumb').count(), 1);

    await page.locator('dialog.scanner-dialog input[type="file"]').setInputFiles([firstPath, secondPath]);
    await page.getByText('파일 1개 중 1개를 저장했어요. 이미 저장한 파일 1개(page-1.png)는 다시 추가하지 않았어요.').waitFor();
    await page.locator('dialog.scanner-dialog [data-done]').click();
    await page.locator('.page-thumb').nth(1).waitFor();
    assert.equal(await page.locator('.page-thumb').count(), 2);
  } finally {
    await browser.close();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('different-folder files with identical name, size, and mtime but different content are not skipped', async () => {
  const { server, url } = await startDistServer();
  const dir = await mkdtemp(join(tmpdir(), 'skunk-issue-87-collision-'));
  const dirA = join(dir, 'a');
  const dirB = join(dir, 'b');
  await mkdir(dirA);
  await mkdir(dirB);
  const pathA = join(dirA, 'same.png');
  const pathB = join(dirB, 'same.png');
  const bufA = await pngBuffer('#112233');
  const bufB = await pngBuffer('#445566');
  const paddedLen = Math.max(bufA.length, bufB.length);
  const pad = (buf) => Buffer.concat([buf, Buffer.alloc(paddedLen - buf.length)]);
  await writeFile(pathA, pad(bufA));
  await writeFile(pathB, pad(bufB));
  const mtime = new Date(1700000000000);
  await utimes(pathA, mtime, mtime);
  await utimes(pathB, mtime, mtime);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'networkidle' });

    await page.getByRole('button', { name: '사진 가져오기' }).first().click();
    await page.locator('dialog.scanner-dialog input[type="file"]').setInputFiles([pathA]);
    await page.getByText('파일 1개 중 1개를 저장했어요.').waitFor();
    await page.locator('dialog.scanner-dialog [data-done]').click();

    await page.getByRole('button', { name: '사진 추가' }).click();
    await page.locator('dialog.scanner-dialog input[type="file"]').setInputFiles([pathB]);
    await page.getByText('파일 1개 중 1개를 저장했어요.').waitFor();
    await page.locator('dialog.scanner-dialog [data-done]').click();
    await page.locator('.page-thumb').nth(1).waitFor();
    assert.equal(await page.locator('.page-thumb').count(), 2);

    await page.getByRole('button', { name: '사진 추가' }).click();
    await page.locator('dialog.scanner-dialog input[type="file"]').setInputFiles([pathA]);
    await page.getByText('이미 저장한 파일 1개(same.png)는 다시 추가하지 않았어요.').waitFor();
    assert.equal(await page.locator('.page-thumb').count(), 2);

    const updatedMtime = new Date(1700000060000);
    await utimes(pathA, updatedMtime, updatedMtime);
    await page.locator('dialog.scanner-dialog input[type="file"]').setInputFiles([pathA]);
    await page.getByText('이미 저장한 파일 1개(same.png)는 다시 추가하지 않았어요.').waitFor();
    assert.equal(await page.locator('.page-thumb').count(), 2);
  } finally {
    await browser.close();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
