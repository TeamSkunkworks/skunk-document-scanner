import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { documentPageState } from '../src/views.js';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-in-place-page-'));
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
  browser = await launchChromium();
  return { browser, origin: `http://127.0.0.1:${server.httpServer.address().port}` };
}

async function seedMultiPageDoc(page) {
  await page.evaluate(async () => {
    const req = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const makeBlob = async (width, height, color) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = color;
      ctx.fillRect(8, 8, width - 16, height - 16);
      return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    };
    const specs = [
      { id: 'p-1', width: 320, height: 240, color: '#c0392b', hasThumb: true, ocr: '첫 페이지 인식 텍스트' },
      { id: 'p-2', width: 400, height: 300, color: '#2471a3', hasThumb: false, ocr: null },
      { id: 'p-3', width: 280, height: 360, color: '#1e8449', hasThumb: true, ocr: '세 번째 페이지 텍스트' },
      { id: 'p-4', width: 360, height: 260, color: '#7d3c98', hasThumb: true, ocr: null },
      { id: 'p-5', width: 300, height: 300, color: '#b7950b', hasThumb: true, ocr: null },
      { id: 'p-6', width: 340, height: 220, color: '#117864', hasThumb: true, ocr: '마지막 페이지 텍스트' },
    ];
    const pages = [];
    for (const spec of specs) {
      const image = await makeBlob(spec.width, spec.height, spec.color);
      const entry = {
        id: spec.id,
        sourceId: `src-${spec.id}`,
        side: 0,
        width: spec.width,
        height: spec.height,
        image,
        ocr: spec.ocr ? { text: spec.ocr, lines: [] } : null,
      };
      if (spec.hasThumb) entry.thumbnail = await makeBlob(64, 48, spec.color);
      pages.push(entry);
    }
    const db = await req(indexedDB.open('skunk-scan'));
    try {
      const tx = db.transaction(['documents', 'summaries'], 'readwrite');
      const done = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
      const ocrPages = pages
        .map((item, index) => (item.ocr ? { id: item.id, number: index + 1, text: item.ocr.text } : null))
        .filter(Boolean);
      tx.objectStore('documents').put({
        id: 'in-place-doc',
        title: '인플레이스 전환 문서',
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
        pages,
      });
      tx.objectStore('summaries').put({
        id: 'in-place-doc',
        title: '인플레이스 전환 문서',
        revision: 1,
        updatedAt: 1,
        pageCount: pages.length,
        coverThumbnail: pages[0].thumbnail,
        ocrTexts: ocrPages.map((item) => item.text),
        ocrPages,
      });
      await done;
    } finally {
      db.close();
    }
  });
}

async function storedReadingPage(page) {
  return page.evaluate(() => {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.endsWith('in-place-doc')) return localStorage.getItem(key);
    }
    return null;
  });
}

test('documentPageState computes shared page labels and move button states', () => {
  assert.deepEqual(documentPageState(0, 6, { ocr: { text: '인식됨' } }), {
    previewAlt: '스캔 문서 1페이지',
    counterText: '1 / 6',
    hasOcrText: true,
    ocrChipText: '텍스트 있음',
    moveBeforeDisabled: true,
    moveAfterDisabled: false,
    moveHintText: '현재 1페이지',
    hasMultiplePages: true,
    prevPageDisabled: true,
    nextPageDisabled: false,
  });
  assert.deepEqual(documentPageState(5, 6, { ocr: null }), {
    previewAlt: '스캔 문서 6페이지',
    counterText: '6 / 6',
    hasOcrText: false,
    ocrChipText: '텍스트 있음',
    moveBeforeDisabled: false,
    moveAfterDisabled: true,
    moveHintText: '현재 6페이지',
    hasMultiplePages: true,
    prevPageDisabled: false,
    nextPageDisabled: true,
  });
});

