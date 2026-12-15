import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { clearReadingPageId, loadReadingPageId, readingRouteHash, resolveReadingPageId, saveReadingPageId } from '../src/main/reading-position.js';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

function memoryStorage() {
  const values = new Map();
  return {
    values,
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
    removeItem(key) {
      values.delete(key);
    },
  };
}

test('읽기 페이지는 명시 페이지와 경로 페이지가 저장 위치보다 우선한다', () => {
  const pages = [{ id: 'page-1' }, { id: 'page-2' }, { id: 'page-3' }];
  assert.equal(resolveReadingPageId({ explicitPageId: 'page-2', routePageId: 'page-3', storedPageId: 'page-1', pages }), 'page-2');
  assert.equal(resolveReadingPageId({ routePageId: 'page-3', storedPageId: 'page-1', pages }), 'page-3');
  assert.equal(resolveReadingPageId({ storedPageId: 'page-2', pages }), 'page-2');
  assert.equal(resolveReadingPageId({ pages }), 'page-1');
});

test('삭제된 읽기 페이지는 유효한 다음 후보나 첫 페이지로 떨어진다', () => {
  const pages = [{ id: 'page-1' }, { id: 'page-2' }, { id: 'page-3' }];
  assert.equal(resolveReadingPageId({ explicitPageId: 'deleted', routePageId: 'page-3', storedPageId: 'page-1', pages }), 'page-3');
  assert.equal(resolveReadingPageId({ routePageId: 'deleted', storedPageId: 'page-2', pages }), 'page-2');
  assert.equal(resolveReadingPageId({ explicitPageId: 'deleted', routePageId: 'deleted', storedPageId: 'deleted', pages }), 'page-1');
  assert.equal(resolveReadingPageId({ storedPageId: 'page-2', pages: [] }), undefined);
  assert.equal(resolveReadingPageId({ storedPageId: 'page-2' }), undefined);
});

test('읽기 페이지 저장소는 저장과 삭제가 동작하고 저장소 오류를 흡수한다', () => {
  const storage = memoryStorage();
  assert.equal(loadReadingPageId(storage, 'doc-1'), undefined);
  saveReadingPageId(storage, 'doc-1', 'page-2');
  saveReadingPageId(storage, 'doc-2', 'page-3');
  assert.equal(loadReadingPageId(storage, 'doc-1'), 'page-2');
  assert.equal(loadReadingPageId(storage, 'doc-2'), 'page-3');
  clearReadingPageId(storage, 'doc-1');
  assert.equal(loadReadingPageId(storage, 'doc-1'), undefined);
  assert.equal(loadReadingPageId(storage, 'doc-2'), 'page-3');
  const throwingStorage = {
    getItem() {
      throw new Error('읽을 수 없어요');
    },
    setItem() {
      throw new Error('쓸 수 없어요');
    },
    removeItem() {
      throw new Error('지울 수 없어요');
    },
  };
  assert.equal(loadReadingPageId(throwingStorage, 'doc-1'), undefined);
  assert.doesNotThrow(() => saveReadingPageId(throwingStorage, 'doc-1', 'page-2'));
  assert.doesNotThrow(() => clearReadingPageId(throwingStorage, 'doc-1'));
  assert.equal(loadReadingPageId(undefined, 'doc-1'), undefined);
  assert.doesNotThrow(() => saveReadingPageId(undefined, 'doc-1', 'page-2'));
});

test('읽기 페이지 경로 해시는 문서와 페이지를 함께 담는다', () => {
  assert.equal(readingRouteHash(), '');
  assert.equal(readingRouteHash('modern-doc'), '#doc=modern-doc');
  const hash = readingRouteHash('modern-doc', 'page 2');
  const params = new URLSearchParams(hash.slice(1));
  assert.equal(params.get('doc'), 'modern-doc');
  assert.equal(params.get('page'), 'page 2');
});

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-reading-resume-'));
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

