import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { createViewportZoomController, minZoom } from '../src/zoom.js';

function createEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, listener, options) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ listener, capture: options === true || Boolean(options?.capture) });
    },
    removeEventListener(type, listener, options) {
      const capture = options === true || Boolean(options?.capture);
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(type, list.filter((entry) => entry.listener !== listener || entry.capture !== capture));
    },
    dispatch(type, event) {
      for (const entry of [...(listeners.get(type) ?? [])]) {
        entry.listener(event);
      }
    },
    listenerCount(type) {
      return (listeners.get(type) ?? []).length;
    },
  };
}

function createFakeViewport(ownerWindow) {
  const target = createEventTarget();
  const classes = new Set();
  return {
    ...target,
    ownerDocument: { defaultView: ownerWindow },
    clientWidth: 200,
    clientHeight: 200,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 200 }),
    setPointerCapture() {},
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      toggle: (name, force) => {
        if (force) classes.add(name);
        else classes.delete(name);
        return Boolean(force);
      },
      contains: (name) => classes.has(name),
    },
  };
}

test('createViewportZoomController clears pinch pointers released or canceled on window outside viewport', (t) => {
  const ownerWindow = { ...createEventTarget(), innerHeight: 800 };
  const viewport = createFakeViewport(ownerWindow);
  const content = { offsetWidth: 200, offsetHeight: 200, style: { transform: '' } };
  const previousGetComputedStyle = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({
    paddingLeft: '0px',
    paddingRight: '0px',
    paddingTop: '0px',
    paddingBottom: '0px',
  });
  t.after(() => {
    if (previousGetComputedStyle === undefined) delete globalThis.getComputedStyle;
    else globalThis.getComputedStyle = previousGetComputedStyle;
  });

  let pinchStarts = 0;
  let pinchEnds = 0;
  const controller = createViewportZoomController({
    getViewport: () => viewport,
    getContent: () => content,
    onPinchStart: () => {
      pinchStarts += 1;
    },
    onPinchEnd: () => {
      pinchEnds += 1;
    },
  });

  const unbind = controller.bind(viewport);
  const stageTarget = { closest: () => null };

  viewport.dispatch('pointerdown', { pointerId: 1, button: 0, clientX: 80, clientY: 100, target: stageTarget });
  viewport.dispatch('pointerdown', { pointerId: 2, button: 0, clientX: 120, clientY: 100, target: stageTarget });
  assert.equal(pinchStarts, 1);
  assert.equal(controller.pointerCount(), 2);

  ownerWindow.dispatch('pointerup', { pointerId: 1 });
  assert.equal(controller.pointerCount(), 1);
  assert.equal(controller.pinchActive(), false);
  assert.equal(pinchEnds, 0);

  viewport.dispatch('pointerup', { pointerId: 2 });
  assert.equal(controller.pointerCount(), 0);
  assert.equal(pinchEnds, 1);

  viewport.dispatch('pointerdown', { pointerId: 4, button: 0, clientX: 100, clientY: 100, target: stageTarget });
  viewport.dispatch('pointermove', { pointerId: 4, clientX: 160, clientY: 140 });
  assert.equal(controller.pointerCount(), 1);
  assert.equal(controller.pinchActive(), false);
  assert.equal(controller.getState().scale, minZoom);

  viewport.dispatch('pointerdown', { pointerId: 5, button: 0, clientX: 140, clientY: 100, target: stageTarget });
  assert.equal(pinchStarts, 2);
  assert.equal(controller.pointerCount(), 2);

  ownerWindow.dispatch('pointercancel', { pointerId: 4 });
  ownerWindow.dispatch('pointercancel', { pointerId: 5 });
  assert.equal(controller.pointerCount(), 0);
  assert.equal(controller.pinchActive(), false);
  assert.equal(pinchEnds, 2);

  unbind();
  assert.equal(ownerWindow.listenerCount('pointerup'), 0);
  assert.equal(ownerWindow.listenerCount('pointercancel'), 0);
});

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-381-'));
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

  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin);
  return { page, errors };
}

test('editor crop stage does not trigger phantom pinch after a pointer is released on window outside the stage', async (t) => {
  const { page, errors } = await startApp(t);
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
  await importDialog.locator('input[type=file]').setInputFiles([{
    name: 'pinch-outside-release.png', mimeType: 'image/png', buffer: Buffer.from(base64, 'base64'),
  }]);
  await importDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await importDialog.waitFor({ state: 'hidden' });
  await page.locator('[data-page-viewport] img').waitFor();

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('[data-tab="crop"]').click();
  const stage = dialog.locator('.crop-stage');
  await stage.waitFor();

  await page.evaluate(() => {
    const target = document.querySelector('dialog[open] .crop-stage');
    const rect = target.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    target.dispatchEvent(new PointerEvent('pointerdown', {
      pointerId: 10, button: 0, clientX: cx - 30, clientY: cy, bubbles: true,
    }));
    target.dispatchEvent(new PointerEvent('pointerdown', {
      pointerId: 11, button: 0, clientX: cx + 30, clientY: cy, bubbles: true,
    }));
    window.dispatchEvent(new PointerEvent('pointerup', {
      pointerId: 10, button: 0, clientX: 5, clientY: 5, bubbles: true,
    }));
    target.dispatchEvent(new PointerEvent('pointerup', {
      pointerId: 11, button: 0, clientX: cx + 30, clientY: cy, bubbles: true,
    }));
    target.dispatchEvent(new PointerEvent('pointerdown', {
      pointerId: 12, button: 0, clientX: cx, clientY: cy, bubbles: true,
    }));
    target.dispatchEvent(new PointerEvent('pointermove', {
      pointerId: 12, button: 0, clientX: cx + 90, clientY: cy + 60, bubbles: true,
    }));
    target.dispatchEvent(new PointerEvent('pointerup', {
      pointerId: 12, button: 0, clientX: cx + 90, clientY: cy + 60, bubbles: true,
    }));
  });

  assert.equal(await dialog.locator('[data-zoom-level]').textContent(), '100%');
  assert.deepEqual(errors, []);
});
