import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function createColoredFixture(page, name, accentColor = '#2b7a4b', label = 'PAGE') {
  const encoded = await page.evaluate(({ color, text }) => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#faf8f2';
    ctx.fillRect(0, 0, 640, 480);
    ctx.fillStyle = color;
    ctx.fillRect(80, 80, 480, 140);
    ctx.fillStyle = '#18241d';
    ctx.font = 'bold 42px Arial';
    ctx.fillText(text, 120, 320);
    return canvas.toDataURL('image/png').split(',')[1];
  }, { color: accentColor, text: label });
  return { name, mimeType: 'image/png', buffer: Buffer.from(encoded, 'base64') };
}

async function readStoredState(page, docId) {
  return page.evaluate((id) => new Promise((resolve, reject) => {
    const req = indexedDB.open('skunk-scan', 3);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(['documents', 'summaries', 'sources'], 'readonly');
      const docsStore = tx.objectStore('documents');
      const summariesStore = tx.objectStore('summaries');
      const sourcesStore = tx.objectStore('sources');
      let docRecord;
      let tailRecord;
      let summaryRecord;
      let allSources;
      docsStore.get(id).onsuccess = (event) => { docRecord = event.target.result; };
      docsStore.get(`${id}\0tail`).onsuccess = (event) => { tailRecord = event.target.result; };
      summariesStore.get(id).onsuccess = (event) => { summaryRecord = event.target.result; };
      sourcesStore.getAll().onsuccess = (event) => { allSources = event.target.result; };
      tx.oncomplete = () => {
        const orderRequests = [];
        if (tailRecord?.count) {
          const tx2 = db.transaction('documents', 'readonly');
          const d2 = tx2.objectStore('documents');
          for (let i = 0; i < tailRecord.count; i += 1) {
            orderRequests.push(new Promise((res, rej) => {
              const r = d2.get(`${id}\0ord\0${String(i).padStart(8, '0')}`);
              r.onsuccess = () => res(r.result?.page);
              r.onerror = () => rej(r.error);
            }));
          }
          Promise.all(orderRequests).then((extraPages) => {
            db.close();
            const pages = [...(docRecord?.pages ?? []), ...extraPages.filter(Boolean)];
            const sourceMap = Object.fromEntries(allSources.map((s) => [s.id, { id: s.id, settings: s.settings }]));
            resolve({
              revision: summaryRecord?.revision ?? docRecord?.revision ?? 0,
              coverThumbnailSize: summaryRecord?.coverThumbnail?.size ?? 0,
              pages: pages.map((p) => ({
                id: p.id,
                sourceId: p.sourceId,
                side: p.side,
                imageSize: p.image?.size ?? 0,
                thumbnailSize: p.thumbnail?.size ?? 0,
                ocrText: p.ocr?.text ?? null,
              })),
              sources: sourceMap,
            });
          }, reject);
          return;
        }
        db.close();
        const pages = docRecord?.pages ?? [];
        const sourceMap = Object.fromEntries(allSources.map((s) => [s.id, { id: s.id, settings: s.settings }]));
        resolve({
          revision: summaryRecord?.revision ?? docRecord?.revision ?? 0,
          coverThumbnailSize: summaryRecord?.coverThumbnail?.size ?? 0,
          pages: pages.map((p) => ({
            id: p.id,
            sourceId: p.sourceId,
            side: p.side,
            imageSize: p.image?.size ?? 0,
            thumbnailSize: p.thumbnail?.size ?? 0,
            ocrText: p.ocr?.text ?? null,
          })),
          sources: sourceMap,
        });
      };
      tx.onerror = () => reject(tx.error);
    };
  }), docId);
}

async function saveOcrTextOnCurrentPage(page, text) {
  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('현재 페이지 텍스트').waitFor();
  await dialog.getByLabel('현재 페이지 텍스트').fill(text);
  await dialog.getByRole('button', { name: '텍스트 저장' }).click();
  await dialog.getByText('텍스트를 저장했어요.').waitFor();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });
}

