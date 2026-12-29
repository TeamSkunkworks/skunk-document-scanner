import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { unzipSync, zipSync } from 'fflate';
import { build, preview } from './test-vite.js';
import { downloadBytes, launchChromium } from './launch-chromium.js';
import { BACKUP_FORMAT, BACKUP_VERSION, createBackupBlob, parseBackupBlob } from '../src/backup.js';
import { openLibrary } from '../src/store.js';

function bookSource() {
  return {
    id: 'source-book',
    blob: new Blob([new Uint8Array([9, 8, 7, 6])], { type: 'image/png' }),
    settings: {
      mode: 'book',
      corners: [
        { x: 0.08, y: 0.1 },
        { x: 0.92, y: 0.08 },
        { x: 0.95, y: 0.9 },
        { x: 0.06, y: 0.92 },
      ],
      split: 0.48,
      spreadTurns: 1,
      straighten: true,
      filter: 'gray',
      turns: 2,
      erasures: [
        { side: 0, sx: 0.2, sy: 0.3, sr: 0.05 },
        { side: 1, sx: 0.7, sy: 0.4, sr: 0.04 },
      ],
    },
  };
}

function documentSource() {
  return {
    id: 'source-doc',
    blob: new Blob([new Uint8Array([1, 1, 2, 3])], { type: 'image/jpeg' }),
    settings: {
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
    },
  };
}

function sampleEntries() {
  const book = bookSource();
  const single = documentSource();
  return [{
    doc: {
      id: 'doc-book',
      title: '펼친 책 문서',
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      revision: 4,
      pages: [
        {
          id: 'page-left',
          sourceId: 'source-book',
          side: 0,
          width: 400,
          height: 600,
          image: new Blob([new Uint8Array([10, 20, 30])], { type: 'image/jpeg' }),
          ocr: { text: '왼쪽 교정본', lines: [], edited: true },
          preservedOcr: null,
        },
        {
          id: 'page-right',
          sourceId: 'source-book',
          side: 1,
          width: 410,
          height: 610,
          image: new Blob([new Uint8Array([40, 50, 60, 70])], { type: 'image/jpeg' }),
          ocr: { text: '오른쪽 자동 인식', lines: [{ text: '오른쪽 자동 인식' }], edited: false },
          preservedOcr: { text: '오른쪽 이전 교정본', reason: 'edit', savedAt: 1700000000500 },
          importedFileKey: 'sha256:book.png:abc',
        },
        {
          id: 'page-next',
          sourceId: 'source-doc',
          side: 0,
          width: 800,
          height: 1000,
          image: new Blob([new Uint8Array([80, 90])], { type: 'image/jpeg' }),
          ocr: null,
          preservedOcr: null,
        },
      ],
    },
    sources: [book, single],
  }];
}

async function sampleBackup() {
  const { blob, filename } = await createBackupBlob(sampleEntries(), { exportedAt: 1700000002000 });
  return { blob, filename };
}

function entriesOfBytes(bytes) {
  return unzipSync(bytes);
}

async function entriesOfBlob(blob) {
  return unzipSync(new Uint8Array(await blob.arrayBuffer()));
}

function manifestOf(entries) {
  return JSON.parse(new TextDecoder().decode(entries['manifest.json']));
}

function rezip(entries) {
  return new Blob([zipSync(entries, { level: 0 })], { type: 'application/zip' });
}

