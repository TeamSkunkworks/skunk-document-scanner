import assert from 'node:assert/strict';
import test from 'node:test';
import { unzipSync } from 'fflate';
import {
  MAX_BACKUP_MANIFEST_BYTES,
  createBackupBlob,
  parseBackupBlob,
} from '../src/backup.js';
import { LIBRARY_CLOSED_MESSAGE, openLibrary } from '../src/store.js';

function defaultSettings() {
  return {
    mode: 'document',
    corners: [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ],
    split: null,
    straighten: true,
    filter: 'auto',
    turns: 0,
    erasures: [],
  };
}

function createIndexedDbMock() {
  const stores = new Map([
    ['documents', new Map()],
    ['summaries', new Map()],
    ['sources', new Map()],
  ]);
  const transactions = [];
  const getCalls = [];

  const db = {
    version: 3,
    onversionchange: null,
    close() {},
    transaction(storeNames, mode = 'readonly') {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      transactions.push({ stores: names, mode });
      const tx = {
        error: null,
        oncomplete: null,
        onabort: null,
        abort() {},
        objectStore(name) {
          const map = stores.get(name);
          return {
            get(key) {
              if (typeof key !== 'string') {
                throw new DOMException('Invalid IndexedDB key', 'DataError');
              }
              getCalls.push({ store: name, key });
              const req = { result: undefined, error: null, onsuccess: null, onerror: null };
              queueMicrotask(() => {
                req.result = map.get(key);
                req.onsuccess?.();
              });
              return req;
            },
            getAll() {
              const req = { result: undefined, error: null, onsuccess: null, onerror: null };
              queueMicrotask(() => {
                req.result = Array.from(map.values());
                req.onsuccess?.();
              });
              return req;
            },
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

  return { db, fakeIndexedDb, stores, transactions, getCalls };
}

function makeDocEntry(docIndex, pageCount = 2) {
  const docId = `doc-${docIndex}`;
  const sources = [];
  const pages = [];
  for (let i = 0; i < pageCount; i += 1) {
    const sourceId = `${docId}-src-${i}`;
    sources.push({
      id: sourceId,
      blob: new Blob([new Uint8Array([docIndex + 1, i + 1, 9, 8])], { type: 'image/png' }),
      settings: defaultSettings(),
    });
    pages.push({
      id: `${docId}-page-${i}`,
      sourceId,
      side: 0,
      width: 400,
      height: 600,
      image: new Blob([new Uint8Array([docIndex + 10, i + 20, 30])], { type: 'image/jpeg' }),
      ocr: { text: `문서 ${docIndex} 페이지 ${i}`, lines: [], edited: true },
      preservedOcr: null,
    });
  }
  return {
    doc: {
      id: docId,
      title: `문서 ${docIndex}`,
      createdAt: 1700000000000 + docIndex * 1000,
      updatedAt: 1700000000500 + docIndex * 1000,
      revision: docIndex + 1,
      pages,
    },
    sources,
  };
}

function createTrackingBlob(bytes, type, onRead) {
  const raw = new Blob([bytes], { type });
  return {
    size: raw.size,
    type: raw.type,
    slice(start, end, contentType) {
      const part = raw.slice(start, end, contentType);
      return {
        size: part.size,
        type: part.type,
        slice: (...args) => part.slice(...args),
        async arrayBuffer() {
          onRead?.();
          return part.arrayBuffer();
        },
      };
    },
    async arrayBuffer() {
      onRead?.();
      return raw.arrayBuffer();
    },
  };
}

test('library.sources batches N unique IDs into one readonly IndexedDB transaction and respects ensureOpen', async (t) => {
  const previousIndexedDb = globalThis.indexedDB;
  const mock = createIndexedDbMock();
  globalThis.indexedDB = mock.fakeIndexedDb;
  t.after(() => {
    globalThis.indexedDB = previousIndexedDb;
  });

  for (let i = 0; i < 6; i += 1) {
    mock.stores.get('sources').set(`src-${i}`, { id: `src-${i}`, blob: new Blob([new Uint8Array([i])]), settings: defaultSettings() });
  }

  const library = await openLibrary();

  const sequentialStart = mock.transactions.length;
  for (let i = 0; i < 6; i += 1) {
    const record = await library.source(`src-${i}`);
    assert.equal(record.id, `src-${i}`);
  }
  const sequentialTxCount = mock.transactions.length - sequentialStart;
  assert.equal(sequentialTxCount, 6);

  const batchStart = mock.transactions.length;
  const batchGetsStart = mock.getCalls.length;
  const found = await library.sources(['src-0', 'src-2', 'src-2', 'src-5', 'missing-id', 'src-0']);
  const batchTxCount = mock.transactions.length - batchStart;
  const batchGets = mock.getCalls.slice(batchGetsStart);

  assert.equal(batchTxCount, 1);
  assert.deepEqual(mock.transactions[batchStart], { stores: ['sources'], mode: 'readonly' });
  assert.deepEqual(batchGets.map((call) => call.key), ['src-0', 'src-2', 'src-5', 'missing-id']);
  assert.ok(found instanceof Map);
  assert.deepEqual([...found.keys()], ['src-0', 'src-2', 'src-5']);
  assert.equal(found.get('src-2').id, 'src-2');
  assert.equal(found.has('missing-id'), false);

  const emptyStart = mock.transactions.length;
  const emptyFound = await library.sources([]);
  assert.equal(mock.transactions.length - emptyStart, 0);
  assert.equal(emptyFound.size, 0);

  const invalidOnlyStart = mock.transactions.length;
  const invalidOnlyFound = await library.sources([undefined, null, '', {}]);
  assert.equal(mock.transactions.length - invalidOnlyStart, 0);
  assert.equal(invalidOnlyFound.size, 0);

  const mixedStart = mock.transactions.length;
  const mixedGetsStart = mock.getCalls.length;
  const mixedFound = await library.sources(['src-1', undefined, null, '', {}, 'src-4', 'src-1']);
  assert.equal(mock.transactions.length - mixedStart, 1);
  assert.deepEqual(mock.getCalls.slice(mixedGetsStart).map((call) => call.key), ['src-1', 'src-4']);
  assert.deepEqual([...mixedFound.keys()], ['src-1', 'src-4']);

  mock.db.onversionchange();
  await assert.rejects(
    library.sources(['src-0']),
    (error) => error?.name === 'InvalidStateError' && error?.message === LIBRARY_CLOSED_MESSAGE,
  );
  await assert.rejects(
    library.sources([]),
    (error) => error?.name === 'InvalidStateError' && error?.message === LIBRARY_CLOSED_MESSAGE,
  );
});

test('createBackupBlob with async iterable matches array output manifest, checksums, and filenames', async () => {
  const entries = [makeDocEntry(0, 3), makeDocEntry(1, 2), makeDocEntry(2, 1)];
  const exportedAt = 1700000123456;

  const fromArray = await createBackupBlob(entries, { exportedAt });

  async function* streamEntries() {
    for (const entry of entries) {
      yield entry;
    }
  }
  const fromStream = await createBackupBlob(streamEntries(), { exportedAt, totalDocuments: entries.length });

  assert.equal(fromStream.filename, fromArray.filename);
  assert.equal(fromStream.filename, '스컹크 스캔 전체 백업.zip');

  const arrayZip = unzipSync(new Uint8Array(await fromArray.blob.arrayBuffer()));
  const streamZip = unzipSync(new Uint8Array(await fromStream.blob.arrayBuffer()));

  assert.deepEqual(Object.keys(streamZip), Object.keys(arrayZip));
  assert.deepEqual(
    JSON.parse(new TextDecoder().decode(streamZip['manifest.json'])),
    JSON.parse(new TextDecoder().decode(arrayZip['manifest.json'])),
  );
  for (const name of Object.keys(arrayZip)) {
    assert.deepEqual(streamZip[name], arrayZip[name]);
  }

  const parsed = await parseBackupBlob(fromStream.blob);
  assert.equal(parsed.documents.length, 3);
  assert.deepEqual(parsed.documents.map((item) => item.doc.id), ['doc-0', 'doc-1', 'doc-2']);

  async function* singleStream() {
    yield entries[0];
  }
  const singleResult = await createBackupBlob(singleStream(), { exportedAt });
  assert.equal(singleResult.filename, '문서 0-백업.zip');
});

test('createBackupBlob streams one document at a time without preloading later documents', async () => {
  const events = [];
  const progressEvents = [];

  async function* streamEntries() {
    for (let docIndex = 0; docIndex < 3; docIndex += 1) {
      events.push(`load:${docIndex}`);
      const base = makeDocEntry(docIndex, 1);
      base.sources[0].blob = createTrackingBlob(
        new Uint8Array([docIndex + 1, 2, 3]),
        'image/png',
        () => events.push(`read-source:${docIndex}`),
      );
      base.doc.pages[0].image = createTrackingBlob(
        new Uint8Array([docIndex + 4, 5, 6]),
        'image/jpeg',
        () => events.push(`read-page:${docIndex}`),
      );
      yield base;
    }
  }

  const { blob } = await createBackupBlob(streamEntries(), {
    exportedAt: 1700000000000,
    totalDocuments: 3,
    onProgress(progress) {
      progressEvents.push(progress);
    },
  });

  assert.deepEqual(events, [
    'load:0',
    'read-source:0',
    'read-page:0',
    'load:1',
    'read-source:1',
    'read-page:1',
    'load:2',
    'read-source:2',
    'read-page:2',
  ]);
  assert.deepEqual(progressEvents, [
    { completed: 1, total: null, completedDocuments: 0, totalDocuments: 3 },
    { completed: 2, total: null, completedDocuments: 1, totalDocuments: 3 },
    { completed: 3, total: null, completedDocuments: 1, totalDocuments: 3 },
    { completed: 4, total: null, completedDocuments: 2, totalDocuments: 3 },
    { completed: 5, total: null, completedDocuments: 2, totalDocuments: 3 },
    { completed: 6, total: null, completedDocuments: 3, totalDocuments: 3 },
    { completed: 7, total: null, completedDocuments: 3, totalDocuments: 3 },
  ]);

  const parsed = await parseBackupBlob(blob);
  assert.equal(parsed.documents.length, 3);

  const clampedEvents = [];
  async function* overflowStream() {
    yield makeDocEntry(0, 1);
    yield makeDocEntry(1, 1);
    yield makeDocEntry(2, 1);
  }
  await createBackupBlob(overflowStream(), {
    exportedAt: 1700000000000,
    totalDocuments: 2,
    onProgress(progress) {
      clampedEvents.push(progress);
    },
  });
  assert.deepEqual(clampedEvents, [
    { completed: 1, total: null, completedDocuments: 0, totalDocuments: 2 },
    { completed: 2, total: null, completedDocuments: 1, totalDocuments: 2 },
    { completed: 3, total: null, completedDocuments: 1, totalDocuments: 2 },
    { completed: 4, total: null, completedDocuments: 2, totalDocuments: 2 },
    { completed: 5, total: null, completedDocuments: 2, totalDocuments: 2 },
    { completed: 6, total: null, completedDocuments: 2, totalDocuments: 2 },
    { completed: 7, total: null, completedDocuments: 2, totalDocuments: 2 },
  ]);
});

test('createBackupBlob async iterable enforces empty, duplicate ID, limits, and abort checks', async () => {
  async function* emptyStream() {}
  await assert.rejects(createBackupBlob(emptyStream()), /백업할 문서가 없어요/);

  async function* duplicateStream() {
    yield makeDocEntry(0, 1);
    yield makeDocEntry(0, 1);
  }
  await assert.rejects(createBackupBlob(duplicateStream()), /백업을 만들 수 없어요/);

  async function* oversizedManifestStream() {
    const entry = makeDocEntry(0, 1);
    entry.doc.pages[0].ocr = { text: 'a'.repeat(MAX_BACKUP_MANIFEST_BYTES), lines: [], edited: true };
    yield entry;
  }
  await assert.rejects(
    createBackupBlob(oversizedManifestStream()),
    (error) => error?.backupKind === 'too-large' && /manifest\.json/.test(error.message),
  );

  async function* oversizedBytesStream() {
    const entry = makeDocEntry(0, 1);
    entry.sources[0].blob = {
      size: 1024 * 1024 * 1024 + 1,
      type: 'image/png',
      slice() {
        throw new Error('should not read oversized blob');
      },
    };
    yield entry;
  }
  await assert.rejects(
    createBackupBlob(oversizedBytesStream()),
    (error) => error?.backupKind === 'too-large',
  );

  async function* tooManyEntriesStream() {
    yield makeDocEntry(0, 1);
    const unreadBlob = {
      size: 0,
      type: 'image/jpeg',
      slice() {
        throw new Error('should not read blob when entry limit is exceeded');
      },
    };
    const pages = [];
    for (let i = 0; i < 65533; i += 1) {
      pages.push({
        id: `doc-1-page-${i}`,
        sourceId: 'doc-1-src-0',
        side: 0,
        width: 400,
        height: 600,
        image: unreadBlob,
        ocr: null,
        preservedOcr: null,
      });
    }
    yield {
      doc: {
        id: 'doc-1',
        title: '엔트리 초과 문서',
        createdAt: 1700000001000,
        updatedAt: 1700000001500,
        revision: 1,
        pages,
      },
      sources: [
        {
          id: 'doc-1-src-0',
          blob: unreadBlob,
          settings: defaultSettings(),
        },
      ],
    };
  }
  await assert.rejects(
    createBackupBlob(tooManyEntriesStream()),
    (error) => error?.backupKind === 'too-large',
  );

  const controller = new AbortController();
  const loaded = [];
  async function* abortingStream() {
    for (let docIndex = 0; docIndex < 3; docIndex += 1) {
      loaded.push(docIndex);
      yield makeDocEntry(docIndex, 1);
    }
  }
  await assert.rejects(
    createBackupBlob(abortingStream(), {
      signal: controller.signal,
      onProgress({ completed }) {
        if (completed === 1) controller.abort();
      },
    }),
    (error) => error?.name === 'AbortError',
  );
  assert.deepEqual(loaded, [0]);
});
