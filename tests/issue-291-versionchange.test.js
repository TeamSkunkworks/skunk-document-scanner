import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { LIBRARY_CLOSED_MESSAGE, openLibrary } from '../src/store.js';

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
    closed: false,
    onversionchange: null,
    close() {
      db.closed = true;
    },
    transaction(storeNames, mode = 'readonly') {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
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

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-scan-test-'));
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

async function upgradeLibrary(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    let blocked = false;
    const req = indexedDB.open('skunk-scan', 4);
    req.onblocked = () => {
      blocked = true;
    };
    req.onsuccess = () => {
      const version = req.result.version;
      req.result.close();
      resolve({ blocked, version });
    };
    req.onerror = () => reject(req.error);
  }));
}

test('openLibrary closes the database and notifies onVersionChange once', async (t) => {
  const mock = installMock(t);
  let calls = 0;
  let closedAtCall = false;
  const library = await openLibrary({
    onVersionChange: () => {
      calls += 1;
      closedAtCall = mock.db.closed;
    },
  });

  mock.db.onversionchange();
  mock.db.onversionchange();

  assert.equal(calls, 1);
  assert.equal(closedAtCall, true);
  assert.equal(mock.db.closed, true);
  await assert.rejects(
    async () => library.list(),
    (error) => error.name === 'InvalidStateError' && error.message === LIBRARY_CLOSED_MESSAGE,
  );
  await assert.rejects(() => library.get('doc-1'), /업그레이드됐어요/);
  await assert.rejects(
    () => library.renameDocument({ id: 'doc-1', revision: 0, pages: [] }, '새 이름'),
    /새로고침한 뒤 다시 시도해 주세요/,
  );
});

test('openLibrary still closes the database when onVersionChange throws', async (t) => {
  const mock = installMock(t);
  await openLibrary({
    onVersionChange: () => {
      throw new Error('알림 실패');
    },
  });

  assert.doesNotThrow(() => mock.db.onversionchange());
  assert.equal(mock.db.closed, true);
});

test('openLibrary without onVersionChange still closes the database', async (t) => {
  const mock = installMock(t);
  const library = await openLibrary();

  mock.db.onversionchange();

  assert.equal(mock.db.closed, true);
  await assert.rejects(() => library.get('doc-1'), /업그레이드됐어요/);
});

test('shows refresh recovery guidance when another tab upgrades the library', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();

  const upgradeResult = await upgradeLibrary(page);
  assert.equal(upgradeResult.blocked, false);
  assert.equal(upgradeResult.version, 4);

  await page.getByRole('heading', { name: '보관함이 다른 탭에서 업그레이드됐어요' }).waitFor();
  assert.equal(await page.getByRole('main').count(), 1);
  assert.equal(await page.locator('main.startup').getAttribute('role'), null);
  assert.equal(await page.locator('main.startup [role="alert"]').count(), 0);
  assert.equal(
    await page.locator('#live-assertive').textContent(),
    '보관함이 다른 탭에서 업그레이드됐어요. 다른 탭에서 보관함 형식이 바뀌어 이 탭의 보관함 연결이 닫혔어요. 저장된 문서는 그대로 있어요. 새로고침하면 새 보관함을 열 수 있어요.',
  );
  const bodyText = await page.locator('#app').textContent();
  assert.match(bodyText, /저장된 문서는 그대로 있어요/);
  assert.match(bodyText, /새로고침하면 새 보관함을 열 수 있어요/);
  assert.equal(await page.getByRole('button', { name: '새로고침' }).isVisible(), true);
  assert.equal(await page.getByRole('button', { name: '로컬 진단 정보' }).isVisible(), true);
  assert.deepEqual(errors, []);
  await context.close();
});

test('preserves a rename draft and defers the refresh screen until the dialog closes', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const photo = {
    name: 'shared.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };

  await page.goto(origin);
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  await page.locator('input[type=file]').setInputFiles({ ...photo, name: 'shared.png' });
  await page.getByRole('dialog').getByRole('button', { name: '완료 · 1장' }).click();
  await page.getByRole('heading', { name: 'shared' }).waitFor();

  await page.getByRole('button', { name: '문서 이름 변경' }).click();
  const dialog = page.getByRole('dialog');
  const draft = dialog.getByLabel('문서 이름');
  await draft.fill('초안 이름');

  const other = await context.newPage();
  await other.goto(origin);
  await other.getByRole('heading', { name: '내 보관함' }).waitFor();
  const upgradeResult = await upgradeLibrary(other);
  assert.equal(upgradeResult.blocked, false);

  const notice = dialog.locator('[data-library-closed-notice]');
  await notice.waitFor();
  assert.equal(await notice.getAttribute('role'), 'alert');
  assert.equal(await page.locator('#live-assertive').textContent(), '');
  assert.match(await notice.textContent(), /보관함이 다른 탭에서 업그레이드됐어요/);
  assert.match(await notice.textContent(), /새로고침하면 새 보관함을 열 수 있어요/);
  assert.equal(await draft.inputValue(), '초안 이름');
  assert.equal(await page.getByRole('heading', { name: '보관함이 다른 탭에서 업그레이드됐어요' }).count(), 0);

  await dialog.getByRole('button', { name: '이름 저장' }).click();
  await page.waitForFunction(
    () => document.querySelector('dialog[open] .inline-message')?.textContent.includes('새로고침한 뒤 다시 시도해 주세요'),
  );
  assert.equal(await draft.inputValue(), '초안 이름');
  assert.equal(await dialog.isVisible(), true);

  await dialog.getByRole('button', { name: '닫기' }).click();
  await page.getByRole('heading', { name: '보관함이 다른 탭에서 업그레이드됐어요' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '새로고침' }).isVisible(), true);
  assert.deepEqual(errors, []);
  await context.close();
});

test('keeps the version-change recovery screen when boot fails after the library closes', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.addInitScript(() => {
    const originalTransaction = IDBDatabase.prototype.transaction;
    let held = false;
    IDBDatabase.prototype.transaction = function (...args) {
      if (!held && args[0] === 'summaries') {
        held = true;
        const fakeRequest = { result: undefined, error: null, onsuccess: null, onerror: null };
        window.__releaseHeldList = () => {
          fakeRequest.error = new DOMException('보관함 연결이 닫혔어요.', 'AbortError');
          fakeRequest.onerror?.();
        };
        return { objectStore: () => ({ getAll: () => fakeRequest }) };
      }
      return originalTransaction.apply(this, args);
    };
  });

  await page.goto(origin);
  await page.waitForFunction(() => typeof window.__releaseHeldList === 'function');

  const other = await context.newPage();
  await other.goto(origin);
  await other.getByRole('heading', { name: '내 보관함' }).waitFor();
  const upgradeResult = await upgradeLibrary(other);
  assert.equal(upgradeResult.blocked, false);

  await page.getByRole('heading', { name: '보관함이 다른 탭에서 업그레이드됐어요' }).waitFor();
  await page.evaluate(() => window.__releaseHeldList());
  await page.waitForTimeout(300);

  assert.equal(await page.getByRole('heading', { name: '보관함이 다른 탭에서 업그레이드됐어요' }).count(), 1);
  assert.equal(await page.getByRole('heading', { name: '보관함을 열 수 없어요' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: '새로고침' }).isVisible(), true);
  assert.deepEqual(errors, []);
  await context.close();
});
