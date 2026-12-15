import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { normalized, openLibrary, pageThumbnail, searchExcerpts, searchIndexFor, searchWithIndex, summaryThumbnail } from '../src/store.js';
import { documentView, libraryResults } from '../src/views.js';

function folded(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s{2,}|[^\S ]/g, ' ');
}

function largeSummaries() {
  const summaries = [];
  for (let docIndex = 0; docIndex < 60; docIndex += 1) {
    const pages = [];
    for (let pageIndex = 0; pageIndex < 12; pageIndex += 1) {
      const filler = `문서 ${docIndex} 페이지 ${pageIndex} ＡＢＣ 검색 본문 문장입니다. `.repeat(28);
      const text = pageIndex === 5 ? `${filler} 공통표식${docIndex} 끝부분` : filler;
      pages.push({ id: `d${docIndex}-p${pageIndex}`, number: pageIndex + 1, text });
    }
    summaries.push({
      id: `doc-${docIndex}`,
      title: `대량 문서 ${docIndex}`,
      ocrPages: pages,
      ocrTexts: pages.map((page) => page.text),
    });
  }
  return summaries;
}

function bruteResult(summary, query) {
  const titleNeedle = normalized(String(query ?? '').trim());
  const needle = folded(query).trim();
  const hits = summary.ocrPages.filter((page) => folded(page.text).includes(needle)).map((page) => page.number);
  return {
    titleMatches: normalized(summary.title).includes(titleNeedle),
    ocrMatches: hits.length > 0,
    hits,
  };
}

function bestAverage(run, batches, callsPerBatch) {
  let best = Infinity;
  for (let batch = 0; batch < batches; batch += 1) {
    const started = performance.now();
    for (let call = 0; call < callsPerBatch; call += 1) run();
    best = Math.min(best, (performance.now() - started) / callsPerBatch);
  }
  return best;
}

test('search index is reused and matches brute force results on a large fixture', () => {
  const summaries = largeSummaries();
  for (const summary of summaries.slice(0, 3)) {
    assert.equal(searchIndexFor(summary), searchIndexFor(summary));
  }
  const queries = ['공통표식7', '문서 12 페이지 5', '검색 본문', '없는표식', 'abc 검색'];
  for (const query of queries) {
    for (const summary of summaries) {
      const result = searchWithIndex(searchIndexFor(summary), query);
      const expected = bruteResult(summary, query);
      assert.equal(result.titleMatches, expected.titleMatches, `${summary.id} title ${query}`);
      assert.equal(result.ocrMatches, expected.ocrMatches, `${summary.id} ocr ${query}`);
      assert.deepEqual(result.excerpts.map((hit) => hit.pageNumber), expected.hits.slice(0, 5), `${summary.id} hits ${query}`);
      assert.equal(result.excerpts.omittedCount, Math.max(0, expected.hits.length - result.excerpts.length));
    }
  }
  const hitSummary = summaries[7];
  const hit = searchWithIndex(searchIndexFor(hitSummary), '공통표식7').excerpts[0];
  assert.equal(hit.pageNumber, 6);
  assert.match(hit.excerpt, /공통표식7 끝부분$/);
});

test('repeated search queries reuse normalized data instead of renormalizing every page', () => {
  const summaries = largeSummaries();
  const queries = ['공통표식7', '문서 12 페이지 5', '검색 본문', '없는표식'];
  let cursor = 0;
  const nextQuery = () => queries[cursor++ % queries.length];
  for (const summary of summaries) searchWithIndex(searchIndexFor(summary), '공통표식7');
  let warmCursor = 0;
  const warmQuery = () => queries[warmCursor++ % queries.length];
  for (let call = 0; call < queries.length; call += 1) {
    const query = warmQuery();
    for (const summary of summaries) searchWithIndex(searchIndexFor(summary), query);
  }
  const legacyAverage = bestAverage(() => {
    const needle = folded(nextQuery()).trim();
    for (const summary of summaries) {
      for (const page of summary.ocrPages) folded(page.text).includes(needle);
    }
  }, 3, 5);
  const indexedAverage = bestAverage(() => {
    const query = nextQuery();
    for (const summary of summaries) searchWithIndex(searchIndexFor(summary), query);
  }, 3, 30);
  assert.ok(
    indexedAverage * 3 < legacyAverage,
    `expected indexed search to be at least 3x faster: legacy ${legacyAverage.toFixed(3)}ms indexed ${indexedAverage.toFixed(3)}ms`,
  );
});

