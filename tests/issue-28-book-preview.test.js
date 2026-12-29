import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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

async function startBuiltApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-book-preview-'));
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

  const virtualId = 'virtual:book-preview-test-harness';
  const resolvedVirtualId = `\0${virtualId}`;
  const visionPath = fileURLToPath(new URL('../src/vision.js', import.meta.url));
  const plugins = [{
    name: 'book-preview-test-harness',
    resolveId(id) {
      if (id === virtualId) return resolvedVirtualId;
    },
    load(id) {
      if (id === resolvedVirtualId) {
        return `
          import * as vision from ${JSON.stringify(visionPath)};
          window.__bookPreviewTest = vision;
        `;
      }
    },
  }];

  await build({
    logLevel: 'error',
    plugins,
    build: {
      outDir,
      emptyOutDir: true,
      rolldownOptions: {
        input: {
          index: fileURLToPath(new URL('../index.html', import.meta.url)),
          harness: virtualId,
        },
      },
    },
  });

  const assetFiles = await readdir(join(outDir, 'assets'));
  const harnessFile = assetFiles.find((name) => /^harness-.*\.js$/.test(name));
  assert.ok(harnessFile, 'expected built harness chunk');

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
  await page.evaluate((path) => import(path), `./assets/${harnessFile}`);
  return { page, errors, externalRequests };
}

async function createBookFixture(page) {
  const encoded = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1000;
    canvas.height = 600;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 1000, 600);
    ctx.fillStyle = '#888888';
    ctx.fillRect(496, 0, 8, 600);
    ctx.fillStyle = '#222222';
    for (let y = 70; y <= 520; y += 50) {
      for (let i = 0; i < 16; i++) {
        const x = 60 + i * 24;
        const bend = Math.round(14 * Math.sin((i / 15) * Math.PI));
        ctx.fillRect(x, y + bend, 14, 5);
      }
    }
    ctx.fillStyle = '#d02020';
    ctx.fillRect(210, 220, 36, 36);
    ctx.fillStyle = '#2040d0';
    ctx.fillRect(720, 220, 36, 36);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  return { name: 'book-preview.png', mimeType: 'image/png', buffer: Buffer.from(encoded, 'base64') };
}

async function waitForPreviewRender(page, action) {
  const previous = await page.evaluateHandle(() => document.querySelector('.result-stage canvas'));
  try {
    await action();
    await page.waitForFunction(
      (oldCanvas) => {
        const current = document.querySelector('.result-stage canvas');
        return Boolean(current && current !== oldCanvas);
      },
      previous,
    );
  } finally {
    await previous.dispose();
  }
  return page.locator('.result-stage canvas');
}

function countImageColors(page, selector) {
  return page.locator(selector).evaluate((el) => {
    const canvas = document.createElement('canvas');
    canvas.width = el.naturalWidth || el.width;
    canvas.height = el.naturalHeight || el.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(el, 0, 0);
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let red = 0;
    let blue = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 170 && data[i + 1] < 80 && data[i + 2] < 80) red++;
      if (data[i + 2] > 170 && data[i] < 80 && data[i + 1] < 80) blue++;
    }
    return { red, blue };
  });
}

