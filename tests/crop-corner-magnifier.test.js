import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { computeMagnifierPosition, drawMagnifier } from '../src/editor/overlay.js';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startTouchApp(t, viewport = { width: 390, height: 844 }) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-crop-magnifier-'));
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

  const context = await browser.newContext({ viewport, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin);
  const cdp = await context.newCDPSession(page);
  return { page, cdp, errors };
}

async function importDocumentPhoto(page) {
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 600;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#c4a482';
    ctx.fillRect(0, 0, 800, 600);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(140, 90, 520, 420);
    ctx.fillStyle = '#22332a';
    for (let row = 0; row < 6; row += 1) {
      ctx.fillRect(190, 145 + row * 48, 420 - (row % 2) * 80, 16);
    }
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  const importDialog = page.getByRole('dialog');
  const buffer = Buffer.from(base64, 'base64');
  await importDialog.locator('input[type=file]').setInputFiles([{
    name: 'crop-magnifier-test.png', mimeType: 'image/png', buffer,
  }]);
  await importDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await importDialog.waitFor({ state: 'hidden' });
  await page.locator('[data-page-viewport] img').waitFor();
}

test('computeMagnifierPosition offsets away from handle and clamps inside stage', () => {
  const stageRect = { left: 20, top: 100, width: 340, height: 260 };
  const size = 92;

  const topLeft = computeMagnifierPosition({
    stageRect,
    handlePoint: { x: 40, y: 120 },
    size,
  });
  assert.ok(topLeft.left >= 10 && topLeft.left + size <= stageRect.width - 10);
  assert.ok(topLeft.top >= 10 && topLeft.top + size <= stageRect.height - 10);
  assert.ok(topLeft.left > stageRect.width / 2);

  const topRight = computeMagnifierPosition({
    stageRect,
    handlePoint: { x: 340, y: 120 },
    size,
  });
  assert.equal(topRight.left, 10);
  assert.equal(topRight.top, 10);

  const bottomCenter = computeMagnifierPosition({
    stageRect,
    handlePoint: { x: 190, y: 340 },
    size,
  });
  assert.ok(bottomCenter.top >= 10 && bottomCenter.top + size < 240);
  assert.ok(bottomCenter.left >= 10 && bottomCenter.left + size <= stageRect.width - 10);

  const outOfBounds = computeMagnifierPosition({
    stageRect,
    handlePoint: { x: -50, y: 600 },
    size,
  });
  assert.equal(outOfBounds.left, 10);
  assert.ok(outOfBounds.top >= 10 && outOfBounds.top + size <= stageRect.height - 10);
});

test('drawMagnifier clamps source crop bounds at image borders without error', () => {
  const drawCalls = [];
  const ctx = {
    save() {},
    restore() {},
    fillRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    drawImage(_source, sx, sy, sw, sh, dx, dy, dw, dh) {
      drawCalls.push({ sx, sy, sw, sh, dx, dy, dw, dh });
    },
  };
  const canvas = {
    width: 112,
    height: 112,
    clientWidth: 104,
    getContext: () => ctx,
  };
  const source = { width: 800, height: 600 };
  const corners = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ];

  for (let index = 0; index < corners.length; index += 1) {
    const ok = drawMagnifier({
      canvas,
      source,
      point: corners[index],
      corners,
      cornerIndex: index,
      sheetRect: { width: 320, height: 240 },
    });
    assert.equal(ok, true);
  }
  assert.equal(drawCalls.length, 4);
  for (const call of drawCalls) {
    assert.ok(call.sx >= 0 && call.sy >= 0);
    assert.ok(call.sw > 0 && call.sh > 0);
    assert.ok(call.sx + call.sw <= source.width);
    assert.ok(call.sy + call.sh <= source.height);
  }
});

