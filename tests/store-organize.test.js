import assert from 'node:assert/strict';
import test from 'node:test';
import { isLibraryConflict, openLibrary } from '../src/store.js';

function createIndexedDbMock() {
  const stores = new Map([
    ['documents', new Map()],
    ['summaries', new Map()],
    ['sources', new Map()],
  ]);

  function snapshotStores() {
    const snap = new Map();
    for (const [name, map] of stores) {
      const copy = new Map();
      for (const [key, value] of map) copy.set(key, structuredClone(value));
      snap.set(name, copy);
    }
    return snap;
  }

  function restoreStores(snap) {
    for (const [name, copy] of snap) {
      const map = stores.get(name);
      map.clear();
      for (const [key, value] of copy) map.set(key, value);
    }
  }

  const db = {
    version: 3,
    closed: false,
    onversionchange: null,
    close() {
      db.closed = true;
    },
    transaction(storeNames, mode = 'readonly') {
      const snap = mode === 'readwrite' ? snapshotStores() : null;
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
          if (snap) restoreStores(snap);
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
              if (pending === 0 && !aborted && !finalized && mode === 'readwrite') {
                finalized = true;
                tx.oncomplete?.();
              }
            });
            return req;
          };
          return {
            get: (key) => schedule(() => {
              const value = map.get(key);
              return value === undefined ? undefined : structuredClone(value);
            }),
            getAll: () => schedule(() => Array.from(map.values(), (value) => structuredClone(value))),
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
      const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => {
        req.result = db;
        req.onsuccess?.();
      });
      return req;
    },
  };

  return { fakeIndexedDb, db, stores };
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

function makeBlob(byte) {
  return new Blob([new Uint8Array([byte, byte + 1, byte + 2])], { type: 'image/png' });
}

function makeSource(id, mode = 'document', byte = 1) {
  return {
    id,
    blob: makeBlob(byte),
    settings: {
      mode,
      corners: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }],
      split: mode === 'book' ? 0.5 : null,
      straighten: true,
      filter: 'color',
      turns: 0,
      erasures: [],
    },
  };
}

function makePage(id, sourceId, { side = 0, ocrText = null, byte = 10 } = {}) {
  return {
    id,
    sourceId,
    side,
    width: 100,
    height: 150,
    image: makeBlob(byte),
    thumbnail: makeBlob(byte + 1),
    ocr: ocrText ? { text: ocrText, edited: true } : null,
  };
}

function incrementalKeysFor(stores, docId) {
  return [...stores.get('documents').keys()].filter((key) => key.startsWith(`${docId}\0`));
}

function seqIds(prefix) {
  let count = 0;
  return () => {
    count += 1;
    return `${prefix}-${count}`;
  };
}

test('mergeDocuments defaults keepSources to false, remaps duplicate page ids, and cleans up incremental records', async (t) => {
  const { stores } = installMock(t);
  const library = await openLibrary();

  const a1 = await library.appendPages(
    { id: 'doc-a', title: '문서 A', createdAt: 100, updatedAt: 100 },
    [makePage('dup-page', 'src-a1', { ocrText: 'A 첫장' })],
    { source: makeSource('src-a1', 'document', 1) },
  );
  const a2 = await library.appendPages(
    { ...a1.doc, updatedAt: 110 },
    [makePage('pa-2', 'src-a2', { ocrText: 'A 둘째' })],
    { source: makeSource('src-a2', 'document', 2) },
  );
  const b1 = await library.appendPages(
    { id: 'doc-b', title: '문서 B', createdAt: 200, updatedAt: 200 },
    [makePage('dup-page', 'src-b1', { ocrText: 'B 중복ID' })],
    { source: makeSource('src-b1', 'document', 3) },
  );

  stores.get('documents').set('doc-a\0page\0legacy-a', { id: 'doc-a\0page\0legacy-a', page: makePage('legacy-a', 'src-a1') });
  const tailA = stores.get('documents').get('doc-a\0tail');
  stores.get('documents').set('doc-a\0tail', { ...tailA, pageIds: ['legacy-a'] });

  const docA = await library.get(a2.doc.id);
  const docB = await library.get(b1.doc.id);
  assert.ok(incrementalKeysFor(stores, 'doc-a').length > 0);
  assert.ok(incrementalKeysFor(stores, 'doc-b').length > 0);

  const merged = await library.mergeDocuments([docA, docB], {
    title: '합친 문서',
    id: 'doc-merged',
    updatedAt: 500,
    makeId: seqIds('gen'),
  });

  assert.equal(merged.doc.id, 'doc-merged');
  assert.deepEqual(merged.removedDocIds, ['doc-a', 'doc-b']);
  assert.deepEqual(
    merged.doc.pages.map((p) => p.id),
    ['legacy-a', 'dup-page', 'pa-2', 'gen-1'],
  );
  assert.deepEqual(
    merged.doc.pages.map((p) => p.sourceId),
    ['src-a1', 'src-a1', 'src-a2', 'src-b1'],
  );
  assert.equal(await library.get('doc-a'), undefined);
  assert.equal(await library.get('doc-b'), undefined);
  assert.deepEqual(incrementalKeysFor(stores, 'doc-a'), []);
  assert.deepEqual(incrementalKeysFor(stores, 'doc-b'), []);
  assert.equal(stores.get('summaries').has('doc-a'), false);
  assert.equal(stores.get('summaries').has('doc-b'), false);
  assert.ok(stores.get('sources').has('src-a1'));
  assert.ok(stores.get('sources').has('src-a2'));
  assert.ok(stores.get('sources').has('src-b1'));
});

