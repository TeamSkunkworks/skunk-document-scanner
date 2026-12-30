import assert from 'node:assert/strict';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { preview } from './test-vite.js';

async function seedDocuments(page) {
  return page.evaluate(async () => {
    const requestResult = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await requestResult(indexedDB.open('skunk-scan'));
    try {
      const makePageImage = async (label, color) => {
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 84;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#182a23';
        ctx.font = 'bold 28px sans-serif';
        ctx.fillText(label, 20, 52);
        return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      };
      const colors = ['#f3e7d3', '#dceee0', '#e3ebf8', '#f5e2e8'];
      const multiPages = await Promise.all(colors.map(async (color, index) => {
        const image = await makePageImage(String(index + 1), color);
        return {
          id: `drag-page-${index + 1}`,
          sourceId: `drag-source-${index + 1}`,
          side: 0,
          image,
          width: 64,
          height: 84,
          ocr: { text: `드래그 페이지 ${index + 1}`, lines: [] },
        };
      }));
      const singleImage = await makePageImage('1', '#e8ede7');
      const singlePages = [{
        id: 'single-page-1',
        sourceId: 'single-source-1',
        side: 0,
        image: singleImage,
        width: 64,
        height: 84,
        ocr: null,
      }];
      const tx = db.transaction(['documents', 'summaries', 'sources'], 'readwrite');
      const done = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
      tx.objectStore('documents').put({
        id: 'drag-multi-doc',
        title: '드래그 순서 문서',
        revision: 1,
        createdAt: 2,
        updatedAt: 2,
        pages: multiPages,
      });
      tx.objectStore('summaries').put({
        id: 'drag-multi-doc',
        title: '드래그 순서 문서',
        revision: 1,
        updatedAt: 2,
        pageCount: multiPages.length,
        cover: multiPages[0].image,
        ocrTexts: multiPages.map((item) => item.ocr.text),
        ocrPages: multiPages.map((item, index) => ({ id: item.id, number: index + 1, text: item.ocr.text })),
      });
      tx.objectStore('documents').put({
        id: 'drag-single-doc',
        title: '단일 페이지 문서',
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
        pages: singlePages,
      });
      tx.objectStore('summaries').put({
        id: 'drag-single-doc',
        title: '단일 페이지 문서',
        revision: 1,
        updatedAt: 1,
        pageCount: 1,
        cover: singlePages[0].image,
        ocrTexts: [],
        ocrPages: [],
      });
      for (const item of [...multiPages, ...singlePages]) {
        tx.objectStore('sources').put({ id: item.sourceId, blob: item.image });
      }
      await done;
    } finally {
      db.close();
    }
  });
}

async function readDocState(page, docId) {
  return page.evaluate(async (id) => {
    const requestResult = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await requestResult(indexedDB.open('skunk-scan'));
    try {
      const tx = db.transaction(['documents', 'summaries']);
      const [doc, summary] = await Promise.all([
        requestResult(tx.objectStore('documents').get(id)),
        requestResult(tx.objectStore('summaries').get(id)),
      ]);
      return {
        revision: summary.revision,
        pageIds: doc.pages.map((item) => item.id),
        ocrPages: summary.ocrPages,
      };
    } finally {
      db.close();
    }
  }, docId);
}