test('crop corner magnifier shows during touch drag, clamps inside stage, hides on release or pinch, and stays hidden on keyboard or nudge moves', async (t) => {
  const { page, cdp, errors } = await startTouchApp(t);
  await importDocumentPhoto(page);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('[data-tab="crop"]').click();
  const stage = dialog.locator('.crop-stage');
  await stage.waitFor();

  const magnifier = dialog.locator('[data-crop-magnifier]');
  assert.equal(await magnifier.getAttribute('aria-hidden'), 'true');
  assert.equal(await magnifier.isVisible(), false);

  const handle0 = dialog.locator('[data-corner="0"]');
  const handle2 = dialog.locator('[data-corner="2"]');

  await handle0.focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await magnifier.isVisible(), false);

  await dialog.locator('[data-nudge="1,0"]').click();
  assert.equal(await magnifier.isVisible(), false);

  await stage.scrollIntoViewIfNeeded();
  const stageBox = await stage.boundingBox();
  const handle0Box = await handle0.boundingBox();
  const handle2Box = await handle2.boundingBox();
  assert.ok(stageBox);
  assert.ok(handle0Box);
  assert.ok(handle2Box);

  const p1Start = { x: Math.round(handle0Box.x + handle0Box.width / 2), y: Math.round(handle0Box.y + handle0Box.height / 2), id: 1 };
  const p1Moved = { x: Math.round(stageBox.x + 28), y: Math.round(stageBox.y + 24), id: 1 };

  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p1Start] });
  assert.equal(await magnifier.isVisible(), true);

  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [p1Moved] });
  const magBox = await magnifier.boundingBox();
  assert.ok(magBox);
  assert.ok(magBox.x >= stageBox.x - 1);
  assert.ok(magBox.y >= stageBox.y - 1);
  assert.ok(magBox.x + magBox.width <= stageBox.x + stageBox.width + 1);
  assert.ok(magBox.y + magBox.height <= stageBox.y + stageBox.height + 1);

  const hasNonUniformPixels = await magnifier.locator('canvas').evaluate((canvas) => {
    const ctx = canvas.getContext('2d');
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const first = [data[0], data[1], data[2]];
    for (let i = 4; i < data.length; i += 16) {
      if (data[i] !== first[0] || data[i + 1] !== first[1] || data[i + 2] !== first[2]) return true;
    }
    return false;
  });
  assert.equal(hasNonUniformPixels, true);

  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [{ x: Math.round(stageBox.x - 20), y: Math.round(stageBox.y - 20), id: 1 }],
  });
  const clampedEdgeBox = await magnifier.boundingBox();
  assert.ok(clampedEdgeBox);
  assert.ok(clampedEdgeBox.x >= stageBox.x - 1);
  assert.ok(clampedEdgeBox.y >= stageBox.y - 1);
  assert.ok(clampedEdgeBox.x + clampedEdgeBox.width <= stageBox.x + stageBox.width + 1);
  assert.ok(clampedEdgeBox.y + clampedEdgeBox.height <= stageBox.y + stageBox.height + 1);

  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert.equal(await magnifier.isVisible(), false);

  const cancelStartBox = await handle0.boundingBox();
  assert.ok(cancelStartBox);
  const cancelP1 = { x: Math.round(cancelStartBox.x + cancelStartBox.width / 2), y: Math.round(cancelStartBox.y + cancelStartBox.height / 2), id: 1 };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [cancelP1] });
  assert.equal(await magnifier.isVisible(), true);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
  assert.equal(await magnifier.isVisible(), false);

  const handle0AfterBox = await handle0.boundingBox();
  const pinchP1 = { x: Math.round(handle0AfterBox.x + handle0AfterBox.width / 2), y: Math.round(handle0AfterBox.y + handle0AfterBox.height / 2), id: 1 };
  const pinchP2 = { x: Math.round(handle2Box.x + handle2Box.width / 2), y: Math.round(handle2Box.y + handle2Box.height / 2), id: 2 };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pinchP1] });
  assert.equal(await magnifier.isVisible(), true);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pinchP1, pinchP2] });
  assert.equal(await magnifier.isVisible(), false);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  await dialog.locator('[data-zoom-in]').click();
  const zoomedHandle2Box = await handle2.boundingBox();
  assert.ok(zoomedHandle2Box);
  const zoomedDrag = { x: Math.round(zoomedHandle2Box.x + zoomedHandle2Box.width / 2), y: Math.round(zoomedHandle2Box.y + zoomedHandle2Box.height / 2), id: 1 };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [zoomedDrag] });
  assert.equal(await magnifier.isVisible(), true);
  const zoomedMagBox = await magnifier.boundingBox();
  assert.ok(zoomedMagBox);
  assert.ok(Math.abs(zoomedMagBox.width - magBox.width) <= 2);

  await dialog.locator('[data-tab="result"]').click();
  assert.equal(await magnifier.isVisible(), false);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  assert.deepEqual(errors, []);
});
