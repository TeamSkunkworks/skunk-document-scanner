import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { LibraryConflictError, ocrMatches, openLibrary, searchExcerpts } from '../src/store.js';

function createIndexedDbMock() {
  const stores = new Map([
    ['documents', new Map()],
    ['summaries', new Map()],
    ['sources', new Map()],
  ]);
  const puts = [];
  const deletes = [];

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
            delete: (key) => schedule(() => {
              deletes.push({ store: name, key });
              return map.delete(key);
            }),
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

  return { fakeIndexedDb, puts, deletes, stores };
}

function installMock(t) {
  const previousIndexedDb = globalThis.indexedDB;
  const mock = createIndexedDbMock();
  globalThis.indexedDB = mock.fakeIndexedDb;
  t.after(() => {
    globalThis.indexedDB = previousIndexedDb;
  });
  return mock;
}

function orderKey(docId, seq) {
  return `${docId}\0ord\0${String(seq).padStart(8, '0')}`;
}

function pageRecordKey(docId, pageId) {
  return `${docId}\0page\0${pageId}`;
}

function isPageRecordPut(entry) {
  return entry.store === 'documents'
    && typeof entry.key === 'string'
    && (entry.key.includes('\0ord\0') || entry.key.includes('\0page\0'));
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

async function createIncrementalDoc(library, id, title, pages) {
  await library.appendPages({ id, title, createdAt: 100, updatedAt: 100, pages: [] }, pages);
  return library.get(id);
}

function recordSnapshot(stores, predicate) {
  return [...stores.get('documents').entries()]
    .filter(([key]) => predicate(key))
    .map(([key, value]) => [key, structuredClone(value)]);
}

test('renameDocument rewrites no page records and keeps search info and originals', async (t) => {
  const { puts, deletes, stores } = installMock(t);
  const library = await openLibrary();
  const pages = Array.from({ length: 8 }, (_, index) => makePage(
    index + 1,
    index === 1 ? '둘째 페이지 검색어' : index === 4 ? '다섯째 페이지 검색어' : null,
  ));
  const doc = await createIncrementalDoc(library, 'rename-doc', '원래 이름', pages);
  for (let index = 1; index <= 8; index += 1) {
    stores.get('sources').set(`src-${index}`, { id: `src-${index}`, blob: { tag: `원본-${index}` }, settings: {} });
  }
  const orderBefore = recordSnapshot(stores, (key) => key.includes('\0ord\0'));

  puts.length = 0;
  deletes.length = 0;
  const { doc: renamed, summary } = await library.renameDocument(doc, '바꾼 이름', 5000);

  assert.equal(renamed.title, '바꾼 이름');
  assert.equal(renamed.updatedAt, 5000);
  assert.equal(renamed.revision, doc.revision + 1);
  assert.deepEqual(renamed.pages.map((page) => page.id), doc.pages.map((page) => page.id));
  assert.equal(summary.title, '바꾼 이름');
  assert.equal(summary.pageCount, 8);
  assert.deepEqual(summary.ocrPages, [
    { id: 'page-2', number: 2, text: '둘째 페이지 검색어' },
    { id: 'page-5', number: 5, text: '다섯째 페이지 검색어' },
  ]);

  assert.equal(puts.filter(isPageRecordPut).length, 0);
  assert.equal(deletes.length, 0);
  assert.deepEqual(puts.filter((entry) => entry.store === 'documents').map((entry) => entry.key), ['rename-doc']);
  assert.equal(puts.find((entry) => entry.store === 'documents').pagesLength, 0);
  assert.equal(puts.filter((entry) => entry.store === 'summaries').length, 1);
  assert.equal(puts.filter((entry) => entry.store === 'sources').length, 0);
  assert.deepEqual(recordSnapshot(stores, (key) => key.includes('\0ord\0')), orderBefore);
  assert.deepEqual(stores.get('sources').get('src-3'), { id: 'src-3', blob: { tag: '원본-3' }, settings: {} });

  const loaded = await library.get('rename-doc');
  assert.equal(loaded.title, '바꾼 이름');
  assert.equal(loaded.revision, renamed.revision);
  assert.equal(loaded.updatedAt, 5000);
  assert.deepEqual(loaded.pages, doc.pages);

  const listed = (await library.list()).find((entry) => entry.id === 'rename-doc');
  assert.equal(listed.title, '바꾼 이름');
  assert.equal(searchExcerpts(listed, '다섯째 페이지')[0].pageNumber, 5);
  assert.equal(ocrMatches(listed, '둘째 페이지'), true);

  const reopened = await openLibrary();
  const reopenedDoc = await reopened.get('rename-doc');
  assert.equal(reopenedDoc.title, '바꾼 이름');
  assert.deepEqual(reopenedDoc.pages, doc.pages);

  await assert.rejects(() => library.renameDocument(doc, '다시 바꾼 이름', 6000), /다른 탭에서 문서가 변경됐어요/);
  const afterStale = await library.get('rename-doc');
  assert.equal(afterStale.title, '바꾼 이름');
  assert.equal(afterStale.revision, renamed.revision);
});

test('updatePageTexts rewrites only the changed page and refreshes search info', async (t) => {
  const { puts, deletes, stores } = installMock(t);
  const library = await openLibrary();
  const pages = Array.from({ length: 6 }, (_, index) => makePage(
    index + 1,
    index === 1 ? '기존 둘째 검색어' : index === 3 ? '기존 넷째 검색어' : null,
  ));
  const doc = await createIncrementalDoc(library, 'text-doc', '텍스트 문서', pages);
  stores.get('sources').set('src-3', { id: 'src-3', blob: { tag: '원본-3' }, settings: {} });

  puts.length = 0;
  deletes.length = 0;
  const nextPage = { ...doc.pages[2], ocr: { text: '새로 교정한 검색어', lines: [], edited: true } };
  const { doc: updated, summary } = await library.updatePageTexts(doc, [nextPage], 7000);

  assert.equal(updated.revision, doc.revision + 1);
  assert.deepEqual(updated.pages[2].ocr, nextPage.ocr);
  assert.deepEqual(summary.ocrPages, [
    { id: 'page-2', number: 2, text: '기존 둘째 검색어' },
    { id: 'page-3', number: 3, text: '새로 교정한 검색어' },
    { id: 'page-4', number: 4, text: '기존 넷째 검색어' },
  ]);
  assert.deepEqual(puts.filter(isPageRecordPut).map((entry) => entry.key), [orderKey('text-doc', 2)]);
  assert.deepEqual(
    puts.filter((entry) => entry.store === 'documents').map((entry) => entry.key).sort(),
    ['text-doc', orderKey('text-doc', 2)],
  );
  assert.equal(puts.find((entry) => entry.store === 'documents' && entry.key === 'text-doc').pagesLength, 0);
  assert.equal(puts.filter((entry) => entry.store === 'summaries').length, 1);
  assert.equal(puts.filter((entry) => entry.store === 'sources').length, 0);
  assert.equal(deletes.length, 0);

  const loaded = await library.get('text-doc');
  assert.deepEqual(loaded.pages[2].ocr, nextPage.ocr);
  assert.equal(loaded.pages[2].image.tag, 'img-3');
  for (const index of [0, 1, 3, 4, 5]) assert.deepEqual(loaded.pages[index], doc.pages[index]);
  assert.deepEqual(stores.get('sources').get('src-3'), { id: 'src-3', blob: { tag: '원본-3' }, settings: {} });

  const listed = (await library.list()).find((entry) => entry.id === 'text-doc');
  const hits = searchExcerpts(listed, '새로 교정한');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].pageId, 'page-3');
  assert.equal(hits[0].pageNumber, 3);
  assert.equal(ocrMatches(listed, '기존 넷째'), true);

  puts.length = 0;
  deletes.length = 0;
  const cleared = { ...loaded.pages[2], ocr: { text: '', lines: [], edited: true } };
  const second = await library.updatePageTexts(loaded, [cleared], 8000);
  assert.deepEqual(puts.filter(isPageRecordPut).map((entry) => entry.key), [orderKey('text-doc', 2)]);
  assert.equal(deletes.length, 0);
  assert.deepEqual(second.summary.ocrPages, [
    { id: 'page-2', number: 2, text: '기존 둘째 검색어' },
    { id: 'page-4', number: 4, text: '기존 넷째 검색어' },
  ]);
  const listedAfterClear = (await library.list()).find((entry) => entry.id === 'text-doc');
  assert.deepEqual(searchExcerpts(listedAfterClear, '새로 교정한'), []);
  assert.equal(ocrMatches(listedAfterClear, '새로 교정한'), false);
  assert.equal(ocrMatches(listedAfterClear, '기존 둘째'), true);

  const thirdDoc = await library.get('text-doc');
  const withPreserved = {
    ...thirdDoc.pages[1],
    preservedOcr: { text: '보관된 교정본', reason: 'recognize', savedAt: 8100 },
  };
  puts.length = 0;
  deletes.length = 0;
  await library.updatePageTexts(thirdDoc, [withPreserved], 8100);
  assert.deepEqual(puts.filter(isPageRecordPut).map((entry) => entry.key), [orderKey('text-doc', 1)]);
  assert.equal(deletes.length, 0);
  const loadedThird = await library.get('text-doc');
  assert.deepEqual(loadedThird.pages[1].preservedOcr, withPreserved.preservedOcr);
  assert.deepEqual(loadedThird.pages[1].ocr, thirdDoc.pages[1].ocr);

  await assert.rejects(() => library.updatePageTexts(doc, [nextPage], 9000), /다른 탭에서 문서가 변경됐어요/);
  const current = await library.get('text-doc');
  await assert.rejects(
    () => library.updatePageTexts(current, [{ ...current.pages[0], id: 'page-999' }], 9100),
    /페이지를 찾지 못했어요/,
  );
  assert.equal((await library.get('text-doc')).revision, current.revision);
});

