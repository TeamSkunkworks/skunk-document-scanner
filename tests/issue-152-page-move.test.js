import assert from 'node:assert/strict';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { preview } from './test-vite.js';

async function storedFixture(page, seed = false) {
  return page.evaluate(async (seed) => {
    const requestResult = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await requestResult(indexedDB.open('skunk-scan'));
    try {
      const id = 'page-move-doc';
      const stores = ['documents', 'summaries', 'sources'];
      if (seed) {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 8;
        const image = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        const pages = Array.from({ length: 10 }, (_, index) => ({
          id: `page-${index + 1}`, sourceId: `source-${index + 1}`, side: 0,
          image, width: 8, height: 8, ocr: { text: `텍스트 ${index + 1}`, lines: [] },
        }));
        const tx = db.transaction(stores, 'readwrite');
        const done = new Promise((resolve, reject) => {
          tx.oncomplete = resolve;
          tx.onabort = () => reject(tx.error);
        });
        const title = '페이지 이동 문서';
        tx.objectStore('documents').put({ id, title, revision: 1, createdAt: 1, updatedAt: 1, pages });
        tx.objectStore('summaries').put({
          id, title, revision: 1, updatedAt: 1, pageCount: pages.length, cover: image,
          ocrTexts: pages.map((item) => item.ocr.text),
          ocrPages: pages.map((item, index) => ({ id: item.id, number: index + 1, text: item.ocr.text })),
        });
        for (const item of pages) {
          tx.objectStore('sources').put({ id: item.sourceId, blob: new Blob([item.sourceId, image], { type: image.type }) });
        }
        await done;
      }
      const tx = db.transaction(stores);
      const [doc, summary, sources] = await Promise.all([
        requestResult(tx.objectStore('documents').get(id)),
        requestResult(tx.objectStore('summaries').get(id)),
        requestResult(tx.objectStore('sources').getAll()),
      ]);
      const originals = await Promise.all(sources.map(async ({ id, blob }) => ({
        id, type: blob.type, bytes: Array.from(new Uint8Array(await blob.arrayBuffer())),
      })));
      return {
        revision: summary.revision,
        updatedAt: summary.updatedAt,
        pages: doc.pages.map(({ id, sourceId, ocr }) => ({ id, sourceId, ocr })),
        ocrPages: summary.ocrPages,
        originals,
      };
    } finally {
      db.close();
    }
  }, seed);
}

test('keyboard page moves persist in one revision and preserve source and OCR data', { timeout: 90_000 }, async (t) => {
  const server = await preview({ logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => new Promise((resolve) => {
    server.httpServer.close(resolve);
    server.httpServer.closeAllConnections();
  }));
  const browser = await launchChromium();
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  const initial = await storedFixture(page, true);
  await page.reload();
  await page.locator('.document-card-open[data-id="page-move-doc"]').press('Enter');
  const rows = page.locator('.page-row');
  const selected = page.locator('.page-row[aria-current="true"]');
  const input = page.getByRole('spinbutton', { name: '이동할 페이지 번호' });
  const rowIds = () => rows.evaluateAll((items) => items.map((item) => item.dataset.id));
  const moveTo = async (position) => {
    await input.fill(position);
    await input.press('Enter');
  };

  await rows.last().press('Enter');
  await moveTo('2');
  await selected.filter({ hasText: '2페이지' }).waitFor();
  assert.equal(await selected.getAttribute('data-id'), 'page-10');
  assert.equal(await selected.evaluate((item) => item === document.activeElement), true);
  const firstMove = [initial.pages[0], initial.pages[9], ...initial.pages.slice(1, 9)];
  const firstSaved = await storedFixture(page);
  assert.equal(firstSaved.revision, initial.revision + 1);
  assert.deepEqual(firstSaved.pages, firstMove);
  await page.reload();
  await rows.last().waitFor();
  assert.deepEqual(await rowIds(), firstMove.map((item) => item.id));

  await rows.first().press('Enter');
  await moveTo('10');
  await selected.filter({ hasText: '10페이지' }).waitFor();
  const secondMove = [...firstMove.slice(1), firstMove[0]];
  const secondSaved = await storedFixture(page);
  assert.equal(secondSaved.revision, initial.revision + 2);
  assert.deepEqual(secondSaved.pages, secondMove);
  assert.deepEqual(secondSaved.originals, initial.originals);
  assert.deepEqual(secondSaved.ocrPages, secondMove.map((item, index) => ({
    id: item.id, number: index + 1, text: item.ocr.text,
  })));

  for (const invalid of ['0', '11', '2.5', '']) {
    await moveTo(invalid);
    await page.locator('[data-page-move-error]').filter({ hasText: '1부터 10까지의 정수를 입력해 주세요.' }).waitFor();
    assert.equal(await input.getAttribute('aria-invalid'), 'true');
    assert.deepEqual(await storedFixture(page), secondSaved);
  }
  await moveTo('10');
  assert.deepEqual(await storedFixture(page), secondSaved);
  await page.reload();
  await rows.last().waitFor();
  assert.deepEqual(await rowIds(), secondMove.map((item) => item.id));
});
