import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { build, preview } from 'vite';
import { clampedPan, createPinchController, maxZoom, minZoom, pinchTransform } from '../src/zoom.js';

test('pinchTransform scales by distance ratio, clamps to zoom bounds, and shifts by midpoint delta', () => {
  const start = { scale: 1, x: 0, y: 0, distance: 100, midX: 200, midY: 300 };
  const zoomedIn = pinchTransform(start, { x: 120, y: 310 }, { x: 320, y: 310 });
  assert.equal(zoomedIn.scale, 2);
  assert.equal(zoomedIn.x, 20);
  assert.equal(zoomedIn.y, 10);

  const clampedMax = pinchTransform({ scale: 3, x: 0, y: 0, distance: 50, midX: 100, midY: 100 }, { x: 0, y: 100 }, { x: 200, y: 100 });
  assert.equal(clampedMax.scale, maxZoom);

  const clampedMin = pinchTransform({ scale: 1.5, x: 10, y: -10, distance: 200, midX: 100, midY: 100 }, { x: 75, y: 100 }, { x: 125, y: 100 });
  assert.equal(clampedMin.scale, minZoom);

  const zeroDistance = pinchTransform({ scale: 2, x: 15, y: -20, distance: 0, midX: 100, midY: 100 }, { x: 100, y: 100 }, { x: 150, y: 100 });
  assert.deepEqual(zeroDistance, { scale: 2, x: 15, y: -20 });
});

test('createPinchController tracks two-finger pinch and clamps pan when applied', () => {
  const state = { scale: 1, x: 0, y: 0 };
  let applies = 0;
  const pinch = createPinchController({
    getState: () => state,
    apply: ({ scale, x, y }) => {
      applies += 1;
      state.scale = scale;
      const pan = clampedPan({ x, y }, {
        contentWidth: 400,
        contentHeight: 600,
        viewportWidth: 400,
        viewportHeight: 600,
        scale,
      });
      state.x = pan.x;
      state.y = pan.y;
    },
  });

  assert.equal(pinch.down({ pointerId: 1, clientX: 100, clientY: 200 }), false);
  assert.equal(pinch.active(), false);
  assert.equal(pinch.move({ pointerId: 1, clientX: 120, clientY: 200 }), false);
  assert.equal(applies, 0);

  assert.equal(pinch.down({ pointerId: 2, clientX: 200, clientY: 200 }), true);
  assert.equal(pinch.active(), true);

  assert.equal(pinch.move({ pointerId: 2, clientX: 300, clientY: 200 }), true);
  assert.equal(applies, 1);
  assert.equal(state.scale, 2.25);
  assert.equal(state.x, 50);
  assert.equal(state.y, 0);

  pinch.up({ pointerId: 2 });
  assert.equal(pinch.active(), false);
  assert.equal(pinch.move({ pointerId: 1, clientX: 150, clientY: 220 }), false);
  assert.equal(applies, 1);
});

test('pinchTransform anchors zoom around finger midpoint when center is provided', () => {
  const start = { scale: 1, x: 0, y: 0, cx: 195, cy: 300, distance: 100, midX: 267, midY: 250 };
  const zoomed = pinchTransform(start, { x: 117, y: 250 }, { x: 417, y: 250 });
  assert.equal(zoomed.scale, 3);
  assert.equal(zoomed.x, -144);
  assert.equal(zoomed.y, 100);
});

test('createPinchController ignores third pointer and reset clears active pinch state', () => {
  const state = { scale: 1, x: 0, y: 0 };
  let applies = 0;
  const pinch = createPinchController({
    getState: () => state,
    getCenter: () => ({ x: 200, y: 300 }),
    apply: ({ scale, x, y }) => {
      applies += 1;
      state.scale = scale;
      state.x = x;
      state.y = y;
    },
  });

  assert.equal(pinch.down({ pointerId: 1, clientX: 150, clientY: 300 }), false);
  assert.equal(pinch.down({ pointerId: 2, clientX: 250, clientY: 300 }), true);
  assert.equal(pinch.down({ pointerId: 3, clientX: 300, clientY: 350 }), false);
  assert.equal(pinch.move({ pointerId: 3, clientX: 350, clientY: 400 }), false);
  assert.equal(applies, 0);

  pinch.up({ pointerId: 3 });
  assert.equal(pinch.active(), true);
  assert.equal(pinch.move({ pointerId: 2, clientX: 350, clientY: 300 }), true);
  assert.equal(applies, 1);
  assert.equal(state.scale, 2);

  pinch.reset();
  assert.equal(pinch.active(), false);
  assert.equal(pinch.move({ pointerId: 2, clientX: 400, clientY: 300 }), false);
  assert.equal(applies, 1);
});