test('reorderPages rewrites only moved order records in an incremental document', async (t) => {
  const { puts, deletes, stores } = installMock(t);
  const library = await openLibrary();
  const pages = Array.from({ length: 6 }, (_, index) => makePage(
    index + 1,
    index === 1 ? '둘째 검색어' : index === 4 ? '다섯째 검색어' : null,
  ));
  const doc = await createIncrementalDoc(library, 'order-doc', '순서 문서', pages);
  for (let index = 1; index <= 6; index += 1) {
    stores.get('sources').set(`src-${index}`, { id: `src-${index}`, blob: { tag: `원본-${index}` }, settings: {} });
  }
  const originalById = new Map(doc.pages.map((page) => [page.id, page]));

  const swappedIds = doc.pages.map((page) => page.id);
  [swappedIds[1], swappedIds[2]] = [swappedIds[2], swappedIds[1]];
  puts.length = 0;
  deletes.length = 0;
  const swapped = await library.reorderPages(doc, swappedIds, 8000);

  assert.equal(swapped.doc.revision, doc.revision + 1);
  assert.deepEqual(swapped.doc.pages.map((page) => page.id), swappedIds);
  assert.deepEqual(
    puts.filter(isPageRecordPut).map((entry) => entry.key).sort(),
    [orderKey('order-doc', 1), orderKey('order-doc', 2)],
  );
  assert.equal(puts.filter((entry) => entry.store === 'summaries').length, 1);
  assert.equal(puts.filter((entry) => entry.store === 'sources').length, 0);
  assert.equal(deletes.length, 0);
  assert.deepEqual(swapped.summary.ocrPages, [
    { id: 'page-2', number: 3, text: '둘째 검색어' },
    { id: 'page-5', number: 5, text: '다섯째 검색어' },
  ]);
  assert.deepEqual(swapped.summary.cover, doc.pages[0].image);

  const loaded = await library.get('order-doc');
  assert.deepEqual(loaded.pages.map((page) => page.id), swappedIds);
  for (const page of loaded.pages) assert.deepEqual(page, originalById.get(page.id));
  assert.deepEqual(stores.get('sources').get('src-2'), { id: 'src-2', blob: { tag: '원본-2' }, settings: {} });
  assert.equal(searchExcerpts((await library.list()).find((entry) => entry.id === 'order-doc'), '둘째 검색어')[0].pageNumber, 3);

  const rotatedIds = [loaded.pages[1].id, loaded.pages[2].id, loaded.pages[0].id, ...loaded.pages.slice(3).map((page) => page.id)];
  puts.length = 0;
  deletes.length = 0;
  await library.reorderPages(loaded, rotatedIds, 8500);
  assert.deepEqual(
    puts.filter(isPageRecordPut).map((entry) => entry.key).sort(),
    [orderKey('order-doc', 0), orderKey('order-doc', 1), orderKey('order-doc', 2)],
  );
  assert.equal(deletes.length, 0);
  const afterRotate = await library.get('order-doc');
  assert.deepEqual(afterRotate.pages.map((page) => page.id), rotatedIds);

  const frontSwappedIds = afterRotate.pages.map((page) => page.id);
  [frontSwappedIds[0], frontSwappedIds[1]] = [frontSwappedIds[1], frontSwappedIds[0]];
  const frontSwapped = await library.reorderPages(afterRotate, frontSwappedIds, 8600);
  assert.deepEqual(frontSwapped.summary.cover, originalById.get(frontSwappedIds[0]).image);
  assert.deepEqual((await library.get('order-doc')).pages.map((page) => page.id), frontSwappedIds);

  const identityDoc = await library.get('order-doc');
  puts.length = 0;
  deletes.length = 0;
  const identity = await library.reorderPages(identityDoc, identityDoc.pages.map((page) => page.id), 8700);
  assert.equal(identity.doc.revision, identityDoc.revision + 1);
  assert.equal(puts.filter((entry) => entry.store === 'documents').length, 0);
  assert.equal(puts.filter((entry) => entry.store === 'summaries').length, 1);
  assert.equal(deletes.length, 0);
  assert.deepEqual((await library.get('order-doc')).pages.map((page) => page.id), frontSwappedIds);

  const current = await library.get('order-doc');
  await assert.rejects(() => library.reorderPages(doc, swappedIds, 8800), /다른 탭에서 문서가 변경됐어요/);
  const duplicateIds = current.pages.map((page) => page.id);
  duplicateIds[duplicateIds.length - 1] = duplicateIds[0];
  await assert.rejects(() => library.reorderPages(current, duplicateIds, 8900), /페이지 순서를 바꿀 수 없어요/);
  assert.equal((await library.get('order-doc')).revision, current.revision);
});

