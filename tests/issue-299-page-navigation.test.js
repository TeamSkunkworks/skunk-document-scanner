import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { adjacentPageId, pageNavigationOffsetForKeyEvent } from '../src/main/page-navigation.js';
import { documentPageState, documentView } from '../src/views.js';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

test('인접 페이지 id는 경계와 알 수 없는 현재 페이지를 막는다', () => {
  const pages = [{ id: 'page-1' }, { id: 'page-2' }, { id: 'page-3' }];
  assert.equal(adjacentPageId(pages, 'page-1', 1), 'page-2');
  assert.equal(adjacentPageId(pages, 'page-2', -1), 'page-1');
  assert.equal(adjacentPageId(pages, 'page-1', -1), undefined);
  assert.equal(adjacentPageId(pages, 'page-3', 1), undefined);
  assert.equal(adjacentPageId(pages, 'deleted', 1), undefined);
  assert.equal(adjacentPageId(pages, 'page-2', 0), undefined);
  assert.equal(adjacentPageId([], 'page-1', 1), undefined);
  assert.equal(adjacentPageId(undefined, 'page-1', 1), undefined);
});

test('페이지 탐색 키는 PageUp과 PageDown, 대괄호 키만 맡는다', () => {
  const plainTarget = { closest: () => null, isContentEditable: false };
  assert.equal(pageNavigationOffsetForKeyEvent({ key: 'PageDown', target: plainTarget }), 1);
  assert.equal(pageNavigationOffsetForKeyEvent({ key: 'PageUp', target: plainTarget }), -1);
  assert.equal(pageNavigationOffsetForKeyEvent({ key: ']', target: plainTarget }), 1);
  assert.equal(pageNavigationOffsetForKeyEvent({ key: '[', target: plainTarget }), -1);
  assert.equal(pageNavigationOffsetForKeyEvent({ key: 'ArrowDown', target: plainTarget }), undefined);
  assert.equal(pageNavigationOffsetForKeyEvent({ key: 'ArrowUp', target: plainTarget }), undefined);
});

test('페이지 탐색 키는 대화상자, 입력 요소, 조합 중 입력, 보조키, 확대 상태를 피한다', () => {
  const plainTarget = { closest: () => null, isContentEditable: false };
  assert.equal(pageNavigationOffsetForKeyEvent({ key: 'PageDown', target: plainTarget }, { dialogOpen: true }), undefined);
  assert.equal(pageNavigationOffsetForKeyEvent({ key: 'PageDown', target: plainTarget, ctrlKey: true }), undefined);
  assert.equal(pageNavigationOffsetForKeyEvent({ key: 'PageDown', target: plainTarget, metaKey: true }), undefined);
  assert.equal(pageNavigationOffsetForKeyEvent({ key: ']', target: plainTarget, altKey: true }), undefined);
  assert.equal(pageNavigationOffsetForKeyEvent({ key: 'PageDown', target: plainTarget, isComposing: true }), undefined);
  assert.equal(pageNavigationOffsetForKeyEvent({ key: 'PageDown', target: plainTarget }, { zoomScale: 1.5 }), undefined);
  assert.equal(pageNavigationOffsetForKeyEvent({ key: 'PageDown', target: plainTarget }, { zoomScale: 1 }), 1);
  assert.equal(pageNavigationOffsetForKeyEvent({ key: 'PageDown', target: { closest: () => ({}) } }), undefined);
  assert.equal(pageNavigationOffsetForKeyEvent({ key: 'PageDown', target: { closest: () => null, isContentEditable: true } }), undefined);
  assert.equal(pageNavigationOffsetForKeyEvent(undefined), undefined);
  assert.equal(pageNavigationOffsetForKeyEvent(null, { dialogOpen: true }), undefined);
});