test('default filter persistence and bulk filter apply workflows', { timeout: 120_000 }, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-default-bulk-filter-'));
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

  await t.test('persists default filter across dialog reopen and page reload and applies it to imported pages', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const errors = [];
    page.setDefaultTimeout(12_000);
    page.on('pageerror', (error) => errors.push(error.message));

    try {
      await page.goto(baseUrl);
      await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
      const scanDialog = page.getByRole('dialog');
      await scanDialog.waitFor();

      const filterGroup = scanDialog.getByRole('group', { name: '기본 색상' });
      await filterGroup.getByText('흑백', { exact: true }).click();
      assert.equal(await page.evaluate(() => localStorage.getItem('skunk.default-filter')), 'bw');

      const fixtureA = await createColoredFixture(page, 'receipt-1.png', '#d64545', 'RECEIPT 1');
      const fixtureB = await createColoredFixture(page, 'receipt-2.png', '#2e6ad6', 'RECEIPT 2');
      await scanDialog.locator('input[type="file"]').setInputFiles([fixtureA, fixtureB]);
      await scanDialog.getByRole('button', { name: '완료 · 2장' }).click();
      await scanDialog.waitFor({ state: 'hidden' });

      await page.getByRole('button', { name: /^1페이지/ }).waitFor();
      const docId = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('doc');
      const stored = await readStoredState(page, docId);
      assert.equal(stored.pages.length, 2);
      for (const p of stored.pages) {
        assert.equal(stored.sources[p.sourceId].settings.filter, 'bw');
      }

      await page.reload();
      await page.getByRole('button', { name: '사진 추가' }).click();
      const reopened = page.getByRole('dialog');
      await reopened.waitFor();
      assert.equal(await reopened.locator('input[name="filter"][value="bw"]').isChecked(), true);
      await reopened.getByRole('button', { name: '닫기' }).first().click();
      await reopened.waitFor({ state: 'hidden' });

      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  await t.test('bulk filter updates multi-page document including book spread while preserving OCR text and supports editor apply-to-all without overwriting other spatial settings', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const errors = [];
    page.setDefaultTimeout(15_000);
    page.on('pageerror', (error) => errors.push(error.message));

    try {
      await page.goto(baseUrl);
      await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
      const scanDialog = page.getByRole('dialog');
      await scanDialog.waitFor();

      const docPage = await createColoredFixture(page, 'single.png', '#c83e3e', 'SINGLE');
      await scanDialog.locator('input[type="file"]').setInputFiles(docPage);
      await scanDialog.getByRole('button', { name: '완료 · 1장' }).waitFor();

      await scanDialog.getByRole('group', { name: '스캔 유형' }).getByText('책 · 두 장', { exact: true }).click();
      const spreadPage = await createColoredFixture(page, 'spread.png', '#2a7b5f', 'SPREAD');
      await scanDialog.locator('input[type="file"]').setInputFiles(spreadPage);
      await scanDialog.getByRole('button', { name: '완료 · 3장' }).click();
      await scanDialog.waitFor({ state: 'hidden' });

      await page.getByRole('button', { name: /^1페이지/ }).click();
      await saveOcrTextOnCurrentPage(page, '보존되어야 하는 1페이지 OCR 텍스트');

      const docId = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('doc');
      const beforeBulk = await readStoredState(page, docId);
      assert.equal(beforeBulk.pages.length, 3);
      assert.equal(beforeBulk.pages[1].sourceId, beforeBulk.pages[2].sourceId);
      assert.equal(beforeBulk.pages[0].ocrText, '보존되어야 하는 1페이지 OCR 텍스트');

      await page.getByRole('button', { name: '모든 페이지 색상' }).click();
      const bulkDialog = page.getByRole('dialog');
      await bulkDialog.waitFor();
      await bulkDialog.getByText('회색조', { exact: true }).click();
      await bulkDialog.getByRole('button', { name: '적용', exact: true }).click();
      await bulkDialog.waitFor({ state: 'hidden' });
      await page.getByText('모든 페이지에 회색조 색상을 적용했어요.', { exact: true }).waitFor();

      const afterBulk = await readStoredState(page, docId);
      assert.equal(afterBulk.revision, beforeBulk.revision + 1);
      for (const p of afterBulk.pages) {
        assert.equal(afterBulk.sources[p.sourceId].settings.filter, 'gray');
        assert.ok(p.imageSize > 0);
        assert.ok(p.thumbnailSize > 0);
      }
      assert.ok(afterBulk.coverThumbnailSize > 0);
      assert.equal(afterBulk.pages[0].ocrText, '보존되어야 하는 1페이지 OCR 텍스트');

      await page.getByRole('button', { name: '내 보관함' }).first().click();
      await page.getByLabel('제목 또는 텍스트 검색').fill('보존되어야 하는 1페이지');
      await page.getByRole('button', { name: /1페이지 · .*보존되어야 하는 1페이지/ }).waitFor();
      await page.getByRole('button', { name: /1페이지 · .*보존되어야 하는 1페이지/ }).click();
      await page.getByRole('button', { name: '자르기 · 보정' }).waitFor();

      await page.getByRole('button', { name: '자르기 · 보정' }).click();
      const editor = page.getByRole('dialog');
      await editor.waitFor();
      await editor.locator('#scan-filter').selectOption('bw');
      await editor.getByRole('button', { name: '오른쪽으로 회전' }).click();
      await editor.getByLabel('모든 페이지에 적용').check();
      await editor.getByRole('button', { name: '보정 저장' }).click();
      await editor.waitFor({ state: 'hidden' });
      await page.getByText('모든 페이지에 색상을 적용하고 보정을 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.', { exact: true }).waitFor();

      const afterEditor = await readStoredState(page, docId);
      const firstSourceId = afterEditor.pages[0].sourceId;
      const spreadSourceId = afterEditor.pages[1].sourceId;
      assert.equal(afterEditor.sources[firstSourceId].settings.filter, 'bw');
      assert.equal(afterEditor.sources[firstSourceId].settings.turns, 1);
      assert.equal(afterEditor.sources[spreadSourceId].settings.filter, 'bw');
      assert.equal(afterEditor.sources[spreadSourceId].settings.turns, 0);

      await page.getByRole('button', { name: '자르기 · 보정' }).click();
      const editorNoop = page.getByRole('dialog');
      await editorNoop.waitFor();
      await editorNoop.getByLabel('모든 페이지에 적용').check();
      await editorNoop.getByRole('button', { name: '보정 저장' }).click();
      await editorNoop.waitFor({ state: 'hidden' });
      await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();
      assert.equal(await page.getByText('모든 페이지에 색상을 적용하고 보정을 저장했어요.', { exact: true }).count(), 0);

      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  await t.test('bulk filter detects concurrent edits in another tab and supports conflict recovery', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const errors = [];
    for (const tab of [tabA, tabB]) {
      tab.setDefaultTimeout(12_000);
      tab.on('pageerror', (error) => errors.push(error.message));
    }

    try {
      await tabA.goto(baseUrl);
      await tabA.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
      const scanDialog = tabA.getByRole('dialog');
      await scanDialog.waitFor();
      const f1 = await createColoredFixture(tabA, 'c1.png', '#3a6ea5', 'C1');
      const f2 = await createColoredFixture(tabA, 'c2.png', '#a53a6e', 'C2');
      await scanDialog.locator('input[type="file"]').setInputFiles([f1, f2]);
      await scanDialog.getByRole('button', { name: '완료 · 2장' }).click();
      await scanDialog.waitFor({ state: 'hidden' });
      await tabA.getByRole('button', { name: /^1페이지/ }).waitFor();
      const docUrl = tabA.url();
      const docId = new URLSearchParams(new URL(docUrl).hash.slice(1)).get('doc');

      await tabB.goto(docUrl);
      await tabB.getByRole('button', { name: /^1페이지/ }).waitFor();

      await tabB.bringToFront();
      await tabB.getByRole('button', { name: '모든 페이지 색상' }).click();
      const bulkDialog = tabB.getByRole('dialog');
      await bulkDialog.waitFor();

      await tabA.bringToFront();
      await tabA.getByRole('button', { name: '문서 이름 변경' }).click();
      const renameDialog = tabA.getByRole('dialog');
      await renameDialog.waitFor();
      await renameDialog.getByLabel('문서 이름').fill('다른 탭에서 바꾼 이름');
      await renameDialog.getByRole('button', { name: '이름 저장' }).click();
      await renameDialog.waitFor({ state: 'hidden' });

      await tabB.bringToFront();
      await bulkDialog.getByText('흑백', { exact: true }).click();
      await bulkDialog.getByRole('button', { name: '적용', exact: true }).click();

      const conflictPanel = bulkDialog.locator('[data-conflict-panel]');
      await conflictPanel.waitFor({ state: 'visible' });
      await bulkDialog.locator('[data-conflict-reapply]').click();
      await bulkDialog.waitFor({ state: 'hidden' });
      await tabB.getByText('모든 페이지에 흑백 색상을 적용했어요.', { exact: true }).waitFor();

      const finalState = await readStoredState(tabB, docId);
      for (const p of finalState.pages) {
        assert.equal(finalState.sources[p.sourceId].settings.filter, 'bw');
      }
      assert.equal(await tabB.locator('[data-document-title]').textContent(), '다른 탭에서 바꾼 이름');

      await tabB.getByRole('button', { name: '모든 페이지 색상' }).click();
      const preserveSameFilterDialog = tabB.getByRole('dialog');
      await preserveSameFilterDialog.waitFor();

      await tabA.bringToFront();
      await tabA.getByRole('button', { name: /^1페이지/ }).click();
      await saveOcrTextOnCurrentPage(tabA, '다른 탭에서 저장한 최신 OCR');
      await tabA.getByRole('button', { name: '문서 이름 변경' }).click();
      const renameDialogOcr = tabA.getByRole('dialog');
      await renameDialogOcr.waitFor();
      await renameDialogOcr.getByLabel('문서 이름').fill('최신 OCR 포함 제목');
      await renameDialogOcr.getByRole('button', { name: '이름 저장' }).click();
      await renameDialogOcr.waitFor({ state: 'hidden' });

      await tabB.bringToFront();
      await preserveSameFilterDialog.getByText('회색조', { exact: true }).click();
      await preserveSameFilterDialog.getByRole('button', { name: '적용', exact: true }).click();
      await preserveSameFilterDialog.locator('[data-conflict-panel]').waitFor({ state: 'visible' });

      await preserveSameFilterDialog.locator('[data-conflict-preserve]').click();
      await preserveSameFilterDialog.waitFor({ state: 'hidden' });
      await tabB.getByText('모든 페이지 색상을 새 문서로 따로 저장했어요.', { exact: true }).waitFor();

      const sameFilterDocId = new URLSearchParams(new URL(tabB.url()).hash.slice(1)).get('doc');
      assert.notEqual(sameFilterDocId, docId);
      assert.equal(await tabB.locator('[data-document-title]').textContent(), '최신 OCR 포함 제목');
      const sameFilterPreserved = await readStoredState(tabB, sameFilterDocId);
      assert.equal(sameFilterPreserved.pages[0].ocrText, '다른 탭에서 저장한 최신 OCR');
      for (const p of sameFilterPreserved.pages) {
        assert.equal(sameFilterPreserved.sources[p.sourceId].settings.filter, 'gray');
      }

      await tabB.goto(docUrl);
      await tabB.getByRole('button', { name: /^1페이지/ }).waitFor();
      await tabB.getByRole('button', { name: '모든 페이지 색상' }).click();
      const preserveDialog = tabB.getByRole('dialog');
      await preserveDialog.waitFor();

      await tabA.bringToFront();
      await tabA.getByRole('button', { name: '문서 이름 변경' }).click();
      const renameDialog2 = tabA.getByRole('dialog');
      await renameDialog2.waitFor();
      await renameDialog2.getByLabel('문서 이름').fill('최신 탭 제목');
      await renameDialog2.getByRole('button', { name: '이름 저장' }).click();
      await renameDialog2.waitFor({ state: 'hidden' });

      await tabB.bringToFront();
      await preserveDialog.getByText('회색조', { exact: true }).click();
      await preserveDialog.getByRole('button', { name: '적용', exact: true }).click();
      await preserveDialog.locator('[data-conflict-panel]').waitFor({ state: 'visible' });

      await preserveDialog.getByText('원본 색상', { exact: true }).click();
      await preserveDialog.locator('[data-conflict-preserve]').click();
      await preserveDialog.waitFor({ state: 'hidden' });
      await tabB.getByText('모든 페이지 색상을 새 문서로 따로 저장했어요.', { exact: true }).waitFor();

      const newDocId = new URLSearchParams(new URL(tabB.url()).hash.slice(1)).get('doc');
      assert.notEqual(newDocId, docId);
      assert.equal(await tabB.locator('[data-document-title]').textContent(), '최신 탭 제목');
      const preservedState = await readStoredState(tabB, newDocId);
      const originalState = await readStoredState(tabB, docId);
      assert.equal(preservedState.pages[0].ocrText, '다른 탭에서 저장한 최신 OCR');
      for (const p of preservedState.pages) {
        assert.equal(preservedState.sources[p.sourceId].settings.filter, 'color');
      }
      for (const p of originalState.pages) {
        assert.equal(originalState.sources[p.sourceId].settings.filter, 'bw');
      }

      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  await t.test('editor bulk apply can be cancelled via footer cancel button while controls are inert', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const errors = [];
    page.setDefaultTimeout(15_000);
    page.on('pageerror', (error) => errors.push(error.message));

    try {
      await page.goto(baseUrl);
      await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
      const scanDialog = page.getByRole('dialog');
      await scanDialog.waitFor();

      const f1 = await createColoredFixture(page, 'cancel-1.png', '#2e6ad6', 'CANCEL 1');
      const f2 = await createColoredFixture(page, 'cancel-2.png', '#d64545', 'CANCEL 2');
      await scanDialog.locator('input[type="file"]').setInputFiles([f1, f2]);
      await scanDialog.getByRole('button', { name: '완료 · 2장' }).click();
      await scanDialog.waitFor({ state: 'hidden' });

      await page.getByRole('button', { name: /^1페이지/ }).waitFor();
      const docId = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('doc');
      const beforeCancel = await readStoredState(page, docId);

      await page.getByRole('button', { name: '자르기 · 보정' }).click();
      const editor = page.getByRole('dialog');
      await editor.waitFor();
      await editor.locator('#scan-filter').selectOption('bw');
      await editor.getByLabel('모든 페이지에 적용').check();

      await page.evaluate(() => {
        const originalDecode = window.createImageBitmap.bind(window);
        window.__decodePaused = false;
        window.createImageBitmap = async (...args) => {
          window.createImageBitmap = originalDecode;
          await new Promise((resolve) => {
            window.__releaseDecode = resolve;
            window.__decodePaused = true;
          });
          return originalDecode(...args);
        };
      });

      await editor.getByRole('button', { name: '보정 저장' }).click();
      await page.waitForFunction(() => window.__decodePaused === true);

      assert.equal(await editor.locator('.edit-controls').evaluate((el) => el.inert), true);
      const cancelSaveButton = editor.getByRole('button', { name: '적용 중단' });
      await cancelSaveButton.waitFor({ state: 'visible' });
      await cancelSaveButton.click();

      await page.evaluate(() => window.__releaseDecode?.());
      await editor.getByRole('status').filter({ hasText: '모든 페이지 색상 적용을 중단했어요. 문서는 바뀌지 않았어요.' }).waitFor();
      await cancelSaveButton.waitFor({ state: 'hidden' });
      assert.equal(await editor.getByRole('button', { name: '보정 저장' }).isEnabled(), true);

      const afterCancel = await readStoredState(page, docId);
      assert.equal(afterCancel.revision, beforeCancel.revision);
      for (const p of afterCancel.pages) {
        assert.equal(afterCancel.sources[p.sourceId].settings.filter, 'auto');
      }

      await editor.getByRole('button', { name: '닫기' }).click();
      await editor.getByRole('button', { name: '변경 버리기' }).click();
      await editor.waitFor({ state: 'hidden' });

      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
});
