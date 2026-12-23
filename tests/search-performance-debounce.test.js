import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { SEARCH_EXCERPT_LIMIT, searchIndexFor, searchWithIndex } from '../src/store.js';
import { searchHitsKey, searchHitsMarkup } from '../src/views.js';

function syntheticSummaries(docCount = 100, pagesPerDoc = 10) {
  const summaries = [];
  for (let docIndex = 0; docIndex < docCount; docIndex += 1) {
    const pages = [];
    for (let pageIndex = 0; pageIndex < pagesPerDoc; pageIndex += 1) {
      const filler = `문서 ${docIndex} 페이지 ${pageIndex} 본문 텍스트입니다. `.repeat(45);
      pages.push({
        id: `d${docIndex}-p${pageIndex + 1}`,
        number: pageIndex + 1,
        text: `${filler}표식-${docIndex}-${pageIndex + 1}`,
      });
    }
    summaries.push({
      id: `doc-${docIndex}`,
      title: `합성 문서 ${docIndex}`,
      ocrPages: pages,
      ocrTexts: pages.map((page) => page.text),
    });
  }
  return summaries;
}

test('searchWithIndex defers mapForData and excerpt generation for hidden extraHits until accessed', () => {
  const summaries = syntheticSummaries(100, 10);
  const indexes = summaries.map((summary) => searchIndexFor(summary));
  const results = indexes.map((index) => searchWithIndex(index, '문'));

  let mappedVisible = 0;
  let unmappedHidden = 0;
  for (let docIndex = 0; docIndex < indexes.length; docIndex += 1) {
    const index = indexes[docIndex];
    const result = results[docIndex];
    assert.equal(result.ocrMatches, true);
    assert.equal(result.excerpts.length, SEARCH_EXCERPT_LIMIT);
    assert.equal(result.excerpts.omittedCount, 5);
    for (let pageIndex = 0; pageIndex < SEARCH_EXCERPT_LIMIT; pageIndex += 1) {
      assert.equal(index.pages[pageIndex].data.mapChecked, true);
      mappedVisible += 1;
    }
    for (let pageIndex = SEARCH_EXCERPT_LIMIT; pageIndex < index.pages.length; pageIndex += 1) {
      assert.equal(index.pages[pageIndex].data.mapChecked, false);
      assert.equal(index.pages[pageIndex].data.starts, null);
      unmappedHidden += 1;
    }
  }
  assert.equal(mappedVisible, 500);
  assert.equal(unmappedHidden, 500);

  const firstIndex = indexes[0];
  const firstResult = results[0];
  const firstExtra = firstResult.excerpts.extraHits;
  assert.equal(firstExtra.length, 5);
  assert.deepEqual(
    firstExtra.map((hit) => [hit.pageId, hit.pageNumber]),
    [
      ['d0-p6', 6],
      ['d0-p7', 7],
      ['d0-p8', 8],
      ['d0-p9', 9],
      ['d0-p10', 10],
    ],
  );
  for (let pageIndex = SEARCH_EXCERPT_LIMIT; pageIndex < firstIndex.pages.length; pageIndex += 1) {
    assert.equal(firstIndex.pages[pageIndex].data.mapChecked, true);
    assert.match(firstExtra[pageIndex - SEARCH_EXCERPT_LIMIT].excerpt, /문서 0 페이지/);
  }
  assert.equal(firstResult.excerpts.extraHits, firstExtra);
  assert.equal(indexes[1].pages[SEARCH_EXCERPT_LIMIT].data.mapChecked, false);
});