function replaceManifest(entries, mutate) {
  const manifest = manifestOf(entries);
  mutate(manifest);
  entries['manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest));
  return entries;
}

test('backup roundtrip preserves originals, book settings, page order, OCR and preserved corrections', async () => {
  const entries = sampleEntries();
  const { blob, filename } = await createBackupBlob(entries, { exportedAt: 1700000002000 });
  assert.equal(blob.type, 'application/zip');
  assert.equal(filename, '펼친 책 문서-백업.zip');
  const zipEntries = await entriesOfBlob(blob);
  const manifest = manifestOf(zipEntries);
  assert.equal(manifest.format, BACKUP_FORMAT);
  assert.equal(manifest.version, BACKUP_VERSION);
  assert.equal(manifest.includesOriginals, true);
  assert.equal(manifest.exportedAt, 1700000002000);
  assert.deepEqual(manifest.documents[0].pages.map((page) => page.id), ['page-left', 'page-right', 'page-next']);
  assert.deepEqual(manifest.documents[0].pages.map((page) => page.side), [0, 1, 0]);
  assert.equal(manifest.documents[0].sources[0].settings.mode, 'book');
  assert.equal(manifest.documents[0].sources[0].settings.split, 0.48);
  assert.equal(manifest.documents[0].sources[0].settings.filter, 'gray');
  assert.deepEqual(manifest.documents[0].sources[0].settings.erasures.map((spot) => spot.side), [0, 1]);

  const parsed = await parseBackupBlob(blob);
  assert.equal(parsed.exportedAt, 1700000002000);
  assert.equal(parsed.documents.length, 1);
  const [restored] = parsed.documents;
  assert.equal(restored.doc.id, 'doc-book');
  assert.equal(restored.doc.title, '펼친 책 문서');
  assert.equal(restored.doc.revision, 4);
  assert.deepEqual(restored.doc.pages.map((page) => page.id), ['page-left', 'page-right', 'page-next']);
  assert.deepEqual(restored.doc.pages.map((page) => page.sourceId), ['source-book', 'source-book', 'source-doc']);
  assert.deepEqual(restored.doc.pages.map((page) => page.side), [0, 1, 0]);
  assert.deepEqual(restored.doc.pages[0].ocr, entries[0].doc.pages[0].ocr);
  assert.deepEqual(restored.doc.pages[1].ocr, entries[0].doc.pages[1].ocr);
  assert.deepEqual(restored.doc.pages[1].preservedOcr, entries[0].doc.pages[1].preservedOcr);
  assert.equal(restored.doc.pages[1].importedFileKey, 'sha256:book.png:abc');
  assert.equal(restored.doc.pages[2].ocr, null);
  assert.deepEqual(new Uint8Array(await restored.doc.pages[0].image.arrayBuffer()), new Uint8Array([10, 20, 30]));
  assert.equal(restored.doc.pages[0].image.type, 'image/jpeg');
  assert.deepEqual(restored.sources.map((source) => source.id), ['source-book', 'source-doc']);
  assert.deepEqual(restored.sources[0].settings, entries[0].sources[0].settings);
  assert.deepEqual(new Uint8Array(await restored.sources[0].blob.arrayBuffer()), new Uint8Array([9, 8, 7, 6]));
  assert.equal(restored.sources[0].blob.type, 'image/png');
});

test('whole-library backup preserves multiple documents in order', async () => {
  const [first] = sampleEntries();
  const second = {
    doc: {
      id: 'doc-second',
      title: '두 번째 문서',
      createdAt: 1700000003000,
      updatedAt: 1700000004000,
      revision: 1,
      pages: [{
        id: 'page-second',
        sourceId: 'source-doc',
        side: 0,
        width: 10,
        height: 10,
        image: new Blob([new Uint8Array([5, 6])], { type: 'image/jpeg' }),
        ocr: { text: '두 번째 문서 텍스트', lines: [], edited: true },
        preservedOcr: null,
      }],
    },
    sources: [documentSource()],
  };
  const { blob, filename } = await createBackupBlob([first, second]);
  assert.equal(filename, '스컹크 스캔 전체 백업.zip');
  const parsed = await parseBackupBlob(blob);
  assert.deepEqual(parsed.documents.map((entry) => entry.doc.id), ['doc-book', 'doc-second']);
  assert.deepEqual(parsed.documents.map((entry) => entry.doc.title), ['펼친 책 문서', '두 번째 문서']);
  assert.equal(parsed.documents[1].doc.pages[0].ocr.text, '두 번째 문서 텍스트');
  assert.deepEqual(new Uint8Array(await parsed.documents[1].sources[0].blob.arrayBuffer()), new Uint8Array([1, 1, 2, 3]));
});

test('backup of a remaining book side keeps both-side source settings', async () => {
  const source = bookSource();
  const doc = {
    id: 'doc-left-only',
    title: '왼쪽만 남은 책',
    createdAt: 1700000000000,
    updatedAt: 1700000001000,
    revision: 2,
    pages: [{
      id: 'page-left',
      sourceId: 'source-book',
      side: 0,
      width: 400,
      height: 600,
      image: new Blob([new Uint8Array([3, 2, 1])], { type: 'image/jpeg' }),
      ocr: { text: '남은 왼쪽 교정본', lines: [], edited: true },
      preservedOcr: null,
    }],
  };
  const { blob } = await createBackupBlob([{ doc, sources: [source] }]);
  const parsed = await parseBackupBlob(blob);
  assert.equal(parsed.documents[0].doc.pages.length, 1);
  assert.deepEqual(parsed.documents[0].sources[0].settings, source.settings);
  assert.equal(parsed.documents[0].sources[0].settings.mode, 'book');
  assert.deepEqual(parsed.documents[0].sources[0].settings.erasures.map((spot) => spot.side), [0, 1]);
});

test('backup filename stays within the UTF-8 filename limit for a long Korean title', async () => {
  const [entry] = sampleEntries();
  entry.doc.title = '가'.repeat(100);
  const { filename } = await createBackupBlob([entry]);
  assert.ok(new TextEncoder().encode(filename).length <= 255);
  assert.ok(filename.endsWith('-백업.zip'));
});

test('corrupt backup page bytes are rejected by checksum', async () => {
  const { blob } = await sampleBackup();
  const entries = await entriesOfBlob(blob);
  const manifest = manifestOf(entries);
  const pageFile = manifest.documents[0].pages[0].file;
  entries[pageFile] = entries[pageFile].slice();
  entries[pageFile][0] ^= 0xff;
  await assert.rejects(parseBackupBlob(rezip(entries)), /손상되어 복원할 수 없어요/);
});

test('truncated and non-zip backups are rejected', async () => {
  const { blob } = await sampleBackup();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  await assert.rejects(parseBackupBlob(new Blob([bytes.slice(0, bytes.length - 20)], { type: 'application/zip' })), /손상되어 복원할 수 없어요/);
  await assert.rejects(parseBackupBlob(new Blob(['이것은 백업이 아니에요'], { type: 'application/zip' })), /손상되어 복원할 수 없어요/);
  await assert.rejects(parseBackupBlob(new Blob([], { type: 'application/zip' })), /손상되어 복원할 수 없어요/);
});

test('unsupported backup version and wrong format are rejected', async () => {
  const { blob } = await sampleBackup();
  const future = await entriesOfBlob(blob);
  replaceManifest(future, (manifest) => { manifest.version = BACKUP_VERSION + 1; });
  await assert.rejects(parseBackupBlob(rezip(future)), /지원하지 않는 백업 버전이에요/);
  const wrong = await entriesOfBlob(blob);
  replaceManifest(wrong, (manifest) => { manifest.format = 'other-format'; });
  await assert.rejects(parseBackupBlob(rezip(wrong)), /손상되어 복원할 수 없어요/);
});

test('structurally damaged backups are rejected before restore', async () => {
  const { blob } = await sampleBackup();

  const missing = await entriesOfBlob(blob);
  delete missing[manifestOf(missing).documents[0].pages[1].file];
  await assert.rejects(parseBackupBlob(rezip(missing)), /손상되어 복원할 수 없어요/);

  const extra = await entriesOfBlob(blob);
  extra['unexpected.txt'] = new TextEncoder().encode('extra');
  await assert.rejects(parseBackupBlob(rezip(extra)), /손상되어 복원할 수 없어요/);

  const duplicate = await entriesOfBlob(blob);
  replaceManifest(duplicate, (manifest) => { manifest.documents.push(structuredClone(manifest.documents[0])); });
  await assert.rejects(parseBackupBlob(rezip(duplicate)), /손상되어 복원할 수 없어요/);

  const unknownSource = await entriesOfBlob(blob);
  replaceManifest(unknownSource, (manifest) => { manifest.documents[0].pages[0].sourceId = 'missing-source'; });
  await assert.rejects(parseBackupBlob(rezip(unknownSource)), /손상되어 복원할 수 없어요/);

  const badSettings = await entriesOfBlob(blob);
  replaceManifest(badSettings, (manifest) => { manifest.documents[0].sources[0].settings.corners = [{ x: 0, y: 0 }]; });
  await assert.rejects(parseBackupBlob(rezip(badSettings)), /손상되어 복원할 수 없어요/);

  const withoutOriginals = await entriesOfBlob(blob);
  replaceManifest(withoutOriginals, (manifest) => { manifest.includesOriginals = false; });
  await assert.rejects(parseBackupBlob(rezip(withoutOriginals)), /손상되어 복원할 수 없어요/);
});

test('creating a backup without a referenced original fails', async () => {
  const [entry] = sampleEntries();
  await assert.rejects(createBackupBlob([{ doc: entry.doc, sources: [] }]), /원본 사진을 찾지 못해 백업을 만들 수 없어요/);
  await assert.rejects(createBackupBlob([]), /백업할 문서가 없어요/);
});

test('backup IDs containing a null character are rejected when creating a backup', async () => {
  const documentIdEntry = sampleEntries();
  documentIdEntry[0].doc.id = 'victim\0tail';
  await assert.rejects(createBackupBlob(documentIdEntry), /백업을 만들 수 없어요/);

  const sourceIdEntry = sampleEntries();
  sourceIdEntry[0].sources[0].id = 'source-book\0tail';
  for (const page of sourceIdEntry[0].doc.pages) {
    if (page.sourceId === 'source-book') page.sourceId = 'source-book\0tail';
  }
  await assert.rejects(createBackupBlob(sourceIdEntry), /백업을 만들 수 없어요/);

  const pageIdEntry = sampleEntries();
  pageIdEntry[0].doc.pages[0].id = 'page-left\0tail';
  await assert.rejects(createBackupBlob(pageIdEntry), /백업을 만들 수 없어요/);

  const pageSourceIdEntry = sampleEntries();
  pageSourceIdEntry[0].doc.pages[0].sourceId = 'source-book\0tail';
  await assert.rejects(createBackupBlob(pageSourceIdEntry), /백업을 만들 수 없어요/);
});

test('backup IDs containing a null character are rejected when parsing a backup', async () => {
  const { blob } = await sampleBackup();

  const documentIdEntries = await entriesOfBlob(blob);
  replaceManifest(documentIdEntries, (manifest) => { manifest.documents[0].id = 'victim\0tail'; });
  await assert.rejects(parseBackupBlob(rezip(documentIdEntries)), /손상되어 복원할 수 없어요/);

  const sourceIdEntries = await entriesOfBlob(blob);
  replaceManifest(sourceIdEntries, (manifest) => {
    manifest.documents[0].sources[0].id = 'source-book\0tail';
    for (const page of manifest.documents[0].pages) {
      if (page.sourceId === 'source-book') page.sourceId = 'source-book\0tail';
    }
  });
  await assert.rejects(parseBackupBlob(rezip(sourceIdEntries)), /손상되어 복원할 수 없어요/);

  const pageIdEntries = await entriesOfBlob(blob);
  replaceManifest(pageIdEntries, (manifest) => { manifest.documents[0].pages[0].id = 'page-left\0tail'; });
  await assert.rejects(parseBackupBlob(rezip(pageIdEntries)), /손상되어 복원할 수 없어요/);

  const pageSourceIdEntries = await entriesOfBlob(blob);
  replaceManifest(pageSourceIdEntries, (manifest) => { manifest.documents[0].pages[0].sourceId = 'source-book\0tail'; });
  await assert.rejects(parseBackupBlob(rezip(pageSourceIdEntries)), /손상되어 복원할 수 없어요/);
});

test('backup corners outside the unit square or degenerate are rejected when creating a backup', async () => {
  const outOfRange = sampleEntries();
  outOfRange[0].sources[0].settings.corners[0].x = 2;
  await assert.rejects(createBackupBlob(outOfRange), /백업을 만들 수 없어요/);

  const degenerate = sampleEntries();
  degenerate[0].sources[0].settings.corners = [
    { x: 0.5, y: 0.5 },
    { x: 0.5, y: 0.5 },
    { x: 0.5, y: 0.5 },
    { x: 0.5, y: 0.5 },
  ];
  await assert.rejects(createBackupBlob(degenerate), /백업을 만들 수 없어요/);

  const tiny = sampleEntries();
  tiny[0].sources[0].settings.corners = [
    { x: 0.5, y: 0.5 },
    { x: 0.51, y: 0.5 },
    { x: 0.51, y: 0.51 },
    { x: 0.5, y: 0.51 },
  ];
  await assert.rejects(createBackupBlob(tiny), /백업을 만들 수 없어요/);
});

test('backup corners outside the unit square or degenerate are rejected when parsing a backup', async () => {
  const { blob } = await sampleBackup();

  const outOfRange = await entriesOfBlob(blob);
  replaceManifest(outOfRange, (manifest) => { manifest.documents[0].sources[0].settings.corners[0].x = 2; });
  await assert.rejects(parseBackupBlob(rezip(outOfRange)), /손상되어 복원할 수 없어요/);

  const bowTie = await entriesOfBlob(blob);
  replaceManifest(bowTie, (manifest) => {
    manifest.documents[0].sources[0].settings.corners = [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
      { x: 1, y: 0 },
      { x: 0, y: 1 },
    ];
  });
  await assert.rejects(parseBackupBlob(rezip(bowTie)), /손상되어 복원할 수 없어요/);

  const tiny = await entriesOfBlob(blob);
  replaceManifest(tiny, (manifest) => {
    manifest.documents[0].sources[0].settings.corners = [
      { x: 0.5, y: 0.5 },
      { x: 0.51, y: 0.5 },
      { x: 0.51, y: 0.51 },
      { x: 0.5, y: 0.51 },
    ];
  });
  await assert.rejects(parseBackupBlob(rezip(tiny)), /손상되어 복원할 수 없어요/);
});

test('backup book split at the 0 or 1 boundary is rejected when creating a backup', async () => {
  const zeroSplit = sampleEntries();
  zeroSplit[0].sources[0].settings.split = 0;
  await assert.rejects(createBackupBlob(zeroSplit), /백업을 만들 수 없어요/);

  const fullSplit = sampleEntries();
  fullSplit[0].sources[0].settings.split = 1;
  await assert.rejects(createBackupBlob(fullSplit), /백업을 만들 수 없어요/);
});

test('backup book split at the 0 or 1 boundary is rejected when parsing a backup', async () => {
  const { blob } = await sampleBackup();

  const zeroSplit = await entriesOfBlob(blob);
  replaceManifest(zeroSplit, (manifest) => { manifest.documents[0].sources[0].settings.split = 0; });
  await assert.rejects(parseBackupBlob(rezip(zeroSplit)), /손상되어 복원할 수 없어요/);

  const fullSplit = await entriesOfBlob(blob);
  replaceManifest(fullSplit, (manifest) => { manifest.documents[0].sources[0].settings.split = 1; });
  await assert.rejects(parseBackupBlob(rezip(fullSplit)), /손상되어 복원할 수 없어요/);
});

test('backup timestamps outside the valid Date range are rejected when creating a backup', async () => {
  const updatedAtEntry = sampleEntries();
  updatedAtEntry[0].doc.updatedAt = 1e20;
  await assert.rejects(createBackupBlob(updatedAtEntry), /백업을 만들 수 없어요/);

  const createdAtEntry = sampleEntries();
  createdAtEntry[0].doc.createdAt = 1e20;
  await assert.rejects(createBackupBlob(createdAtEntry), /백업을 만들 수 없어요/);

  await assert.rejects(createBackupBlob(sampleEntries(), { exportedAt: 1e20 }), /백업을 만들 수 없어요/);
});

test('backup timestamps outside the valid Date range are rejected when parsing a backup', async () => {
  const { blob } = await sampleBackup();

  const updatedAtEntries = await entriesOfBlob(blob);
  replaceManifest(updatedAtEntries, (manifest) => { manifest.documents[0].updatedAt = 1e20; });
  await assert.rejects(parseBackupBlob(rezip(updatedAtEntries)), /손상되어 복원할 수 없어요/);

  const createdAtEntries = await entriesOfBlob(blob);
  replaceManifest(createdAtEntries, (manifest) => { manifest.documents[0].createdAt = 1e20; });
  await assert.rejects(parseBackupBlob(rezip(createdAtEntries)), /손상되어 복원할 수 없어요/);

  const exportedAtEntries = await entriesOfBlob(blob);
  replaceManifest(exportedAtEntries, (manifest) => { manifest.exportedAt = 1e20; });
  await assert.rejects(parseBackupBlob(rezip(exportedAtEntries)), /손상되어 복원할 수 없어요/);

  const boundaryEntries = await entriesOfBlob(blob);
  replaceManifest(boundaryEntries, (manifest) => { manifest.documents[0].updatedAt = 8640000000000000; });
  const parsed = await parseBackupBlob(rezip(boundaryEntries));
  assert.equal(parsed.documents[0].doc.updatedAt, 8640000000000000);
});

test('library restore rejects IDs containing a null character before saving', async (t) => {
  const previousIndexedDb = globalThis.indexedDB;
  const transactions = [];
  globalThis.indexedDB = {
    open() {
      const request = { result: null, error: null };
      const db = {
        close() {},
        transaction(...args) {
          transactions.push(args);
          throw new Error('복원 전에 트랜잭션을 시작하면 안 돼요.');
        },
      };
      queueMicrotask(() => {
        request.result = db;
        request.onsuccess?.();
      });
      return request;
    },
  };
  t.after(() => {
    globalThis.indexedDB = previousIndexedDb;
  });
  const library = await openLibrary();
  const [entry] = sampleEntries();
  await assert.rejects(
    library.restore([{ doc: { ...entry.doc, id: 'victim\0tail' }, sources: entry.sources }]),
    /손상되어 복원할 수 없어요/,
  );
  await assert.rejects(
    library.restore([{ doc: entry.doc, sources: [{ ...entry.sources[0], id: 'source-book\0tail' }] }]),
    /손상되어 복원할 수 없어요/,
  );
  await assert.rejects(
    library.restore([{
      doc: {
        ...entry.doc,
        pages: entry.doc.pages.map((page, index) => (index === 0 ? { ...page, id: 'page-left\0tail' } : page)),
      },
      sources: entry.sources,
    }]),
    /손상되어 복원할 수 없어요/,
  );
  await assert.rejects(
    library.restore([{
      doc: {
        ...entry.doc,
        pages: entry.doc.pages.map((page, index) => (index === 0 ? { ...page, sourceId: 'source-book\0tail' } : page)),
      },
      sources: entry.sources,
    }]),
    /손상되어 복원할 수 없어요/,
  );
  assert.deepEqual(transactions, []);
});

function installMockIndexedDb(t, initialStores = {}) {
  const previousIndexedDb = globalThis.indexedDB;
  const previousKeyRange = globalThis.IDBKeyRange;
  let stores = {
    summaries: new Set(initialStores.summaries ?? []),
    documents: new Set(initialStores.documents ?? []),
    sources: new Set(initialStores.sources ?? []),
  };
  let getAllKeysCalls = 0;
  const getKeyCalls = [];
  const putCalls = [];

  globalThis.IDBKeyRange = {
    bound(lower, upper, lowerOpen = false, upperOpen = false) {
      return { lower, upper, lowerOpen, upperOpen };
    },
  };

  function matchKey(storeSet, query) {
    const sorted = [...storeSet].sort();
    if (query && typeof query === 'object' && 'lower' in query && 'upper' in query) {
      return sorted.find((key) => {
        const aboveLower = query.lowerOpen ? key > query.lower : key >= query.lower;
        const belowUpper = query.upperOpen ? key < query.upper : key <= query.upper;
        return aboveLower && belowUpper;
      });
    }
    return storeSet.has(query) ? query : undefined;
  }

  globalThis.indexedDB = {
    open() {
      const openReq = { result: null, error: null };
      const db = {
        close() {},
        transaction() {
          let aborted = false;
          let pending = 0;
          let completionScheduled = false;
          const tx = {
            error: null,
            oncomplete: null,
            onabort: null,
            abort() {
              if (aborted) return;
              aborted = true;
              queueMicrotask(() => tx.onabort?.());
            },
            objectStore(name) {
              const storeSet = stores[name];
              return {
                getAllKeys() {
                  getAllKeysCalls += 1;
                  throw new Error('getAllKeys must not be called');
                },
                getKey(query) {
                  getKeyCalls.push({ store: name, query });
                  const req = { result: undefined, error: null, onsuccess: null, onerror: null };
                  pending += 1;
                  queueMicrotask(() => {
                    pending -= 1;
                    if (aborted) return;
                    req.result = matchKey(storeSet, query);
                    req.onsuccess?.();
                    if (!aborted && pending === 0 && !completionScheduled) {
                      completionScheduled = true;
                      queueMicrotask(() => {
                        if (!aborted) tx.oncomplete?.();
                      });
                    }
                  });
                  return req;
                },
                put(value) {
                  putCalls.push({ store: name, value });
                  if (value?.id !== undefined) storeSet.add(value.id);
                },
              };
            },
          };
          return tx;
        },
      };
      queueMicrotask(() => {
        openReq.result = db;
        openReq.onsuccess?.();
      });
      return openReq;
    },
  };

  t.after(() => {
    globalThis.indexedDB = previousIndexedDb;
    globalThis.IDBKeyRange = previousKeyRange;
  });

  return {
    reset(nextStores = {}) {
      stores = {
        summaries: new Set(nextStores.summaries ?? []),
        documents: new Set(nextStores.documents ?? []),
        sources: new Set(nextStores.sources ?? []),
      };
      getAllKeysCalls = 0;
      getKeyCalls.length = 0;
      putCalls.length = 0;
    },
    getAllKeysCalls: () => getAllKeysCalls,
    getKeyCalls,
    putCalls,
  };
}

test('library restore uses targeted getKey lookups without calling getAllKeys and ignores unrelated prefixes', async (t) => {
  const extraDocs = Array.from({ length: 50 }, (_, index) => `existing-doc-${index}`);
  const extraSources = Array.from({ length: 50 }, (_, index) => `existing-source-${index}`);
  const mock = installMockIndexedDb(t, {
    summaries: [...extraDocs, 'doc-book-other'],
    documents: [...extraDocs, 'doc-book-other', 'doc-book\u0001'],
    sources: [...extraSources, 'source-book-other'],
  });
  const library = await openLibrary();
  const entries = sampleEntries();
  const summaries = await library.restore(entries);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].id, 'doc-book');
  assert.equal(mock.getAllKeysCalls(), 0);
  assert.equal(mock.getKeyCalls.length, 5);
  assert.equal(mock.putCalls.length, 4);
});