test('search index rebuilds when a cached page text changes', () => {
  const summary = {
    ocrPages: [{ id: 'p1', number: 1, text: '처음 본문' }],
    ocrTexts: ['처음 본문'],
  };
  assert.equal(searchWithIndex(searchIndexFor(summary), '처음').ocrMatches, true);
  summary.ocrPages[0].text = '바뀐 본문 검색어';
  assert.equal(searchWithIndex(searchIndexFor(summary), '처음').ocrMatches, false);
  assert.equal(searchWithIndex(searchIndexFor(summary), '검색어').excerpts[0].excerpt, '바뀐 본문 검색어');
  summary.ocrPages[0] = { id: 'p2', number: 2, text: '교체된 검색어 본문' };
  const replaced = searchWithIndex(searchIndexFor(summary), '검색어');
  assert.equal(replaced.excerpts[0].pageId, 'p2');
  assert.equal(replaced.excerpts[0].pageNumber, 2);
});

test('search index maps decomposed hangul and final sigma excerpts back to original text', () => {
  const summary = {
    ocrPages: [
      { id: 'h', number: 1, text: '각 앞뒤 검색어 뒤문장' },
      { id: 's', number: 2, text: 'ΟΣ 검색어 문장입니다' },
    ],
  };
  assert.equal(searchExcerpts(summary, '각 앞뒤')[0].excerpt, '각 앞뒤 검색어 뒤문장');
  assert.equal(searchExcerpts(summary, 'ος 검색어')[0].excerpt, 'ΟΣ 검색어 문장입니다');
});

test('library and page list use thumbnails while the page preview keeps the full image', () => {
  const full = { tag: 'full' };
  const thumb = { tag: 'thumb' };
  const urlFor = (blob) => blob.tag;
  const selected = {
    id: 'p1',
    sourceId: 's1',
    side: 0,
    width: 1200,
    height: 1500,
    image: full,
    thumbnail: thumb,
    ocr: { text: '본문' },
  };
  const doc = { id: 'doc', title: '문서', updatedAt: 1, createdAt: 1, pages: [selected] };
  const card = libraryResults([{
    id: 'doc',
    title: '문서',
    updatedAt: 1,
    pageCount: 1,
    cover: full,
    coverThumbnail: thumb,
    ocrTexts: [],
    ocrPages: [{ id: 'p1', number: 1, text: '본문' }],
    matches: [],
  }], '', urlFor);
  assert.ok(card.includes('src="thumb"'));
  assert.equal(card.includes('src="full"'), false);
  const legacyCard = libraryResults([{
    id: 'doc',
    title: '문서',
    updatedAt: 1,
    pageCount: 1,
    cover: full,
    ocrTexts: ['본문'],
    matches: [],
  }], '', urlFor);
  assert.ok(legacyCard.includes('src="full"'));
  const pageHtml = documentView(doc, selected, urlFor);
  assert.ok(pageHtml.includes('<img src="full" width="1200" height="1500"'));
  assert.ok(pageHtml.includes('<span class="page-thumb"><img src="thumb"'));
  const legacySelected = { ...selected };
  delete legacySelected.thumbnail;
  const legacyDoc = { ...doc, pages: [legacySelected] };
  assert.ok(documentView(legacyDoc, legacySelected, urlFor).includes('<span class="page-thumb"><img src="full"'));
  assert.equal(summaryThumbnail({ cover: full, coverThumbnail: thumb }), thumb);
  assert.equal(summaryThumbnail({ cover: full }), full);
  assert.equal(pageThumbnail(selected), thumb);
  assert.equal(pageThumbnail(legacySelected), full);
});