test('single-side book rendering matches full rendering and cached rendering paints one page', { timeout: 60_000 }, async (t) => {
  const { page, errors, externalRequests } = await startBuiltApp(t);

  const result = await page.evaluate(async () => {
    const { createRenderCache, erasureToSource, fullCorners, renderPages } = window.__bookPreviewTest;

    function countColor(canvas, predicate) {
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (predicate(data[i], data[i + 1], data[i + 2])) count++;
      }
      return count;
    }
    const isRed = (r, g, b) => r > 170 && g < 80 && b < 80;
    const isBlue = (r, g, b) => b > 170 && r < 80 && g < 80;

    const canvas = document.createElement('canvas');
    canvas.width = 1000;
    canvas.height = 600;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 1000, 600);
    ctx.fillStyle = '#888888';
    ctx.fillRect(496, 0, 8, 600);
    ctx.fillStyle = '#222222';
    for (let y = 70; y <= 520; y += 50) {
      for (let i = 0; i < 16; i++) {
        const x = 60 + i * 24;
        const bend = Math.round(14 * Math.sin((i / 15) * Math.PI));
        ctx.fillRect(x, y + bend, 14, 5);
      }
    }
    ctx.fillStyle = '#d02020';
    ctx.fillRect(210, 220, 36, 36);
    ctx.fillStyle = '#2040d0';
    ctx.fillRect(720, 220, 36, 36);

    const bitmap = await createImageBitmap(canvas);
    const base = {
      mode: 'book',
      corners: fullCorners(),
      split: 0.5,
      straighten: true,
      filter: 'color',
      turns: 0,
      erasures: [],
    };
    const full = renderPages(bitmap, base, 650);
    const leftOnly = renderPages(bitmap, base, 650, 0);
    const rightOnly = renderPages(bitmap, base, 650, { onlySide: 1 });

    const cache = createRenderCache();
    const spotInput = { x: 228 / 500, y: 238 / 600, radius: 0.08 };
    const spotCached = erasureToSource(bitmap, base, 0, spotInput, { cache });
    const spotPlain = erasureToSource(bitmap, base, 0, spotInput);
    const withSpot = { ...base, erasures: [spotCached] };

    for (const split of [0.42, 0.58, 0.5]) {
      renderPages(bitmap, { ...withSpot, split }, 650, { onlySide: 0, cache });
    }
    const cachedLeft = renderPages(bitmap, withSpot, 650, { onlySide: 0, cache })[0];
    const expectedLeft = renderPages(bitmap, withSpot, 650)[0];

    const narrowed = {
      ...base,
      corners: [
        { x: 0.08, y: 0.08 },
        { x: 0.92, y: 0.08 },
        { x: 0.92, y: 0.92 },
        { x: 0.08, y: 0.92 },
      ],
    };
    const widened = {
      ...base,
      corners: [
        { x: 0.02, y: 0.04 },
        { x: 0.98, y: 0.04 },
        { x: 0.98, y: 0.96 },
        { x: 0.02, y: 0.96 },
      ],
    };
    const cornerCache = createRenderCache();
    renderPages(bitmap, narrowed, 650, { onlySide: 0, cache: cornerCache });
    const invalidatedLeft = renderPages(bitmap, widened, 650, { onlySide: 0, cache: cornerCache })[0];
    const expectedWidenedLeft = renderPages(bitmap, widened, 650)[0];

    const originalCreate = document.createElement.bind(document);
    let creations = 0;
    document.createElement = (tag, options) => {
      if (String(tag).toLowerCase() === 'canvas') creations++;
      return originalCreate(tag, options);
    };
    renderPages(bitmap, withSpot, 650, { onlySide: 0, cache });
    const cachedCreations = creations;
    creations = 0;
    renderPages(bitmap, withSpot, 650);
    const fullCreations = creations;
    document.createElement = originalCreate;

    bitmap.close();
    return {
      fullLeft: full[0].toDataURL(),
      leftOnlyLeft: leftOnly[0].toDataURL(),
      rightOnlyRight: rightOnly[1].toDataURL(),
      fullRight: full[1].toDataURL(),
      leftOnlyRight: leftOnly[1],
      rightOnlyLeft: rightOnly[0],
      leftOnlyLength: leftOnly.length,
      cachedLeftImage: cachedLeft.toDataURL(),
      expectedLeftImage: expectedLeft.toDataURL(),
      invalidatedLeftImage: invalidatedLeft.toDataURL(),
      expectedWidenedLeftImage: expectedWidenedLeft.toDataURL(),
      spotCached,
      spotPlain,
      cachedLeftRed: countColor(cachedLeft, isRed),
      cachedLeftBlue: countColor(cachedLeft, isBlue),
      cachedCreations,
      fullCreations,
    };
  });

  assert.equal(result.leftOnlyLeft, result.fullLeft);
  assert.equal(result.rightOnlyRight, result.fullRight);
  assert.equal(result.leftOnlyRight, undefined);
  assert.equal(result.rightOnlyLeft, undefined);
  assert.equal(result.leftOnlyLength, 2);
  assert.deepEqual(result.spotCached, result.spotPlain);
  assert.equal(result.cachedLeftImage, result.expectedLeftImage);
  assert.equal(result.invalidatedLeftImage, result.expectedWidenedLeftImage);
  assert.equal(result.cachedLeftRed, 0);
  assert.equal(result.cachedLeftBlue, 0);
  assert.equal(result.cachedCreations, 1);
  assert.equal(result.fullCreations, 3);
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});

