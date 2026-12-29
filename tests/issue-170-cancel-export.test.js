import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { downloadBytes, launchChromium } from './launch-chromium.js';
import { resolve as resolveAsset } from './partial-export-asset-loader.js';
import { preview } from './test-vite.js';

const nativeFetch = globalThis.fetch;
let fetchBehavior = 'file';
let fontFetchSignal;
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input?.url ?? '';
  if (url.startsWith('file:') && fetchBehavior === 'hang-font') {
    fontFetchSignal = init?.signal;
    return new Promise((resolve, reject) => {
      if (init?.signal?.aborted) {
        reject(new DOMException('aborted', 'AbortError'));
        return;
      }
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('aborted', 'AbortError'));
      }, { once: true });
    });
  }
  if (url.startsWith('file:')) {
    return readFile(fileURLToPath(url)).then((bytes) => new Response(bytes, { status: 200 }));
  }
  return nativeFetch(input, init);
};

if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({ resolve: resolveAsset });
} else {
  nodeModule.register(new URL('./partial-export-asset-loader.js', import.meta.url));
}

const { exportDocument } = await import('../src/output.js');

const JPEG_BASE64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGf/9k=';
const jpeg = Uint8Array.from(Buffer.from(JPEG_BASE64, 'base64'));

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitUntil(check, message) {
  const started = Date.now();
  while (!check()) {
    assert.ok(Date.now() - started < 5000, message);
    await tick();
  }
}

function docSnapshot(doc) {
  return {
    title: doc.title,
    pages: doc.pages.map((page) => ({
      id: page.id,
      width: page.width,
      height: page.height,
      imageSize: page.image.size,
      imageType: page.image.type,
      ocr: page.ocr ? JSON.parse(JSON.stringify(page.ocr)) : page.ocr,
    })),
  };
}

function isExportAbort(error) {
  return error?.name === 'AbortError' && /파일 만들기를 중단했어요/.test(error.message ?? '');
}

function gatedJpgPage(index, gate) {
  const bytes = new Uint8Array(jpeg);
  bytes[bytes.length - 1] = index + 1;
  return {
    id: `p${index + 1}`,
    width: 1,
    height: 1,
    ocr: { text: `본문 ${index + 1}` },
    image: {
      size: bytes.length,
      type: 'image/jpeg',
      bytes,
      slice(start, end) {
        return {
          arrayBuffer() {
            if (!gate.enabled) return Promise.resolve(bytes.slice(start, end).buffer);
            gate.requests.push({ page: index, start, end });
            return new Promise((resolve) => {
              gate.release = () => resolve(bytes.slice(start, end).buffer);
            });
          },
        };
      },
    },
  };
}

function jpegPage(id, text) {
  return {
    id,
    width: 1,
    height: 1,
    ocr: { text },
    image: new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }),
  };
}

test('jpg zip export aborts between chunks without a partial file and retries in the same order', async () => {
  const gate = { enabled: true, requests: [], release: null };
  const doc = { title: '취소 시험', pages: [0, 1, 2].map((index) => gatedJpgPage(index, gate)) };
  const before = docSnapshot(doc);
  const controller = new AbortController();
  const progress = [];
  const pending = exportDocument(doc, 'jpg', (event) => progress.push(event), {
    pageIndices: [2, 0],
    signal: controller.signal,
  });
  await waitUntil(() => gate.requests.length > 0, 'jpg export did not request the first selected page');
  assert.deepEqual(gate.requests.map((request) => request.page), [2]);
  controller.abort();
  gate.release();
  await assert.rejects(pending, isExportAbort);
  assert.deepEqual(progress, []);
  assert.deepEqual(gate.requests.map((request) => request.page), [2]);
  assert.deepEqual(docSnapshot(doc), before);

  gate.enabled = false;
  const retryProgress = [];
  const exported = await exportDocument(doc, 'jpg', (event) => retryProgress.push(event), {
    pageIndices: [2, 0],
  });
  assert.equal(exported.filename, '취소 시험.zip');
  assert.deepEqual(retryProgress, [
    { completed: 1, total: 2 },
    { completed: 2, total: 2 },
  ]);
  const entries = unzipSync(new Uint8Array(await exported.blob.arrayBuffer()));
  assert.deepEqual(Object.keys(entries), ['취소 시험-001.jpg', '취소 시험-002.jpg']);
  assert.deepEqual(entries['취소 시험-001.jpg'], doc.pages[2].image.bytes);
  assert.deepEqual(entries['취소 시험-002.jpg'], doc.pages[0].image.bytes);
  assert.deepEqual(docSnapshot(doc), before);
});