test('문서 페이지 상태는 이전 다음 버튼 비활성화와 다중 페이지 여부를 함께 계산한다', () => {
  assert.equal(documentPageState(0, 3, { ocr: null }).prevPageDisabled, true);
  assert.equal(documentPageState(0, 3, { ocr: null }).nextPageDisabled, false);
  assert.equal(documentPageState(1, 3, { ocr: null }).prevPageDisabled, false);
  assert.equal(documentPageState(1, 3, { ocr: null }).nextPageDisabled, false);
  assert.equal(documentPageState(2, 3, { ocr: null }).prevPageDisabled, false);
  assert.equal(documentPageState(2, 3, { ocr: null }).nextPageDisabled, true);
  assert.equal(documentPageState(0, 1, { ocr: null }).hasMultiplePages, false);
  assert.equal(documentPageState(0, 1, { ocr: null }).prevPageDisabled, true);
  assert.equal(documentPageState(0, 1, { ocr: null }).nextPageDisabled, true);
});

test('문서 보기는 두 장 이상에서만 이전 다음 버튼을 켜고 끄며 보여준다', () => {
  const makePage = (id) => ({ id, width: 8, height: 10, image: {}, ocr: null });
  const imageURL = () => 'blob:page';
  const threePages = [makePage('page-1'), makePage('page-2'), makePage('page-3')];
  const threeDoc = { id: 'doc-1', title: '문서', updatedAt: 0, pages: threePages };
  const first = documentView(threeDoc, threePages[0], imageURL);
  assert.match(first, /data-action="prev-page"[^>]*disabled/);
  assert.match(first, /data-action="next-page"(?![^>]*disabled)/);
  assert.match(first, /aria-label="이전 페이지"/);
  assert.match(first, /aria-label="다음 페이지"/);
  assert.match(first, /aria-keyshortcuts="PageUp \["/);
  assert.match(first, /aria-keyshortcuts="PageDown \]"/);
  assert.match(first, /<span class="page-counter">1 \/ 3<\/span>/);
  const last = documentView(threeDoc, threePages[2], imageURL);
  assert.match(last, /data-action="prev-page"(?![^>]*disabled)/);
  assert.match(last, /data-action="next-page"[^>]*disabled/);
  const onePage = makePage('only');
  const oneDoc = { id: 'doc-2', title: '문서', updatedAt: 0, pages: [onePage] };
  const single = documentView(oneDoc, onePage, imageURL);
  assert.equal(single.includes('data-action="prev-page"'), false);
  assert.equal(single.includes('data-action="next-page"'), false);
  assert.match(single, /<span class="page-counter">1 \/ 1<\/span>/);
});

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-page-navigation-'));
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
    const pages = Array.from({ length: 6 }, (_, index) => ({
      id: `nav-${index + 1}`,
      sourceId: `nav-${index + 1}-source`,
      side: 0,
      width: 8,
      height: 10,
      image: blob,
      ocr: null,
    }));
    const doc = {
      id: 'nav-doc',
      title: '페이지 탐색 문서',
      createdAt: 1,
      updatedAt: 3,
      revision: 1,
      pages,
    };
    const summary = {
      id: 'nav-doc',
      title: '페이지 탐색 문서',
      updatedAt: 3,
      pageCount: 6,
      cover: blob,
      ocrTexts: [],
      ocrPages: [],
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
      tx.onabort = () => reject(tx.error ?? new Error('페이지 탐색 테스트 데이터를 저장하지 못했어요.'));
      tx.objectStore('documents').put(doc);
      tx.objectStore('summaries').put(summary);
    });
    db.close();
  });
}

async function assertCurrentPage(page, counter, pageId) {
  await page.waitForFunction(([expectedCounter, expectedPageId]) => document.querySelector('.page-counter')?.textContent === expectedCounter
    && document.querySelector('[data-action="page"][aria-current="true"]')?.dataset.id === expectedPageId, [counter, pageId]);
  assert.equal(await page.locator('.page-counter').textContent(), counter);
  assert.equal(await page.locator('[data-action="page"][aria-current="true"]').getAttribute('data-id'), pageId);
}

async function storedPageId(page) {
  return page.evaluate(() => {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.endsWith('nav-doc')) return localStorage.getItem(key);
    }
    return null;
  });
}

function prevButton(page) {
  return page.getByRole('button', { name: '이전 페이지', exact: true });
}