test('library restore rejects exact document, null-prefix incremental, and source conflicts in original order without getAllKeys', async (t) => {
  const [first] = sampleEntries();
  const second = {
    doc: {
      ...first.doc,
      id: 'doc-second',
      title: '두 번째 문서',
      pages: [{
        ...first.doc.pages[2],
        id: 'page-second',
        sourceId: 'source-second',
      }],
    },
    sources: [{ ...documentSource(), id: 'source-second' }],
  };

  const cases = [
    {
      name: 'exact summary conflict',
      initial: { summaries: ['doc-book'] },
      input: [first],
      pattern: /이미 보관함에 있는 문서라 복원하지 않았어요.*펼친 책 문서/,
    },
    {
      name: 'exact document conflict',
      initial: { documents: ['doc-book'] },
      input: [first],
      pattern: /이미 보관함에 있는 문서라 복원하지 않았어요.*펼친 책 문서/,
    },
    {
      name: 'incremental tail key prefix conflict',
      initial: { documents: ['doc-book\0tail'] },
      input: [first],
      pattern: /이미 보관함에 있는 문서라 복원하지 않았어요.*펼친 책 문서/,
    },
    {
      name: 'incremental page key prefix conflict',
      initial: { documents: ['doc-book\0page\0p1'] },
      input: [first],
      pattern: /이미 보관함에 있는 문서라 복원하지 않았어요.*펼친 책 문서/,
    },
    {
      name: 'incremental order key prefix conflict',
      initial: { documents: ['doc-book\0ord\u000000000000'] },
      input: [first],
      pattern: /이미 보관함에 있는 문서라 복원하지 않았어요.*펼친 책 문서/,
    },
    {
      name: 'source ID conflict',
      initial: { sources: ['source-doc'] },
      input: [first],
      pattern: /이미 보관함에 있는 원본 사진이 있어 복원하지 않았어요/,
    },
    {
      name: 'document conflict takes precedence over source conflict',
      initial: { documents: ['doc-second\0tail'], sources: ['source-book'] },
      input: [first, second],
      pattern: /이미 보관함에 있는 문서라 복원하지 않았어요.*두 번째 문서/,
    },
    {
      name: 'earlier document conflict takes precedence over later document conflict',
      initial: { summaries: ['doc-book'], documents: ['doc-second'] },
      input: [first, second],
      pattern: /이미 보관함에 있는 문서라 복원하지 않았어요.*펼친 책 문서/,
    },
  ];

  const mock = installMockIndexedDb(t);
  for (const scenario of cases) {
    mock.reset(scenario.initial);
    const library = await openLibrary();
    await assert.rejects(library.restore(scenario.input), scenario.pattern, scenario.name);
    assert.equal(mock.getAllKeysCalls(), 0, scenario.name);
    assert.equal(mock.putCalls.length, 0, scenario.name);
  }
});

