import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-export-quick-select-'));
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
  browser = await launchChromium();
  return { browser, origin: `http://127.0.0.1:${server.httpServer.address().port}` };
}

async function seedDocument(page, { id, title, texts }) {
  await page.evaluate(async ({ docId, docTitle, pageTexts }) => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 120;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 160, 120);
    ctx.fillStyle = '#245638';
    ctx.fillRect(20, 20, 120, 80);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.8));

    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    const now = Date.now();
    const pages = pageTexts.map((text, index) => ({
      id: `${docId}-p${index + 1}`,
      width: 160,
      height: 120,
      image: blob,
      ocr: text ? { text } : null,
    }));
    const ocrCount = pages.filter((item) => item.ocr?.text?.trim()).length;
    const doc = {
      id: docId,
      title: docTitle,
      createdAt: now,
      updatedAt: now,
      revision: 1,
      pages,
    };
    const summary = {
      id: doc.id,
      title: doc.title,
      createdAt: now,
      updatedAt: now,
      revision: 1,
      pageCount: pages.length,
      ocrCount,
      searchText: pageTexts.filter(Boolean).join(' '),
    };
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['summaries', 'documents'], 'readwrite');
      tx.objectStore('summaries').put(summary);
      tx.objectStore('documents').put(doc);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, { docId: id, docTitle: title, pageTexts: texts });
}

