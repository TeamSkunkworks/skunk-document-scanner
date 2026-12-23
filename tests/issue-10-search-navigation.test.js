import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-search-nav-'));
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

async function assertVisuallyHidden(locator) {
  const box = await locator.boundingBox();
  assert.ok(box && box.width <= 1 && box.height <= 1, `expected visually hidden, got ${JSON.stringify(box)}`);
}

async function seedSearchLibrary(page) {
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
    const modernText = '앞부분 현대 공통검색어 문장';
    const legacyText = '앞부분 레거시 공통검색어 문장';
    const docs = [
      {
        id: 'modern-doc',
        title: '새 요약 문서',
        createdAt: 1,
        updatedAt: 3,
        revision: 1,
        pages: [makePage('modern-1', null), makePage('modern-2', modernText)],
      },
      {
        id: 'legacy-doc',
        title: '레거시 문서',
        createdAt: 1,
        updatedAt: 2,
        revision: 1,
        pages: [makePage('legacy-1', null), makePage('legacy-2', legacyText), makePage('legacy-3', null)],
      },
    ];
    const summaries = [
      {
        id: 'modern-doc',
        title: '새 요약 문서',
        updatedAt: 3,
        pageCount: 2,
        cover: blob,
        ocrTexts: [modernText],
        ocrPages: [{ id: 'modern-2', number: 2, text: modernText }],
        revision: 1,
      },
      {
        id: 'legacy-doc',
        title: '레거시 문서',
        updatedAt: 2,
        pageCount: 3,
        cover: blob,
        ocrTexts: [legacyText],
        revision: 1,
      },
    ];
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['documents', 'summaries'], 'readwrite');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('검색 테스트 데이터를 저장하지 못했어요.'));
      const documents = tx.objectStore('documents');
      const summaryStore = tx.objectStore('summaries');
      for (const doc of docs) documents.put(doc);
      for (const summary of summaries) summaryStore.put(summary);
    });
    db.close();
  });
}

test('search excerpts open the matched page for new and legacy summaries', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await seedSearchLibrary(page);
  await page.reload();
  const modernCard = page.locator('.document-card', { hasText: '새 요약 문서' });
  const legacyCard = page.locator('.document-card', { hasText: '레거시 문서' });
  await modernCard.waitFor();
  await legacyCard.waitFor();

  await page.getByRole('searchbox').fill('새 요약');
  await legacyCard.waitFor({ state: 'detached' });
  assert.equal(await modernCard.locator('[data-page]').count(), 0);
  assert.equal(await legacyCard.count(), 0);

  await page.getByRole('searchbox').fill('공통검색어');
  const modernHit = modernCard.getByRole('button', { name: /2페이지/ });
  await modernHit.waitFor();
  assert.match(await modernHit.textContent(), /현대 공통검색어/);
  const legacyHit = legacyCard.getByRole('button', { name: /2페이지/ });
  await legacyHit.waitFor();
  assert.match(await legacyHit.textContent(), /레거시 공통검색어/);

  await modernHit.click();
  await page.getByRole('heading', { name: '새 요약 문서', exact: true }).waitFor();
  await assertVisuallyHidden(page.locator('#toast'));
  assert.equal(await page.locator('.page-counter').textContent(), '2 / 2');
  assert.equal(await page.locator('.page-row').nth(1).getAttribute('aria-current'), 'true');

  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await legacyCard.getByRole('button', { name: /2페이지/ }).waitFor();
  await legacyCard.getByRole('button', { name: /2페이지/ }).click();
  await page.getByRole('heading', { name: '레거시 문서', exact: true }).waitFor();
  await assertVisuallyHidden(page.locator('#toast'));
  assert.equal(await page.locator('.page-counter').textContent(), '2 / 3');
  assert.equal(await page.locator('.page-row').nth(1).getAttribute('aria-current'), 'true');
  assert.deepEqual(errors, []);
});

test('missing document links explain local availability while the library remains usable', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const notice = page.locator('#toast');
  const expectedNotice = '요청한 문서를 찾을 수 없어요. 이 브라우저의 이 사이트에 저장된 문서만 링크로 열 수 있어요.';

  await page.goto(`${origin}/#doc=missing`);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await notice.waitFor({ state: 'visible' });
  assert.equal(await notice.textContent(), expectedNotice);
  assert.equal(new URL(page.url()).hash, '');

  await seedSearchLibrary(page);
  await page.goto(`${origin}/?library=populated#doc=deleted`);
  const card = page.locator('.document-card', { hasText: '새 요약 문서' });
  await card.waitFor();
  await notice.waitFor({ state: 'visible' });
  assert.equal(await notice.textContent(), expectedNotice);
  assert.equal(new URL(page.url()).hash, '');
  await page.getByRole('searchbox').fill('새 요약');
  await card.locator('.document-card-open').click();
  await page.getByRole('heading', { name: '새 요약 문서', exact: true }).waitFor();

  await page.goto(`${origin}/?direct=1#doc=modern-doc`);
  await page.getByRole('heading', { name: '새 요약 문서', exact: true }).waitFor();
  await assertVisuallyHidden(notice);
  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await assertVisuallyHidden(notice);

  await page.evaluate(() => {
    history.pushState(null, '', '#doc=missing-again');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await notice.waitFor({ state: 'visible' });
  assert.equal(await notice.textContent(), expectedNotice);
  await card.waitFor();
  assert.equal(new URL(page.url()).hash, '');
});