test('narrow saves keep inline, hybrid, and legacy layouts readable', async (t) => {
  const { puts, deletes, stores } = installMock(t);
  const library = await openLibrary();

  const { doc: savedInline } = await library.save({
    id: 'inline-doc',
    title: '인라인 문서',
    createdAt: 100,
    updatedAt: 100,
    pages: [makePage(1, '인라인 첫 검색어'), makePage(2), makePage(3, '인라인 셋째 검색어')],
  });
  assert.equal(savedInline.revision, 1);

  const inlineDoc = await library.get('inline-doc');
  const inlineNext = { ...inlineDoc.pages[1], ocr: { text: '인라인 둘째 검색어', lines: [], edited: true } };
  puts.length = 0;
  deletes.length = 0;
  const inlineUpdated = await library.updatePageTexts(inlineDoc, [inlineNext], 2000);
  assert.deepEqual(puts.filter((entry) => entry.store === 'documents').map((entry) => entry.key), ['inline-doc']);
  assert.equal(puts.find((entry) => entry.store === 'documents').pagesLength, 3);
  assert.equal(puts.filter(isPageRecordPut).length, 0);
  assert.equal(deletes.length, 0);
  assert.deepEqual(inlineUpdated.summary.ocrPages, [
    { id: 'page-1', number: 1, text: '인라인 첫 검색어' },
    { id: 'page-2', number: 2, text: '인라인 둘째 검색어' },
    { id: 'page-3', number: 3, text: '인라인 셋째 검색어' },
  ]);
  assert.equal(searchExcerpts((await library.list()).find((entry) => entry.id === 'inline-doc'), '인라인 둘째')[0].pageNumber, 2);

  const beforeAppend = await library.get('inline-doc');
  await library.appendPages(beforeAppend, [makePage(4, '추가 넷째 검색어')]);
  const hybridDoc = await library.get('inline-doc');
  assert.deepEqual(hybridDoc.pages.map((page) => page.id), ['page-1', 'page-2', 'page-3', 'page-4']);

  const appendedNext = { ...hybridDoc.pages[3], ocr: { text: '추가 넷째 교정 검색어', lines: [], edited: true } };
  puts.length = 0;
  deletes.length = 0;
  await library.updatePageTexts(hybridDoc, [appendedNext], 3000);
  assert.deepEqual(puts.filter(isPageRecordPut).map((entry) => entry.key), [orderKey('inline-doc', 0)]);
  assert.equal(deletes.length, 0);

  const hybridDoc2 = await library.get('inline-doc');
  const orderRecordBefore = structuredClone(stores.get('documents').get(orderKey('inline-doc', 0)));
  const firstNext = { ...hybridDoc2.pages[0], ocr: { text: '인라인 첫 교정 검색어', lines: [], edited: true } };
  puts.length = 0;
  deletes.length = 0;
  await library.updatePageTexts(hybridDoc2, [firstNext], 3100);
  assert.equal(puts.filter(isPageRecordPut).length, 0);
  assert.deepEqual(puts.filter((entry) => entry.store === 'documents').map((entry) => entry.key), ['inline-doc']);
  assert.equal(puts.find((entry) => entry.store === 'documents').pagesLength, 3);
  assert.equal(deletes.length, 0);
  assert.deepEqual(stores.get('documents').get(orderKey('inline-doc', 0)), orderRecordBefore);
  assert.equal((await library.get('inline-doc')).pages[3].ocr.text, '추가 넷째 교정 검색어');

  const hybridDoc3 = await library.get('inline-doc');
  puts.length = 0;
  deletes.length = 0;
  await library.renameDocument(hybridDoc3, '하이브리드 새 이름', 3200);
  assert.equal(puts.filter(isPageRecordPut).length, 0);
  assert.equal(deletes.length, 0);
  assert.equal((await library.get('inline-doc')).title, '하이브리드 새 이름');

  const hybridDoc4 = await library.get('inline-doc');
  const inlineSwapIds = hybridDoc4.pages.map((page) => page.id);
  [inlineSwapIds[0], inlineSwapIds[1]] = [inlineSwapIds[1], inlineSwapIds[0]];
  puts.length = 0;
  deletes.length = 0;
  const inlineSwapped = await library.reorderPages(hybridDoc4, inlineSwapIds, 3300);
  assert.equal(puts.filter(isPageRecordPut).length, 0);
  assert.deepEqual(puts.filter((entry) => entry.store === 'documents').map((entry) => entry.key), ['inline-doc']);
  assert.equal(deletes.length, 0);
  assert.deepEqual(inlineSwapped.summary.ocrPages, [
    { id: 'page-2', number: 1, text: '인라인 둘째 검색어' },
    { id: 'page-1', number: 2, text: '인라인 첫 교정 검색어' },
    { id: 'page-3', number: 3, text: '인라인 셋째 검색어' },
    { id: 'page-4', number: 4, text: '추가 넷째 교정 검색어' },
  ]);
  assert.deepEqual((await library.get('inline-doc')).pages.map((page) => page.id), inlineSwapIds);

  const hybridDoc5 = await library.get('inline-doc');
  const crossIds = hybridDoc5.pages.map((page) => page.id);
  [crossIds[2], crossIds[3]] = [crossIds[3], crossIds[2]];
  await library.reorderPages(hybridDoc5, crossIds, 3400);
  const migrated = await library.get('inline-doc');
  assert.deepEqual(migrated.pages.map((page) => page.id), crossIds);
  assert.deepEqual(migrated.pages.map((page) => page.image.tag), ['img-2', 'img-1', 'img-4', 'img-3']);
  assert.deepEqual(stores.get('documents').get('inline-doc').pages, []);
  assert.equal(stores.get('documents').get('inline-doc\0tail').count, 4);
  assert.equal(stores.get('documents').get('inline-doc\0tail').pageIds, undefined);

  const documents = stores.get('documents');
  const summaries = stores.get('summaries');
  documents.set('legacy-doc', {
    id: 'legacy-doc', title: '이전 형식', createdAt: 1, updatedAt: 1, revision: 1, pages: [makePage(1, '레거시 첫 검색어')],
  });
  documents.set('legacy-doc\0tail', {
    id: 'legacy-doc\0tail', pageIds: ['page-2', 'page-3'], updatedAt: 1, revision: 1,
  });
  documents.set(pageRecordKey('legacy-doc', 'page-2'), { id: pageRecordKey('legacy-doc', 'page-2'), page: makePage(2, '레거시 둘째 검색어') });
  documents.set(pageRecordKey('legacy-doc', 'page-3'), { id: pageRecordKey('legacy-doc', 'page-3'), page: makePage(3) });
  summaries.set('legacy-doc', {
    id: 'legacy-doc', title: '이전 형식', updatedAt: 1, pageCount: 3, cover: makePage(1).image, ocrTexts: ['레거시 첫 검색어', '레거시 둘째 검색어'], revision: 1,
  });

  const legacyDoc = await library.get('legacy-doc');
  assert.deepEqual(legacyDoc.pages.map((page) => page.id), ['page-1', 'page-2', 'page-3']);

  puts.length = 0;
  deletes.length = 0;
  await library.renameDocument(legacyDoc, '레거시 새 이름', 4000);
  assert.equal(puts.filter(isPageRecordPut).length, 0);
  assert.equal(deletes.length, 0);
  assert.equal((await library.get('legacy-doc')).title, '레거시 새 이름');

  const legacyDoc2 = await library.get('legacy-doc');
  const legacyNext = { ...legacyDoc2.pages[2], ocr: { text: '레거시 셋째 검색어', lines: [], edited: true } };
  puts.length = 0;
  deletes.length = 0;
  const legacyUpdated = await library.updatePageTexts(legacyDoc2, [legacyNext], 4100);
  assert.deepEqual(puts.filter(isPageRecordPut).map((entry) => entry.key), [pageRecordKey('legacy-doc', 'page-3')]);
  assert.equal(deletes.length, 0);
  assert.deepEqual(legacyUpdated.summary.ocrTexts, ['레거시 첫 검색어', '레거시 둘째 검색어', '레거시 셋째 검색어']);
  assert.equal(legacyUpdated.summary.ocrPages, undefined);
  assert.equal(ocrMatches((await library.list()).find((entry) => entry.id === 'legacy-doc'), '레거시 셋째'), true);

  const legacyDoc3 = await library.get('legacy-doc');
  puts.length = 0;
  deletes.length = 0;
  const legacyReordered = await library.reorderPages(legacyDoc3, ['page-1', 'page-3', 'page-2'], 4200);
  assert.equal(puts.filter(isPageRecordPut).length, 0);
  assert.deepEqual(
    puts.filter((entry) => entry.store === 'documents').map((entry) => entry.key),
    ['legacy-doc\0tail'],
  );
  assert.equal(deletes.length, 0);
  assert.deepEqual(legacyReordered.summary.ocrTexts, ['레거시 첫 검색어', '레거시 셋째 검색어', '레거시 둘째 검색어']);
  assert.deepEqual((await library.get('legacy-doc')).pages.map((page) => page.id), ['page-1', 'page-3', 'page-2']);

  const legacyDoc4 = await library.get('legacy-doc');
  await library.reorderPages(legacyDoc4, ['page-3', 'page-1', 'page-2'], 4300);
  const legacyMigrated = await library.get('legacy-doc');
  assert.deepEqual(legacyMigrated.pages.map((page) => page.id), ['page-3', 'page-1', 'page-2']);
  assert.equal(documents.has(pageRecordKey('legacy-doc', 'page-2')), false);
  assert.equal(documents.has(pageRecordKey('legacy-doc', 'page-3')), false);
  assert.deepEqual(documents.get('legacy-doc').pages, []);
  assert.equal(documents.get('legacy-doc\0tail').count, 3);
  assert.equal(documents.get('legacy-doc\0tail').pageIds, undefined);
  assert.equal(documents.get(orderKey('legacy-doc', 0)).page.id, 'page-3');
  assert.equal(documents.get(orderKey('legacy-doc', 1)).page.id, 'page-1');
  assert.equal(documents.get(orderKey('legacy-doc', 2)).page.id, 'page-2');
});