test('mergeDocuments with keepSources clones sources and falls back to page.image with isolated default corners when original source is missing', async (t) => {
  const { stores } = installMock(t);
  const library = await openLibrary();

  const savedA = await library.save(
    {
      id: 'doc-a',
      title: '원본 있음',
      createdAt: 100,
      updatedAt: 100,
      pages: [makePage('p1', 'src-present', { byte: 10 })],
    },
    { source: makeSource('src-present', 'book', 5) },
  );
  const savedB = await library.save({
    id: 'doc-b',
    title: '원본 누락',
    createdAt: 200,
    updatedAt: 200,
    pages: [
      makePage('p2', 'src-missing-1', { byte: 20 }),
      makePage('p3', 'src-missing-2', { byte: 30 }),
    ],
  });

  const merged = await library.mergeDocuments([savedA.doc, savedB.doc], {
    title: '유지 합본',
    keepSources: true,
    id: 'doc-keep',
    updatedAt: 400,
    makeId: seqIds('keep'),
  });

  assert.deepEqual(merged.removedDocIds, []);
  assert.ok(await library.get('doc-a'));
  assert.ok(await library.get('doc-b'));
  assert.equal(merged.doc.pages.length, 3);
  for (const page of merged.doc.pages) {
    assert.ok(stores.get('sources').has(page.sourceId));
  }
  assert.notEqual(merged.doc.pages[0].sourceId, 'src-present');
  assert.equal(stores.get('sources').get(merged.doc.pages[0].sourceId).settings.mode, 'book');

  const fallback1 = stores.get('sources').get(merged.doc.pages[1].sourceId);
  const fallback2 = stores.get('sources').get(merged.doc.pages[2].sourceId);
  assert.equal(fallback1.settings.mode, 'document');
  assert.equal(fallback2.settings.mode, 'document');
  assert.equal(fallback1.blob.size, 3);
  assert.equal(fallback2.blob.size, 3);
  fallback1.settings.corners[0].x = 0.5;
  assert.equal(fallback2.settings.corners[0].x, 0);
});

test('mergeDocuments aborts with LibraryConflictError on revision change or deletion without mutating IndexedDB', async (t) => {
  const { stores } = installMock(t);
  const library = await openLibrary();

  const savedA = await library.save(
    { id: 'doc-a', title: '문서 A', createdAt: 100, updatedAt: 100, pages: [makePage('pa1', 'src-a')] },
    { source: makeSource('src-a') },
  );
  const savedB = await library.save(
    { id: 'doc-b', title: '문서 B', createdAt: 200, updatedAt: 200, pages: [makePage('pb1', 'src-b')] },
    { source: makeSource('src-b') },
  );

  await library.renameDocument(savedB.doc, '문서 B 변경됨', 250);
  await assert.rejects(
    () => library.mergeDocuments([savedA.doc, savedB.doc], { title: '충돌 합본', id: 'doc-conflict-1' }),
    (error) => isLibraryConflict(error) && error.code === 'changed' && error.docId === 'doc-b',
  );
  assert.equal(stores.get('documents').has('doc-conflict-1'), false);
  assert.equal(stores.get('documents').has('doc-a'), true);

  const latestB = await library.get('doc-b');
  await library.remove(latestB);
  await assert.rejects(
    () => library.mergeDocuments([savedA.doc, latestB], { title: '삭제 충돌 합본', id: 'doc-conflict-2' }),
    (error) => isLibraryConflict(error) && error.code === 'deleted' && error.docId === 'doc-b',
  );
  assert.equal(stores.get('documents').has('doc-conflict-2'), false);
  assert.equal(stores.get('documents').has('doc-a'), true);
});

