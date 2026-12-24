import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { isLibraryConflict, openLibrary } from '../src/store.js';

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

function fakePage(id, { thumbnail = null } = {}) {
  return {
    id,
    sourceId: `${id}-source`,
    side: 0,
    width: 1200,
    height: 1500,
    image: { tag: `full-${id}` },
    ...(thumbnail ? { thumbnail } : {}),
    ocr: null,
  };
}

test('setPageThumbnails persists inline, legacy tail, and ordered tail thumbnails without bumping revision', async (t) => {
  const previousIndexedDb = globalThis.indexedDB;
  const { fakeIndexedDb, stores } = createIndexedDbMock();
  globalThis.indexedDB = fakeIndexedDb;
  t.after(() => {
    globalThis.indexedDB = previousIndexedDb;
  });
  const docs = stores.get('documents');
  const summaries = stores.get('summaries');
  docs.set('legacy', {
    id: 'legacy',
    title: '이전 문서',
    createdAt: 10,
    updatedAt: 20,
    revision: 4,
    pages: [
      fakePage('p1'),
      fakePage('p2', { thumbnail: { tag: 'existing-p2' } }),
    ],
  });
  docs.set('legacy\0tail', {
    id: 'legacy\0tail',
    pageIds: ['p3'],
    count: 1,
    updatedAt: 20,
    revision: 4,
  });
  docs.set('legacy\0page\0p3', {
    id: 'legacy\0page\0p3',
    page: fakePage('p3'),
  });
  docs.set('legacy\x00ord\x0000000000', {
    id: 'legacy\x00ord\x0000000000',
    page: fakePage('p4'),
  });
  summaries.set('legacy', {
    id: 'legacy',
    title: '이전 문서',
    updatedAt: 20,
    pageCount: 4,
    coverThumbnail: { tag: 'cover-thumb' },
    revision: 4,
  });
  const library = await openLibrary();
  const changed = await library.setPageThumbnails('legacy', 4, new Map([
    ['p1', { tag: 'thumb-p1' }],
    ['p2', { tag: 'overwrite-p2' }],
    ['p3', { tag: 'thumb-p3' }],
    ['p4', { tag: 'thumb-p4' }],
  ]));
  assert.equal(changed, true);
  assert.equal(summaries.get('legacy').revision, 4);
  assert.equal(summaries.get('legacy').updatedAt, 20);
  const loaded = await library.get('legacy');
  assert.equal(loaded.revision, 4);
  assert.equal(loaded.updatedAt, 20);
  assert.deepEqual(loaded.pages.map((page) => page.thumbnail), [
    { tag: 'thumb-p1' },
    { tag: 'existing-p2' },
    { tag: 'thumb-p3' },
    { tag: 'thumb-p4' },
  ]);
  const second = await library.setPageThumbnails('legacy', 4, new Map([
    ['p1', { tag: 'again-p1' }],
  ]));
  assert.equal(second, false);
});

test('setPageThumbnails rejects stale revisions and leaves stored pages untouched', async (t) => {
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
    revision: 5,
    pages: [fakePage('p1')],
  });
  stores.get('summaries').set('legacy', {
    id: 'legacy',
    title: '이전 문서',
    updatedAt: 1,
    pageCount: 1,
    revision: 5,
  });
  const library = await openLibrary();
  assert.equal(await library.setPageThumbnails('legacy', 5, new Map()), false);
  await assert.rejects(
    library.setPageThumbnails('legacy', 4, new Map([['p1', { tag: 'thumb-p1' }]])),
    (error) => isLibraryConflict(error),
  );
  const loaded = await library.get('legacy');
  assert.equal(loaded.revision, 5);
  assert.equal(loaded.pages[0].thumbnail, undefined);
});

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-page-thumb-'));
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