function createIndexedDbMock() {
  const stores = new Map([
    ['documents', new Map()],
    ['summaries', new Map()],
    ['sources', new Map()],
  ]);
  function asyncRequest(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.();
      } catch (error) {
        req.error = error;
        req.onerror?.();
      }
    });
    return req;
  }
  const db = {
    version: 3,
    onversionchange: null,
    close() {},
    transaction(storeNames, mode = 'readonly') {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      const snapshot = mode === 'readwrite'
        ? new Map(names.map((name) => [name, new Map(stores.get(name))]))
        : null;
      let aborted = false;
      let pending = 0;
      let finalized = false;
      const tx = {
        error: null,
        oncomplete: null,
        onabort: null,
        abort() {
          if (aborted || finalized) return;
          aborted = true;
          if (snapshot) {
            for (const [name, copy] of snapshot) stores.set(name, copy);
          }
          queueMicrotask(() => tx.onabort?.());
        },
        objectStore(name) {
          const map = stores.get(name);
          const schedule = (fn) => {
            const req = { result: undefined, error: null, onsuccess: null, onerror: null };
            pending += 1;
            queueMicrotask(() => {
              if (aborted) return;
              try {
                req.result = fn();
                req.onsuccess?.();
              } catch (error) {
                req.error = error;
                req.onerror?.();
                tx.abort();
                return;
              }
              pending -= 1;
              if (pending === 0 && !aborted && !finalized) {
                finalized = true;
                tx.oncomplete?.();
              }
            });
            return req;
          };
          return {
            get: (key) => schedule(() => map.get(key)),
            getAll: () => schedule(() => Array.from(map.values())),
            put: (value) => schedule(() => {
              map.set(value.id, structuredClone(value));
              return value.id;
            }),
            delete: (key) => schedule(() => map.delete(key)),
          };
        },
      };
      return tx;
    },
  };
  const fakeIndexedDb = {
    open() {
      const req = asyncRequest(() => db);
      req.onupgradeneeded = null;
      req.onblocked = null;
      return req;
    },
  };
  return { fakeIndexedDb, stores };
}

function fakePage(id, { text = null, thumbnail = null } = {}) {
  return {
    id,
    sourceId: `${id}-source`,
    side: 0,
    width: 1200,
    height: 1500,
    image: { tag: `full-${id}` },
    ...(thumbnail ? { thumbnail } : {}),
    ocr: text ? { text, lines: [] } : null,
  };
}

test('modern summaries store only the cover thumbnail and append derives ocr texts from ocr pages', async (t) => {
  const previousIndexedDb = globalThis.indexedDB;
  const { fakeIndexedDb, stores } = createIndexedDbMock();
  globalThis.indexedDB = fakeIndexedDb;
  t.after(() => {
    globalThis.indexedDB = previousIndexedDb;
  });
  const library = await openLibrary();
  const thumb = { tag: 'thumb-1' };
  const { doc, summary } = await library.save({
    id: 'modern',
    title: '현대 문서',
    createdAt: 1,
    updatedAt: 1,
    pages: [fakePage('p1', { text: '현대 검색어 본문', thumbnail: thumb }), fakePage('p2')],
  });
  assert.equal(summary.coverThumbnail, thumb);
  assert.equal('cover' in summary, false);
  assert.deepEqual(summary.ocrTexts, ['현대 검색어 본문']);
  const stored = stores.get('summaries').get('modern');
  assert.equal('cover' in stored, false);
  assert.equal('ocrTexts' in stored, false);
  assert.deepEqual(stored.coverThumbnail, thumb);
  const listed = await library.list();
  assert.equal(summaryThumbnail(listed[0]).tag, 'thumb-1');
  assert.equal(listed[0].ocrPages[0].text, '현대 검색어 본문');
  const appended = await library.appendPages(doc, [fakePage('p3', { text: '추가 검색어', thumbnail: { tag: 'thumb-3' } })]);
  assert.deepEqual(appended.summary.ocrTexts, ['현대 검색어 본문', '추가 검색어']);
  assert.deepEqual(appended.summary.ocrPages.map((page) => page.number), [1, 3]);
  assert.equal(appended.summary.coverThumbnail.tag, 'thumb-1');
  const storedAfterAppend = stores.get('summaries').get('modern');
  assert.equal('cover' in storedAfterAppend, false);
  assert.equal('ocrTexts' in storedAfterAppend, false);
  assert.equal(storedAfterAppend.coverThumbnail.tag, 'thumb-1');
});