test('movePagesBetweenDocuments remaps colliding target page ids, clones shared sources with fallback, respects deleteEmptySource, and cleans incremental records', async (t) => {
  const { stores } = installMock(t);
  const library = await openLibrary();

  const src1 = await library.appendPages(
    { id: 'src-doc', title: '원본 문서', createdAt: 100, updatedAt: 100 },
    [
      makePage('shared-id', 'src-spread', { side: 0, ocrText: '왼쪽' }),
      makePage('p-right', 'src-spread', { side: 1, ocrText: '오른쪽' }),
    ],
    { source: makeSource('src-spread', 'book', 7) },
  );
  const src2 = await library.appendPages(
    { ...src1.doc, updatedAt: 110 },
    [
      makePage('p-missing-keep', 'src-missing', { side: 0 }),
      makePage('p-missing-move', 'src-missing', { side: 1, byte: 44 }),
    ],
  );
  const tgt1 = await library.appendPages(
    { id: 'tgt-doc', title: '대상 문서', createdAt: 200, updatedAt: 200 },
    [makePage('shared-id', 'src-target', { ocrText: '대상 기존' })],
    { source: makeSource('src-target', 'document', 8) },
  );

  const sourceDoc = await library.get(src2.doc.id);
  const targetDoc = await library.get(tgt1.doc.id);
  assert.ok(incrementalKeysFor(stores, 'src-doc').length > 0);
  assert.ok(incrementalKeysFor(stores, 'tgt-doc').length > 0);

  const partial = await library.movePagesBetweenDocuments(
    sourceDoc,
    targetDoc,
    ['shared-id', 'p-missing-move'],
    { updatedAt: 300, makeId: seqIds('mv') },
  );

  assert.equal(partial.sourceDeleted, false);
  assert.deepEqual(incrementalKeysFor(stores, 'src-doc'), []);
  assert.deepEqual(incrementalKeysFor(stores, 'tgt-doc'), []);
  assert.deepEqual(partial.movedPages.map((p) => p.id), ['mv-3', 'p-missing-move']);
  assert.notEqual(partial.movedPages[0].sourceId, 'src-spread');
  assert.equal(stores.get('sources').get(partial.movedPages[0].sourceId).settings.mode, 'book');
  assert.equal(stores.get('sources').has('src-spread'), true);
  assert.notEqual(partial.movedPages[1].sourceId, 'src-missing');
  assert.equal(stores.get('sources').get(partial.movedPages[1].sourceId).settings.mode, 'document');
  assert.equal(partial.sourceDoc.pages.length, 2);
  assert.equal(partial.targetDoc.pages.length, 3);

  const keepEmpty = await library.movePagesBetweenDocuments(
    partial.sourceDoc,
    partial.targetDoc,
    ['p-right', 'p-missing-keep'],
    { updatedAt: 400, deleteEmptySource: false, makeId: seqIds('keep-empty') },
  );

  assert.equal(keepEmpty.sourceDeleted, false);
  assert.deepEqual(keepEmpty.sourceDoc.pages, []);
  assert.equal(keepEmpty.sourceSummary.pageCount, 0);
  assert.equal(keepEmpty.sourceDoc.revision, partial.sourceDoc.revision + 1);
  assert.equal((await library.get('src-doc')).pages.length, 0);
  assert.equal((await library.get('tgt-doc')).pages.length, 5);
});

test('movePagesBetweenDocuments aborts on changed or deleted conflicts without mutating IndexedDB', async (t) => {
  const { stores } = installMock(t);
  const library = await openLibrary();

  const savedSource = await library.save(
    { id: 'src-doc', title: '원본', createdAt: 100, updatedAt: 100, pages: [makePage('p1', 's1'), makePage('p2', 's2')] },
    { sources: [makeSource('s1'), makeSource('s2')] },
  );
  const savedTarget = await library.save(
    { id: 'tgt-doc', title: '대상', createdAt: 200, updatedAt: 200, pages: [makePage('p3', 's3')] },
    { source: makeSource('s3') },
  );

  await library.renameDocument(savedTarget.doc, '대상 수정됨', 250);
  await assert.rejects(
    () => library.movePagesBetweenDocuments(savedSource.doc, savedTarget.doc, ['p2']),
    (error) => isLibraryConflict(error) && error.code === 'changed' && error.docId === 'tgt-doc',
  );
  assert.equal((await library.get('src-doc')).pages.length, 2);
  assert.equal((await library.get('tgt-doc')).pages.length, 1);

  const latestTarget = await library.get('tgt-doc');
  await library.remove(savedSource.doc);
  await assert.rejects(
    () => library.movePagesBetweenDocuments(savedSource.doc, latestTarget, ['p2']),
    (error) => isLibraryConflict(error) && error.code === 'deleted' && error.docId === 'src-doc',
  );
  assert.equal(stores.get('documents').has('src-doc'), false);
  assert.equal((await library.get('tgt-doc')).pages.length, 1);
});