test('updatePageTexts and reorderPages reject with deleted conflict when summary is missing', async (t) => {
  const { stores } = installMock(t);
  const library = await openLibrary();
  const pages = Array.from({ length: 3 }, (_, index) => makePage(index + 1, `검색어-${index + 1}`));
  const doc = await createIncrementalDoc(library, 'deleted-summary-doc', '삭제 충돌 문서', pages);
  const docsBefore = recordSnapshot(stores, () => true);

  stores.get('summaries').delete('deleted-summary-doc');

  const editedPage = { ...doc.pages[0], ocr: { text: '수정 시도', lines: [], edited: true } };
  const reorderedIds = ['page-2', 'page-1', 'page-3'];
  const isDeletedConflict = (error) => error instanceof LibraryConflictError && error.code === 'deleted';

  await assert.rejects(() => library.updatePageTexts(doc, [editedPage], 2000), isDeletedConflict);
  await assert.rejects(() => library.reorderPages(doc, reorderedIds, 2100), isDeletedConflict);

  const withoutRevision = { ...doc, revision: undefined };
  await assert.rejects(() => library.updatePageTexts(withoutRevision, [editedPage], 2200), isDeletedConflict);
  await assert.rejects(() => library.reorderPages(withoutRevision, reorderedIds, 2300), isDeletedConflict);

  assert.deepEqual(recordSnapshot(stores, () => true), docsBefore);
  assert.equal(stores.get('summaries').has('deleted-summary-doc'), false);
});

