import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

function isAllowedRequestUrl(url, origin) {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin || parsed.protocol === 'data:' || parsed.protocol === 'blob:';
  } catch {
    return false;
  }
}

async function createBookFixture(browser) {
  const page = await browser.newPage();
  try {
    const data = await page.evaluate(() => {
      const sheet = document.createElement('canvas');
      sheet.width = 1040;
      sheet.height = 690;
      const ctx = sheet.getContext('2d');
      ctx.fillStyle = '#243e34';
      ctx.fillRect(0, 0, 1040, 690);
      ctx.fillStyle = '#f8f5eb';
      ctx.fillRect(70, 45, 900, 598);
      const spine = ctx.createLinearGradient(440, 0, 510, 0);
      spine.addColorStop(0, '#f8f5eb');
      spine.addColorStop(0.5, '#6e695f');
      spine.addColorStop(1, '#f8f5eb');
      ctx.fillStyle = spine;
      ctx.fillRect(440, 45, 70, 598);
      ctx.fillStyle = '#1c2720';
      ctx.font = 'bold 40px sans-serif';
      ctx.fillText('LEFT PAGE', 120, 180);
      ctx.fillText('RIGHT PAGE', 560, 180);
      return sheet.toDataURL('image/png').split(',')[1];
    });
    return { name: 'book-drag.png', mimeType: 'image/png', buffer: Buffer.from(data, 'base64') };
  } finally {
    await page.close();
  }
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-defer-gutter-'));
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

async function waitTwoFrames(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function resetMetrics(page) {
  await page.evaluate(() => {
    window.__gutterMetrics = { canvases: 0, getImageData: 0 };
  });
}

async function readMetrics(page) {
  return page.evaluate(() => ({ ...window.__gutterMetrics }));
}

async function readSplit(dialog) {
  return dialog.locator('[data-split]').evaluate((el) => el.valueAsNumber);
}

async function installGutterMetrics(page) {
  await page.addInitScript(() => {
    window.__gutterMetrics = { canvases: 0, getImageData: 0 };
    const origCreateElement = document.createElement.bind(document);
    document.createElement = function createElementWithMetrics(tag, ...rest) {
      const el = origCreateElement(tag, ...rest);
      if (String(tag).toLowerCase() === 'canvas') window.__gutterMetrics.canvases += 1;
      return el;
    };
    const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = function getImageDataWithMetrics(...args) {
      window.__gutterMetrics.getImageData += 1;
      return origGetImageData.apply(this, args);
    };
  });
}

async function importBook(page, origin, fixture) {
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const importDialog = page.getByRole('dialog');
  await importDialog.getByText('책 · 두 장', { exact: true }).click();
  await importDialog.locator('input[type=file]').setInputFiles(fixture);
  await importDialog.getByRole('button', { name: '완료 · 2장' }).click();
  await importDialog.waitFor({ state: 'hidden' });
}

test('defers automatic gutter detection during pointer drag and keyboard nudges while keeping open, result tab, reset, discard prompt, and crossed-corner detection intact', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const fixture = await createBookFixture(browser);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    if (!isAllowedRequestUrl(request.url(), origin)) externalRequests.push(request.url());
  });
  t.after(async () => {
    await context.close();
  });

  await installGutterMetrics(page);
  await importBook(page, origin, fixture);

  await resetMetrics(page);
  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  const handle0 = dialog.locator('[data-corner="0"]');
  await handle0.waitFor();
  await waitTwoFrames(page);

  const initialSplit = await readSplit(dialog);
  assert.ok(initialSplit < 48, `expected detected off-center gutter on editor open, got ${initialSplit}`);
  const openMetrics = await readMetrics(page);
  assert.equal(openMetrics.getImageData, 1);

  const box = await handle0.boundingBox();
  assert.ok(box);
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;

  await resetMetrics(page);
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (let step = 1; step <= 20; step += 1) {
    await page.mouse.move(startX + step * 3, startY + step * 2);
    await waitTwoFrames(page);
  }
  const duringDragMetrics = await readMetrics(page);
  assert.equal(duringDragMetrics.canvases, 0, 'expected zero canvas allocations during corner drag');
  assert.equal(duringDragMetrics.getImageData, 0, 'expected zero getImageData calls during corner drag');

  await page.mouse.up();
  await waitTwoFrames(page);
  const afterDropMetrics = await readMetrics(page);
  assert.equal(afterDropMetrics.canvases, 1, 'expected one canvas allocation after pointerup');
  assert.equal(afterDropMetrics.getImageData, 1, 'expected one getImageData call after pointerup');
  const splitAfterDrag = await readSplit(dialog);
  assert.notEqual(splitAfterDrag, initialSplit, 'expected [data-split] to update after pointerup');

  await resetMetrics(page);
  const immediatelyAfterKeys = await page.evaluate(() => {
    const handle = document.querySelector('[data-corner="0"]');
    handle.focus();
    for (let i = 0; i < 2; i += 1) {
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true, cancelable: true }));
    }
    return { ...window.__gutterMetrics };
  });
  assert.equal(immediatelyAfterKeys.getImageData, 0, 'expected keyboard nudges to defer getImageData');
  await page.waitForFunction(
    (previous) => {
      const el = document.querySelector('[data-split]');
      return el && el.valueAsNumber !== previous && window.__gutterMetrics.getImageData === 1;
    },
    splitAfterDrag,
  );
  const splitAfterKeyboard = await readSplit(dialog);
  assert.notEqual(splitAfterKeyboard, splitAfterDrag);
  const settledKeyMetrics = await readMetrics(page);
  assert.equal(settledKeyMetrics.getImageData, 1);

  await resetMetrics(page);
  await page.evaluate(() => {
    const handle = document.querySelector('[data-corner="0"]');
    handle.focus();
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true, cancelable: true }));
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true, cancelable: true }));
    document.querySelector('[data-tab="result"]').click();
  });
  await dialog.locator('.result-stage canvas').waitFor();
  const splitOnResultTab = await readSplit(dialog);
  assert.notEqual(splitOnResultTab, splitAfterKeyboard);
  const metricsOnResultTab = await readMetrics(page);
  assert.ok(metricsOnResultTab.getImageData >= 1);
  await page.waitForTimeout(250);
  const metricsAfterDebounceWindow = await readMetrics(page);
  assert.equal(
    metricsAfterDebounceWindow.getImageData,
    metricsOnResultTab.getImageData,
    'expected Result tab switch to cancel pending keyboard debounce timer',
  );

  await dialog.getByRole('button', { name: '테두리', exact: true }).click();
  await dialog.getByRole('button', { name: '전체 사진' }).click();
  await waitTwoFrames(page);
  await resetMetrics(page);
  await handle0.focus();
  await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.press('Shift+ArrowUp');
  await page.waitForTimeout(250);
  assert.equal((await readMetrics(page)).getImageData, 0, 'expected clamped boundary nudges not to trigger gutter detection');

  await dialog.getByRole('button', { name: '원래대로 되돌리기' }).click();
  await waitTwoFrames(page);
  const splitAfterReset = await readSplit(dialog);
  assert.ok(Math.abs(splitAfterReset - initialSplit) < 0.01, `expected reset to restore ${initialSplit}, got ${splitAfterReset}`);

  await resetMetrics(page);
  await page.evaluate(() => {
    const editorDialog = document.querySelector('dialog[open]');
    const handle = editorDialog.querySelector('[data-corner="0"]');
    handle.focus();
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true, cancelable: true }));
    editorDialog.dispatchEvent(new Event('cancel', { cancelable: true }));
  });
  const discardConfirm = dialog.locator('[data-discard-confirm]');
  const keepEditing = dialog.getByRole('button', { name: '계속 편집' });
  await discardConfirm.waitFor({ state: 'visible' });
  assert.equal(await keepEditing.evaluate((el) => el === document.activeElement), true);
  await page.waitForTimeout(250);
  assert.equal(await discardConfirm.isVisible(), true, 'expected discard prompt to remain open after debounce window');
  assert.equal(await keepEditing.evaluate((el) => el === document.activeElement), true, 'expected focus to remain on keep-editing button');
  assert.equal((await readMetrics(page)).getImageData, 0, 'expected no gutter detection while discard prompt is open');
  await keepEditing.click();
  assert.equal(await discardConfirm.isVisible(), false);
  assert.equal(await handle0.evaluate((el) => el === document.activeElement), true);
  await page.waitForFunction(
    (previous) => {
      const el = document.querySelector('[data-split]');
      return el && el.valueAsNumber !== previous && window.__gutterMetrics.getImageData === 1;
    },
    splitAfterReset,
  );
  await dialog.getByRole('button', { name: '원래대로 되돌리기' }).click();
  await waitTwoFrames(page);

  const otherTab = await context.newPage();
  otherTab.setDefaultTimeout(10_000);
  otherTab.on('pageerror', (error) => errors.push(error.message));
  try {
    await otherTab.goto(page.url());
    await otherTab.getByRole('button', { name: '이름 변경' }).click();
    const renameDialog = otherTab.getByRole('dialog');
    await renameDialog.locator('input').fill('다른 탭에서 바꾼 책');
    await renameDialog.getByRole('button', { name: '저장' }).click();
    await renameDialog.waitFor({ state: 'hidden' });
  } finally {
    await otherTab.close();
  }
  await page.bringToFront();
  const splitBeforeConflict = await readSplit(dialog);
  await resetMetrics(page);
  await page.evaluate(() => {
    const editorDialog = document.querySelector('dialog[open]');
    const handle = editorDialog.querySelector('[data-corner="0"]');
    handle.focus();
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true, cancelable: true }));
    editorDialog.querySelector('[data-save]').click();
  });
  const conflictPanel = dialog.locator('[data-conflict-panel]');
  await conflictPanel.waitFor({ state: 'visible' });
  const splitAfterConflict = await readSplit(dialog);
  assert.notEqual(splitAfterConflict, splitBeforeConflict, 'expected [data-split] to sync after failed save');
  await page.waitForTimeout(250);
  assert.equal(await conflictPanel.isVisible(), true, 'expected conflict panel to remain visible after debounce window');
  await dialog.locator('[data-conflict-cancel]').click();
  await dialog.getByRole('button', { name: '원래대로 되돌리기' }).click();
  await waitTwoFrames(page);

  const handle1 = dialog.locator('[data-corner="1"]');
  const handle1Box = await handle1.boundingBox();
  const handle3Box = await dialog.locator('[data-corner="3"]').boundingBox();
  assert.ok(handle1Box && handle3Box);
  await page.mouse.move(handle1Box.x + handle1Box.width / 2, handle1Box.y + handle1Box.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle3Box.x + handle3Box.width / 2 - 20, handle3Box.y + handle3Box.height / 2 + 20, { steps: 5 });
  await page.mouse.up();
  await waitTwoFrames(page);
  assert.equal(await dialog.locator('[data-save]').isDisabled(), true);
  assert.notEqual((await dialog.locator('.inline-message').textContent()).trim(), '');

  await dialog.getByRole('button', { name: '원래대로 되돌리기' }).click();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});

