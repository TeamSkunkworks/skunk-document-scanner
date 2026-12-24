import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { searchExcerpts } from '../src/store.js';
import { libraryResults } from '../src/views.js';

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

test('libraryResults renders accessible toggle button and expands remaining matches', () => {
  const ocrPages = Array.from({ length: 7 }, (_, index) => ({
    id: `p-${index + 1}`,
    number: index + 1,
    text: `본문 ${index + 1} 검색어 포함`,
  }));
  const matches = searchExcerpts({ ocrPages }, '검색어');
  const docs = [{
    id: 'doc-1',
    title: '긴 문서',
    updatedAt: 1000,
    pageCount: 7,
    cover: null,
    ocrTexts: ocrPages.map((page) => page.text),
    matches,
  }];

  const collapsedHtml = libraryResults(docs, '검색어', () => '');
  assert.match(collapsedHtml, /<button type="button" class="search-hits-toggle" data-action="toggle-search-hits" data-id="doc-1" aria-expanded="false" aria-label="외 2페이지, 긴 문서 검색 결과 더 보기">외 2페이지<\/button>/);
  assert.doesNotMatch(collapsedHtml, /data-page="p-6"/);
  assert.doesNotMatch(collapsedHtml, /data-page="p-7"/);

  const expandedHtml = libraryResults(docs, '검색어', () => '', new Set(['doc-1']));
  assert.match(expandedHtml, /data-page="p-6"/);
  assert.match(expandedHtml, /data-page="p-7"/);
  assert.match(expandedHtml, /<button type="button" class="search-hits-toggle" data-action="toggle-search-hits" data-id="doc-1" aria-expanded="true" aria-label="접기 \(2페이지\), 긴 문서 검색 결과">접기 \(2페이지\)<\/button>/);
});

test('expanding "외 N페이지" via keyboard shows remaining snippets and opens the clicked page', async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  const page = await context.newPage();

  await page.goto(origin);
  await page.locator('#document-search').waitFor();

  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 10;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const pages = Array.from({ length: 7 }, (_, index) => ({
      id: `p-${index + 1}`,
      sourceId: `src-${index + 1}`,
      side: 0,
      width: 8,
      height: 10,
      image: blob,
      ocr: { text: `테스트 ${index + 1}번째 확장검색어 문장`, lines: [] },
    }));
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['documents', 'summaries'], 'readwrite');
      tx.objectStore('documents').put({
        id: 'doc-expand',
        title: '확장 테스트 문서',
        createdAt: 1000,
        updatedAt: 2000,
        revision: 1,
        pages,
      });
      tx.objectStore('summaries').put({
        id: 'doc-expand',
        title: '확장 테스트 문서',
        updatedAt: 2000,
        pageCount: 7,
        cover: blob,
        ocrTexts: pages.map((item) => item.ocr.text),
        ocrPages: pages.map((item, index) => ({ id: item.id, number: index + 1, text: item.ocr.text })),
        revision: 1,
      });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  });

  await page.reload();
  await page.fill('#document-search', '확장검색어');

  const toggle = page.locator('button[data-action="toggle-search-hits"][data-id="doc-expand"]');
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await toggle.textContent(), '외 2페이지');
  assert.equal(await page.locator('.search-hits button[data-page]').count(), 5);

  await toggle.focus();
  await page.keyboard.press('Enter');

  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await toggle.textContent(), '접기 (2페이지)');
  assert.equal(await page.locator('.search-hits button[data-page]').count(), 7);
  assert.equal(await toggle.evaluate((el) => document.activeElement === el), true);

  await page.locator('.search-hits button[data-page="p-7"]').click();
  await page.locator('.page-counter').waitFor();
  assert.equal(await page.locator('.page-counter').textContent(), '7 / 7');
});