test('updatePageTexts and reorderPages reject layout mismatch and roll back writes', async (t) => {
  const { stores } = installMock(t);
  const library = await openLibrary();
  const pages = Array.from({ length: 4 }, (_, index) => makePage(index + 1, `페이지-${index + 1}`));
  const doc = await createIncrementalDoc(library, 'corrupt-layout-doc', '손상 레이아웃 문서', pages);

  const tailRecord = stores.get('documents').get('corrupt-layout-doc\0tail');
  tailRecord.count = 2;
  const docsBefore = recordSnapshot(stores, () => true);
  const summaryBefore = structuredClone(stores.get('summaries').get('corrupt-layout-doc'));

  const editedPage = { ...doc.pages[0], ocr: { text: '교정 시도', lines: [], edited: true } };
  await assert.rejects(
    () => library.updatePageTexts(doc, [editedPage], 3000),
    /문서 형식을 확인할 수 없어요/,
  );
  await assert.rejects(
    () => library.reorderPages(doc, ['page-2', 'page-1', 'page-3', 'page-4'], 3100),
    /문서 형식을 확인할 수 없어요/,
  );

  assert.deepEqual(recordSnapshot(stores, () => true), docsBefore);
  assert.deepEqual(stores.get('summaries').get('corrupt-layout-doc'), summaryBefore);
});