test('triggers onDragEnd on pointercancel but skips onDragEnd when pinch cancels an active drag', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const fixture = await createBookFixture(browser);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    if (!isAllowedRequestUrl(request.url(), origin)) externalRequests.push(request.url());
  });
  t.after(async () => {
    await context.close();
  });

  await installGutterMetrics(page);
  await importBook(page, origin, fixture);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  const handle0 = dialog.locator('[data-corner="0"]');
  const handle2 = dialog.locator('[data-corner="2"]');
  const stage = dialog.locator('.crop-stage');
  await handle0.waitFor();
  await waitTwoFrames(page);

  const cdp = await context.newCDPSession(page);
  const initialSplit = await readSplit(dialog);
  const handle0Pos = () => handle0.evaluate((el) => ({ left: el.style.left, top: el.style.top }));
  const initialHandle0Pos = await handle0Pos();
  const handle0Box = await handle0.boundingBox();
  const handle2Box = await handle2.boundingBox();
  const stageBox = await stage.boundingBox();
  assert.ok(handle0Box && handle2Box && stageBox);

  await resetMetrics(page);
  const p1Start = { x: Math.round(handle0Box.x + handle0Box.width / 2), y: Math.round(handle0Box.y + handle0Box.height / 2), id: 1 };
  const p1Moved = { x: p1Start.x + 48, y: p1Start.y + 36, id: 1 };
  const p2Start = { x: Math.round(handle2Box.x + handle2Box.width / 2), y: Math.round(handle2Box.y + handle2Box.height / 2), id: 2 };

  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p1Start] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [p1Moved] });
  await waitTwoFrames(page);
  assert.notDeepEqual(await handle0Pos(), initialHandle0Pos);
  assert.equal((await readMetrics(page)).getImageData, 0);

  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p1Moved, p2Start] });
  const p1PinchEnd = { x: Math.round(stageBox.x + 16), y: Math.round(stageBox.y + 28), id: 1 };
  const p2PinchEnd = { x: Math.round(stageBox.x + stageBox.width - 6), y: Math.round(stageBox.y + stageBox.height - 6), id: 2 };
  for (const step of [0.5, 1]) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: Math.round(p1Moved.x + (p1PinchEnd.x - p1Moved.x) * step), y: Math.round(p1Moved.y + (p1PinchEnd.y - p1Moved.y) * step), id: 1 },
        { x: Math.round(p2Start.x + (p2PinchEnd.x - p2Start.x) * step), y: Math.round(p2Start.y + (p2PinchEnd.y - p2Start.y) * step), id: 2 },
      ],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await waitTwoFrames(page);
  await page.waitForTimeout(250);

  assert.deepEqual(await handle0Pos(), initialHandle0Pos, 'expected pinch cancel to restore corner position');
  assert.equal(await readSplit(dialog), initialSplit, 'expected pinch cancel to restore initial split');
  assert.equal((await readMetrics(page)).getImageData, 0, 'expected pinch cancel not to invoke onDragEnd gutter detection');

  await dialog.locator('[data-zoom-fit]').click();
  await waitTwoFrames(page);
  const fitHandle0Box = await handle0.boundingBox();
  assert.ok(fitHandle0Box);

  await resetMetrics(page);
  const cancelStart = { x: Math.round(fitHandle0Box.x + fitHandle0Box.width / 2), y: Math.round(fitHandle0Box.y + fitHandle0Box.height / 2), id: 3 };
  const cancelMoved = { x: cancelStart.x + 48, y: cancelStart.y + 36, id: 3 };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [cancelStart] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [cancelMoved] });
  await waitTwoFrames(page);
  assert.equal((await readMetrics(page)).getImageData, 0, 'expected zero getImageData before pointercancel');

  await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
  await waitTwoFrames(page);
  const afterCancelMetrics = await readMetrics(page);
  assert.equal(afterCancelMetrics.canvases, 1, 'expected one canvas allocation after pointercancel');
  assert.equal(afterCancelMetrics.getImageData, 1, 'expected one getImageData call after pointercancel');
  assert.notEqual(await readSplit(dialog), initialSplit, 'expected [data-split] to update after pointercancel');

  await dialog.getByRole('button', { name: '원래대로 되돌리기' }).click();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});