async function startTouchApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-97-'));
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
  browser = await chromium.launch({
    executablePath: process.env.BROWSER_PATH || undefined,
    headless: true,
  });

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin);
  const cdp = await context.newCDPSession(page);
  return { page, cdp, errors };
}

async function importSingleMarker(page) {
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 600;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 800, 600);
    ctx.fillStyle = '#2040d0';
    ctx.fillRect(220, 160, 120, 120);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  const importDialog = page.getByRole('dialog');
  await importDialog.locator('input[type=file]').setInputFiles([
    { name: 'pinch-test.png', mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') },
  ]);
  await importDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await importDialog.waitFor({ state: 'hidden' });
  await page.locator('[data-page-viewport] img').waitFor();
}

async function dispatchPinch(cdp, cx, cy, startHalf, endHalf) {
  const points = (half) => [
    { x: Math.round(cx - half), y: Math.round(cy), id: 1 },
    { x: Math.round(cx + half), y: Math.round(cy), id: 2 },
  ];
  const [s1, s2] = points(startHalf);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [s1] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [s1, s2] });
  for (const step of [0.35, 0.7, 1]) {
    const half = startHalf + (endHalf - startHalf) * step;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(half) });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

test('touch pinch zooms document view and allows one-finger pan afterwards', async (t) => {
  const { page, cdp, errors } = await startTouchApp(t);
  await importSingleMarker(page);

  const viewport = page.locator('[data-page-viewport]');
  const box = await viewport.boundingBox();
  assert.ok(box);
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;

  await dispatchPinch(cdp, cx, cy, 40, 120);
  const zoomText = await page.locator('[data-zoom-level]').textContent();
  const zoomPercent = Number.parseInt(zoomText || '100', 10);
  assert.ok(zoomPercent > 150, `expected zoom > 150%, got ${zoomText}`);

  const beforePan = await viewport.locator('img').evaluate((img) => img.style.transform);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: Math.round(cx), y: Math.round(cy), id: 1 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: Math.round(cx + 45), y: Math.round(cy + 20), id: 1 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const afterPan = await viewport.locator('img').evaluate((img) => img.style.transform);
  assert.notEqual(afterPan, beforePan);
  assert.deepEqual(errors, []);
});

test('touch pinch zooms editor crop stage without moving handles and fit resets to 100%', async (t) => {
  const { page, cdp, errors } = await startTouchApp(t);
  await importSingleMarker(page);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('[data-tab="crop"]').click();
  const stage = dialog.locator('.crop-stage');
  await stage.waitFor();

  const handleBefore = await dialog.locator('[data-corner="0"]').evaluate((el) => ({
    left: el.style.left,
    top: el.style.top,
  }));
  const box = await stage.boundingBox();
  assert.ok(box);
  await dispatchPinch(cdp, box.x + box.width / 2, box.y + box.height / 2, 35, 105);

  const zoomText = await dialog.locator('[data-zoom-level]').textContent();
  const zoomPercent = Number.parseInt(zoomText || '100', 10);
  assert.ok(zoomPercent > 150, `expected editor zoom > 150%, got ${zoomText}`);

  const handleAfter = await dialog.locator('[data-corner="0"]').evaluate((el) => ({
    left: el.style.left,
    top: el.style.top,
  }));
  assert.deepEqual(handleAfter, handleBefore);

  await dialog.getByRole('button', { name: '화면 맞춤' }).click();
  assert.equal(await dialog.locator('[data-zoom-level]').textContent(), '100%');
  assert.deepEqual(errors, []);
});