test('thumbnail backfill pauses for documents and dialogs and resumes afterward', async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 32;
    canvas.height = 32;
    const image = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const tx = db.transaction(['documents', 'summaries'], 'readwrite');
    tx.objectStore('documents').put({
      id: 'pause-test', title: '일시 중지 테스트', createdAt: 1, updatedAt: 1, revision: 1,
      pages: [
        { id: 'p1', sourceId: 's1', width: 32, height: 32, image },
        { id: 'p2', sourceId: 's2', width: 32, height: 32, image },
      ],
    });
    tx.objectStore('summaries').put({
      id: 'pause-test', title: '일시 중지 테스트', updatedAt: 1, pageCount: 2, cover: image, revision: 1,
    });
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  });
  await page.addInitScript(() => {
    window.idleTasks = [];
    window.requestIdleCallback = (callback, options) => {
      window.idleTasks.push({ callback, timeout: options.timeout });
    };
    window.decodeCount = 0;
    const decode = window.createImageBitmap;
    window.createImageBitmap = (...args) => {
      window.decodeCount += 1;
      return decode(...args);
    };
  });
  await page.reload();
  await page.locator('.document-card[data-doc-id="pause-test"]').click();
  await page.locator('.page-row[data-id="p1"]').waitFor();
  await page.evaluate(() => {
    for (const task of window.idleTasks.filter((item) => item.timeout === 2000)) task.callback();
    window.idleTasks = window.idleTasks.filter((item) => item.timeout !== 2000);
  });
  assert.equal(await page.evaluate(() => window.decodeCount), 0);

  await page.getByRole('button', { name: '내보내기' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('heading', { name: '내보내기' }).waitFor();
  await page.evaluate(() => {
    for (const task of window.idleTasks.filter((item) => item.timeout === 1500)) task.callback();
    window.idleTasks = window.idleTasks.filter((item) => item.timeout !== 1500);
  });
  assert.equal(await page.evaluate(() => window.decodeCount), 0);

  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.waitForFunction(() => window.idleTasks.some((item) => item.timeout === 1500));
  await page.evaluate(() => {
    for (const task of window.idleTasks.filter((item) => item.timeout === 1500)) task.callback();
    window.idleTasks = window.idleTasks.filter((item) => item.timeout !== 1500);
  });
  await page.waitForFunction(() => window.decodeCount === 2);
});

test('opening a legacy document persists page thumbnails without bumping revision', async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 960;
    canvas.height = 1280;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#f8f8f5';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#1f2937';
    ctx.fillRect(100, 140, 760, 80);
    const fullBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('skunk-scan', 3);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['documents', 'summaries'], 'readwrite');
    tx.objectStore('documents').put({
      id: 'legacy-e2e',
      title: '기존 썸네일 테스트',
      createdAt: 1000,
      updatedAt: 1000,
      revision: 3,
      pages: [
        { id: 'lp1', sourceId: 'ls1', side: 0, width: 960, height: 1280, image: fullBlob, ocr: null },
        { id: 'lp2', sourceId: 'ls2', side: 0, width: 960, height: 1280, image: fullBlob, ocr: null },
      ],
    });
    tx.objectStore('summaries').put({
      id: 'legacy-e2e',
      title: '기존 썸네일 테스트',
      updatedAt: 1000,
      pageCount: 2,
      cover: fullBlob,
      revision: 3,
    });
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  });

  await page.reload();
  await page.locator('.document-card[data-doc-id="legacy-e2e"]').click();
  await page.locator('.page-row[data-id="lp1"]').waitFor();

  let persisted = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    persisted = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('skunk-scan', 3);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const tx = db.transaction(['documents', 'summaries']);
      const [doc, summary] = await Promise.all([
        new Promise((resolve, reject) => {
          const req = tx.objectStore('documents').get('legacy-e2e');
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        }),
        new Promise((resolve, reject) => {
          const req = tx.objectStore('summaries').get('legacy-e2e');
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        }),
      ]);
      db.close();
      return {
        docRevision: doc.revision,
        summaryRevision: summary.revision,
        thumbSizes: doc.pages.map((item) => item.thumbnail?.size ?? 0),
        fullSizes: doc.pages.map((item) => item.image?.size ?? 0),
      };
    });
    if (persisted.thumbSizes.every((size) => size > 0)) break;
    await page.waitForTimeout(250);
  }

  assert.equal(persisted.docRevision, 3);
  assert.equal(persisted.summaryRevision, 3);
  for (let i = 0; i < persisted.thumbSizes.length; i += 1) {
    assert.ok(persisted.thumbSizes[i] > 0);
    assert.ok(persisted.thumbSizes[i] < persisted.fullSizes[i]);
  }
});
