import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { openLibrary } from '../src/store.js';

function createIndexedDbMock() {
  const stores = new Map([
    ['documents', new Map()],
    ['summaries', new Map()],
    ['sources', new Map()],
  ]);
  const puts = [];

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
            pending += 1;
            const req = { result: undefined, error: null, onsuccess: null, onerror: null };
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
              puts.push({
                store: name,
                key: value.id,
                pagesLength: value.pages?.length ?? 0,
                pageIds: value.pageIds?.length ?? 0,
                jsonLength: JSON.stringify(value).length,
              });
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

  return { fakeIndexedDb, puts, stores };
}

function orderKey(docId, seq) {
  return `${docId}\0ord\0${String(seq).padStart(8, '0')}`;
}

function tailPut(entries) {
  return entries.find((entry) => entry.store === 'documents' && String(entry.key).endsWith('\0tail'));
}

function makePage(index, ocrText = null) {
  return {
    id: `page-${index}`,
    sourceId: `src-${index}`,
    side: 0,
    width: 800,
    height: 1000,
    image: { size: 1024, type: 'image/png', tag: `img-${index}` },
    ocr: ocrText ? { text: ocrText, lines: [] } : null,
  };
}

test('appendPages updates documents and summaries incrementally without iterating existing pages', async (t) => {
  const previousIndexedDb = globalThis.indexedDB;
  const { fakeIndexedDb, puts, stores } = createIndexedDbMock();
  globalThis.indexedDB = fakeIndexedDb;
  t.after(() => {
    globalThis.indexedDB = previousIndexedDb;
  });

  const library = await openLibrary();

  const smallDoc = {
    id: 'doc-small',
    title: '작은 문서',
    createdAt: 100,
    updatedAt: 100,
    pages: [makePage(1, '첫 페이지 텍스트')],
  };
  const { doc: savedSmall } = await library.save(smallDoc);

  const largePages = Array.from({ length: 80 }, (_, index) => makePage(index + 1, index === 0 ? '대용량 첫 검색어' : null));
  const { doc: savedLarge } = await library.save({
    id: 'doc-large',
    title: '큰 문서',
    createdAt: 100,
    updatedAt: 100,
    pages: largePages,
  });

  let smallIterations = 0;
  const trackedSmall = {
    ...savedSmall,
    pages: new Proxy(savedSmall.pages, {
      get(target, prop, receiver) {
        smallIterations += 1;
        return Reflect.get(target, prop, receiver);
      },
    }),
  };

  let largeIterations = 0;
  const trackedLarge = {
    ...savedLarge,
    pages: new Proxy(savedLarge.pages, {
      get(target, prop, receiver) {
        largeIterations += 1;
        return Reflect.get(target, prop, receiver);
      },
    }),
  };

  puts.length = 0;
  const smallAppend = await library.appendPages(trackedSmall, [makePage(2)], {
    source: { id: 'src-2', blob: { tag: 'raw-2' }, settings: {} },
  });
  const smallPuts = puts.splice(0, puts.length);

  const largeAppend = await library.appendPages(trackedLarge, [makePage(81)], {
    source: { id: 'src-81', blob: { tag: 'raw-81' }, settings: {} },
  });
  const largePuts = puts.splice(0, puts.length);

  assert.equal(smallIterations, 0);
  assert.equal(largeIterations, 0);
  assert.equal(smallPuts.length, largePuts.length);
  assert.equal(largePuts.filter((entry) => entry.store === 'documents').length, 2);
  assert.equal(largePuts.every((entry) => entry.pagesLength === 0), true);
  assert.equal(tailPut(smallPuts).pageIds, 0);
  assert.equal(tailPut(largePuts).pageIds, 0);
  assert.equal(tailPut(smallPuts).jsonLength, tailPut(largePuts).jsonLength);
  assert.equal(stores.get('documents').get('doc-large\0tail').pageIds, undefined);

  let cursor = smallAppend.doc;
  let previousTailLength = tailPut(smallPuts).jsonLength;
  for (let n = 0; n < 25; n += 1) {
    const appended = await library.appendPages(cursor, [makePage(500 + n)]);
    const batch = puts.splice(0, puts.length);
    const tail = tailPut(batch);
    assert.equal(batch.filter((entry) => entry.store === 'documents').length, 2);
    assert.equal(tail.pageIds, 0);
    assert.ok(tail.jsonLength <= previousTailLength + 1);
    previousTailLength = tail.jsonLength;
    cursor = appended.doc;
  }
  const grown = await library.get('doc-small');
  assert.equal(grown.pages.length, 27);
  assert.equal(grown.pages[0].id, 'page-1');
  assert.equal(grown.pages[1].id, 'page-2');
  assert.equal(grown.pages[26].id, 'page-524');
  await library.remove(grown);
  assert.equal(await library.get('doc-small'), undefined);
  assert.equal(stores.get('documents').has('doc-small\0tail'), false);
  assert.equal(stores.get('documents').has(orderKey('doc-small', 0)), false);

  assert.equal(smallAppend.summary.pageCount, 2);
  assert.equal(largeAppend.summary.pageCount, 81);
  assert.deepEqual(largeAppend.summary.ocrTexts, ['대용량 첫 검색어']);
  assert.deepEqual(largeAppend.summary.cover, largePages[0].image);

  const spreadAppend = await library.appendPages(
    largeAppend.doc,
    [makePage(82, '펼친 왼쪽'), makePage(83, '펼친 오른쪽')],
    { source: { id: 'src-spread', blob: { tag: 'raw-spread' }, settings: {} } },
  );
  assert.equal(spreadAppend.summary.pageCount, 83);
  assert.deepEqual(spreadAppend.summary.ocrTexts, ['대용량 첫 검색어', '펼친 왼쪽', '펼친 오른쪽']);

  const loaded = await library.get('doc-large');
  assert.equal(loaded.pages.length, 83);
  assert.equal(loaded.pages[0].id, 'page-1');
  assert.equal(loaded.pages[80].id, 'page-81');
  assert.equal(loaded.pages[81].id, 'page-82');
  assert.equal(loaded.pages[82].id, 'page-83');
  assert.equal(loaded.revision, 3);

  await assert.rejects(
    () => library.appendPages(largeAppend.doc, [makePage(84)], { source: { id: 'src-84', blob: {}, settings: {} } }),
    /다른 탭에서 문서가 변경됐어요/,
  );
  assert.equal((await library.get('doc-large')).pages.length, 83);
  assert.equal(stores.get('sources').has('src-84'), false);

  const { doc: resaved } = await library.save({ ...loaded, title: '이름 바꾼 큰 문서' });
  assert.equal(resaved.pages.length, 83);
  assert.equal(stores.get('documents').has('doc-large\0tail'), false);
  assert.equal(stores.get('documents').has(orderKey('doc-large', 0)), false);
  assert.equal(stores.get('documents').has('doc-large\0page\0page-81'), false);

  await library.remove(resaved);
  assert.equal(await library.get('doc-large'), undefined);
});

