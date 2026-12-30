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

test('editor conflict recovery recomputes mode change preserved OCR toast after another tab adds or removes corrections', { timeout: 120_000 }, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-289-e2e-'));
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

  await t.test('shows recovery guidance when another tab saves correction text before conflict reapply', async () => {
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
      const fixture = await createImageFixture(tabA, 'conflict-add.png');
      await importSinglePage(tabA, fixture);
      const docUrl = tabA.url();

      await tabB.goto(docUrl);
      await tabB.getByRole('button', { name: /^1페이지/ }).waitFor();

      await tabB.bringToFront();
      await tabB.getByRole('button', { name: '자르기 · 보정' }).click();
      const editor = tabB.getByRole('dialog');
      await waitForPreviewRender(tabB, () => editor.getByText('책 · 두 장', { exact: true }).click());
      assert.match(await editor.locator('[data-mode-note]').textContent(), /영향받는 교정본은 없어요/);

      await tabA.bringToFront();
      await saveEditedText(tabA, '탭 A에서 저장한 교정 텍스트');

      await tabB.bringToFront();
      await editor.getByRole('button', { name: '보정 저장' }).click();
      await editor.locator('[data-mode-confirm]').waitFor({ state: 'visible' });
      await editor.locator('[data-mode-apply]').click();

      const conflictPanel = editor.locator('[data-conflict-panel]');
      await conflictPanel.waitFor({ state: 'visible' });
      await editor.locator('[data-conflict-reapply]').click();
      await editor.waitFor({ state: 'hidden' });

      await tabB.getByText('스캔 유형을 바꿔 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.', { exact: true }).waitFor();
      await tabB.getByText('1 / 2', { exact: true }).waitFor();

      const leftOcr = await openOcr(tabB);
      await leftOcr.locator('[data-preserved-panel]').waitFor({ state: 'visible' });
      assert.equal(await leftOcr.locator('[data-preserved-text]').textContent(), '탭 A에서 저장한 교정 텍스트');
      await leftOcr.getByRole('button', { name: '닫기' }).click();
      await leftOcr.waitFor({ state: 'hidden' });

      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  await t.test('omits recovery guidance when another tab clears correction text before conflict reapply', async () => {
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
      const fixture = await createImageFixture(tabA, 'conflict-clear.png');
      await importSinglePage(tabA, fixture);
      await saveEditedText(tabA, '초기 교정 텍스트');
      const docUrl = tabA.url();

      await tabB.goto(docUrl);
      await tabB.getByRole('button', { name: /^1페이지/ }).waitFor();

      await tabB.bringToFront();
      await tabB.getByRole('button', { name: '자르기 · 보정' }).click();
      const editor = tabB.getByRole('dialog');
      await waitForPreviewRender(tabB, () => editor.getByText('책 · 두 장', { exact: true }).click());
      assert.match(await editor.locator('[data-mode-note]').textContent(), /1페이지에 저장한 교정본은 왼쪽 페이지의 보관본으로 남아/);

      await tabA.bringToFront();
      await tabA.evaluate(async () => {
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open('skunk-scan', 3);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction(['documents', 'summaries'], 'readwrite');
          const store = tx.objectStore('documents');
          const summaryStore = tx.objectStore('summaries');
          const allReq = store.getAll();
          allReq.onsuccess = () => {
            try {
              const doc = allReq.result.find((entry) => Array.isArray(entry.pages));
              if (!doc) throw new Error('document not found');
              const now = Date.now();
              const nextRevision = (doc.revision ?? 0) + 1;
              doc.pages = doc.pages.map((page) => ({ ...page, ocr: null, preservedOcr: null }));
              doc.revision = nextRevision;
              doc.updatedAt = now;
              store.put(doc);
              for (const entry of allReq.result) {
                if (entry.page) {
                  entry.page.ocr = null;
                  entry.page.preservedOcr = null;
                  store.put(entry);
                } else if (entry.id !== doc.id && 'revision' in entry) {
                  entry.revision = nextRevision;
                  entry.updatedAt = now;
                  store.put(entry);
                }
              }
              const sumReq = summaryStore.get(doc.id);
              sumReq.onsuccess = () => {
                if (sumReq.result) {
                  sumReq.result.revision = nextRevision;
                  sumReq.result.updatedAt = now;
                  summaryStore.put(sumReq.result);
                }
              };
            } catch (error) {
              tx.abort();
              reject(error);
            }
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      });

      await tabB.bringToFront();
      await editor.getByRole('button', { name: '보정 저장' }).click();
      await editor.locator('[data-mode-confirm]').waitFor({ state: 'visible' });
      await editor.locator('[data-mode-apply]').click();

      const conflictPanel = editor.locator('[data-conflict-panel]');
      await conflictPanel.waitFor({ state: 'visible' });
      await editor.locator('[data-conflict-reapply]').click();
      await editor.waitFor({ state: 'hidden' });

      await tabB.getByText('스캔 유형을 바꿔 저장했어요.', { exact: true }).waitFor();
      await tabB.getByText('1 / 2', { exact: true }).waitFor();

      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
});