test('splitDocument clones shared sources with fallback, supports deleteEmptySource false, cleans incremental records, and enforces conflicts', async (t) => {
  const { stores } = installMock(t);
  const library = await openLibrary();

  const appended = await library.appendPages(
    { id: 'book-doc', title: '책 문서', createdAt: 100, updatedAt: 100 },
    [
      makePage('p1', 'src-spread', { side: 0 }),
      makePage('p2', 'src-spread', { side: 1 }),
      makePage('p3', 'src-missing', { side: 0 }),
      makePage('p4', 'src-missing', { side: 1, byte: 55 }),
    ],
    { source: makeSource('src-spread', 'book', 9) },
  );
  const loaded = await library.get(appended.doc.id);
  assert.ok(incrementalKeysFor(stores, 'book-doc').length > 0);

  const split1 = await library.splitDocument(loaded, ['p2', 'p4'], {
    title: '분리된 문서',
    id: 'split-1',
    updatedAt: 300,
    makeId: seqIds('sp'),
  });

  assert.equal(split1.sourceDeleted, false);
  assert.deepEqual(incrementalKeysFor(stores, 'book-doc'), []);
  assert.equal(split1.sourceDoc.pages.length, 2);
  assert.equal(split1.createdDoc.pages.length, 2);
  assert.notEqual(split1.createdDoc.pages[0].sourceId, 'src-spread');
  assert.equal(stores.get('sources').get(split1.createdDoc.pages[0].sourceId).settings.mode, 'book');
  assert.notEqual(split1.createdDoc.pages[1].sourceId, 'src-missing');
  assert.equal(stores.get('sources').get(split1.createdDoc.pages[1].sourceId).settings.mode, 'document');

  const split2 = await library.splitDocument(split1.sourceDoc, ['p1', 'p3'], {
    title: '전부 분리 유지',
    id: 'split-2',
    updatedAt: 400,
    deleteEmptySource: false,
    makeId: seqIds('sp2'),
  });

  assert.equal(split2.sourceDeleted, false);
  assert.deepEqual(split2.sourceDoc.pages, []);
  assert.equal(split2.sourceSummary.pageCount, 0);
  assert.equal((await library.get('book-doc')).pages.length, 0);

  await library.renameDocument(split2.createdDoc, '이름 변경', 450);
  await assert.rejects(
    () => library.splitDocument(split2.createdDoc, ['p1'], { title: '충돌 분리', id: 'split-conflict-1' }),
    (error) => isLibraryConflict(error) && error.code === 'changed' && error.docId === 'split-2',
  );
  assert.equal(stores.get('documents').has('split-conflict-1'), false);

  const latestSplit2 = await library.get('split-2');
  await library.remove(latestSplit2);
  await assert.rejects(
    () => library.splitDocument(latestSplit2, ['p1'], { title: '삭제 충돌 분리', id: 'split-conflict-2' }),
    (error) => isLibraryConflict(error) && error.code === 'deleted' && error.docId === 'split-2',
  );
  assert.equal(stores.get('documents').has('split-conflict-2'), false);
});

test('splitDocument deletes emptied source document and incremental records by default while preserving transferred sources', async (t) => {
  const { stores } = installMock(t);
  const library = await openLibrary();

  const appended = await library.appendPages(
    { id: 'full-split-src', title: '전체 분리 원본', createdAt: 100, updatedAt: 100 },
    [makePage('p1', 'src-full-1'), makePage('p2', 'src-full-2')],
    { source: makeSource('src-full-1') },
  );
  stores.get('sources').set('src-full-2', makeSource('src-full-2', 'document', 7));
  const loaded = await library.get(appended.doc.id);
  assert.ok(incrementalKeysFor(stores, 'full-split-src').length > 0);

  const result = await library.splitDocument(loaded, ['p1', 'p2'], {
    title: '전체 분리 새 문서',
    id: 'full-split-created',
    updatedAt: 300,
    makeId: seqIds('full-sp'),
  });

  assert.equal(result.sourceDeleted, true);
  assert.equal(result.sourceDoc, null);
  assert.equal(result.sourceSummary, null);
  assert.equal(stores.get('documents').has('full-split-src'), false);
  assert.equal(stores.get('summaries').has('full-split-src'), false);
  assert.deepEqual(incrementalKeysFor(stores, 'full-split-src'), []);
  assert.equal(await library.get('full-split-src'), undefined);
  assert.deepEqual(result.createdDoc.pages.map((p) => p.sourceId), ['src-full-1', 'src-full-2']);
  assert.equal(stores.get('sources').has('src-full-1'), true);
  assert.equal(stores.get('sources').has('src-full-2'), true);
  const storedCreated = await library.get('full-split-created');
  assert.equal(storedCreated.pages.length, 2);
  assert.equal(storedCreated.title, '전체 분리 새 문서');
});