test('appendPages migrates a legacy pageIds tail once and keeps later appends fixed-size', async (t) => {
  const previousIndexedDb = globalThis.indexedDB;
  const { fakeIndexedDb, puts, stores } = createIndexedDbMock();
  globalThis.indexedDB = fakeIndexedDb;
  t.after(() => {
    globalThis.indexedDB = previousIndexedDb;
  });

  const documents = stores.get('documents');
  const summaries = stores.get('summaries');
  documents.set('legacy', {
    id: 'legacy', title: '이전 형식', createdAt: 1, updatedAt: 1, revision: 1, pages: [makePage(1)],
  });
  documents.set('legacy\0tail', {
    id: 'legacy\0tail', pageIds: ['page-2', 'page-3'], updatedAt: 1, revision: 1,
  });
  documents.set('legacy\0page\0page-2', { id: 'legacy\0page\0page-2', page: makePage(2, '둘째') });
  documents.set('legacy\0page\0page-3', { id: 'legacy\0page\0page-3', page: makePage(3) });
  summaries.set('legacy', {
    id: 'legacy', title: '이전 형식', updatedAt: 1, pageCount: 3, cover: makePage(1).image, ocrTexts: ['둘째'], revision: 1,
  });

  const library = await openLibrary();
  const loaded = await library.get('legacy');
  assert.deepEqual(loaded.pages.map((page) => page.id), ['page-1', 'page-2', 'page-3']);

  puts.length = 0;
  const appended = await library.appendPages(loaded, [makePage(4, '넷째')]);
  const tail = tailPut(puts);
  assert.equal(tail.pageIds, 0);
  assert.equal(documents.has('legacy\0page\0page-2'), false);
  assert.equal(documents.has('legacy\0page\0page-3'), false);
  assert.equal(documents.get(orderKey('legacy', 0)).page.id, 'page-2');
  assert.equal(documents.get(orderKey('legacy', 1)).page.id, 'page-3');
  assert.equal(documents.get(orderKey('legacy', 2)).page.id, 'page-4');
  assert.equal(documents.get('legacy\0tail').pageIds, undefined);
  assert.equal(documents.get('legacy\0tail').count, 3);
  assert.deepEqual(appended.summary.ocrTexts, ['둘째', '넷째']);

  const migrated = await library.get('legacy');
  assert.deepEqual(migrated.pages.map((page) => page.id), ['page-1', 'page-2', 'page-3', 'page-4']);

  puts.length = 0;
  await library.appendPages(appended.doc, [makePage(5)]);
  const followUp = puts.splice(0, puts.length);
  assert.equal(followUp.filter((entry) => entry.store === 'documents').length, 2);
  assert.equal(tailPut(followUp).pageIds, 0);
  assert.equal((await library.get('legacy')).pages.at(-1).id, 'page-5');
});