test('searchHitsMarkup reads extraHits only when expanded', () => {
  let reads = 0;
  const matches = Array.from({ length: SEARCH_EXCERPT_LIMIT }, (_, index) => ({
    pageId: `p-${index + 1}`,
    pageNumber: index + 1,
    excerpt: `검색어 ${index + 1}`,
  }));
  Object.defineProperty(matches, 'omittedCount', { value: 2 });
  Object.defineProperty(matches, 'extraHits', {
    get() {
      reads += 1;
      return [
        { pageId: 'p-6', pageNumber: 6, excerpt: '검색어 6' },
        { pageId: 'p-7', pageNumber: 7, excerpt: '검색어 7' },
      ];
    },
  });
  const doc = { id: 'doc-lazy', title: '지연 문서', matches };

  const collapsedKey = searchHitsKey(doc, new Set());
  const collapsed = searchHitsMarkup(doc, new Set());
  assert.equal(reads, 0);
  assert.match(collapsed, /외 2페이지/);
  assert.doesNotMatch(collapsed, /data-page="p-6"/);

  const expandedKey = searchHitsKey(doc, new Set(['doc-lazy']));
  assert.equal(reads, 1);
  assert.notEqual(collapsedKey, expandedKey);

  const expanded = searchHitsMarkup(doc, new Set(['doc-lazy']));
  assert.equal(reads, 2);
  assert.match(expanded, /접기 \(2페이지\)/);
  assert.match(expanded, /data-page="p-6"/);
  assert.match(expanded, /data-page="p-7"/);

  const plainMatches = Array.from({ length: SEARCH_EXCERPT_LIMIT }, (_, index) => ({
    pageId: `q-${index + 1}`,
    pageNumber: index + 1,
    excerpt: `항목 ${index + 1}`,
  }));
  plainMatches.extraHits = [
    { pageId: 'q-6', pageNumber: 6, excerpt: '항목 6' },
    { pageId: 'q-7', pageNumber: 7, excerpt: '항목 7' },
  ];
  const plainDoc = { id: 'doc-plain', title: '직접 구성 문서', matches: plainMatches };
  const plainCollapsed = searchHitsMarkup(plainDoc, new Set());
  assert.match(plainCollapsed, /외 2페이지/);
  assert.notEqual(searchHitsKey(plainDoc, new Set()), searchHitsKey({ ...plainDoc, matches: plainMatches.slice() }, new Set()));

  let inlineGetterReads = 0;
  const inlineMatches = Array.from({ length: SEARCH_EXCERPT_LIMIT + 2 }, (_, index) => ({
    pageId: `r-${index + 1}`,
    pageNumber: index + 1,
    excerpt: `인라인 ${index + 1}`,
  }));
  Object.defineProperty(inlineMatches, 'extraHits', {
    get() {
      inlineGetterReads += 1;
      return [{ pageId: 'r-99', pageNumber: 99, excerpt: '미사용' }];
    },
  });
  const inlineDoc = { id: 'doc-inline', title: '인라인 문서', matches: inlineMatches };
  const inlineExpandedKey = searchHitsKey(inlineDoc, new Set(['doc-inline']));
  const inlineExpandedMarkup = searchHitsMarkup(inlineDoc, new Set(['doc-inline']));
  assert.equal(inlineGetterReads, 0);
  assert.notEqual(inlineExpandedKey, searchHitsKey(inlineDoc, new Set()));
  assert.match(inlineExpandedMarkup, /data-page="r-7"/);
  assert.doesNotMatch(inlineExpandedMarkup, /data-page="r-99"/);
});

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-search-debounce-'));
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