test('two-finger pinch starting on a corner handle zooms without moving the handle', async (t) => {
  const { page, cdp, errors } = await startTouchApp(t);
  await importSingleMarker(page);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('[data-tab="crop"]').click();
  const stage = dialog.locator('.crop-stage');
  await stage.waitFor();

  const handle = dialog.locator('[data-corner="0"]');
  const handleBefore = await handle.evaluate((el) => ({
    left: el.style.left,
    top: el.style.top,
  }));
  const handleBox = await handle.boundingBox();
  const stageBox = await stage.boundingBox();
  assert.ok(handleBox);
  assert.ok(stageBox);

  const p1Start = { x: Math.round(handleBox.x + handleBox.width / 2), y: Math.round(handleBox.y + handleBox.height / 2), id: 1 };
  const p1Moved = { x: p1Start.x + 8, y: p1Start.y + 8, id: 1 };
  const p2Start = { x: Math.round(stageBox.x + stageBox.width * 0.7), y: Math.round(stageBox.y + stageBox.height * 0.7), id: 2 };

  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p1Start] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [p1Moved] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p1Moved, p2Start] });
  for (const step of [0.35, 0.7, 1]) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        p1Moved,
        { x: Math.round(p2Start.x + 120 * step), y: Math.round(p2Start.y + 120 * step), id: 2 },
      ],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  const zoomText = await dialog.locator('[data-zoom-level]').textContent();
  const zoomPercent = Number.parseInt(zoomText || '100', 10);
  assert.ok(zoomPercent > 150, `expected editor zoom > 150%, got ${zoomText}`);

  const handleAfter = await handle.evaluate((el) => ({
    left: el.style.left,
    top: el.style.top,
  }));
  assert.deepEqual(handleAfter, handleBefore);
  assert.deepEqual(errors, []);
});

test('two-finger pinch still works after first finger moves at 100% zoom', async (t) => {
  const { page, cdp, errors } = await startTouchApp(t);
  await importSingleMarker(page);

  const viewport = page.locator('[data-page-viewport]');
  const box = await viewport.boundingBox();
  assert.ok(box);
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;

  const p1Start = { x: Math.round(cx - 20), y: Math.round(cy), id: 1 };
  const p1Moved = { x: Math.round(cx - 50), y: Math.round(cy - 25), id: 1 };
  const p2Start = { x: Math.round(cx + 20), y: Math.round(cy), id: 2 };

  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p1Start] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [p1Moved] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p1Moved, p2Start] });
  for (const step of [0.35, 0.7, 1]) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: Math.round(p1Moved.x - 60 * step), y: p1Moved.y, id: 1 },
        { x: Math.round(p2Start.x + 60 * step), y: p2Start.y, id: 2 },
      ],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  const docZoomText = await page.locator('[data-zoom-level]').textContent();
  const docZoomPercent = Number.parseInt(docZoomText || '100', 10);
  assert.ok(docZoomPercent > 150, `expected document zoom > 150%, got ${docZoomText}`);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('[data-tab="crop"]').click();
  const stage = dialog.locator('.crop-stage');
  await stage.waitFor();
  const stageBox = await stage.boundingBox();
  assert.ok(stageBox);
  const scx = stageBox.x + stageBox.width / 2;
  const scy = stageBox.y + stageBox.height / 2;

  const sp1Start = { x: Math.round(scx - 15), y: Math.round(scy), id: 3 };
  const sp1Moved = { x: Math.round(scx - 45), y: Math.round(scy - 20), id: 3 };
  const sp2Start = { x: Math.round(scx + 15), y: Math.round(scy), id: 4 };

  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [sp1Start] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [sp1Moved] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [sp1Moved, sp2Start] });
  for (const step of [0.35, 0.7, 1]) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: Math.round(sp1Moved.x - 55 * step), y: sp1Moved.y, id: 3 },
        { x: Math.round(sp2Start.x + 55 * step), y: sp2Start.y, id: 4 },
      ],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  const editorZoomText = await dialog.locator('[data-zoom-level]').textContent();
  const editorZoomPercent = Number.parseInt(editorZoomText || '100', 10);
  assert.ok(editorZoomPercent > 150, `expected editor zoom > 150%, got ${editorZoomText}`);
  assert.deepEqual(errors, []);
});