test('legacy cover fallback is preserved and cover thumbnail backfill does not touch the document', async (t) => {
  const previousIndexedDb = globalThis.indexedDB;
  const { fakeIndexedDb, stores } = createIndexedDbMock();
  globalThis.indexedDB = fakeIndexedDb;
  t.after(() => {
    globalThis.indexedDB = previousIndexedDb;
  });
  stores.get('documents').set('legacy', {
    id: 'legacy',
    title: '이전 문서',
    createdAt: 1,
    updatedAt: 1,
    revision: 2,
    pages: [fakePage('p1', { text: '이전 검색어' })],
  });
  stores.get('summaries').set('legacy', {
    id: 'legacy',
    title: '이전 문서',
    updatedAt: 1,
    pageCount: 1,
    cover: { tag: 'full-legacy' },
    ocrTexts: ['이전 검색어'],
    revision: 2,
  });
  const library = await openLibrary();
  const beforeDocument = structuredClone(stores.get('documents').get('legacy'));
  await library.setCoverThumbnail('legacy', 2, { tag: 'thumb-legacy' });
  const stored = stores.get('summaries').get('legacy');
  assert.deepEqual(stored.coverThumbnail, { tag: 'thumb-legacy' });
  assert.equal('cover' in stored, false);
  assert.deepEqual(stored.ocrTexts, ['이전 검색어']);
  assert.equal(stored.revision, 2);
  assert.deepEqual(stores.get('documents').get('legacy'), beforeDocument);
  await assert.rejects(
    () => library.setCoverThumbnail('legacy', 1, { tag: 'stale' }),
    /다른 탭에서 문서가 변경됐어요/,
  );
  const { summary } = await library.save({
    id: 'plain',
    title: '썸네일 없는 문서',
    createdAt: 1,
    updatedAt: 1,
    pages: [fakePage('q1', { text: '본문' })],
  });
  assert.equal(summary.cover.tag, 'full-q1');
  assert.equal(summary.coverThumbnail, undefined);
  assert.equal(stores.get('summaries').get('plain').cover.tag, 'full-q1');
});

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-library-perf-'));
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

async function seedLargeLibrary(page) {
  return page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1200;
    canvas.height = 1500;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#f7f5ee';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    let seed = 13;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let index = 0; index < 2600; index += 1) {
      const shade = 120 + Math.floor(random() * 120);
      ctx.fillStyle = `rgb(${shade},${shade + 20},${shade + 40})`;
      ctx.fillRect(random() * 1150, random() * 1450, 8 + random() * 70, 3 + random() * 24);
    }
    ctx.fillStyle = '#182a23';
    ctx.font = '32px sans-serif';
    ctx.fillText('공통검색어 대량 표지', 40, 60);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    const docs = [];
    const summaries = [];
    for (let index = 1; index <= 12; index += 1) {
      const id = `doc-${index}`;
      const title = `대량 문서 ${index}${index === 1 ? ' 유일검증토큰' : ''}`;
      const pages = [1, 2].map((number) => ({
        id: `${id}-p${number}`,
        sourceId: `${id}-s${number}`,
        side: 0,
        width: 1200,
        height: 1500,
        image: blob,
        ocr: { text: `${index}번째 문서 공통검색어 본문 ${number}페이지`, lines: [] },
      }));
      docs.push({ id, title, createdAt: 1, updatedAt: 100 + index, revision: 1, pages });
      summaries.push({
        id,
        title,
        updatedAt: 100 + index,
        pageCount: 2,
        cover: blob,
        ocrTexts: pages.map((page) => page.ocr.text),
        ocrPages: pages.map((page, pageIndex) => ({ id: page.id, number: pageIndex + 1, text: page.ocr.text })),
        revision: 1,
      });
    }
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['documents', 'summaries'], 'readwrite');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('대량 테스트 데이터를 저장하지 못했어요.'));
      for (const doc of docs) tx.objectStore('documents').put(doc);
      for (const summary of summaries) tx.objectStore('summaries').put(summary);
    });
    db.close();
    return { fullSize: blob.size, width: 1200, height: 1500 };
  });
}

