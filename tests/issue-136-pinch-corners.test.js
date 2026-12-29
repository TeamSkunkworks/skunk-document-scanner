import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startTouchApp(t, viewport = { width: 390, height: 844 }) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-136-'));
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

async function importMarkers(page) {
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
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const importDialog = page.getByRole('dialog');
  const buffer = Buffer.from(base64, 'base64');
  await importDialog.locator('input[type=file]').setInputFiles([{
    name: 'pinch-corners-test.png', mimeType: 'image/png', buffer,
  }]);
  await importDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await importDialog.waitFor({ state: 'hidden' });
  await page.locator('[data-page-viewport] img').waitFor();
}

test('second finger on another corner during a corner drag zooms without changing corners and one-finger drag works after both fingers lift', async (t) => {
  const { page, cdp, errors } = await startTouchApp(t);
  await importMarkers(page);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('[data-tab="crop"]').click();
  const stage = dialog.locator('.crop-stage');
  await stage.waitFor();

  const handle0 = dialog.locator('[data-corner="0"]');
  const handle2 = dialog.locator('[data-corner="2"]');
  const cornerState = async () => ({
    handle0: await handle0.evaluate((el) => ({ left: el.style.left, top: el.style.top })),
    handle2: await handle2.evaluate((el) => ({ left: el.style.left, top: el.style.top })),
    polygon: await dialog.locator('polygon').evaluateAll((elements) => elements.map((el) => el.getAttribute('points'))),
  });
  const before = await cornerState();
  const handle0Box = await handle0.boundingBox();
  const handle2Box = await handle2.boundingBox();
  const stageBox = await stage.boundingBox();
  assert.ok(handle0Box);
  assert.ok(handle2Box);
  assert.ok(stageBox);

  const p1Start = { x: Math.round(handle0Box.x + handle0Box.width / 2), y: Math.round(handle0Box.y + handle0Box.height / 2), id: 1 };
  const p1Moved = { x: p1Start.x + 110, y: p1Start.y + 82, id: 1 };
  const p2Start = { x: Math.round(handle2Box.x + handle2Box.width / 2), y: Math.round(handle2Box.y + handle2Box.height / 2), id: 2 };

  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p1Start] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [p1Moved] });
  assert.notDeepEqual((await cornerState()).handle0, before.handle0);

  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p1Moved, p2Start] });
  const p1PinchEnd = { x: Math.round(stageBox.x + 16), y: Math.round(stageBox.y + 28), id: 1 };
  const p2PinchEnd = { x: Math.round(stageBox.x + stageBox.width - 6), y: Math.round(stageBox.y + stageBox.height - 6), id: 2 };
  for (const step of [0.35, 0.7, 1]) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: Math.round(p1Moved.x + (p1PinchEnd.x - p1Moved.x) * step), y: Math.round(p1Moved.y + (p1PinchEnd.y - p1Moved.y) * step), id: 1 },
        { x: Math.round(p2Start.x + (p2PinchEnd.x - p2Start.x) * step), y: Math.round(p2Start.y + (p2PinchEnd.y - p2Start.y) * step), id: 2 },
      ],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  const zoomText = await dialog.locator('[data-zoom-level]').textContent();
  const zoomPercent = Number.parseInt(zoomText || '100', 10);
  assert.ok(zoomPercent > 150, `expected editor zoom > 150%, got ${zoomText}`);
  assert.deepEqual(await cornerState(), before);

  let zoomedHandleBox = await handle0.boundingBox();
  assert.ok(zoomedHandleBox);
  for (let attempt = 0; attempt < 2 && (zoomedHandleBox.x < 0 || zoomedHandleBox.y < 0); attempt += 1) {
    const panStart = { x: Math.round(stageBox.x + stageBox.width / 2), y: Math.round(stageBox.y + stageBox.height / 2), id: 1 };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [panStart] });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: panStart.x + 180, y: panStart.y + 140, id: 1 }],
    });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    zoomedHandleBox = await handle0.boundingBox();
    assert.ok(zoomedHandleBox);
  }
  assert.ok(zoomedHandleBox.x >= 0 && zoomedHandleBox.y >= 0, `expected panned handle on screen, got ${JSON.stringify(zoomedHandleBox)}`);
  const dragStart = { x: Math.round(zoomedHandleBox.x + zoomedHandleBox.width / 2), y: Math.round(zoomedHandleBox.y + zoomedHandleBox.height / 2), id: 1 };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [dragStart] });
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [{ x: dragStart.x + 28, y: dragStart.y + 20, id: 1 }],
  });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  const afterSingleDrag = await handle0.evaluate((el) => ({ left: el.style.left, top: el.style.top }));
  assert.notDeepEqual(afterSingleDrag, before.handle0);
  assert.deepEqual(errors, []);
});