test('dual document read failures abort the transaction only once', async (t) => {
  const previousIndexedDb = globalThis.indexedDB;
  t.after(() => {
    globalThis.indexedDB = previousIndexedDb;
  });

  const firstError = new Error('main read failed');
  const secondError = new Error('tail read failed');
  let abortCalls = 0;

  const db = {
    version: 3,
    onversionchange: null,
    close() {},
    transaction() {
      let aborted = false;
      const tx = {
        error: null,
        oncomplete: null,
        onabort: null,
        abort() {
          abortCalls += 1;
          if (aborted) {
            const invalidState = new Error('transaction already aborted');
            invalidState.name = 'InvalidStateError';
            throw invalidState;
          }
          aborted = true;
          queueMicrotask(() => tx.onabort?.());
        },
        objectStore(name) {
          return {
            get(key) {
              const req = { result: undefined, error: null, onsuccess: null, onerror: null };
              queueMicrotask(() => {
                if (name === 'summaries') {
                  req.result = { id: key, title: '오류 문서', revision: 1, pageCount: 1, ocrPages: [] };
                  req.onsuccess?.();
                  return;
                }
                req.error = key.includes('\0tail') ? secondError : firstError;
                req.onerror?.();
              });
              return req;
            },
          };
        },
      };
      return tx;
    },
  };

  globalThis.indexedDB = {
    open() {
      const req = { result: db, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };

  const library = await openLibrary();
  const doc = { id: 'err-doc', title: '오류 문서', revision: 1, pages: [makePage(1)] };
  await assert.rejects(
    () => library.updatePageTexts(doc, [{ ...doc.pages[0], ocr: { text: '수정', lines: [], edited: true } }], 4000),
    (error) => error === firstError,
  );
  assert.equal(abortCalls, 1);
});

test('app rename, one-page text save, and reorder rewrite only touched records', { timeout: 60_000 }, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-scan-168-'));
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
    window.__writeLog168 = [];
    const origPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function put(value, ...rest) {
      window.__writeLog168.push({ op: 'put', store: this.name, id: value?.id });
      return origPut.call(this, value, ...rest);
    };
    const origDelete = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.delete = function remove(key, ...rest) {
      window.__writeLog168.push({ op: 'delete', store: this.name, id: key });
      return origDelete.call(this, key, ...rest);
    };
  });

  await page.goto(origin);
  const photoBytes = await readFile(new URL('../public/scan-512.png', import.meta.url));
  const photo = (name) => ({ name, mimeType: 'image/png', buffer: photoBytes });
  const clearLog = () => page.evaluate(() => { window.__writeLog168.length = 0; });
  const takeLog = () => page.evaluate(() => window.__writeLog168.splice(0));
  const pagePuts = (log) => log.filter((entry) => entry.op === 'put'
    && entry.store === 'documents'
    && typeof entry.id === 'string'
    && (entry.id.includes('\0ord\0') || entry.id.includes('\0page\0')));
  const docDeletes = (log) => log.filter((entry) => entry.op === 'delete' && entry.store === 'documents');

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type=file]').setInputFiles([photo('p1.png'), photo('p2.png'), photo('p3.png'), photo('p4.png')]);
  await dialog.getByRole('button', { name: '완료 · 4장' }).click();
  await page.getByRole('heading', { name: 'p1' }).waitFor();

  await clearLog();
  await page.getByRole('button', { name: '문서 이름 변경' }).click();
  await dialog.locator('input[name="title"]').fill('바꾼 문서 이름');
  await dialog.getByRole('button', { name: '이름 저장' }).click();
  await page.getByRole('heading', { name: '바꾼 문서 이름' }).waitFor();
  const renameLog = await takeLog();
  assert.equal(pagePuts(renameLog).length, 0);
  assert.equal(docDeletes(renameLog).length, 0);

  await clearLog();
  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  await dialog.getByLabel('현재 페이지 텍스트').fill('이동식 검색어');
  await dialog.getByRole('button', { name: '텍스트 저장' }).click();
  await dialog.getByText('텍스트를 저장했어요.').waitFor();
  const textLog = await takeLog();
  assert.equal(pagePuts(textLog).length, 1);
  assert.equal(docDeletes(textLog).length, 0);
  await dialog.getByRole('button', { name: '닫기' }).click();
  await page.getByRole('heading', { name: '바꾼 문서 이름' }).waitFor();

  const idsBefore = await page.locator('.page-row').evaluateAll((rows) => rows.map((row) => row.dataset.id));
  assert.equal(idsBefore.length, 4);
  await page.getByRole('button', { name: /^2페이지/ }).click();
  await clearLog();
  await page.getByRole('button', { name: '페이지를 앞으로 이동' }).click();
  await page.getByText('페이지 순서를 바꿨어요.').waitFor();
  const idsAfter = await page.locator('.page-row').evaluateAll((rows) => rows.map((row) => row.dataset.id));
  assert.deepEqual(idsAfter, [idsBefore[1], idsBefore[0], idsBefore[2], idsBefore[3]]);
  const reorderLog = await takeLog();
  assert.equal(pagePuts(reorderLog).length, 2);
  assert.equal(docDeletes(reorderLog).length, 0);

  await page.reload();
  await page.getByRole('heading', { name: '바꾼 문서 이름' }).waitFor();
  const idsReloaded = await page.locator('.page-row').evaluateAll((rows) => rows.map((row) => row.dataset.id));
  assert.deepEqual(idsReloaded, idsAfter);

  await page.getByRole('button', { name: '내 보관함' }).first().click();
  await page.getByLabel('제목 또는 텍스트 검색').fill('이동식 검색어');
  await page.getByRole('button', { name: /바꾼 문서 이름/ }).waitFor();
});