test('multi-file and book-spread import persists incrementally with constant per-file DB writes', { timeout: 30_000 }, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-scan-inc-'));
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

  const context = await browser.newContext();
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.__putLog = [];
    const origPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function put(value, ...rest) {
      window.__putLog.push({
        store: this.name,
        id: value?.id,
        inlinePages: Array.isArray(value?.pages) ? value.pages.length : null,
      });
      return origPut.call(this, value, ...rest);
    };
  });

  await page.goto(origin);
  const photoBytes = await readFile(new URL('../public/scan-512.png', import.meta.url));
  const photo = (name) => ({ name, mimeType: 'image/png', buffer: photoBytes });

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type=file]').setInputFiles([photo('p1.png'), photo('p2.png'), photo('p3.png'), photo('p4.png')]);
  await dialog.getByRole('button', { name: '완료 · 4장' }).click();
  await page.getByRole('heading', { name: 'p1' }).waitFor();

  const initialLog = await page.evaluate(() => window.__putLog.splice(0));
  const initialInlineDocPuts = initialLog.filter((entry) => entry.store === 'documents' && entry.inlinePages > 0);
  assert.equal(initialInlineDocPuts.length, 0);

  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  await dialog.getByLabel('현재 페이지 텍스트').fill('보존될 검색어');
  await dialog.getByRole('button', { name: '텍스트 저장' }).click();
  await dialog.getByText('텍스트를 저장했어요.').waitFor();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await page.evaluate(() => { window.__putLog.length = 0; });

  const stale = await context.newPage();
  await stale.goto(page.url());
  await stale.getByRole('heading', { name: 'p1' }).waitFor();

  await page.bringToFront();
  await page.getByRole('button', { name: '사진 추가' }).click();
  await dialog.getByRole('radio', { name: /책/ }).check();
  const invalid = { name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not-an-image') };
  await dialog.locator('input[type=file]').setInputFiles([photo('spread.png'), invalid]);
  await dialog.getByRole('button', { name: '완료 · 2장' }).waitFor();
  await dialog.getByRole('button', { name: '완료 · 2장' }).click();

  const appendLog = await page.evaluate(() => window.__putLog.splice(0));
  const appendInlineDocPuts = appendLog.filter((entry) => entry.store === 'documents' && entry.inlinePages !== null);
  assert.equal(appendInlineDocPuts.length, 0);
  assert.equal(appendLog.filter((entry) => entry.store === 'documents').length, 3);

  await page.getByRole('button', { name: /^6페이지/ }).waitFor();
  await page.reload();
  await page.getByRole('button', { name: /^6페이지/ }).waitFor();

  await page.getByRole('button', { name: '내 보관함' }).first().click();
  await page.getByLabel('제목 또는 텍스트 검색').fill('보존될 검색어');
  await page.getByRole('button', { name: /p1/ }).waitFor();

  await stale.bringToFront();
  await stale.getByRole('button', { name: '사진 추가' }).click();
  const staleDialog = stale.getByRole('dialog');
  await staleDialog.locator('input[type=file]').setInputFiles(photo('conflict.png'));
  await staleDialog.getByRole('button', { name: '완료 · 1장' }).waitFor();
  await staleDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await stale.getByRole('button', { name: /^7페이지/ }).waitFor();

  await t.test('import titles preserve whole emoji at the 120-unit boundary', async () => {
    await page.bringToFront();
    const importPhotos = page.getByRole('navigation', { name: '작업 공간' })
      .getByRole('button', { name: '사진·PDF 가져오기', exact: true });
    const splitPrefix = 'a'.repeat(119);
    const fittingTitle = `${'b'.repeat(118)}😀`;
    for (const [name, title] of [
      [`${splitPrefix}😀.png`, splitPrefix],
      [`${fittingTitle}x.png`, fittingTitle],
      ['문서 Scan.png', '문서 Scan'],
    ]) {
      await page.goto(origin);
      await importPhotos.click();
      await dialog.locator('input[type=file]').setInputFiles(photo(name));
      await dialog.getByRole('button', { name: '완료 · 1장', exact: true }).click();
      await page.getByRole('heading', { name: title, exact: true }).waitFor();

      await page.getByRole('button', { name: '내보내기', exact: true }).click();
      await dialog.getByRole('button', { name: /JPG 이미지/ }).click();
      const save = dialog.getByRole('link', { name: '파일 저장' });
      await save.waitFor();
      assert.equal(await save.getAttribute('download'), `${title}.jpg`);
    }
  });
});