function nextButton(page) {
  return page.getByRole('button', { name: '다음 페이지', exact: true });
}

async function currentRowInsideList(page) {
  return page.locator('[data-action="page"][aria-current="true"]').evaluate((row) => {
    const list = row.closest('.page-list');
    const rowRect = row.getBoundingClientRect();
    const listRect = list.getBoundingClientRect();
    return {
      leftInside: rowRect.left >= listRect.left - 1,
      rightInside: rowRect.right <= listRect.right + 1,
      topInside: rowRect.top >= listRect.top - 1,
      bottomInside: rowRect.bottom <= listRect.bottom + 1,
    };
  });
}

async function focusedState(page) {
  return page.evaluate(() => ({
    hasViewport: document.activeElement?.hasAttribute?.('data-page-viewport') ?? false,
    action: document.activeElement?.dataset?.action ?? '',
    current: document.activeElement?.getAttribute?.('aria-current') ?? '',
  }));
}

test('이전 다음 버튼과 키보드로 페이지를 넘기고 읽기 위치와 페이지 목록이 함께 따라간다', { timeout: 120_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await seedLibrary(page);
  await page.reload();
  const card = page.locator('.document-card', { hasText: '페이지 탐색 문서' });
  await card.waitFor();
  await card.locator('.document-card-open').click();
  await assertCurrentPage(page, '1 / 6', 'nav-1');
  assert.equal(await prevButton(page).isDisabled(), true);
  assert.equal(await nextButton(page).isDisabled(), false);

  await page.evaluate(() => {
    window.__navList = document.querySelector('.page-list');
    window.__navImg = document.querySelector('.page-preview img');
  });
  await nextButton(page).click();
  await assertCurrentPage(page, '2 / 6', 'nav-2');
  assert.deepEqual(await page.evaluate(() => ({
    sameList: document.querySelector('.page-list') === window.__navList,
    sameImg: document.querySelector('.page-preview img') === window.__navImg,
    prevDisabled: document.querySelector('[data-action="prev-page"]').disabled,
    nextDisabled: document.querySelector('[data-action="next-page"]').disabled,
  })), { sameList: true, sameImg: true, prevDisabled: false, nextDisabled: false });
  await page.waitForFunction(() => location.hash.includes('page=nav-2'));
  assert.equal(await storedPageId(page), 'nav-2');

  await nextButton(page).click();
  await assertCurrentPage(page, '3 / 6', 'nav-3');
  await nextButton(page).click();
  await assertCurrentPage(page, '4 / 6', 'nav-4');
  await prevButton(page).click();
  await assertCurrentPage(page, '3 / 6', 'nav-3');

  await page.locator('[data-page-viewport]').focus();
  await page.keyboard.press('PageDown');
  await assertCurrentPage(page, '4 / 6', 'nav-4');
  assert.equal((await focusedState(page)).hasViewport, true);
  assert.equal(await page.locator('#live-polite').textContent(), '4 / 6');

  await page.keyboard.press(']');
  await assertCurrentPage(page, '5 / 6', 'nav-5');
  assert.equal(await page.locator('#live-polite').textContent(), '5 / 6');
  await nextButton(page).click();
  await assertCurrentPage(page, '6 / 6', 'nav-6');
  assert.equal(await nextButton(page).isDisabled(), true);
  assert.equal(await prevButton(page).isDisabled(), false);
  assert.equal((await focusedState(page)).action, 'prev-page');
  const lastInside = await currentRowInsideList(page);
  assert.equal(lastInside.topInside, true);
  assert.equal(lastInside.bottomInside, true);

  await page.evaluate(() => {
    window.__filler = document.createElement('div');
    window.__filler.style.height = '1600px';
    document.body.append(window.__filler);
    window.scrollTo(0, 0);
  });
  await page.locator('[data-page-viewport]').focus();
  await page.keyboard.press('PageDown');
  await assertCurrentPage(page, '6 / 6', 'nav-6');
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  await page.locator('[data-action="page"]').first().click();
  await assertCurrentPage(page, '1 / 6', 'nav-1');
  await page.evaluate(() => {
    window.scrollTo(0, 400);
  });
  const scrollBeforeFirst = await page.evaluate(() => window.scrollY);
  await page.evaluate(() => document.querySelector('[data-page-viewport]').focus({ preventScroll: true }));
  await page.keyboard.press('PageUp');
  await assertCurrentPage(page, '1 / 6', 'nav-1');
  assert.equal(await page.evaluate(() => window.scrollY), scrollBeforeFirst);
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    window.__filler?.remove();
  });
  await page.locator('[data-action="page"]').nth(5).click();
  await assertCurrentPage(page, '6 / 6', 'nav-6');
  await page.evaluate(() => document.querySelector('[data-page-viewport]').focus({ preventScroll: true }));
  await page.keyboard.press('[');
  await assertCurrentPage(page, '5 / 6', 'nav-5');
  await page.keyboard.press('PageUp');
  await assertCurrentPage(page, '4 / 6', 'nav-4');

  await page.evaluate(() => {
    document.activeElement?.blur?.();
    document.querySelector('.page-counter')?.remove();
  });
  await page.keyboard.press('PageDown');
  await assertCurrentPage(page, '5 / 6', 'nav-5');
  assert.equal((await focusedState(page)).hasViewport, true);
  assert.equal(await page.locator('#live-polite').textContent(), '5 / 6');
  await page.keyboard.press('PageUp');
  await assertCurrentPage(page, '4 / 6', 'nav-4');

  await page.locator('[data-action="rename"]').click();
  const renameDialog = page.getByRole('dialog');
  const closeButton = renameDialog.getByRole('button', { name: '닫기', exact: true });
  await closeButton.focus();
  await page.keyboard.press('PageDown');
  await page.keyboard.press(']');
  await assertCurrentPage(page, '4 / 6', 'nav-4');
  await closeButton.click();
  await renameDialog.waitFor({ state: 'hidden' });

  await page.locator('[data-page-move] input[name="position"]').focus();
  await page.keyboard.press('PageDown');
  await page.keyboard.press(']');
  await assertCurrentPage(page, '4 / 6', 'nav-4');

  await page.locator('[data-page-viewport]').focus();
  await page.keyboard.press('+');
  assert.equal(await page.locator('[data-zoom-level]').textContent(), '150%');
  await page.keyboard.press('PageDown');
  await page.keyboard.press(']');
  await assertCurrentPage(page, '4 / 6', 'nav-4');
  assert.equal(await page.locator('[data-zoom-level]').textContent(), '150%');
  await page.keyboard.press('0');
  assert.equal(await page.locator('[data-zoom-level]').textContent(), '100%');
  await page.keyboard.press('PageDown');
  await assertCurrentPage(page, '5 / 6', 'nav-5');

  await page.locator('[data-action="page"]').nth(1).click();
  await assertCurrentPage(page, '2 / 6', 'nav-2');
  assert.equal(await prevButton(page).isDisabled(), false);
  assert.equal(await nextButton(page).isDisabled(), false);
  assert.deepEqual(await focusedState(page), { hasViewport: false, action: 'page', current: 'true' });
  await page.keyboard.press('PageDown');
  await assertCurrentPage(page, '3 / 6', 'nav-3');
  assert.deepEqual(await focusedState(page), { hasViewport: false, action: 'page', current: 'true' });
  assert.equal(await storedPageId(page), 'nav-3');

  await page.evaluate(() => {
    location.hash = '#doc=nav-doc';
  });
  await page.reload();
  await assertCurrentPage(page, '3 / 6', 'nav-3');

  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await nextButton(page).isVisible(), true);
  assert.equal(await prevButton(page).isVisible(), true);
  await nextButton(page).click();
  await assertCurrentPage(page, '4 / 6', 'nav-4');
  const mobileInside = await currentRowInsideList(page);
  assert.equal(mobileInside.leftInside, true);
  assert.equal(mobileInside.rightInside, true);

  assert.deepEqual(errors, []);
});