test('pdf export aborts the pending font fetch without a partial file and retries with the same selection', async () => {
  const doc = {
    title: '글꼴 취소 시험',
    pages: [
      jpegPage('p1', '첫 페이지 한글 본문'),
      jpegPage('p2', '둘째 페이지 한글 본문'),
    ],
  };
  const before = docSnapshot(doc);
  fetchBehavior = 'hang-font';
  fontFetchSignal = undefined;
  const controller = new AbortController();
  const progress = [];
  const pending = exportDocument(doc, 'pdf', (event) => progress.push(event), {
    pageIndices: [1, 0],
    signal: controller.signal,
  });
  try {
    await waitUntil(() => fontFetchSignal !== undefined, 'pdf export did not request the font');
    controller.abort();
    await assert.rejects(pending, isExportAbort);
    assert.equal(fontFetchSignal.aborted, true);
    assert.deepEqual(docSnapshot(doc), before);
  } finally {
    fetchBehavior = 'file';
  }

  const retryProgress = [];
  const exported = await exportDocument(doc, 'pdf', (event) => retryProgress.push(event), {
    pageIndices: [1, 0],
  });
  assert.equal(exported.filename, '글꼴 취소 시험.pdf');
  const pdfDoc = await PDFDocument.load(await exported.blob.arrayBuffer());
  assert.equal(pdfDoc.getPageCount(), 2);
  assert.deepEqual(retryProgress, [
    { completed: 1, total: 2 },
    { completed: 2, total: 2 },
  ]);
  assert.deepEqual(docSnapshot(doc), before);
});

test('already aborted exports reject before reading pages or returning a blob', async () => {
  let reads = 0;
  const unreadable = {
    size: jpeg.length,
    type: 'image/jpeg',
    slice() {
      reads += 1;
      return { arrayBuffer: async () => jpeg.slice().buffer };
    },
    arrayBuffer: async () => {
      reads += 1;
      return jpeg.slice().buffer;
    },
  };
  const page = (id) => ({ id, width: 1, height: 1, ocr: { text: '본문' }, image: unreadable });
  const controller = new AbortController();
  controller.abort();
  const progress = () => assert.fail('aborted export must not report progress');
  await assert.rejects(
    exportDocument({ title: '미리 중단', pages: [page('p1'), page('p2')] }, 'jpg', progress, { signal: controller.signal }),
    isExportAbort,
  );
  await assert.rejects(
    exportDocument({ title: '미리 중단', pages: [page('p1')] }, 'jpg', progress, { signal: controller.signal }),
    isExportAbort,
  );
  await assert.rejects(
    exportDocument({ title: '미리 중단', pages: [page('p1')] }, 'pdf', progress, { signal: controller.signal }),
    isExportAbort,
  );
  await assert.rejects(
    exportDocument({ title: '미리 중단', pages: [page('p1')] }, 'txt', progress, { signal: controller.signal }),
    isExportAbort,
  );
  assert.equal(reads, 0);
});