test('switching pages updates preview, toolbar, and row state in place without rebuilding #app', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);

  await t.test('preserves .page-list, .page-row, thumbnail nodes and blob URLs while updating all page state', async (t) => {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto(origin);
    await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
    await seedMultiPageDoc(page);
    await page.addInitScript(() => {
      window.__idleTasks = [];
      window.requestIdleCallback = (callback, options) => {
        window.__idleTasks.push({ callback, timeout: options?.timeout });
        return window.__idleTasks.length;
      };
    });
    await page.reload();
    await page.locator('.document-card-open[data-id="in-place-doc"]').click();
    await page.locator('.page-row').nth(5).waitFor();

    await page.getByRole('button', { name: '확대', exact: true }).click();
    assert.equal(await page.locator('[data-zoom-level]').textContent(), '150%');

    const moveInput = page.locator('[data-page-move] input[name="position"]');
    await moveInput.fill('99');
    await moveInput.press('Enter');
    await page.locator('[data-page-move-error]').filter({ hasText: '1부터 6까지의 정수를 입력해 주세요.' }).waitFor();

    await page.evaluate(() => {
      const app = document.querySelector('#app');
      const list = app.querySelector('.page-list');
      const rows = [...app.querySelectorAll('.page-row')];
      const thumbs = rows.map((row) => row.querySelector('img'));
      const thumbSrcs = thumbs.map((img) => img.src);
      const previewImg = app.querySelector('.page-preview img');
      const initialPreviewSrc = previewImg.src;
      const revoked = [];
      const created = [];
      let innerHtmlSets = 0;
      let listRectCalls = 0;

      const innerHtmlDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
      Object.defineProperty(app, 'innerHTML', {
        get() { return innerHtmlDesc.get.call(this); },
        set(value) {
          innerHtmlSets += 1;
          return innerHtmlDesc.set.call(this, value);
        },
        configurable: true,
      });

      const origCreate = URL.createObjectURL;
      const origRevoke = URL.revokeObjectURL;
      URL.createObjectURL = function (...args) {
        const url = origCreate.apply(this, args);
        created.push(url);
        return url;
      };
      URL.revokeObjectURL = function (url) {
        revoked.push(url);
        return origRevoke.call(this, url);
      };

      const origRect = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function (...args) {
        if (this === list) listRectCalls += 1;
        return origRect.apply(this, args);
      };

      window.__inPlaceProbe = {
        list,
        rows,
        thumbs,
        thumbSrcs,
        previewImg,
        initialPreviewSrc,
        created,
        revoked,
        getInnerHtmlSets: () => innerHtmlSets,
        getListRectCalls: () => listRectCalls,
      };
    });

    await page.locator('.page-row').nth(1).click();

    const afterSecond = await page.evaluate(async () => {
      const probe = window.__inPlaceProbe;
      const app = document.querySelector('#app');
      const currentRows = [...app.querySelectorAll('.page-row')];
      const currentThumbs = currentRows.map((row) => row.querySelector('img'));
      const img = app.querySelector('.page-preview img');
      const thumbStatus = await Promise.all(probe.thumbSrcs.map(async (src) => (await fetch(src)).ok));
      const previewOk = (await fetch(img.src)).ok;
      return {
        innerHtmlSets: probe.getInnerHtmlSets(),
        listRectCalls: probe.getListRectCalls(),
        sameList: app.querySelector('.page-list') === probe.list,
        sameRows: currentRows.every((row, index) => row === probe.rows[index] && row.isConnected),
        sameThumbs: currentThumbs.every((node, index) => node === probe.thumbs[index] && node.isConnected),
        sameThumbSrcs: currentThumbs.every((node, index) => node.src === probe.thumbSrcs[index]),
        thumbStatus,
        samePreviewImg: img === probe.previewImg,
        previewSrc: img.src,
        previewSharesThumb2: img.src === probe.thumbSrcs[1],
        previewOk,
        previewWidth: img.getAttribute('width'),
        previewHeight: img.getAttribute('height'),
        previewAlt: img.alt,
        counter: app.querySelector('.page-counter')?.textContent,
        hasOcrChip: Boolean(app.querySelector('.page-toolbar .ocr-chip')),
        moveBeforeDisabled: app.querySelector('[data-action="move-before"]').disabled,
        moveAfterDisabled: app.querySelector('[data-action="move-after"]').disabled,
        moveInputValue: app.querySelector('[data-page-move] input[name="position"]').value,
        moveInputInvalid: app.querySelector('[data-page-move] input[name="position"]').getAttribute('aria-invalid'),
        moveError: app.querySelector('[data-page-move-error]').textContent,
        moveHint: app.querySelector('#page-move-hint').textContent,
        zoomLevel: app.querySelector('[data-zoom-level]').textContent,
        panToolsHidden: app.querySelector('[data-pan-tools]').hidden,
        activeId: app.querySelector('.page-row[aria-current="true"]')?.dataset.id,
        focusedActive: document.activeElement === probe.rows[1],
        hash: location.hash,
        revokedInitialPreview: probe.revoked.includes(probe.initialPreviewSrc),
        revokedAnyThumb: probe.thumbSrcs.some((src) => probe.revoked.includes(src)),
        createdCount: probe.created.length,
      };
    });

    assert.equal(afterSecond.innerHtmlSets, 0);
    assert.equal(afterSecond.listRectCalls, 1);
    assert.equal(afterSecond.sameList, true);
    assert.equal(afterSecond.sameRows, true);
    assert.equal(afterSecond.sameThumbs, true);
    assert.equal(afterSecond.sameThumbSrcs, true);
    assert.deepEqual(afterSecond.thumbStatus, [true, true, true, true, true, true]);
    assert.equal(afterSecond.samePreviewImg, true);
    assert.equal(afterSecond.previewSharesThumb2, true);
    assert.equal(afterSecond.previewOk, true);
    assert.equal(afterSecond.previewWidth, '400');
    assert.equal(afterSecond.previewHeight, '300');
    assert.equal(afterSecond.previewAlt, '스캔 문서 2페이지');
    assert.equal(afterSecond.counter, '2 / 6');
    assert.equal(afterSecond.hasOcrChip, false);
    assert.equal(afterSecond.moveBeforeDisabled, false);
    assert.equal(afterSecond.moveAfterDisabled, false);
    assert.equal(afterSecond.moveInputValue, '');
    assert.equal(afterSecond.moveInputInvalid, null);
    assert.equal(afterSecond.moveError, '');
    assert.equal(afterSecond.moveHint, '현재 2페이지');
    assert.equal(afterSecond.zoomLevel, '100%');
    assert.equal(afterSecond.panToolsHidden, true);
    assert.equal(afterSecond.activeId, 'p-2');
    assert.equal(afterSecond.focusedActive, true);
    assert.equal(afterSecond.hash, '#doc=in-place-doc&page=p-2');
    assert.equal(afterSecond.revokedInitialPreview, true);
    assert.equal(afterSecond.revokedAnyThumb, false);
    assert.equal(afterSecond.createdCount, 0);
    assert.equal(await storedReadingPage(page), 'p-2');

    await page.locator('.page-row').nth(5).click();

    const afterLast = await page.evaluate(async () => {
      const probe = window.__inPlaceProbe;
      const app = document.querySelector('#app');
      const img = app.querySelector('.page-preview img');
      const thumb2Ok = (await fetch(probe.thumbSrcs[1])).ok;
      const previewOk = (await fetch(img.src)).ok;
      return {
        innerHtmlSets: probe.getInnerHtmlSets(),
        listRectCalls: probe.getListRectCalls(),
        sameList: app.querySelector('.page-list') === probe.list,
        thumb2Ok,
        previewOk,
        revokedAnyThumb: probe.thumbSrcs.some((src) => probe.revoked.includes(src)),
        createdCount: probe.created.length,
        previewWidth: img.getAttribute('width'),
        previewHeight: img.getAttribute('height'),
        previewAlt: img.alt,
        counter: app.querySelector('.page-counter')?.textContent,
        ocrChipText: app.querySelector('.page-toolbar .ocr-chip')?.textContent ?? null,
        moveBeforeDisabled: app.querySelector('[data-action="move-before"]').disabled,
        moveAfterDisabled: app.querySelector('[data-action="move-after"]').disabled,
        moveHint: app.querySelector('#page-move-hint').textContent,
        activeId: app.querySelector('.page-row[aria-current="true"]')?.dataset.id,
        focusedActive: document.activeElement === probe.rows[5],
        hash: location.hash,
      };
    });

    assert.equal(afterLast.innerHtmlSets, 0);
    assert.equal(afterLast.listRectCalls, 2);
    assert.equal(afterLast.sameList, true);
    assert.equal(afterLast.thumb2Ok, true);
    assert.equal(afterLast.previewOk, true);
    assert.equal(afterLast.revokedAnyThumb, false);
    assert.equal(afterLast.createdCount, 1);
    assert.equal(afterLast.previewWidth, '340');
    assert.equal(afterLast.previewHeight, '220');
    assert.equal(afterLast.previewAlt, '스캔 문서 6페이지');
    assert.equal(afterLast.counter, '6 / 6');
    assert.equal(afterLast.ocrChipText, '텍스트 있음');
    assert.equal(afterLast.moveBeforeDisabled, false);
    assert.equal(afterLast.moveAfterDisabled, true);
    assert.equal(afterLast.moveHint, '현재 6페이지');
    assert.equal(afterLast.activeId, 'p-6');
    assert.equal(afterLast.focusedActive, true);
    assert.equal(afterLast.hash, '#doc=in-place-doc&page=p-6');
    assert.equal(await storedReadingPage(page), 'p-6');
    assert.deepEqual(errors, []);
  });

  await t.test('preserves valid thumbnail and preview URLs across a full render from shared preview state', async (t) => {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto(origin);
    await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
    await seedMultiPageDoc(page);
    await page.addInitScript(() => {
      window.__idleTasks = [];
      window.requestIdleCallback = (callback, options) => {
        window.__idleTasks.push({ callback, timeout: options?.timeout });
        return window.__idleTasks.length;
      };
    });
    await page.reload();
    await page.locator('.document-card-open[data-id="in-place-doc"]').click();
    await page.locator('.page-row').nth(5).waitFor();

    await page.locator('.page-row').nth(1).click();
    const sharedBeforeRename = await page.evaluate(async () => {
      const previewSrc = document.querySelector('.page-preview img')?.src;
      const thumb2Src = document.querySelectorAll('.page-row img')[1]?.src;
      return {
        shared: previewSrc === thumb2Src,
        previewOk: (await fetch(previewSrc)).ok,
      };
    });
    assert.equal(sharedBeforeRename.shared, true);
    assert.equal(sharedBeforeRename.previewOk, true);

    await page.getByRole('button', { name: '문서 이름 변경' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('문서 이름').fill('이름 바뀐 문서');
    await dialog.getByRole('button', { name: '이름 저장' }).click();
    await page.getByRole('heading', { name: '이름 바뀐 문서' }).waitFor();

    const afterRename = await page.evaluate(async () => {
      const previewImg = document.querySelector('.page-preview img');
      const thumbSrcs = [...document.querySelectorAll('.page-row img')].map((img) => img.src);
      return {
        activeId: document.querySelector('.page-row[aria-current="true"]')?.dataset.id,
        counter: document.querySelector('.page-counter')?.textContent,
        previewSharesThumb2: previewImg.src === thumbSrcs[1],
        previewOk: (await fetch(previewImg.src)).ok,
        thumbStatus: await Promise.all(thumbSrcs.map(async (src) => (await fetch(src)).ok)),
      };
    });

    assert.equal(afterRename.activeId, 'p-2');
    assert.equal(afterRename.counter, '2 / 6');
    assert.equal(afterRename.previewSharesThumb2, true);
    assert.equal(afterRename.previewOk, true);
    assert.deepEqual(afterRename.thumbStatus, [true, true, true, true, true, true]);

    await page.locator('.page-row').nth(2).click();
    const afterSwitchPostRename = await page.evaluate(async () => {
      const previewImg = document.querySelector('.page-preview img');
      const thumbSrcs = [...document.querySelectorAll('.page-row img')].map((img) => img.src);
      return {
        activeId: document.querySelector('.page-row[aria-current="true"]')?.dataset.id,
        previewOk: (await fetch(previewImg.src)).ok,
        thumbStatus: await Promise.all(thumbSrcs.map(async (src) => (await fetch(src)).ok)),
      };
    });

    assert.equal(afterSwitchPostRename.activeId, 'p-3');
    assert.equal(afterSwitchPostRename.previewOk, true);
    assert.deepEqual(afterSwitchPostRename.thumbStatus, [true, true, true, true, true, true]);
    assert.deepEqual(errors, []);
  });

  await t.test('falls back safely to full render when [data-page-viewport] is missing', async (t) => {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto(origin);
    await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
    await seedMultiPageDoc(page);
    await page.reload();
    await page.locator('.document-card-open[data-id="in-place-doc"]').click();
    await page.locator('.page-row').nth(5).waitFor();

    await page.evaluate(() => {
      document.querySelector('[data-page-viewport]')?.remove();
    });
    await page.locator('.page-row').nth(2).click();

    await page.locator('[data-page-viewport]').waitFor();
    assert.equal(await page.locator('.page-counter').textContent(), '3 / 6');
    assert.equal(await page.locator('.page-row[aria-current="true"]').getAttribute('data-id'), 'p-3');
    assert.equal(await page.locator('.page-toolbar .ocr-chip').textContent(), '텍스트 있음');
    assert.deepEqual(errors, []);
  });

  await t.test('falls back safely to full render when target .page-row is missing', async (t) => {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto(origin);
    await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
    await seedMultiPageDoc(page);
    await page.reload();
    await page.locator('.document-card-open[data-id="in-place-doc"]').click();
    await page.locator('.page-row').nth(5).waitFor();

    await page.evaluate(() => {
      const targetRow = document.querySelector('.page-row[data-id="p-4"]');
      const trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.dataset.action = 'page';
      trigger.dataset.id = 'p-4';
      trigger.dataset.missingRowTrigger = '1';
      trigger.textContent = '4페이지';
      targetRow.replaceWith(trigger);
    });
    await page.locator('[data-missing-row-trigger="1"]').click();

    await page.locator('.page-row[data-id="p-4"][aria-current="true"]').waitFor();
    assert.equal(await page.locator('.page-row').count(), 6);
    assert.equal(await page.locator('.page-counter').textContent(), '4 / 6');
    assert.equal(await page.locator('#page-move-hint').textContent(), '현재 4페이지');
    assert.equal(await page.evaluate(() => location.hash), '#doc=in-place-doc&page=p-4');
    assert.deepEqual(errors, []);
  });
});
