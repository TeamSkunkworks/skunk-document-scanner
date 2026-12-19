import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { decodeImage, decodePlan, readImageHeader } from '../src/vision.js';

const MAX_SIDE = 4096;
const MAX_PIXELS = 8 * 1024 * 1024;
const IMPORT_REFUSE_PATTERN = /이 사진은 너무 커서 안전하게 열 수 없어요\. 더 작은 JPG나 PNG로 저장한 뒤 다시 가져와 주세요\./;
const EDITOR_REFUSE_MESSAGE = '기존에 저장된 원본 사진이 너무 커서 이 기기에서 다시 편집할 수 없어요. 이미 보정되어 저장된 페이지의 문자 인식과 PDF·JPG·TXT 내보내기는 계속 사용할 수 있어요.';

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

function pngSignature() {
  return Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
}

function ihdrChunk(width, height) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8;
  data[9] = 2;
  return pngChunk('IHDR', data);
}

function tiffWithOrientation(orientation) {
  return Uint8Array.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00,
    0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00,
    orientation, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ]);
}

function joinBytes(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function png(width, height) {
  return joinBytes([
    pngSignature(),
    ihdrChunk(width, height),
    pngChunk('IDAT', Uint8Array.from([0])),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

function pngWithOrientation(width, height, orientation) {
  return joinBytes([
    pngSignature(),
    ihdrChunk(width, height),
    pngChunk('eXIf', tiffWithOrientation(orientation)),
    pngChunk('IDAT', Uint8Array.from([0])),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

function jpeg(width, height, orientation = 0) {
  const sof = Uint8Array.from([
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    height >> 8, height & 0xff,
    width >> 8, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
  ]);
  if (!orientation) return Uint8Array.from([0xff, 0xd8, ...sof, 0xff, 0xd9]);
  const exif = Uint8Array.from([
    0xff, 0xe1, 0x00, 0x22,
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00,
    0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00,
    orientation, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ]);
  return Uint8Array.from([0xff, 0xd8, ...exif, ...sof, 0xff, 0xd9]);
}

function webp(width, height) {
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

function fakeBitmap(width, height) {
  return {
    width,
    height,
    closed: false,
    close() { this.closed = true; },
  };
}

function fakeBlob(bytes) {
  return {
    type: 'image/png',
    sliceCalls: [],
    fullReads: 0,
    slice(start, end) {
      this.sliceCalls.push([start, end]);
      const part = bytes.subarray(start, end).slice();
      return { arrayBuffer: async () => part.buffer };
    },
    async arrayBuffer() {
      this.fullReads += 1;
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  };
}

async function withCreateImageBitmap(stub, run) {
  const previous = globalThis.createImageBitmap;
  if (stub === undefined) delete globalThis.createImageBitmap;
  else globalThis.createImageBitmap = stub;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete globalThis.createImageBitmap;
    else globalThis.createImageBitmap = previous;
  }
}

async function withImageFallback(run) {
  const previousImage = globalThis.Image;
  const previousCreateObjectURL = URL.createObjectURL;
  const previousRevokeObjectURL = URL.revokeObjectURL;
  const seen = { createCalls: 0 };
  globalThis.Image = class FakeImage {
    set src(value) {
      this.url = value;
      this.onload?.();
    }
    get src() { return this.url; }
  };
  URL.createObjectURL = () => {
    seen.createCalls += 1;
    return 'blob:fake';
  };
  URL.revokeObjectURL = () => {};
  try {
    return await run(seen);
  } finally {
    if (previousImage === undefined) delete globalThis.Image;
    else globalThis.Image = previousImage;
    URL.createObjectURL = previousCreateObjectURL;
    URL.revokeObjectURL = previousRevokeObjectURL;
  }
}

test('default decodeImage still refuses oversized images without calling createImageBitmap', async () => {
  const blob = fakeBlob(png(20000, 20000));
  let calls = 0;
  await withImageFallback(async (seen) => {
    await withCreateImageBitmap(async () => {
      calls += 1;
      return fakeBitmap(20000, 20000);
    }, async () => {
      await assert.rejects(() => decodeImage(blob), IMPORT_REFUSE_PATTERN);
    });
    assert.equal(seen.createCalls, 0);
  });
  assert.equal(calls, 0);
  assert.equal(blob.fullReads, 0);
});

test('decodePlan plans resize-only bounded to source limits only when allowOversizedResize is true and orientation is trusted', () => {
  const uprightInfo = readImageHeader(png(20000, 20000));
  assert.deepEqual(decodePlan(uprightInfo), { mode: 'refuse' });
  const uprightPlan = decodePlan(uprightInfo, { allowOversizedResize: true });
  assert.equal(uprightPlan.mode, 'resize-only');
  assert.equal(uprightPlan.width, 2896);
  assert.equal(uprightPlan.height, 2896);
  assert.ok(Math.max(uprightPlan.width, uprightPlan.height) <= MAX_SIDE);
  assert.ok(uprightPlan.width * uprightPlan.height <= MAX_PIXELS);

  const rotatedInfo = readImageHeader(jpeg(20000, 10000, 6));
  assert.deepEqual(decodePlan(rotatedInfo), { mode: 'refuse' });
  assert.deepEqual(decodePlan(rotatedInfo, { allowOversizedResize: true }), {
    mode: 'resize-only',
    width: 2048,
    height: 4096,
  });

  const untrustedPng = readImageHeader(pngWithOrientation(20000, 20000, 6));
  assert.deepEqual(decodePlan(untrustedPng, { allowOversizedResize: true }), { mode: 'refuse' });

  const untrustedWebp = readImageHeader(webp(20000, 20000));
  assert.deepEqual(decodePlan(untrustedWebp, { allowOversizedResize: true }), { mode: 'refuse' });
});

test('decodePlan resize outputs stay within the pixel budget after rounding', () => {
  for (const [width, height] of [[5037, 10000], [5000, 5000], [8000, 6000], [16384, 3072]]) {
    for (const allowOversizedResize of [false, true]) {
      const plan = decodePlan({ width, height, orientation: 1 }, { allowOversizedResize });
      if (plan.mode !== 'resize' && plan.mode !== 'resize-only') continue;
      assert.ok(plan.width >= 1);
      assert.ok(plan.height >= 1);
      assert.ok(Math.max(plan.width, plan.height) <= MAX_SIDE);
      assert.ok(plan.width * plan.height <= MAX_PIXELS);
    }
  }
});

test('decodeImage with allowOversizedResize succeeds only via bounded createImageBitmap resize', async () => {
  const blob = fakeBlob(jpeg(20000, 10000, 6));
  const bitmap = fakeBitmap(2048, 4096);
  const calls = [];
  const result = await withImageFallback(async (seen) => {
    const decoded = await withCreateImageBitmap(async (...args) => {
      calls.push(args);
      return bitmap;
    }, () => decodeImage(blob, { allowOversizedResize: true }));
    assert.equal(seen.createCalls, 0);
    return decoded;
  });
  assert.equal(result, bitmap);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1], {
    imageOrientation: 'from-image',
    resizeWidth: 2048,
    resizeHeight: 4096,
    resizeQuality: 'high',
  });
});

test('decodeImage with allowOversizedResize never falls back to full decode when resize fails or mismatches', async () => {
  for (const scenario of ['reject', 'mismatch', 'swapped']) {
    const blob = fakeBlob(jpeg(20000, 10000, 6));
    const returned = scenario === 'swapped' ? fakeBitmap(4096, 2048) : fakeBitmap(10000, 20000);
    const calls = [];
    await withImageFallback(async (seen) => {
      await withCreateImageBitmap(async (...args) => {
        calls.push(args);
        if (scenario === 'reject') throw new Error('resize failed');
        return returned;
      }, async () => {
        await assert.rejects(
          () => decodeImage(blob, { allowOversizedResize: true }),
          (error) => error?.message === EDITOR_REFUSE_MESSAGE,
        );
      });
      assert.equal(seen.createCalls, 0);
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1].resizeWidth, 2048);
    assert.equal(calls[0][1].resizeHeight, 4096);
    if (scenario !== 'reject') assert.equal(returned.closed, true);
  }
});

test('decodeImage with allowOversizedResize refuses untrusted orientation and missing createImageBitmap without full decode', async () => {
  const untrustedBlob = fakeBlob(pngWithOrientation(20000, 20000, 6));
  let calls = 0;
  await withImageFallback(async (seen) => {
    await withCreateImageBitmap(async () => {
      calls += 1;
      return fakeBitmap(20000, 20000);
    }, async () => {
      await assert.rejects(
        () => decodeImage(untrustedBlob, { allowOversizedResize: true }),
        (error) => error?.message === EDITOR_REFUSE_MESSAGE,
      );
    });
    assert.equal(seen.createCalls, 0);
  });
  assert.equal(calls, 0);

  const trustedBlob = fakeBlob(png(20000, 20000));
  await withImageFallback(async (seen) => {
    await withCreateImageBitmap(undefined, async () => {
      await assert.rejects(
        () => decodeImage(trustedBlob, { allowOversizedResize: true }),
        (error) => error?.message === EDITOR_REFUSE_MESSAGE,
      );
    });
    assert.equal(seen.createCalls, 0);
  });
});

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-86-'));
  const outDir = join(work, 'site');
  let server;
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server) {
      await new Promise((resolve) => {
        server.httpServer.close(resolve);
        server.httpServer.closeAllConnections();
      });
    }
    await rm(work, { recursive: true, force: true });
  });
  await build({ logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  return { browser, origin };
}

async function seedOversizedDocument(page, sourceBytes, title) {
  await page.evaluate(async ({ bytes, title }) => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 560;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#1f2d24';
    ctx.font = 'bold 28px sans-serif';
    ctx.fillText('STORED PAGE', 48, 120);
    const pageBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    const sourceBlob = new Blob([new Uint8Array(bytes)], { type: 'image/png' });

    await new Promise((resolve, reject) => {
      const req = indexedDB.open('skunk-scan', 3);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['documents', 'summaries', 'sources'], 'readwrite');
        tx.objectStore('documents').put({
          id: 'doc-legacy-oversized',
          title,
          createdAt: 1000,
          updatedAt: 1000,
          revision: 1,
          pages: [{
            id: 'page-1',
            sourceId: 'source-1',
            side: 0,
            width: canvas.width,
            height: canvas.height,
            image: pageBlob,
            ocr: null,
          }],
        });
        tx.objectStore('summaries').put({
          id: 'doc-legacy-oversized',
          title,
          updatedAt: 1000,
          pageCount: 1,
          cover: pageBlob,
          ocrTexts: [],
          ocrPages: [],
          revision: 1,
        });
        tx.objectStore('sources').put({
          id: 'source-1',
          blob: sourceBlob,
          settings: {
            mode: 'document',
            corners: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }],
            split: null,
            straighten: true,
            filter: 'auto',
            turns: 0,
            erasures: [],
          },
        });
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error ?? new Error('tx aborted'));
        };
      };
      req.onerror = () => reject(req.error);
    });
  }, { bytes: Array.from(sourceBytes), title });
}

