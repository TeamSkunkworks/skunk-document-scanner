import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-search-expand-'));
  const outDir = join(work, 'site');
  let server;
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server) await new Promise((resolve) => {
      server.httpServer.close(resolve);
      server.httpServer.closeAllConnections();
    });
    await rm(work, { recursive: true, force: true });
  });
  await build({ logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  return { browser, origin };
}

test('long OCR search results wrap on mobile and remain keyboard accessible', async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto(origin);
  await page.locator('#document-search').waitFor();
  await page.evaluate(async () => {
    const text = 'https://example.com/' + 'very_long_unbroken_token_'.repeat(10);
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['documents', 'summaries'], 'readwrite');
      const pages = [{ id: 'p-1', sourceId: 's-1', side: 0, width: 8, height: 10, image: new Blob(), ocr: { text, lines: [] } }];
      tx.objectStore('documents').put({ id: 'doc-wrap', title: '검색 문서', createdAt: 1000, updatedAt: 2000, revision: 1, pages });
      tx.objectStore('summaries').put({ id: 'doc-wrap', title: '검색 문서', updatedAt: 2000, pageCount: 1, ocrTexts: [text], ocrPages: [{ id: 'p-1', number: 1, text }], revision: 1 });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  });
  await page.reload();
  await page.fill('#document-search', 'very_long');
  const button = page.locator('.search-hits button[data-page="p-1"]');
  await button.waitFor();
  const dimensions = await button.evaluate((el) => {
    const card = el.closest('.document-card');
    return { documentWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth, cardScroll: card.scrollWidth, cardWidth: card.clientWidth, buttonScroll: el.scrollWidth, buttonWidth: el.clientWidth, buttonHeight: el.clientHeight, lineHeight: parseFloat(getComputedStyle(el).lineHeight) };
  });
  assert.ok(dimensions.documentWidth <= dimensions.viewportWidth);
  assert.ok(dimensions.cardScroll <= dimensions.cardWidth);
  assert.ok(dimensions.buttonScroll <= dimensions.buttonWidth);
  assert.ok(dimensions.buttonHeight > dimensions.lineHeight * 2);
  await button.focus();
  assert.equal(await button.evaluate((el) => el.matches(':focus-visible')), true);
  await page.keyboard.press('Enter');
  await page.locator('.page-counter').waitFor();
  assert.equal(await page.locator('.page-counter').textContent(), '1 / 1');
});