test('search input debounces rapid typing, cancels on clear/sort, and skips redundant card moves', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  await page.locator('#document-search').waitFor();

  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 10;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const specs = [
      { id: 'doc-1', title: '가나다 문서', updatedAt: 5000, token: 'abcde', pageCount: 8 },
      { id: 'doc-2', title: '나다라 문서', updatedAt: 4000, token: 'abcd', pageCount: 2 },
      { id: 'doc-3', title: '다라마 문서', updatedAt: 3000, token: 'abc', pageCount: 2 },
      { id: 'doc-4', title: '라마바 문서', updatedAt: 2000, token: 'ab', pageCount: 2 },
      { id: 'doc-5', title: '마바사 문서', updatedAt: 1000, token: 'a', pageCount: 2 },
    ];
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['documents', 'summaries'], 'readwrite');
      for (const spec of specs) {
        const pages = Array.from({ length: spec.pageCount }, (_, index) => ({
          id: `${spec.id}-p${index + 1}`,
          sourceId: `${spec.id}-s${index + 1}`,
          side: 0,
          width: 8,
          height: 10,
          image: blob,
          ocr: { text: `${spec.title} ${spec.token} ${index + 1}페이지 본문`, lines: [] },
        }));
        tx.objectStore('documents').put({
          id: spec.id,
          title: spec.title,
          createdAt: 1000,
          updatedAt: spec.updatedAt,
          revision: 1,
          pages,
        });
        tx.objectStore('summaries').put({
          id: spec.id,
          title: spec.title,
          updatedAt: spec.updatedAt,
          pageCount: spec.pageCount,
          coverThumbnail: blob,
          ocrTexts: pages.map((item) => item.ocr.text),
          ocrPages: pages.map((item, index) => ({ id: item.id, number: index + 1, text: item.ocr.text })),
          revision: 1,
        });
      }
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  });

  await page.reload();
  await page.locator('.document-card[data-doc-id="doc-5"]').waitFor();

  await page.evaluate(() => {
    window.__countUpdates = [];
    const countNode = document.querySelector('#doc-count');
    new MutationObserver(() => {
      window.__countUpdates.push(countNode.textContent);
    }).observe(countNode, { childList: true, characterData: true, subtree: true });

    window.__gridMutations = [];
    const grid = document.querySelector('.document-grid');
    window.__gridObserver = new MutationObserver((records) => {
      for (const record of records) {
        window.__gridMutations.push({
          added: [...record.addedNodes].map((node) => node.dataset?.docId),
          removed: [...record.removedNodes].map((node) => node.dataset?.docId),
        });
      }
    });
    window.__gridObserver.observe(grid, { childList: true });
  });

  const searchInput = page.locator('#document-search');
  const countRightAfterBurst = await page.evaluate(() => {
    const input = document.querySelector('#document-search');
    input.focus();
    for (const value of ['a', 'ab', 'abc', 'abcd', 'abcde']) {
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return document.querySelector('#doc-count')?.textContent;
  });

  assert.equal(countRightAfterBurst, '5개');
  await page.waitForFunction(() => document.querySelector('#doc-count')?.textContent === '1개');

  const countUpdates = await page.evaluate(() => window.__countUpdates);
  assert.deepEqual(countUpdates, ['1개']);

  const gridMutationsAfterFilter = await page.evaluate(() => window.__gridMutations);
  const doc1Touched = gridMutationsAfterFilter.some(
    (entry) => entry.added.includes('doc-1') || entry.removed.includes('doc-1'),
  );
  assert.equal(doc1Touched, false);

  const toggle = page.locator('button[data-action="toggle-search-hits"][data-id="doc-1"]');
  await toggle.waitFor();
  assert.equal(await toggle.textContent(), '외 3페이지');
  await toggle.focus();
  await page.keyboard.press('Enter');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('.search-hits button[data-page]').count(), 8);
  assert.equal(await toggle.evaluate((el) => document.activeElement === el), true);

  await page.evaluate(() => {
    const input = document.querySelector('#document-search');
    input.value = 'abcd';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('button[data-action="toggle-search-hits"][data-id="doc-1"]').click();
  });
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#doc-count').textContent(), '2개');
  await page.waitForTimeout(220);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');

  await searchInput.fill('');
  assert.equal(await page.locator('#doc-count').textContent(), '5개');

  await page.evaluate(() => {
    window.__gridMutations = [];
  });
  await searchInput.fill('문서');
  await page.locator('.document-card[data-doc-id="doc-1"] .search-hits').waitFor();
  const sameOrderMutations = await page.evaluate(() => window.__gridMutations);
  assert.deepEqual(sameOrderMutations, []);

  await page.evaluate(() => {
    window.__cardsBeforeSort = new Map(
      [...document.querySelectorAll('.document-card')].map((node) => [node.dataset.docId, node]),
    );
  });
  await page.locator('#document-sort').selectOption('oldest');
  assert.deepEqual(
    await page.locator('.document-card').evaluateAll((nodes) => nodes.map((node) => node.dataset.docId)),
    ['doc-5', 'doc-4', 'doc-3', 'doc-2', 'doc-1'],
  );
  assert.equal(
    await page.evaluate(() => [...document.querySelectorAll('.document-card')].every(
      (node) => window.__cardsBeforeSort.get(node.dataset.docId) === node,
    )),
    true,
  );
  await page.locator('#document-sort').selectOption('newest');
  assert.deepEqual(
    await page.locator('.document-card').evaluateAll((nodes) => nodes.map((node) => node.dataset.docId)),
    ['doc-1', 'doc-2', 'doc-3', 'doc-4', 'doc-5'],
  );

  const immediateSortResult = await page.evaluate(() => {
    const input = document.querySelector('#document-search');
    input.focus();
    input.value = '없는검색어';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const beforeSort = document.querySelector('#doc-count')?.textContent;
    const sortSelect = document.querySelector('#document-sort');
    sortSelect.value = 'oldest';
    sortSelect.dispatchEvent(new Event('change', { bubbles: true }));
    const afterSort = document.querySelector('#doc-count')?.textContent;
    return { beforeSort, afterSort };
  });
  assert.equal(immediateSortResult.beforeSort, '5개');
  assert.equal(immediateSortResult.afterSort, '0개');
  await page.locator('button[data-action="clear-search"]').click();
  assert.equal(await page.locator('#doc-count').textContent(), '5개');
  assert.deepEqual(
    await page.locator('.document-card').evaluateAll((nodes) => nodes.map((node) => node.dataset.docId)),
    ['doc-5', 'doc-4', 'doc-3', 'doc-2', 'doc-1'],
  );

  await searchInput.fill('abcde');
  await page.waitForFunction(() => document.querySelector('#doc-count')?.textContent === '1개');
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  await page.evaluate(() => {
    const input = document.querySelector('#document-search');
    input.value = '문서';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.document-card-open[data-id="doc-1"]').click();
  });
  await page.locator('[data-document-title]').waitFor();
  await page.locator('button.back-link[data-action="home"]').click();
  await page.locator('#document-search').waitFor();
  assert.equal(await page.locator('#document-search').inputValue(), '문서');
  assert.equal(await page.locator('#doc-count').textContent(), '5개');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');

  assert.deepEqual(errors, []);
});