test('editor refuses existing oversized original cleanly when safe downscale is unavailable and keeps OCR/export usable', { timeout: 30_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await seedOversizedDocument(page, Array.from(png(20000, 20000)), '기존 거대 원본 문서');
  await page.reload();

  await page.getByRole('button', { name: /기존 거대 원본 문서/ }).click();
  await page.getByRole('heading', { name: '기존 거대 원본 문서', exact: true }).waitFor();

  await page.evaluate(() => {
    window.__decodeCalls = [];
    const original = window.createImageBitmap;
    window.createImageBitmap = async (...args) => {
      window.__decodeCalls.push(args[1] ?? null);
      if (args[1]?.resizeWidth) throw new Error('resize unsupported');
      return original.apply(window, args);
    };
  });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('기존에 저장된 원본 사진이 너무 커서'));

  assert.equal(await page.locator('dialog.editor-dialog').count(), 0);
  assert.equal(await page.locator('#toast').textContent(), EDITOR_REFUSE_MESSAGE);
  const calls = await page.evaluate(() => window.__decodeCalls);
  const resizeCalls = calls.filter((call) => call?.resizeWidth);
  assert.deepEqual(resizeCalls, [{
    imageOrientation: 'from-image',
    resizeWidth: 2896,
    resizeHeight: 2896,
    resizeQuality: 'high',
  }]);

  const exportButton = page.getByRole('button', { name: '내보내기' });
  const ocrButton = page.getByRole('button', { name: '문자 인식' });
  assert.equal(await exportButton.isEnabled(), true);
  assert.equal(await ocrButton.isEnabled(), true);

  await exportButton.click();
  const exportDialog = page.getByRole('dialog');
  await exportDialog.getByRole('heading', { name: '내보내기' }).waitFor();
  await exportDialog.getByRole('button', { name: '닫기' }).click();
  await exportDialog.waitFor({ state: 'detached' });

  assert.deepEqual(errors, []);
  await context.close();
});

