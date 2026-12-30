import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function createImageFixture(page, name = 'spread.png') {
  const encoded = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1200;
    canvas.height = 800;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#faf8f0';
    ctx.fillRect(0, 0, 1200, 800);
    ctx.fillStyle = '#15231c';
    ctx.fillRect(596, 0, 8, 800);
    ctx.font = 'bold 48px Arial';
    ctx.fillText('LEFT', 180, 220);
    ctx.fillText('RIGHT', 780, 220);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  return { name, mimeType: 'image/png', buffer: Buffer.from(encoded, 'base64') };
}

async function importSinglePage(page, fixture) {
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const scanDialog = page.getByRole('dialog');
  await scanDialog.locator('input[type="file"]').setInputFiles(fixture);
  await scanDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await scanDialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: /^1페이지/ }).waitFor();
}

async function openOcr(page) {
  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('현재 페이지 텍스트').waitFor();
  return dialog;
}

async function saveEditedText(page, text) {
  const dialog = await openOcr(page);
  await dialog.getByLabel('현재 페이지 텍스트').fill(text);
  await dialog.getByRole('button', { name: '텍스트 저장' }).click();
  await dialog.getByText('텍스트를 저장했어요.').waitFor();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });
}

async function waitForPreviewRender(page, trigger) {
  await trigger();
  await page.waitForFunction(() => {
    const dialog = document.querySelector('dialog[open]');
    return Boolean(dialog?.querySelector('.result-sheet canvas'));
  });
}

async function readDbSnapshot(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('skunk-scan', 3);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const [docs, sources] = await Promise.all([
        new Promise((resolve, reject) => {
          const tx = db.transaction('documents', 'readonly');
          const req = tx.objectStore('documents').getAll();
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        }),
        new Promise((resolve, reject) => {
          const tx = db.transaction('sources', 'readonly');
          const req = tx.objectStore('sources').getAll();
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        }),
      ]);
      const doc = docs.find((entry) => Array.isArray(entry.pages));
      const pages = doc
        ? doc.pages
        : docs
          .filter((entry) => entry.page)
          .map((entry) => entry.page)
          .sort((a, b) => (a.side ?? 0) - (b.side ?? 0));
      return {
        pages: pages.map((item) => ({
          side: item.side,
          width: item.width,
          height: item.height,
          ocr: item.ocr?.text ?? null,
          preserved: item.preservedOcr?.text ?? null,
        })),
        sources: sources.map((source) => ({
          mode: source.settings.mode,
          filter: source.settings.filter,
          turns: source.settings.turns ?? 0,
        })),
      };
    } finally {
      db.close();
    }
  });
}