test('pointer drag-and-drop reorders pages on desktop and mobile, cancels cleanly, and persists in IndexedDB', { timeout: 90_000 }, async (t) => {
  const server = await preview({ logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => new Promise((resolve) => {
    server.httpServer.close(resolve);
    server.httpServer.closeAllConnections();
  }));
  const browser = await launchChromium();
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await seedDocuments(page);
  await page.reload();

  await page.locator('.document-card-open[data-id="drag-multi-doc"]').click();
  const rows = page.locator('.page-row');
  await rows.nth(3).waitFor();
  await page.locator('#app[data-page-reorder-ready="1"]').waitFor();
  const rowIds = () => rows.evaluateAll((items) => items.map((item) => item.dataset.id));
  assert.equal(await page.locator('[data-page-drag-handle]').count(), 4);
  assert.equal(await page.locator('.page-thumb img').first().getAttribute('draggable'), 'false');

  await rows.nth(1).click();
  await page.locator('.page-row[aria-current="true"][data-id="drag-page-2"]').waitFor();
  assert.equal((await readDocState(page, 'drag-multi-doc')).revision, 1);

  const thirdHandleBox = await rows.nth(2).locator('[data-page-drag-handle]').boundingBox();
  assert.ok(thirdHandleBox.width >= 24 && thirdHandleBox.height >= 24);
  await page.mouse.click(thirdHandleBox.x + thirdHandleBox.width / 2, thirdHandleBox.y + thirdHandleBox.height / 2);
  await page.locator('.page-row[aria-current="true"][data-id="drag-page-3"]').waitFor();
  assert.equal((await readDocState(page, 'drag-multi-doc')).revision, 1);

  const firstHandleBox = await rows.nth(0).locator('[data-page-drag-handle]').boundingBox();
  const thirdRowBox = await rows.nth(2).boundingBox();
  await page.mouse.move(firstHandleBox.x + firstHandleBox.width / 2, firstHandleBox.y + firstHandleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(thirdRowBox.x + thirdRowBox.width / 2, thirdRowBox.y + thirdRowBox.height * 0.85, { steps: 10 });
  assert.equal(await rows.nth(0).evaluate((el) => el.classList.contains('dragging')), true);
  assert.equal(await rows.nth(2).getAttribute('data-drop-position'), 'after');
  await page.mouse.up();

  await page.locator('.page-row[aria-current="true"][data-id="drag-page-1"]').waitFor();
  const expectedAfterFirst = ['drag-page-2', 'drag-page-3', 'drag-page-1', 'drag-page-4'];
  assert.deepEqual(await rowIds(), expectedAfterFirst);
  const savedFirst = await readDocState(page, 'drag-multi-doc');
  assert.equal(savedFirst.revision, 2);
  assert.deepEqual(savedFirst.pageIds, expectedAfterFirst);
  assert.deepEqual(savedFirst.ocrPages.map((item) => item.id), expectedAfterFirst);

  await page.reload();
  await rows.nth(3).waitFor();
  await page.locator('#app[data-page-reorder-ready="1"]').waitFor();
  assert.deepEqual(await rowIds(), expectedAfterFirst);

  const fourthRowBox = await rows.nth(3).boundingBox();
  const firstRowBox = await rows.nth(0).boundingBox();
  await page.mouse.move(fourthRowBox.x + fourthRowBox.width * 0.7, fourthRowBox.y + fourthRowBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(firstRowBox.x + firstRowBox.width * 0.7, firstRowBox.y + firstRowBox.height * 0.2, { steps: 10 });
  assert.equal(await rows.nth(3).evaluate((el) => el.classList.contains('dragging')), true);
  assert.equal(await rows.nth(0).getAttribute('data-drop-position'), 'before');
  await page.mouse.up();

  const expectedAfterSecond = ['drag-page-4', 'drag-page-2', 'drag-page-3', 'drag-page-1'];
  await page.locator('.page-row[aria-current="true"][data-id="drag-page-4"]').waitFor();
  assert.deepEqual(await rowIds(), expectedAfterSecond);
  assert.equal((await readDocState(page, 'drag-multi-doc')).revision, 3);

  const sameSlotHandle = await rows.nth(1).locator('[data-page-drag-handle]').boundingBox();
  await page.mouse.move(sameSlotHandle.x + sameSlotHandle.width / 2, sameSlotHandle.y + sameSlotHandle.height / 2);
  await page.mouse.down();
  await page.mouse.move(sameSlotHandle.x + sameSlotHandle.width / 2, sameSlotHandle.y + sameSlotHandle.height / 2 + 8, { steps: 4 });
  await page.mouse.up();
  assert.deepEqual(await rowIds(), expectedAfterSecond);
  assert.equal((await readDocState(page, 'drag-multi-doc')).revision, 3);

  const escHandle = await rows.nth(0).locator('[data-page-drag-handle]').boundingBox();
  const escTarget = await rows.nth(2).boundingBox();
  await page.mouse.move(escHandle.x + escHandle.width / 2, escHandle.y + escHandle.height / 2);
  await page.mouse.down();
  await page.mouse.move(escTarget.x + escTarget.width / 2, escTarget.y + escTarget.height * 0.85, { steps: 8 });
  assert.equal(await rows.nth(0).evaluate((el) => el.classList.contains('dragging')), true);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.page-row.dragging').count(), 0);
  assert.equal(await page.locator('.page-row[data-drop-position]').count(), 0);
  await page.mouse.up();
  assert.deepEqual(await rowIds(), expectedAfterSecond);
  assert.equal((await readDocState(page, 'drag-multi-doc')).revision, 3);

  await page.setViewportSize({ width: 390, height: 844 });
  await rows.first().scrollIntoViewIfNeeded();
  const mobileHandle = await rows.nth(0).locator('[data-page-drag-handle]').boundingBox();
  assert.ok(mobileHandle.width >= 24 && mobileHandle.height >= 24);
  const mobileSecond = await rows.nth(1).boundingBox();
  await page.mouse.move(mobileHandle.x + mobileHandle.width / 2, mobileHandle.y + mobileHandle.height / 2);
  await page.mouse.down();
  await page.mouse.move(mobileSecond.x + mobileSecond.width * 0.85, mobileSecond.y + mobileSecond.height / 2, { steps: 10 });
  assert.equal(await rows.nth(0).evaluate((el) => el.classList.contains('dragging')), true);
  assert.equal(await rows.nth(1).getAttribute('data-drop-position'), 'after');
  await page.mouse.up();

  const expectedAfterMobile = ['drag-page-2', 'drag-page-4', 'drag-page-3', 'drag-page-1'];
  await page.waitForFunction(() => document.querySelector('.page-row')?.dataset.id === 'drag-page-2');
  await page.locator('.page-row[aria-current="true"][data-id="drag-page-4"]').waitFor();
  assert.deepEqual(await rowIds(), expectedAfterMobile);
  const savedMobile = await readDocState(page, 'drag-multi-doc');
  assert.equal(savedMobile.revision, 4);
  assert.deepEqual(savedMobile.pageIds, expectedAfterMobile);

  await page.reload();
  await rows.nth(3).waitFor();
  assert.deepEqual(await rowIds(), expectedAfterMobile);

  await page.getByRole('button', { name: '내 보관함' }).click();
  await page.locator('.document-card-open[data-id="drag-single-doc"]').click();
  await page.locator('.page-row[data-id="single-page-1"]').waitFor();
  assert.equal(await page.locator('[data-page-drag-handle]').count(), 0);
  const singleBox = await page.locator('.page-row[data-id="single-page-1"]').boundingBox();
  await page.mouse.move(singleBox.x + singleBox.width / 2, singleBox.y + singleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(singleBox.x + singleBox.width / 2 + 40, singleBox.y + singleBox.height / 2, { steps: 5 });
  assert.equal(await page.locator('.page-row.dragging').count(), 0);
  await page.mouse.up();
  assert.equal((await readDocState(page, 'drag-single-doc')).revision, 1);
});

async function seedLongDocument(page, pageCount = 12) {
  return page.evaluate(async (count) => {
    const requestResult = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await requestResult(indexedDB.open('skunk-scan'));
    try {
      const makePageImage = async (label) => {
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 84;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#e8ede7';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#182a23';
        ctx.font = 'bold 24px sans-serif';
        ctx.fillText(label, 14, 50);
        return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      };
      const pages = await Promise.all(Array.from({ length: count }, async (_, index) => {
        const image = await makePageImage(String(index + 1));
        return {
          id: `long-page-${index + 1}`,
          sourceId: `long-source-${index + 1}`,
          side: 0,
          image,
          width: 64,
          height: 84,
          ocr: null,
        };
      }));
      const tx = db.transaction(['documents', 'summaries', 'sources'], 'readwrite');
      const done = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
      tx.objectStore('documents').put({
        id: 'drag-long-doc',
        title: '긴 드래그 문서',
        revision: 1,
        createdAt: 3,
        updatedAt: 3,
        pages,
      });
      tx.objectStore('summaries').put({
        id: 'drag-long-doc',
        title: '긴 드래그 문서',
        revision: 1,
        updatedAt: 3,
        pageCount: pages.length,
        cover: pages[0].image,
        ocrTexts: [],
        ocrPages: [],
      });
      for (const item of pages) {
        tx.objectStore('sources').put({ id: item.sourceId, blob: item.image });
      }
      await done;
    } finally {
      db.close();
    }
  }, pageCount);
}

async function dispatchTouchDrag(cdp, startX, startY, endX, endY, steps = 10) {
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: startX, y: startY, id: 1 }],
  });
  for (let step = 1; step <= steps; step += 1) {
    const ratio = step / steps;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{
        x: startX + (endX - startX) * ratio,
        y: startY + (endY - startY) * ratio,
        id: 1,
      }],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
}