test('editor refuses existing oversized original with untrusted orientation without calling createImageBitmap', { timeout: 30_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  const sourceBytes = pngWithOrientation(20000, 20000, 6);
  await page.goto(origin);
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await seedOversizedDocument(page, Array.from(sourceBytes), '방향 미신뢰 거대 원본');
  await page.reload();

  await page.getByRole('button', { name: /방향 미신뢰 거대 원본/ }).click();
  await page.getByRole('heading', { name: '방향 미신뢰 거대 원본', exact: true }).waitFor();

  await page.evaluate(() => {
    window.__decodeCalls = [];
    const original = window.createImageBitmap;
    window.createImageBitmap = async (...args) => {
      const source = args[0];
      window.__decodeCalls.push({
        type: source instanceof Blob ? source.type : null,
        size: source instanceof Blob ? source.size : null,
        options: args[1] ?? null,
      });
      return original.apply(window, args);
    };
  });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('기존에 저장된 원본 사진이 너무 커서'));

  assert.equal(await page.locator('dialog.editor-dialog').count(), 0);
  assert.equal(await page.locator('#toast').textContent(), EDITOR_REFUSE_MESSAGE);
  const decodeCalls = await page.evaluate(() => window.__decodeCalls);
  const targetDecodeCalls = decodeCalls.filter(
    (call) => call.type === 'image/png' && call.size === sourceBytes.length,
  );
  assert.deepEqual(targetDecodeCalls, []);

  assert.deepEqual(errors, []);
  await context.close();
});