function isAllowedRequestUrl(url, origin) {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin || parsed.protocol === 'data:' || parsed.protocol === 'blob:';
  } catch {
    return false;
  }
}

test('document backup restores offline into a new library and stays editable and exportable', { timeout: 120_000 }, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-8-'));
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
  const fixturePage = await browser.newPage();
  const fixtureImages = await fixturePage.evaluate(() => {
    function makeBook() {
    const sheet = document.createElement('canvas');
    sheet.width = 1040;
    sheet.height = 690;
    const ctx = sheet.getContext('2d');
    ctx.fillStyle = '#243e34';
    ctx.fillRect(0, 0, 1040, 690);
    ctx.fillStyle = '#f8f5eb';
    ctx.fillRect(70, 45, 900, 598);
    const spine = ctx.createLinearGradient(493, 0, 563, 0);
    spine.addColorStop(0, '#f8f5eb');
    spine.addColorStop(0.5, '#6e695f');
    spine.addColorStop(1, '#f8f5eb');
    ctx.fillStyle = spine;
    ctx.fillRect(493, 45, 70, 598);
    for (const [index, x] of [113, 582].entries()) {
      ctx.fillStyle = index ? '#973443' : '#226a54';
      ctx.fillRect(x, 75, 302, 16);
      ctx.fillStyle = '#1c2720';
      ctx.font = 'bold 42px Arial';
      ctx.fillText(index ? 'RIGHT PAGE' : 'LEFT PAGE', x, 163);
      ctx.font = '22px Arial';
      for (let row = 0; row < 11; row++) ctx.fillText('Reading journal notes', x, 210 + row * 32);
    }
    return sheet.toDataURL('image/png').split(',')[1];
    }
    function makeSingle() {
      const sheet = document.createElement('canvas');
      sheet.width = 900;
      sheet.height = 700;
      const ctx = sheet.getContext('2d');
      ctx.fillStyle = '#263e36';
      ctx.fillRect(0, 0, 900, 700);
      ctx.fillStyle = '#faf8f0';
      ctx.fillRect(90, 70, 720, 560);
      ctx.fillStyle = '#15231c';
      ctx.font = 'bold 64px Arial';
      ctx.fillText('APPENDED PAGE', 170, 330);
      return sheet.toDataURL('image/png').split(',')[1];
    }
    return { book: makeBook(), single: makeSingle() };
  });
  await fixturePage.close();
  const bookPhoto = { buffer: Buffer.from(fixtureImages.book, 'base64'), mimeType: 'image/png', name: 'book.png' };
  const singlePhoto = { buffer: Buffer.from(fixtureImages.single, 'base64'), mimeType: 'image/png', name: 'appended.png' };

  async function openContext() {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
    context.setDefaultTimeout(8000);
    const errors = [];
    const externalRequests = [];
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    context.on('request', (request) => {
      if (!isAllowedRequestUrl(request.url(), origin)) externalRequests.push(request.url());
    });
    t.after(async () => { await context.close(); });
    return { context, page, errors, externalRequests };
  }

  const first = await openContext();
  await first.page.goto(origin);
  await first.page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  assert.equal(await first.page.getByRole('button', { name: '전체 백업 만들기' }).isDisabled(), true);
  assert.equal(await first.page.getByRole('button', { name: '백업 복원하기' }).isEnabled(), true);

  await first.page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  let dialog = first.page.getByRole('dialog');
  await dialog.getByText('책 · 두 장', { exact: true }).click();
  await dialog.locator('input[type=file]').setInputFiles(bookPhoto);
  await dialog.getByRole('button', { name: '완료 · 2장' }).click();
  await first.page.getByRole('heading', { name: 'book' }).waitFor();
  assert.equal(await first.page.locator('.page-row').count(), 2);

  await first.page.getByRole('button', { name: /^1페이지/ }).click();
  await first.page.getByRole('button', { name: '문자 인식', exact: true }).click();
  dialog = first.page.getByRole('dialog');
  await dialog.getByLabel('현재 페이지 텍스트').fill('복원할 왼쪽 교정본');
  await dialog.getByRole('button', { name: '텍스트 저장' }).click();
  await dialog.getByText('텍스트를 저장했어요.').waitFor();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await first.page.getByRole('button', { name: /^2페이지/ }).click();
  await first.page.getByRole('button', { name: '문자 인식', exact: true }).click();
  await dialog.getByLabel('현재 페이지 텍스트').fill('복원할 오른쪽 교정본');
  await dialog.getByRole('button', { name: '텍스트 저장' }).click();
  await dialog.getByText('텍스트를 저장했어요.').waitFor();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await first.page.getByRole('button', { name: /^1페이지/ }).click();
  await first.page.getByRole('button', { name: '자르기 · 보정' }).click();
  await dialog.getByLabel('색상').selectOption('gray');
  await dialog.locator('.result-stage canvas').waitFor();
  await dialog.getByRole('button', { name: '보정 저장' }).click();
  await first.page.getByText('보정을 저장했어요.', { exact: true }).waitFor();

  await first.page.getByRole('button', { name: '백업', exact: true }).click();
  dialog = first.page.getByRole('dialog');
  assert.match(await dialog.locator('.action-body').textContent(), /편집 전 원본 사진이 포함돼요/);
  await dialog.getByRole('button', { name: '백업 파일 만들기' }).click();
  const backupLink = dialog.getByRole('link', { name: '파일 저장' });
  await backupLink.waitFor();
  const [download] = await Promise.all([first.page.waitForEvent('download'), backupLink.click()]);
  assert.equal(download.suggestedFilename(), 'book-백업.zip');
  const backupBytes = await downloadBytes(download);
  await dialog.getByRole('button', { name: '닫기' }).click();

  const backupEntries = entriesOfBytes(new Uint8Array(backupBytes));
  const backupManifest = manifestOf(backupEntries);
  assert.equal(backupManifest.format, BACKUP_FORMAT);
  assert.equal(backupManifest.version, BACKUP_VERSION);
  assert.equal(backupManifest.includesOriginals, true);
  assert.deepEqual(backupManifest.documents[0].pages.map((page) => page.side), [0, 1]);
  assert.deepEqual(backupManifest.documents[0].pages.map((page) => page.ocr?.text), ['복원할 왼쪽 교정본', '복원할 오른쪽 교정본']);
  assert.equal(backupManifest.documents[0].sources[0].settings.mode, 'book');
  assert.equal(backupManifest.documents[0].sources[0].settings.filter, 'gray');
  assert.ok(Object.keys(backupEntries).some((name) => name.endsWith('.png')));
  assert.deepEqual(first.externalRequests, []);
  assert.deepEqual(first.errors, []);

  await first.page.locator('.back-link').click();
  await first.page.getByRole('heading', { name: '내 보관함' }).waitFor();
  assert.equal(await first.page.getByRole('button', { name: '전체 백업 만들기' }).isEnabled(), true);
  await first.page.getByRole('button', { name: '전체 백업 만들기' }).click();
  dialog = first.page.getByRole('dialog');
  assert.match(await dialog.locator('.action-body').textContent(), /편집 전 원본 사진이 포함돼요/);
  await dialog.getByRole('button', { name: '백업 파일 만들기' }).click();
  const libraryLink = dialog.getByRole('link', { name: '파일 저장' });
  await libraryLink.waitFor();
  const [libraryDownload] = await Promise.all([first.page.waitForEvent('download'), libraryLink.click()]);
  assert.equal(libraryDownload.suggestedFilename(), '스컹크 스캔 전체 백업.zip');
  const libraryBytes = await downloadBytes(libraryDownload);
  assert.equal(manifestOf(entriesOfBytes(new Uint8Array(libraryBytes))).documents.length, 1);
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  const second = await openContext();
  await second.page.goto(origin);
  await second.page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await second.page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 15_000 });
  await second.context.setOffline(true);
  await second.page.reload();
  await second.page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

  await second.page.getByRole('button', { name: '백업 복원하기' }).click();
  dialog = second.page.getByRole('dialog');
  assert.match(await dialog.locator('.action-body').textContent(), /편집 전 원본 사진이 포함돼요/);
  await dialog.locator('[data-backup-file]').setInputFiles({ name: 'book-백업.zip', mimeType: 'application/zip', buffer: backupBytes });
  await dialog.locator('[data-backup-summary]').filter({ hasText: '페이지 2장' }).waitFor();
  assert.match(await dialog.locator('[data-backup-summary]').textContent(), /원본 사진 \d+장/);
  await dialog.getByRole('button', { name: '복원하기' }).click();
  await second.page.getByText('백업을 복원했어요. 1개 문서를 보관함에 추가했어요.', { exact: true }).waitFor();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await second.page.locator('.document-card').count(), 1);

  await second.page.getByRole('button', { name: /book/ }).first().click();
  await second.page.getByRole('heading', { name: 'book' }).waitFor();
  assert.equal(await second.page.locator('.page-row').count(), 2);

  await second.page.getByRole('button', { name: /^1페이지/ }).click();
  await second.page.getByRole('button', { name: '문자 인식', exact: true }).click();
  dialog = second.page.getByRole('dialog');
  assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '복원할 왼쪽 교정본');
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await second.page.getByRole('button', { name: /^2페이지/ }).click();
  await second.page.getByRole('button', { name: '문자 인식', exact: true }).click();
  assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '복원할 오른쪽 교정본');
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await second.page.getByRole('button', { name: /^1페이지/ }).click();
  await second.page.getByRole('button', { name: '자르기 · 보정' }).click();
  assert.equal(await dialog.getByLabel('색상').inputValue(), 'gray');
  assert.equal(await dialog.getByLabel('책등 위치').isVisible(), true);
  await dialog.getByLabel('색상').selectOption('auto');
  await dialog.locator('.result-stage canvas').waitFor();
  await dialog.getByRole('button', { name: '보정 저장' }).click();
  await second.page.getByText('보정을 저장했어요.', { exact: true }).waitFor();

  await second.page.getByRole('button', { name: '내보내기' }).click();
  dialog = second.page.getByRole('dialog');
  await dialog.getByRole('button', { name: /텍스트 파일/ }).click();
  const txtLink = dialog.getByRole('link', { name: '파일 저장' });
  await txtLink.waitFor();
  const [txtDownload] = await Promise.all([second.page.waitForEvent('download'), txtLink.click()]);
  assert.equal((await downloadBytes(txtDownload)).toString('utf8'), '[1페이지]\n복원할 왼쪽 교정본\n\n[2페이지]\n복원할 오른쪽 교정본');
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await second.page.getByRole('button', { name: '사진 추가' }).click();
  dialog = second.page.getByRole('dialog');
  await dialog.locator('input[type=file]').setInputFiles(singlePhoto);
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await second.page.getByRole('button', { name: /^3페이지/ }).waitFor();
  assert.equal(await second.page.locator('.page-row').count(), 3);
  await second.page.reload();
  await second.page.getByRole('heading', { name: 'book' }).waitFor();
  assert.equal(await second.page.locator('.page-row').count(), 3);
  await second.page.getByRole('button', { name: /^1페이지/ }).click();
  await second.page.getByRole('button', { name: '문자 인식', exact: true }).click();
  dialog = second.page.getByRole('dialog');
  assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '복원할 왼쪽 교정본');
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await second.page.locator('.back-link').click();
  await second.page.getByRole('heading', { name: '내 보관함' }).waitFor();

  await second.page.getByRole('button', { name: '백업 복원하기' }).click();
  dialog = second.page.getByRole('dialog');
  await dialog.locator('[data-backup-file]').setInputFiles({ name: 'book-백업.zip', mimeType: 'application/zip', buffer: backupBytes });
  await dialog.locator('[data-backup-summary]').filter({ hasText: '페이지 2장' }).waitFor();
  await dialog.getByRole('button', { name: '복원하기' }).click();
  await dialog.locator('.inline-message').filter({ hasText: '이미 보관함에 있는 문서라 복원하지 않았어요' }).waitFor();
  assert.equal(await second.page.locator('.document-card').count(), 1);
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  const corruptEntries = entriesOfBytes(new Uint8Array(backupBytes));
  const corruptManifest = manifestOf(corruptEntries);
  const corruptPageFile = corruptManifest.documents[0].pages[0].file;
  corruptEntries[corruptPageFile] = corruptEntries[corruptPageFile].slice();
  corruptEntries[corruptPageFile][0] ^= 0xff;
  await second.page.getByRole('button', { name: '백업 복원하기' }).click();
  dialog = second.page.getByRole('dialog');
  await dialog.locator('[data-backup-file]').setInputFiles({ name: '손상된-백업.zip', mimeType: 'application/zip', buffer: Buffer.from(zipSync(corruptEntries, { level: 0 })) });
  await dialog.locator('.inline-message').filter({ hasText: '손상되어 복원할 수 없어요' }).waitFor();
  assert.equal(await dialog.getByRole('button', { name: '복원하기' }).isDisabled(), true);
  assert.equal(await second.page.locator('.document-card').count(), 1);
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  const futureEntries = entriesOfBytes(new Uint8Array(backupBytes));
  replaceManifest(futureEntries, (manifest) => { manifest.version = BACKUP_VERSION + 1; });
  await second.page.getByRole('button', { name: '백업 복원하기' }).click();
  dialog = second.page.getByRole('dialog');
  await dialog.locator('[data-backup-file]').setInputFiles({ name: '미래-백업.zip', mimeType: 'application/zip', buffer: Buffer.from(zipSync(futureEntries, { level: 0 })) });
  await dialog.locator('.inline-message').filter({ hasText: '지원하지 않는 백업 버전이에요' }).waitFor();
  assert.equal(await second.page.locator('.document-card').count(), 1);
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await second.page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 10;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['documents', 'summaries'], 'readwrite');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('레거시 테스트 문서를 저장하지 못했어요.'));
      tx.objectStore('documents').put({
        id: 'legacy-no-source',
        title: '원본 없는 레거시 문서',
        createdAt: 1,
        updatedAt: 1,
        revision: 1,
        pages: [{
          id: 'legacy-page',
          sourceId: 'missing-source',
          side: 0,
          width: 8,
          height: 10,
          image: blob,
          ocr: null,
        }],
      });
      tx.objectStore('summaries').put({
        id: 'legacy-no-source',
        title: '원본 없는 레거시 문서',
        updatedAt: 1,
        pageCount: 1,
        cover: blob,
        ocrTexts: [],
        ocrPages: [],
        revision: 1,
      });
    });
    db.close();
  });
  await second.page.reload();
  await second.page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await second.page.getByRole('button', { name: '전체 백업 만들기' }).click();
  dialog = second.page.getByRole('dialog');
  await dialog.getByRole('button', { name: '백업 파일 만들기' }).click();
  await dialog.locator('.inline-message').filter({ hasText: '‘원본 없는 레거시 문서’의 원본 사진을 찾지 못해 백업을 만들 수 없어요' }).waitFor();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  assert.deepEqual(second.externalRequests, []);
  assert.deepEqual(second.errors, []);
});