test('touch context reorders only from drag handle and ignores row body touch swipe', { timeout: 90_000 }, async (t) => {
  const server = await preview({ logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => new Promise((resolve) => {
    server.httpServer.close(resolve);
    server.httpServer.closeAllConnections();
  }));
  const browser = await launchChromium();
  t.after(() => browser.close());
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const cdp = await context.newCDPSession(page);
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await seedDocuments(page);
  await page.reload();

  await page.locator('.document-card-open[data-id="drag-multi-doc"]').click();
  const rows = page.locator('.page-row');
  await rows.nth(3).waitFor();
  await page.locator('#app[data-page-reorder-ready="1"]').waitFor();
  await rows.first().scrollIntoViewIfNeeded();
  const rowIds = () => rows.evaluateAll((items) => items.map((item) => item.dataset.id));

  await page.evaluate(() => {
    window.__seenPointerTypes = [];
    document.addEventListener('pointerdown', (event) => {
      window.__seenPointerTypes.push(event.pointerType);
    }, true);
  });

  const firstRowBody = await rows.nth(0).boundingBox();
  const thirdRowBox = await rows.nth(2).boundingBox();
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: firstRowBody.x + firstRowBody.width * 0.75, y: firstRowBody.y + firstRowBody.height / 2, id: 1 }],
  });
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [{ x: thirdRowBox.x + thirdRowBox.width * 0.5, y: thirdRowBox.y + thirdRowBox.height / 2, id: 1 }],
  });
  assert.equal(await page.locator('.page-row.dragging').count(), 0);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert.deepEqual(await rowIds(), ['drag-page-1', 'drag-page-2', 'drag-page-3', 'drag-page-4']);
  assert.equal((await readDocState(page, 'drag-multi-doc')).revision, 1);

  const tapHandleBox = await rows.nth(2).locator('[data-page-drag-handle]').boundingBox();
  assert.ok(tapHandleBox.width >= 24 && tapHandleBox.height >= 24);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: tapHandleBox.x + tapHandleBox.width / 2, y: tapHandleBox.y + tapHandleBox.height / 2, id: 1 }],
  });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.locator('.page-row[aria-current="true"][data-id="drag-page-3"]').waitFor();
  assert.equal((await readDocState(page, 'drag-multi-doc')).revision, 1);

  await page.locator('.page-list').evaluate((el) => { el.scrollLeft = 0; });
  const handleBox = await rows.nth(0).locator('[data-page-drag-handle]').boundingBox();
  const targetBox = await rows.nth(1).boundingBox();
  await dispatchTouchDrag(
    cdp,
    handleBox.x + handleBox.width / 2,
    handleBox.y + handleBox.height / 2,
    targetBox.x + targetBox.width * 0.85,
    targetBox.y + targetBox.height / 2,
    10,
  );

  const expectedOrder = ['drag-page-2', 'drag-page-1', 'drag-page-3', 'drag-page-4'];
  await page.waitForFunction(() => document.querySelector('.page-row')?.dataset.id === 'drag-page-2');
  await page.locator('.page-row[aria-current="true"][data-id="drag-page-1"]').waitFor();
  assert.deepEqual(await rowIds(), expectedOrder);
  const pointerTypes = await page.evaluate(() => window.__seenPointerTypes);
  assert.equal(pointerTypes.includes('touch'), true);
  const saved = await readDocState(page, 'drag-multi-doc');
  assert.equal(saved.revision, 2);
  assert.deepEqual(saved.pageIds, expectedOrder);
});