test('editor slider and side switching reuse cached pages and saving keeps both pages correct', { timeout: 60_000 }, async (t) => {
  const { page, errors, externalRequests } = await startBuiltApp(t);
  const fixture = await createBookFixture(page);

  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  const importDialog = page.getByRole('dialog');
  await importDialog.getByText('책 · 두 장', { exact: true }).click();
  await importDialog.locator('input[type=file]').setInputFiles(fixture);
  await importDialog.getByRole('button', { name: '완료 · 2장' }).click();
  await importDialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: 'book-preview' }).waitFor();

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '전체 사진' }).click();
  await dialog.getByLabel('색상').selectOption('color');
  await dialog.locator('.result-stage canvas').waitFor();

  await page.evaluate(() => {
    const original = document.createElement.bind(document);
    window.__bookCanvasCreations = 0;
    document.createElement = (tag, options) => {
      if (String(tag).toLowerCase() === 'canvas') window.__bookCanvasCreations++;
      return original(tag, options);
    };
  });
  const resetCreations = () => page.evaluate(() => {
    window.__bookCanvasCreations = 0;
  });
  const readCreations = () => page.evaluate(() => window.__bookCanvasCreations);

  await waitForPreviewRender(page, async () => {
    await resetCreations();
    await dialog.getByLabel('책등 위치').evaluate((el) => {
      el.value = '60';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  });
  assert.equal(await readCreations(), 1);
  const leftAfterSlider = await countImageColors(page, '.result-stage canvas');
  assert.ok(leftAfterSlider.red > 200);
  assert.equal(leftAfterSlider.blue, 0);

  await waitForPreviewRender(page, async () => {
    await resetCreations();
    await dialog.getByLabel('미리 볼 페이지').selectOption('1');
  });
  assert.equal(await readCreations(), 1);
  const rightPreview = await countImageColors(page, '.result-stage canvas');
  assert.ok(rightPreview.blue > 200);
  assert.equal(rightPreview.red, 0);

  await waitForPreviewRender(page, async () => {
    await resetCreations();
    await dialog.getByLabel('미리 볼 페이지').selectOption('0');
  });
  assert.equal(await readCreations(), 1);
  const leftAgain = await countImageColors(page, '.result-stage canvas');
  assert.ok(leftAgain.red > 200);
  assert.equal(leftAgain.blue, 0);

  await waitForPreviewRender(page, async () => {
    await resetCreations();
    await dialog.getByLabel('책등 위치').evaluate((el) => {
      el.value = '35';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.value = '75';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  });
  assert.equal(await readCreations(), 1);
  const leftRapidLatest = await countImageColors(page, '.result-stage canvas');
  assert.ok(leftRapidLatest.red > 200);
  assert.ok(leftRapidLatest.blue > 100);

  await waitForPreviewRender(page, async () => {
    await resetCreations();
    await dialog.getByLabel('책등 위치').evaluate((el) => {
      el.value = '50';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  });

  await resetCreations();
  await dialog.getByRole('button', { name: '보정 저장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();
  await page.waitForFunction(() => {
    const img = document.querySelector('.page-view img');
    return Boolean(img?.complete && img.naturalWidth > 0);
  });
  const savedLeft = await countImageColors(page, '.page-view img');
  assert.ok(savedLeft.red > 200);
  assert.equal(savedLeft.blue, 0);

  await page.getByRole('button', { name: /^2페이지/ }).click();
  await page.waitForFunction(() => {
    const img = document.querySelector('.page-view img');
    return Boolean(img?.complete && img.naturalWidth > 0 && img.alt.includes('2페이지'));
  });
  const savedRight = await countImageColors(page, '.page-view img');
  assert.ok(savedRight.blue > 200);
  assert.equal(savedRight.red, 0);

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});