async function seedLibrary(page) {
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 10;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const makePage = (id, text) => ({
      id,
      sourceId: `${id}-source`,
      side: 0,
      width: 8,
      height: 10,
      image: blob,
      ocr: text == null ? null : { text, lines: [] },
    });
    const text = '앞부분 현대 공통검색어 문장';
    const doc = {
      id: 'modern-doc',
      title: '새 요약 문서',
      createdAt: 1,
      updatedAt: 3,
      revision: 1,
      pages: [makePage('modern-1', null), makePage('modern-2', text), makePage('modern-3', null)],
    };
    const summary = {
      id: 'modern-doc',
      title: '새 요약 문서',
      updatedAt: 3,
      pageCount: 3,
      cover: blob,
      ocrTexts: [text],
      ocrPages: [{ id: 'modern-2', number: 2, text }],
      revision: 1,
    };
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['documents', 'summaries'], 'readwrite');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('읽기 이어보기 테스트 데이터를 저장하지 못했어요.'));
      tx.objectStore('documents').put(doc);
      tx.objectStore('summaries').put(summary);
    });
    db.close();
  });
}

async function assertCurrentPage(page, counter, pageId) {
  await page.getByRole('heading', { name: '새 요약 문서', exact: true }).waitFor();
  assert.equal(await page.locator('.page-counter').textContent(), counter);
  assert.equal(await page.locator('[data-action="page"][aria-current="true"]').getAttribute('data-id'), pageId);
}

async function storedPageId(page) {
  return page.evaluate(() => {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.endsWith('modern-doc')) return localStorage.getItem(key);
    }
    return null;
  });
}

test('새로고침과 재열기 때 읽던 페이지에서 이어지고 검색 페이지와 삭제된 위치가 우선 적용된다', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await seedLibrary(page);
  await page.reload();
  const card = page.locator('.document-card', { hasText: '새 요약 문서' });
  await card.waitFor();

  await card.locator('.document-card-open').click();
  await assertCurrentPage(page, '1 / 3', 'modern-1');

  await page.locator('.page-row').nth(2).click();
  await assertCurrentPage(page, '3 / 3', 'modern-3');
  await page.waitForFunction(() => location.hash.includes('page=modern-3'));
  assert.equal(await storedPageId(page), 'modern-3');

  await page.reload();
  await assertCurrentPage(page, '3 / 3', 'modern-3');

  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await card.locator('.document-card-open').click();
  await assertCurrentPage(page, '3 / 3', 'modern-3');

  await page.evaluate(() => {
    location.hash = '#doc=modern-doc';
  });
  await page.reload();
  await assertCurrentPage(page, '3 / 3', 'modern-3');

  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await page.getByRole('searchbox').fill('공통검색어');
  const hit = card.getByRole('button', { name: /2페이지/ });
  await hit.waitFor();
  await hit.click();
  await assertCurrentPage(page, '2 / 3', 'modern-2');
  await page.waitForFunction(() => location.hash.includes('page=modern-2'));
  assert.equal(await storedPageId(page), 'modern-2');

  await page.reload();
  await assertCurrentPage(page, '2 / 3', 'modern-2');

  await page.evaluate(() => {
    location.hash = '#doc=modern-doc&page=deleted-page';
  });
  await page.reload();
  await assertCurrentPage(page, '2 / 3', 'modern-2');
  await page.waitForFunction(() => location.hash.includes('page=modern-2'));

  await page.evaluate(() => {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.endsWith('modern-doc')) localStorage.setItem(key, 'deleted-page');
    }
    location.hash = '#doc=modern-doc';
  });
  await page.reload();
  await assertCurrentPage(page, '1 / 3', 'modern-1');
  assert.equal(await page.locator('.page-row').count(), 3);
  assert.equal(await storedPageId(page), 'modern-1');

  assert.deepEqual(errors, []);
});