test('dragging near the edge of an overflowing page list auto-scrolls and reorders', { timeout: 90_000 }, async (t) => {
  const server = await preview({ logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => new Promise((resolve) => {
    server.httpServer.close(resolve);
    server.httpServer.closeAllConnections();
  }));
  const browser = await launchChromium();
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await seedLongDocument(page, 12);
  await page.reload();

  await page.locator('.document-card-open[data-id="drag-long-doc"]').click();
  const rows = page.locator('.page-row');
  await rows.nth(11).waitFor();
  await page.locator('#app[data-page-reorder-ready="1"]').waitFor();
  const list = page.locator('.page-list');
  const overflow = await list.evaluate((el) => el.scrollHeight > el.clientHeight);
  assert.equal(overflow, true);

  const handleBox = await rows.nth(0).locator('[data-page-drag-handle]').boundingBox();
  const listBox = await list.boundingBox();
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(listBox.x + listBox.width / 2, listBox.y + listBox.height - 8, { steps: 10 });
  await page.waitForFunction(() => {
    const el = document.querySelector('.page-list');
    return Boolean(el && el.scrollTop + el.clientHeight >= el.scrollHeight - 2);
  });
  await page.mouse.up();

  await page.waitForFunction(() => {
    const items = [...document.querySelectorAll('.page-row')].map((el) => el.dataset.id);
    return items[items.length - 1] === 'long-page-1';
  });
  const saved = await readDocState(page, 'drag-long-doc');
  assert.equal(saved.revision, 2);
  assert.equal(saved.pageIds[saved.pageIds.length - 1], 'long-page-1');

  await page.setViewportSize({ width: 390, height: 844 });
  await list.scrollIntoViewIfNeeded();
  await list.evaluate((el) => { el.scrollLeft = 0; });
  const horizontalOverflow = await list.evaluate((el) => el.scrollWidth > el.clientWidth);
  assert.equal(horizontalOverflow, true);

  const mobileHandleBox = await rows.nth(0).locator('[data-page-drag-handle]').boundingBox();
  const mobileListBox = await list.boundingBox();
  await page.mouse.move(mobileHandleBox.x + mobileHandleBox.width / 2, mobileHandleBox.y + mobileHandleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(mobileListBox.x + mobileListBox.width - 8, mobileListBox.y + mobileListBox.height / 2, { steps: 10 });
  await page.waitForFunction(() => {
    const el = document.querySelector('.page-list');
    return Boolean(el && el.scrollLeft + el.clientWidth >= el.scrollWidth - 2);
  });
  await page.mouse.up();

  await page.waitForFunction(() => {
    const items = [...document.querySelectorAll('.page-row')].map((el) => el.dataset.id);
    return items[items.length - 1] === 'long-page-2';
  });
  const savedHorizontal = await readDocState(page, 'drag-long-doc');
  assert.equal(savedHorizontal.revision, 3);
  assert.equal(savedHorizontal.pageIds[savedHorizontal.pageIds.length - 1], 'long-page-2');
});

test('drag-and-drop retries cleanly when another tab updates page order before drop', { timeout: 90_000 }, async (t) => {
  const server = await preview({ logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => new Promise((resolve) => {
    server.httpServer.close(resolve);
    server.httpServer.closeAllConnections();
  }));
  const browser = await launchChromium();
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await seedDocuments(page);
  await page.reload();

  await page.locator('.document-card-open[data-id="drag-multi-doc"]').click();
  const rows = page.locator('.page-row');
  await rows.nth(3).waitFor();
  await page.locator('#app[data-page-reorder-ready="1"]').waitFor();
  const rowIds = () => rows.evaluateAll((items) => items.map((item) => item.dataset.id));

  const firstHandleBox = await rows.nth(0).locator('[data-page-drag-handle]').boundingBox();
  const thirdRowBox = await rows.nth(2).boundingBox();
  await page.mouse.move(firstHandleBox.x + firstHandleBox.width / 2, firstHandleBox.y + firstHandleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(thirdRowBox.x + thirdRowBox.width / 2, thirdRowBox.y + thirdRowBox.height * 0.85, { steps: 10 });
  assert.equal(await rows.nth(0).evaluate((el) => el.classList.contains('dragging')), true);
  assert.equal(await rows.nth(2).getAttribute('data-drop-position'), 'after');

  await page.evaluate(async () => {
    const requestResult = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await requestResult(indexedDB.open('skunk-scan'));
    try {
      const tx = db.transaction(['documents', 'summaries'], 'readwrite');
      const done = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
      const [doc, summary] = await Promise.all([
        requestResult(tx.objectStore('documents').get('drag-multi-doc')),
        requestResult(tx.objectStore('summaries').get('drag-multi-doc')),
      ]);
      const pages = [doc.pages[0], doc.pages[1], doc.pages[3], doc.pages[2]];
      tx.objectStore('documents').put({ ...doc, revision: 2, updatedAt: 10, pages });
      tx.objectStore('summaries').put({
        ...summary,
        revision: 2,
        updatedAt: 10,
        cover: pages[0].image,
        ocrTexts: pages.map((item) => item.ocr.text),
        ocrPages: pages.map((item, index) => ({ id: item.id, number: index + 1, text: item.ocr.text })),
      });
      await done;
    } finally {
      db.close();
    }
  });

  await page.mouse.up();
  const expectedOrder = ['drag-page-2', 'drag-page-4', 'drag-page-1', 'drag-page-3'];
  await page.waitForFunction(() => {
    const items = [...document.querySelectorAll('.page-row')].map((el) => el.dataset.id);
    return items.join(',') === 'drag-page-2,drag-page-4,drag-page-1,drag-page-3';
  });
  assert.deepEqual(await rowIds(), expectedOrder);
  const saved = await readDocState(page, 'drag-multi-doc');
  assert.equal(saved.revision, 3);
  assert.deepEqual(saved.pageIds, expectedOrder);
});
