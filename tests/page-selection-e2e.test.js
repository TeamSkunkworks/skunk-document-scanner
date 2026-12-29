import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-page-selection-'));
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

async function seedMultiPageDocument(page, options = {}) {
  const title = options.title ?? '강의 노트';
  return page.evaluate(async ({ title }) => {
    const makePngBlob = (width, height, color) => new Promise((resolve, reject) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = '#182a23';
      ctx.fillRect(10, 10, Math.floor(width / 3), Math.floor(height / 5));
      canvas.toBlob((blob) => {
        canvas.width = 0;
        canvas.height = 0;
        if (blob) resolve(blob);
        else reject(new Error('blob failed'));
      }, 'image/png');
    });

    const docBlob1 = await makePngBlob(120, 180, '#f4f8f4');
    const docBlob2 = await makePngBlob(120, 180, '#edf5ee');
    const bookBlob = await makePngBlob(240, 160, '#e6f1e8');
    const docBlob3 = await makePngBlob(120, 180, '#f9fbf8');

    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('skunk-scan');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    const now = Date.now();
    const docId = 'doc-batch-1';
    const docCorners = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
    const sources = [
      { id: 'src-1', blob: docBlob1, settings: { mode: 'document', corners: docCorners, split: null, straighten: false, filter: 'color', turns: 0, erasures: [] } },
      { id: 'src-2', blob: docBlob2, settings: { mode: 'document', corners: docCorners, split: null, straighten: false, filter: 'color', turns: 0, erasures: [] } },
      { id: 'src-book', blob: bookBlob, settings: { mode: 'book', corners: docCorners, split: 0.5, straighten: false, filter: 'color', turns: 0, erasures: [] } },
      { id: 'src-3', blob: docBlob3, settings: { mode: 'document', corners: docCorners, split: null, straighten: false, filter: 'color', turns: 0, erasures: [] } },
    ];
    const pages = [
      { id: 'page-1', sourceId: 'src-1', side: 0, width: 120, height: 180, image: docBlob1, thumbnail: docBlob1, ocr: { text: '교정한 텍스트', edited: true } },
      { id: 'page-2', sourceId: 'src-2', side: 0, width: 120, height: 180, image: docBlob2, thumbnail: docBlob2, ocr: { text: '자동 인식', edited: false, lines: [{ text: '자동 인식', box: { x0: 0, y0: 0, x1: 50, y1: 20 } }] } },
      { id: 'page-3', sourceId: 'src-book', side: 0, width: 120, height: 160, image: docBlob1, thumbnail: docBlob1, ocr: null },
      { id: 'page-4', sourceId: 'src-book', side: 1, width: 120, height: 160, image: docBlob2, thumbnail: docBlob2, ocr: null },
      { id: 'page-5', sourceId: 'src-3', side: 0, width: 120, height: 180, image: docBlob3, thumbnail: docBlob3, ocr: null },
    ];
    const doc = { id: docId, title, createdAt: now, updatedAt: now, revision: 1, pages };
    const summary = {
      id: docId,
      title,
      updatedAt: now,
      pageCount: pages.length,
      coverThumbnail: docBlob1,
      ocrTexts: ['교정한 텍스트', '자동 인식'],
      ocrPages: [{ number: 1, id: 'page-1', text: '교정한 텍스트' }, { number: 2, id: 'page-2', text: '자동 인식' }],
      revision: 1,
    };

    await new Promise((resolve, reject) => {
      const tx = db.transaction(['documents', 'summaries', 'sources'], 'readwrite');
      tx.objectStore('documents').put(doc);
      tx.objectStore('summaries').put(summary);
      for (const source of sources) tx.objectStore('sources').put(source);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    return docId;
  }, { title });
}

async function readDbState(page, docId) {
  return page.evaluate(async (id) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('skunk-scan');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['documents', 'sources'], 'readonly');
    const doc = await new Promise((resolve, reject) => {
      const req = tx.objectStore('documents').get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const sourceKeys = await new Promise((resolve, reject) => {
      const req = tx.objectStore('sources').getAllKeys();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const sources = {};
    for (const key of sourceKeys) {
      const record = await new Promise((resolve, reject) => {
        const req = tx.objectStore('sources').get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      sources[key] = { turns: record.settings.turns, mode: record.settings.mode };
    }
    db.close();
    return {
      revision: doc?.revision,
      pages: (doc?.pages ?? []).map((item) => ({
        id: item.id,
        sourceId: item.sourceId,
        side: item.side,
        width: item.width,
        height: item.height,
        ocr: item.ocr,
        preservedOcr: item.preservedOcr ?? null,
      })),
      sources,
    };
  }, docId);
}

test('multi-page selection supports shift-click, batch rotate with book spread and OCR preservation, batch delete, Escape exit, and mobile layout', { timeout: 120_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ serviceWorkers: 'block' });
  t.after(async () => {
    await context.close();
  });
  const page = await context.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  const docId = await seedMultiPageDocument(page);
  await page.reload();
  await page.locator('.document-card-open', { hasText: '강의 노트' }).click();
  await page.getByRole('heading', { name: '강의 노트' }).waitFor();

  const toggle = page.getByRole('button', { name: '선택', exact: true });
  await toggle.click();
  const doneButton = page.getByRole('button', { name: '완료', exact: true });
  await doneButton.waitFor();
  assert.equal(await page.locator('[data-page-selection-count]').textContent(), '0장 선택됨');
  assert.equal(await page.getByRole('button', { name: '왼쪽 회전' }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: '오른쪽 회전' }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: /선택 삭제/ }).isDisabled(), true);

  await page.getByRole('checkbox', { name: /1페이지/ }).click();
  await page.getByRole('checkbox', { name: /4페이지/ }).click({ modifiers: ['Shift'] });
  assert.equal(await page.locator('[data-page-selection-count]').textContent(), '4장 선택됨');
  assert.equal(await page.getByRole('checkbox', { name: /2페이지/ }).isChecked(), true);
  assert.equal(await page.getByRole('checkbox', { name: /3페이지/ }).isChecked(), true);
  assert.equal(await page.getByRole('checkbox', { name: /4페이지/ }).isChecked(), true);
  assert.equal(await page.getByRole('checkbox', { name: /5페이지/ }).isChecked(), false);

  await page.getByRole('button', { name: '오른쪽 회전' }).click();
  await page.getByText('4장을 오른쪽으로 회전했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.').waitFor();

  const afterRotate = await readDbState(page, docId);
  assert.equal(afterRotate.revision, 2);
  assert.equal(afterRotate.sources['src-1'].turns, 1);
  assert.equal(afterRotate.sources['src-2'].turns, 1);
  assert.equal(afterRotate.sources['src-book'].turns, 1);
  assert.equal(afterRotate.sources['src-3'].turns, 0);
  assert.equal(afterRotate.pages[0].ocr, null);
  assert.equal(afterRotate.pages[0].preservedOcr?.text, '교정한 텍스트');
  assert.equal(afterRotate.pages[1].ocr, null);
  assert.equal(afterRotate.pages[1].preservedOcr, null);
  assert.ok(afterRotate.pages[0].width > afterRotate.pages[0].height);
  assert.equal(await page.locator('[data-page-selection-count]').textContent(), '4장 선택됨');

  await page.getByRole('button', { name: '선택 해제' }).click();
  assert.equal(await page.locator('[data-page-selection-count]').textContent(), '0장 선택됨');
  await page.getByRole('checkbox', { name: /3페이지/ }).click();
  await page.getByRole('button', { name: '왼쪽 회전' }).click();
  await page.getByText('2장을 왼쪽으로 회전했어요. 같은 양면 스캔의 1장도 함께 회전했어요.').waitFor();
  const afterBookSiblingRotate = await readDbState(page, docId);
  assert.equal(afterBookSiblingRotate.revision, 3);
  assert.equal(afterBookSiblingRotate.sources['src-book'].turns, 0);

  await page.getByRole('button', { name: '선택 해제' }).click();
  await page.getByRole('checkbox', { name: /1페이지/ }).click();
  await page.getByRole('checkbox', { name: /2페이지/ }).click();
  await page.getByRole('checkbox', { name: /3페이지/ }).click();
  await page.getByRole('button', { name: '선택 삭제 (3)' }).click();
  const confirmDialog = page.getByRole('dialog', { name: '선택한 3장을 삭제할까요?' });
  await confirmDialog.waitFor();
  assert.match(await confirmDialog.textContent(), /선택한 3장과 인식한 텍스트가 삭제됩니다/);
  await confirmDialog.getByRole('button', { name: '3장 삭제' }).click();
  await confirmDialog.waitFor({ state: 'hidden' });
  await page.getByText('3장을 삭제했어요.').waitFor();

  const afterDelete = await readDbState(page, docId);
  assert.equal(afterDelete.revision, 4);
  assert.deepEqual(afterDelete.pages.map((item) => item.id), ['page-4', 'page-5']);
  assert.equal('src-1' in afterDelete.sources, false);
  assert.equal('src-2' in afterDelete.sources, false);
  assert.equal('src-book' in afterDelete.sources, true);
  assert.equal('src-3' in afterDelete.sources, true);

  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '선택', exact: true }).waitFor();
  assert.equal(await page.locator('[data-page-selection-strip]').count(), 0);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '선택', exact: true }).click();
  await page.getByRole('checkbox', { name: /1페이지/ }).click();
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  assert.equal(mobileOverflow, false);

  await page.getByRole('button', { name: '전체 선택' }).click();
  await page.getByRole('button', { name: '선택 삭제 (2)' }).click();
  const deleteAllDialog = page.getByRole('dialog', { name: '선택한 2장을 삭제할까요?' });
  await deleteAllDialog.waitFor();
  await deleteAllDialog.getByRole('button', { name: '2장 삭제' }).click();
  await deleteAllDialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: '페이지가 없어요' }).waitFor();
  assert.equal(await page.locator('[data-page-selection-strip]').count(), 0);
  assert.equal(await page.locator('[data-action="toggle-page-selection"]').count(), 0);

  assert.deepEqual(errors, []);
});