async function readLibraryState(page, ids) {
  return page.evaluate(async (wanted) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const summaries = await new Promise((resolve, reject) => {
      const request = db.transaction('summaries').objectStore('summaries').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const firstDoc = await new Promise((resolve, reject) => {
      const request = db.transaction('documents').objectStore('documents').get('doc-1');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    const wantedSet = new Set(wanted);
    const thumbSummary = summaries.find((summary) => summary.id === 'doc-1');
    let thumbSize = 0;
    let thumbWidth = 0;
    let thumbHeight = 0;
    if (thumbSummary?.coverThumbnail) {
      const bitmap = await createImageBitmap(thumbSummary.coverThumbnail);
      thumbSize = thumbSummary.coverThumbnail.size;
      thumbWidth = bitmap.width;
      thumbHeight = bitmap.height;
      bitmap.close?.();
    }
    return {
      summaries: summaries.filter((summary) => wantedSet.has(summary.id)).map((summary) => ({
        id: summary.id,
        title: summary.title,
        hasThumbnail: Boolean(summary.coverThumbnail),
        hasCover: Boolean(summary.cover),
        firstOcrText: summary.ocrPages?.[0]?.text ?? null,
      })),
      thumbSize,
      thumbWidth,
      thumbHeight,
      firstDocImageSize: firstDoc?.pages?.[0]?.image?.size ?? 0,
      firstDocTitle: firstDoc?.title ?? null,
    };
  }, ids);
}

test('legacy library backfills small cover thumbnails, reuses cards while searching, and keeps full page preview resolution', { timeout: 120_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.__createdObjectUrls = [];
    window.__revokedObjectUrls = [];
    const createObjectURL = URL.createObjectURL.bind(URL);
    const revokeObjectURL = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (value) => {
      const url = createObjectURL(value);
      window.__createdObjectUrls.push({ url, size: value?.size ?? null });
      return url;
    };
    URL.revokeObjectURL = (url) => {
      window.__revokedObjectUrls.push(url);
      revokeObjectURL(url);
    };
  });
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  const seeded = await seedLargeLibrary(page);
  await page.reload();
  await page.locator('.document-card[data-doc-id="doc-1"]').waitFor();
  await page.locator('.document-card[data-doc-id="doc-12"]').waitFor();
  const ids = Array.from({ length: 12 }, (_, index) => `doc-${index + 1}`);
  let state = null;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    state = await readLibraryState(page, ids);
    if (state.summaries.length === 12 && state.summaries.every((summary) => summary.hasThumbnail && !summary.hasCover)) break;
    await page.waitForTimeout(250);
  }
  assert.equal(state.summaries.length, 12);
  assert.ok(state.summaries.every((summary) => summary.hasThumbnail && !summary.hasCover), JSON.stringify(state.summaries));
  assert.ok(state.thumbWidth > 0 && Math.max(state.thumbWidth, state.thumbHeight) <= 320, `thumbnail ${state.thumbWidth}x${state.thumbHeight}`);
  assert.ok(state.thumbSize > 0 && state.thumbSize < seeded.fullSize / 2, `full ${seeded.fullSize} thumb ${state.thumbSize}`);
  assert.equal(state.firstDocImageSize, seeded.fullSize);
  assert.equal(state.firstDocTitle, '대량 문서 1 유일검증토큰');
  assert.equal(state.summaries.find((summary) => summary.id === 'doc-1').firstOcrText, '1번째 문서 공통검색어 본문 1페이지');
  const coverUrlState = await page.evaluate(() => ({
    created: window.__createdObjectUrls,
    revoked: window.__revokedObjectUrls,
  }));
  const fullCoverUrls = coverUrlState.created.filter((item) => item.size === seeded.fullSize).map((item) => item.url);
  assert.ok(fullCoverUrls.length > 0);
  assert.ok(
    fullCoverUrls.some((url) => coverUrlState.revoked.includes(url)),
    'replaced legacy cover object urls should be revoked',
  );
  await page.evaluate(() => {
    window.__doc1Card = document.querySelector('.document-card[data-doc-id="doc-1"]');
    window.__doc2Card = document.querySelector('.document-card[data-doc-id="doc-2"]');
  });
  await page.getByRole('searchbox').fill('공통검색어');
  await page.locator('.search-hits button[data-page="doc-1-p2"]').waitFor();
  assert.equal(await page.evaluate(() => document.querySelector('.document-card[data-doc-id="doc-1"]') === window.__doc1Card), true);
  await page.getByRole('searchbox').fill('유일검증토큰');
  await page.locator('.document-card[data-doc-id="doc-2"]').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => document.querySelector('.document-card[data-doc-id="doc-1"]') === window.__doc1Card), true);
  await page.getByRole('searchbox').fill('');
  await page.locator('.document-card[data-doc-id="doc-2"]').waitFor();
  assert.equal(await page.evaluate(() => document.querySelector('.document-card[data-doc-id="doc-2"]') === window.__doc2Card), true);
  await page.locator('.document-card[data-doc-id="doc-1"] .document-card-open').click();
  await page.getByRole('heading', { name: '대량 문서 1 유일검증토큰' }).waitFor();
  await page.waitForFunction(() => document.querySelector('.page-preview img')?.naturalWidth === 1200, null, { timeout: 20000 });
  await page.waitForFunction(() => {
    const image = document.querySelector('.page-row img');
    return image && image.naturalWidth > 0 && image.naturalWidth <= 320;
  }, null, { timeout: 30000 });
  assert.equal(await page.evaluate(() => document.querySelector('.page-preview img').naturalWidth), 1200);
  const revokedBeforeHome = await page.evaluate(() => window.__revokedObjectUrls.length);
  await page.locator('.back-link').click();
  await page.locator('.document-card[data-doc-id="doc-1"]').waitFor();
  assert.ok(await page.evaluate(() => window.__revokedObjectUrls.length) > revokedBeforeHome);
  await page.waitForFunction(() => {
    const image = document.querySelector('.document-card[data-doc-id="doc-1"] .card-cover img');
    return image && image.naturalWidth > 0;
  });
  const doc1CoverUrl = await page.evaluate(() => document.querySelector('.document-card[data-doc-id="doc-1"] .card-cover img')?.src);
  await page.locator('.document-card[data-doc-id="doc-1"] .document-card-open').click();
  await page.getByRole('heading', { name: '대량 문서 1 유일검증토큰' }).waitFor();
  await page.waitForFunction(() => document.querySelector('.page-preview img')?.naturalWidth === 1200, null, { timeout: 20000 });
  await page.getByRole('button', { name: '문서 삭제' }).click();
  await page.getByRole('button', { name: '삭제', exact: true }).click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await page.locator('.document-card[data-doc-id="doc-1"]').waitFor({ state: 'detached' });
  assert.ok(doc1CoverUrl);
  await page.waitForFunction((url) => window.__revokedObjectUrls.includes(url), doc1CoverUrl, { timeout: 20000 });
  assert.deepEqual(errors, []);
});