test('export quick select buttons sync state, handle partial OCR, preserve custom order, clear ready state, and disable while busy', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10_000);
  await page.addInitScript(() => {
    delete Navigator.prototype.serviceWorker;
  });
  await page.goto(origin);
  await page.locator('.hero').waitFor();

  await seedDocument(page, {
    id: 'doc-305-partial',
    title: '부분 OCR 빠른 선택 문서',
    texts: ['첫 번째 인식 텍스트', '', '세 번째 인식 텍스트'],
  });
  await page.reload();
  await page.getByText('부분 OCR 빠른 선택 문서', { exact: true }).click();
  await page.getByRole('heading', { name: '부분 OCR 빠른 선택 문서' }).waitFor();

  await page.getByRole('button', { name: '내보내기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '내보내기' });
  await dialog.waitFor();

  await dialog.locator('input[name="export-scope"][value="custom"]').check();
  const customPanel = dialog.locator('.export-custom-panel');
  await customPanel.waitFor({ state: 'visible' });

  const selectAllButton = dialog.getByRole('button', { name: '전체 선택' });
  const selectNoneButton = dialog.getByRole('button', { name: '선택 해제' });
  const selectOcrButton = dialog.getByRole('button', { name: '텍스트 있는 페이지만' });
  const rangeInput = dialog.locator('[data-export-range]');
  const rangeError = dialog.locator('.export-range-error');
  const summaryOrder = dialog.locator('[data-summary-order] span');
  const summaryOcr = dialog.locator('[data-summary-ocr] span');
  const summaryFiles = dialog.locator('[data-summary-files] span');
  const ready = dialog.locator('.export-ready');
  const status = dialog.locator('.inline-message');

  const getCheckedStates = () => page.evaluate(() => (
    [...document.querySelectorAll('[data-export-page]')].map((input) => input.checked)
  ));

  assert.equal(await selectAllButton.isVisible(), true);
  assert.equal(await selectNoneButton.isVisible(), true);
  assert.equal(await selectOcrButton.isVisible(), true);

  await selectNoneButton.click();
  assert.equal(await rangeInput.inputValue(), '');
  assert.deepEqual(await getCheckedStates(), [false, false, false]);
  assert.equal(await rangeError.textContent(), '내보낼 페이지를 1장 이상 선택해 주세요.');
  assert.equal(await summaryOrder.textContent(), '선택한 페이지 없음');
  assert.equal(await summaryOcr.textContent(), '선택한 페이지 없음');
  assert.equal(await summaryFiles.textContent(), '내보낼 페이지를 선택해 주세요.');
  assert.equal(await dialog.locator('[data-format="pdf"]').isDisabled(), true);
  assert.equal(await dialog.locator('[data-format="txt"]').isDisabled(), true);

  await selectOcrButton.click();
  assert.equal(await rangeInput.inputValue(), '1, 3');
  assert.deepEqual(await getCheckedStates(), [true, false, true]);
  assert.equal(await rangeError.textContent(), '');
  assert.equal(await summaryOrder.textContent(), '1, 3페이지');
  assert.equal(await summaryOcr.textContent(), '선택한 2장 모두 텍스트 있음');
  assert.equal(await summaryFiles.textContent(), 'PDF 2장 · JPG ZIP 2장 · TXT 2장');
  assert.equal(await dialog.locator('[data-format="pdf"]').isDisabled(), false);
  assert.equal(await dialog.locator('[data-format="txt"]').isDisabled(), false);

  await dialog.locator('[data-format="txt"]').click();
  await ready.waitFor({ state: 'visible' });
  assert.notEqual(await status.textContent(), '');

  await selectAllButton.click();
  await ready.waitFor({ state: 'hidden' });
  assert.equal(await status.textContent(), '');
  assert.equal(await rangeInput.inputValue(), '1-3');
  assert.deepEqual(await getCheckedStates(), [true, true, true]);
  assert.equal(await rangeError.textContent(), '');
  assert.equal(await summaryOrder.textContent(), '1~3페이지');
  assert.equal(await summaryOcr.textContent(), '3장 중 2장 텍스트 있음 (1, 3페이지)');
  assert.equal(await summaryFiles.textContent(), 'PDF 3장 · JPG ZIP 3장 · TXT 2장');

  await selectNoneButton.click();
  await dialog.locator('[data-export-page="2"]').check();
  await dialog.locator('[data-export-page="0"]').check();
  assert.equal(await rangeInput.inputValue(), '3, 1');
  assert.equal(await summaryOrder.textContent(), '3페이지 → 1페이지');

  await page.evaluate(() => {
    const gate = { enabled: true, started: false, release: null };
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

  await dialog.getByRole('button', { name: /JPG 이미지/ }).click();
  await page.waitForFunction(() => window.__exportGate.started === true);
  assert.equal(await selectAllButton.isDisabled(), true);
  assert.equal(await selectNoneButton.isDisabled(), true);
  assert.equal(await selectOcrButton.isDisabled(), true);

  await page.evaluate(() => {
    const gate = window.__exportGate;
    gate.enabled = false;
    gate.release?.();
  });
  await ready.waitFor({ state: 'visible' });
  assert.equal(await selectAllButton.isDisabled(), false);
  assert.equal(await selectNoneButton.isDisabled(), false);
  assert.equal(await selectOcrButton.isDisabled(), false);
});

test('export quick select hides OCR-only button when document has no OCR or full OCR', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10_000);
  await page.addInitScript(() => {
    delete Navigator.prototype.serviceWorker;
  });
  await page.goto(origin);
  await page.locator('.hero').waitFor();

  await seedDocument(page, {
    id: 'doc-305-none',
    title: 'OCR 없음 문서',
    texts: ['', ''],
  });
  await seedDocument(page, {
    id: 'doc-305-full',
    title: '전체 OCR 문서',
    texts: ['첫 페이지', '둘째 페이지'],
  });
  await page.reload();

  for (const title of ['OCR 없음 문서', '전체 OCR 문서']) {
    await page.getByText(title, { exact: true }).click();
    await page.getByRole('heading', { name: title }).waitFor();
    await page.getByRole('button', { name: '내보내기', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '내보내기' });
    await dialog.waitFor();
    await dialog.locator('input[name="export-scope"][value="custom"]').check();
    await dialog.locator('.export-custom-panel').waitFor({ state: 'visible' });
    assert.equal(await dialog.getByRole('button', { name: '전체 선택' }).isVisible(), true);
    assert.equal(await dialog.getByRole('button', { name: '선택 해제' }).isVisible(), true);
    assert.equal(await dialog.getByRole('button', { name: '텍스트 있는 페이지만' }).count(), 0);
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.locator('#workspace').getByRole('button', { name: '내 보관함' }).click();
    await page.getByText(title, { exact: true }).waitFor();
  }
});