test('E2E: export dialog cancels by Escape and tap, offers no partial file, and retries the same export', async () => {
  const browser = await launchChromium();
  const server = await preview({ preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  const context = await browser.newContext({
    acceptDownloads: true,
    hasTouch: true,
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    const encoded = await page.evaluate(() => ['FIRST', 'SECOND', 'THIRD'].map((label) => {
      const sheet = document.createElement('canvas');
      sheet.width = 800;
      sheet.height = 600;
      const drawing = sheet.getContext('2d');
      drawing.fillStyle = '#faf8f0';
      drawing.fillRect(0, 0, 800, 600);
      drawing.fillStyle = '#15231c';
      drawing.font = 'bold 48px Arial';
      drawing.fillText(label, 120, 200);
      return sheet.toDataURL('image/png').split(',')[1];
    }));
    const fixtures = encoded.map((data, index) => ({
      name: `doc-${index + 1}.png`,
      mimeType: 'image/png',
      buffer: Buffer.from(data, 'base64'),
    }));
    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: '사진·PDF 가져오기' }).first().click();
    const scanDialog = page.locator('dialog[open]');
    await scanDialog.locator('input[type="file"]').setInputFiles(fixtures);
    await scanDialog.getByRole('button', { name: '완료 · 3장' }).click();
    await scanDialog.waitFor({ state: 'hidden' });

    await page.evaluate(() => {
      const gate = { enabled: false, started: false, release: null };
      window.__exportGate = gate;
      const originalSlice = Blob.prototype.slice;
      const originalArrayBuffer = Blob.prototype.arrayBuffer;
      Blob.prototype.slice = function (...args) {
        const sliced = originalSlice.apply(this, args);
        if (!gate.enabled) return sliced;
        return {
          arrayBuffer: () => new Promise((resolve, reject) => {
            gate.started = true;
            gate.release = () => originalArrayBuffer.apply(sliced).then(resolve, reject);
          }),
        };
      };
      Blob.prototype.arrayBuffer = function () {
        if (!gate.enabled) return originalArrayBuffer.apply(this);
        const blob = this;
        return new Promise((resolve, reject) => {
          gate.started = true;
          gate.release = () => originalArrayBuffer.apply(blob).then(resolve, reject);
        });
      };
    });
    const enableGate = () => page.evaluate(() => {
      window.__exportGate.enabled = true;
      window.__exportGate.started = false;
      window.__exportGate.release = null;
    });
    const releaseGate = () => page.evaluate(() => {
      const gate = window.__exportGate;
      gate.enabled = false;
      const release = gate.release;
      gate.release = null;
      release?.();
    });

    await page.getByRole('button', { name: '내보내기', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const cancelButton = dialog.locator('[data-export-cancel]');
    const ready = dialog.locator('.export-ready');
    const status = dialog.locator('.inline-message');

    await enableGate();
    await dialog.getByRole('button', { name: /JPG 이미지/ }).click();
    await page.waitForFunction(() => window.__exportGate.started === true);
    await cancelButton.waitFor({ state: 'visible' });
    assert.equal(await cancelButton.isDisabled(), false);
    assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-export-cancel')), true);
    assert.equal(await dialog.getByRole('button', { name: '닫기' }).isDisabled(), true);
    await page.keyboard.press('Escape');
    await dialog.getByText('파일 만들기를 중단하는 중…', { exact: true }).waitFor();
    assert.equal(await cancelButton.isDisabled(), true);
    await releaseGate();
    await dialog.getByText('파일 만들기를 중단했어요. 같은 페이지 범위와 순서로 다시 시도할 수 있어요.', { exact: true }).waitFor();
    assert.equal(await dialog.isVisible(), true);
    await ready.waitFor({ state: 'hidden' });
    await cancelButton.waitFor({ state: 'hidden' });
    assert.equal(await dialog.getByRole('button', { name: '닫기' }).isDisabled(), false);
    assert.equal(await dialog.getByRole('button', { name: /JPG 이미지/ }).isDisabled(), false);

    const zipDownloadPromise = page.waitForEvent('download');
    await dialog.getByRole('button', { name: /JPG 이미지/ }).click();
    await ready.waitFor({ state: 'visible' });
    assert.match(await dialog.locator('.filename').textContent(), /\.zip$/);
    await ready.locator('a[download]').click();
    const zipBytes = await downloadBytes(await zipDownloadPromise);
    const zipEntryNames = Object.keys(unzipSync(new Uint8Array(zipBytes)));
    assert.equal(zipEntryNames.length, 3);
    assert.deepEqual(zipEntryNames.map((name) => name.slice(-7)), ['001.jpg', '002.jpg', '003.jpg']);

    await enableGate();
    await dialog.getByRole('button', { name: /PDF 문서 · A4 맞춤/ }).click();
    await page.waitForFunction(() => window.__exportGate.started === true);
    await cancelButton.waitFor({ state: 'visible' });
    await cancelButton.tap();
    await dialog.getByText('파일 만들기를 중단하는 중…', { exact: true }).waitFor();
    await releaseGate();
    await dialog.getByText('파일 만들기를 중단했어요. 같은 페이지 범위와 순서로 다시 시도할 수 있어요.', { exact: true }).waitFor();
    await ready.waitFor({ state: 'hidden' });
    assert.equal(await status.textContent(), '파일 만들기를 중단했어요. 같은 페이지 범위와 순서로 다시 시도할 수 있어요.');

    const pdfDownloadPromise = page.waitForEvent('download');
    await dialog.getByRole('button', { name: /PDF 문서 · A4 맞춤/ }).click();
    await ready.waitFor({ state: 'visible' });
    assert.match(await dialog.locator('.filename').textContent(), /\.pdf$/);
    await ready.locator('a[download]').click();
    const pdfBytes = await downloadBytes(await pdfDownloadPromise);
    assert.equal(pdfBytes.subarray(0, 5).toString('utf8'), '%PDF-');
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    server.httpServer.close();
    await browser.close();
  }
});
