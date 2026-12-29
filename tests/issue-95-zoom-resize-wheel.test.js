import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { normalizeWheelDelta } from '../src/zoom.js';

function isAllowedRequestUrl(url, origin) {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin || parsed.protocol === 'data:' || parsed.protocol === 'blob:';
  } catch {
    return false;
  }
}

async function startBuiltApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-95-'));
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

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    const url = request.url();
    if (!isAllowedRequestUrl(url, origin)) externalRequests.push(url);
  });

  await page.goto(origin);
  return { page, errors, externalRequests };
}

async function createSampleImage(page) {
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 600;
    canvas.height = 800;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(60, 80, 480, 640);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  return {
    name: 'sample.png',
    mimeType: 'image/png',
    buffer: Buffer.from(base64, 'base64'),
  };
}

function parseTransform(transform) {
  const translate = transform.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/);
  const scale = transform.match(/scale\(([-\d.]+)\)/);
  return {
    x: translate ? Number(translate[1]) : 0,
    y: translate ? Number(translate[2]) : 0,
    scale: scale ? Number(scale[1]) : 1,
  };
}

test('normalizeWheelDelta scales pixel, line, and page deltaMode values', () => {
  assert.equal(normalizeWheelDelta(-120, 0, 800), -120);
  assert.equal(normalizeWheelDelta(-3, 1, 800), -48);
  assert.equal(normalizeWheelDelta(-0.5, 2, 800), -400);
  assert.equal(normalizeWheelDelta(-1, 2, 0), -400);
  assert.equal(normalizeWheelDelta(Number.NaN, 1, 800), 0);
});

test('editor re-clamps zoom pan offsets on window resize and normalizes Ctrl+wheel deltaMode', async (t) => {
  const { page, errors, externalRequests } = await startBuiltApp(t);
  const fixture = await createSampleImage(page);

  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const importDialog = page.getByRole('dialog');
  await importDialog.locator('input[type=file]').setInputFiles([fixture]);
  await importDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await importDialog.waitFor({ state: 'hidden' });
  await page.locator('[data-page-viewport]').waitFor();

  await page.locator('[data-page-viewport]').evaluate((el) => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -10, deltaMode: 1, ctrlKey: true, bubbles: true, cancelable: true }));
  });
  const docScaleAfterLineWheel = await page.locator('[data-page-viewport] img').evaluate((el) => {
    const match = el.style.transform.match(/scale\(([-\d.]+)\)/);
    return match ? Number(match[1]) : 1;
  });
  assert.ok(docScaleAfterLineWheel > 1.2, `expected line-mode wheel zoom > 1.2, got ${docScaleAfterLineWheel}`);

  await page.getByRole('button', { name: '보정' }).click();
  await page.locator('.editor-dialog[open]').waitFor();

  await page.locator('.editor-dialog [data-zoom-in]').click();
  await page.locator('.editor-dialog [data-zoom-in]').click();
  await page.locator('.editor-dialog [data-zoom-in]').click();
  for (let i = 0; i < 12; i += 1) {
    await page.locator('.editor-dialog [data-pan="0,1"]').click();
  }

  const beforeResize = await page.locator('.crop-stage .source-sheet').evaluate((el) => el.style.transform);
  const parsedBefore = parseTransform(beforeResize);
  assert.ok(parsedBefore.scale >= 2.5);
  assert.ok(parsedBefore.y > 0);

  await page.setViewportSize({ width: 640, height: 420 });
  await page.waitForTimeout(100);

  const afterResize = await page.evaluate(() => {
    const stage = document.querySelector('.crop-stage');
    const sheet = stage.querySelector('.source-sheet');
    const style = getComputedStyle(stage);
    const viewportHeight = stage.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    return {
      transform: sheet.style.transform,
      contentHeight: sheet.offsetHeight,
      viewportHeight,
    };
  });
  const parsedAfter = parseTransform(afterResize.transform);
  const expectedMaxY = Math.max(0, (afterResize.contentHeight * parsedAfter.scale - afterResize.viewportHeight) / 2);
  assert.ok(parsedBefore.y > expectedMaxY + 0.5, `expected pre-resize pan y (${parsedBefore.y}) > new maxY (${expectedMaxY})`);
  assert.ok(parsedAfter.y < parsedBefore.y, `expected pan y (${parsedAfter.y}) < pre-resize pan y (${parsedBefore.y})`);
  assert.ok(parsedAfter.y <= expectedMaxY + 0.5, `expected pan y (${parsedAfter.y}) <= maxY (${expectedMaxY})`);

  await page.locator('.crop-stage').evaluate((el) => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -0.5, deltaMode: 2, ctrlKey: true, bubbles: true, cancelable: true }));
  });
  const editorScaleAfterPageWheel = await page.locator('.crop-stage .source-sheet').evaluate((el) => {
    const match = el.style.transform.match(/scale\(([-\d.]+)\)/);
    return match ? Number(match[1]) : 1;
  });
  assert.ok(editorScaleAfterPageWheel > parsedAfter.scale, `expected page-mode wheel zoom > ${parsedAfter.scale}, got ${editorScaleAfterPageWheel}`);

  assert.deepEqual(errors, []);
  assert.deepEqual(externalRequests, []);
});