test('editor conflict recovery reloads latest source settings for mode and spatial conflicts', { timeout: 120_000 }, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-377-e2e-'));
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
  const baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();

  await t.test('document to book conflict reapplies cleanly without undefined canvas error', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const errors = [];
    for (const tab of [tabA, tabB]) {
      tab.setDefaultTimeout(10_000);
      tab.on('pageerror', (error) => errors.push(error.message));
    }

    try {
      await tabA.goto(baseUrl);
      const fixture = await createImageFixture(tabA, 'doc-to-book.png');
      await importSinglePage(tabA, fixture);
      const docUrl = tabA.url();

      await tabB.goto(docUrl);
      await tabB.getByRole('button', { name: /^1페이지/ }).waitFor();

      await tabB.bringToFront();
      await tabB.getByRole('button', { name: '자르기 · 보정' }).click();
      const editorB = tabB.getByRole('dialog');
      await waitForPreviewRender(tabB, () => editorB.locator('#scan-filter').selectOption('gray'));

      await tabA.bringToFront();
      await tabA.getByRole('button', { name: '자르기 · 보정' }).click();
      const editorA = tabA.getByRole('dialog');
      await waitForPreviewRender(tabA, () => editorA.getByText('책 · 두 장', { exact: true }).click());
      await editorA.getByRole('button', { name: '보정 저장' }).click();
      await editorA.locator('[data-mode-confirm]').waitFor({ state: 'visible' });
      await editorA.locator('[data-mode-apply]').click();
      await editorA.waitFor({ state: 'hidden' });
      await tabA.getByText('1 / 2', { exact: true }).waitFor();

      await tabB.bringToFront();
      await editorB.getByRole('button', { name: '보정 저장' }).click();
      await editorB.locator('[data-conflict-panel]').waitFor({ state: 'visible' });
      await editorB.locator('[data-conflict-reapply]').click();
      await editorB.waitFor({ state: 'hidden' });

      await tabB.getByText('스캔 유형을 바꿔 저장했어요.', { exact: true }).waitFor();
      await tabB.getByText('1 / 1', { exact: true }).waitFor();

      const snapshot = await readDbSnapshot(tabB);
      assert.equal(snapshot.pages.length, 1);
      assert.equal(snapshot.pages[0].side, 0);
      assert.deepEqual(snapshot.sources, [{ mode: 'document', filter: 'gray', turns: 0 }]);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  await t.test('book to document conflict reapplies cleanly without corrupting into 1-page book state', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const errors = [];
    for (const tab of [tabA, tabB]) {
      tab.setDefaultTimeout(10_000);
      tab.on('pageerror', (error) => errors.push(error.message));
    }

    try {
      await tabA.goto(baseUrl);
      const fixture = await createImageFixture(tabA, 'book-to-doc.png');
      await importSinglePage(tabA, fixture);

      await tabA.getByRole('button', { name: '자르기 · 보정' }).click();
      const setupEditor = tabA.getByRole('dialog');
      await waitForPreviewRender(tabA, () => setupEditor.getByText('책 · 두 장', { exact: true }).click());
      await setupEditor.getByRole('button', { name: '보정 저장' }).click();
      await setupEditor.locator('[data-mode-confirm]').waitFor({ state: 'visible' });
      await setupEditor.locator('[data-mode-apply]').click();
      await setupEditor.waitFor({ state: 'hidden' });
      await tabA.getByText('1 / 2', { exact: true }).waitFor();
      const docUrl = tabA.url();

      await tabB.goto(docUrl);
      await tabB.getByRole('button', { name: /^1페이지/ }).waitFor();

      await tabB.bringToFront();
      await tabB.getByRole('button', { name: '자르기 · 보정' }).click();
      const editorB = tabB.getByRole('dialog');
      await waitForPreviewRender(tabB, () => editorB.locator('#scan-filter').selectOption('gray'));

      await tabA.bringToFront();
      await tabA.getByRole('button', { name: '자르기 · 보정' }).click();
      const editorA = tabA.getByRole('dialog');
      await waitForPreviewRender(tabA, () => editorA.getByText('문서 · 한 장', { exact: true }).click());
      await editorA.getByRole('button', { name: '보정 저장' }).click();
      await editorA.locator('[data-mode-confirm]').waitFor({ state: 'visible' });
      await editorA.locator('[data-mode-apply]').click();
      await editorA.waitFor({ state: 'hidden' });
      await tabA.getByText('1 / 1', { exact: true }).waitFor();

      await tabB.bringToFront();
      await editorB.getByRole('button', { name: '보정 저장' }).click();
      await editorB.locator('[data-conflict-panel]').waitFor({ state: 'visible' });
      await editorB.locator('[data-conflict-reapply]').click();
      await editorB.waitFor({ state: 'hidden' });

      await tabB.getByText('스캔 유형을 바꿔 저장했어요.', { exact: true }).waitFor();
      await tabB.getByText('1 / 2', { exact: true }).waitFor();

      const snapshot = await readDbSnapshot(tabB);
      assert.equal(snapshot.pages.length, 2);
      assert.deepEqual(snapshot.pages.map((item) => item.side), [0, 1]);
      assert.deepEqual(snapshot.sources, [{ mode: 'book', filter: 'gray', turns: 0 }]);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  await t.test('rotation and edited OCR conflict moves correction to preservedOcr when filter-only tab reapplies', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const errors = [];
    for (const tab of [tabA, tabB]) {
      tab.setDefaultTimeout(10_000);
      tab.on('pageerror', (error) => errors.push(error.message));
    }

    try {
      await tabA.goto(baseUrl);
      const fixture = await createImageFixture(tabA, 'rotate-ocr.png');
      await importSinglePage(tabA, fixture);
      const docUrl = tabA.url();

      await tabB.goto(docUrl);
      await tabB.getByRole('button', { name: /^1페이지/ }).waitFor();

      await tabB.bringToFront();
      await tabB.getByRole('button', { name: '자르기 · 보정' }).click();
      const editorB = tabB.getByRole('dialog');
      await waitForPreviewRender(tabB, () => editorB.locator('#scan-filter').selectOption('gray'));

      await tabA.bringToFront();
      await tabA.getByRole('button', { name: '자르기 · 보정' }).click();
      const editorA = tabA.getByRole('dialog');
      await waitForPreviewRender(tabA, () => editorA.getByRole('button', { name: '오른쪽으로 회전' }).click());
      await editorA.getByRole('button', { name: '보정 저장' }).click();
      await editorA.waitFor({ state: 'hidden' });
      await saveEditedText(tabA, '회전 후 교정본');

      await tabB.bringToFront();
      await editorB.getByRole('button', { name: '보정 저장' }).click();
      await editorB.locator('[data-conflict-panel]').waitFor({ state: 'visible' });
      await editorB.locator('[data-conflict-reapply]').click();
      await editorB.waitFor({ state: 'hidden' });

      await tabB.getByText('보정을 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.', { exact: true }).waitFor();

      const snapshot = await readDbSnapshot(tabB);
      assert.deepEqual(snapshot.sources, [{ mode: 'document', filter: 'gray', turns: 0 }]);
      assert.equal(snapshot.pages.length, 1);
      assert.equal(snapshot.pages[0].ocr, null);
      assert.equal(snapshot.pages[0].preserved, '회전 후 교정본');

      const ocrDialog = await openOcr(tabB);
      await ocrDialog.locator('[data-preserved-panel]').waitFor({ state: 'visible' });
      assert.equal(await ocrDialog.locator('[data-preserved-text]').textContent(), '회전 후 교정본');
      await ocrDialog.getByRole('button', { name: '닫기' }).click();
      await ocrDialog.waitFor({ state: 'hidden' });

      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
});