test('editor opens and saves an existing oversized original when bounded createImageBitmap resize succeeds', { timeout: 30_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await seedOversizedDocument(page, Array.from(png(20000, 20000)), '축소 편집 가능 원본');
  await page.reload();

  await page.getByRole('button', { name: /축소 편집 가능 원본/ }).click();
  await page.getByRole('heading', { name: '축소 편집 가능 원본', exact: true }).waitFor();

  await page.evaluate(() => {
    window.__decodeCalls = [];
    const original = window.createImageBitmap;
    window.createImageBitmap = async (source, options) => {
      window.__decodeCalls.push(options ?? null);
      if (source instanceof Blob && options?.resizeWidth && options?.resizeHeight) {
        const canvas = document.createElement('canvas');
        canvas.width = options.resizeWidth;
        canvas.height = options.resizeHeight;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#222222';
        ctx.fillRect(100, 100, canvas.width - 200, canvas.height - 200);
        return original.call(window, canvas);
      }
      return original.call(window, source, options);
    };
  });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.locator('dialog.editor-dialog');
  await dialog.waitFor();

  const calls = await page.evaluate(() => window.__decodeCalls);
  const resizeCalls = calls.filter((call) => call?.resizeWidth);
  assert.deepEqual(resizeCalls, [{
    imageOrientation: 'from-image',
    resizeWidth: 2896,
    resizeHeight: 2896,
    resizeQuality: 'high',
  }]);

  await dialog.getByLabel('색상').selectOption('gray');
  await dialog.getByRole('button', { name: '보정 저장' }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('보정을 저장했어요.'));

  assert.deepEqual(errors, []);
  await context.close();
});
