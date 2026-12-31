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

async function startBuiltApp(t, { withHarness = false } = {}) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-eraser-geometry-'));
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

  const virtualId = 'virtual:eraser-test-harness';
  const resolvedVirtualId = `\0${virtualId}`;
  const visionPath = fileURLToPath(new URL('../src/vision.js', import.meta.url));
  const plugins = withHarness
    ? [{
      name: 'eraser-test-harness',
      resolveId(id) {
        if (id === virtualId) return resolvedVirtualId;
      },
      load(id) {
        if (id === resolvedVirtualId) {
          return `
            import * as vision from ${JSON.stringify(visionPath)};
            window.__eraserTest = vision;
          `;
        }
      },
    }]
    : [];

  await build({
    logLevel: 'error',
    plugins,
    build: {
      outDir,
      emptyOutDir: true,
      rolldownOptions: withHarness
        ? {
          input: {
            index: fileURLToPath(new URL('../index.html', import.meta.url)),
            harness: virtualId,
          },
        }
        : undefined,
    },
  });

  let harnessFile = null;
  if (withHarness) {
    const assetFiles = await readdir(join(outDir, 'assets'));
    harnessFile = assetFiles.find((name) => /^harness-.*\.js$/.test(name));
    assert.ok(harnessFile, 'expected built harness chunk');
  }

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
  if (harnessFile) await page.evaluate((path) => import(path), `./assets/${harnessFile}`);
  return { page, context, origin, errors, externalRequests };
}

async function createMarkerFixtures(page) {
  const [single, book] = await page.evaluate(() => {
    const singleCanvas = document.createElement('canvas');
    singleCanvas.width = 800;
    singleCanvas.height = 600;
    const sctx = singleCanvas.getContext('2d', { alpha: false });
    sctx.fillStyle = '#ffffff';
    sctx.fillRect(0, 0, 800, 600);
    sctx.fillStyle = '#d02020';
    sctx.fillRect(220, 160, 40, 40);
    sctx.fillStyle = '#2040d0';
    sctx.fillRect(540, 400, 40, 40);

    const bookCanvas = document.createElement('canvas');
    bookCanvas.width = 1000;
    bookCanvas.height = 600;
    const bctx = bookCanvas.getContext('2d', { alpha: false });
    bctx.fillStyle = '#ffffff';
    bctx.fillRect(0, 0, 1000, 600);
    bctx.fillStyle = '#888888';
    bctx.fillRect(496, 0, 8, 600);
    bctx.fillStyle = '#222222';
    for (let y = 70; y <= 520; y += 50) {
      for (let i = 0; i < 16; i++) {
        const x = 60 + i * 24;
        const bend = Math.round(14 * Math.sin((i / 15) * Math.PI));
        bctx.fillRect(x, y + bend, 14, 5);
      }
    }
    bctx.fillStyle = '#d02020';
    bctx.fillRect(210, 220, 36, 36);
    bctx.fillStyle = '#209030';
    bctx.fillRect(370, 420, 36, 36);
    bctx.fillStyle = '#2040d0';
    bctx.fillRect(720, 220, 36, 36);

    return [
      singleCanvas.toDataURL('image/png').split(',')[1],
      bookCanvas.toDataURL('image/png').split(',')[1],
    ];
  });
  return {
    single: { name: 'markers-single.png', mimeType: 'image/png', buffer: Buffer.from(single, 'base64') },
    book: { name: 'markers-book.png', mimeType: 'image/png', buffer: Buffer.from(book, 'base64') },
  };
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

async function waitForDecodedPageImage(page) {
  await page.waitForFunction(() => {
    const img = document.querySelector('.page-view img');
    return Boolean(img && img.complete && img.naturalWidth > 0);
  });
}

async function importDocument(page, fixture, { book = false } = {}) {
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  if (book) await dialog.getByText('책 · 두 장', { exact: true }).click();
  await dialog.locator('input[type=file]').setInputFiles(fixture);
  await dialog.getByRole('button', { name: book ? '완료 · 2장' : '완료 · 1장' }).click();
  await dialog.waitFor({ state: 'hidden' });
}

test('erasure stays on the same original region across crop, split, dewarp, and rotation in vision pipeline', { timeout: 45_000 }, async (t) => {
  const { page, errors, externalRequests } = await startBuiltApp(t, { withHarness: true });

  const result = await page.evaluate(async () => {
    const { erasureToSource, fullCorners, renderPages } = window.__eraserTest;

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
    const isGreen = (r, g, b) => g > 110 && r < 80 && b < 80;
    const isBlue = (r, g, b) => b > 170 && r < 80 && g < 80;

    const singleCanvas = document.createElement('canvas');
    singleCanvas.width = 800;
    singleCanvas.height = 600;
    const sctx = singleCanvas.getContext('2d', { alpha: false });
    sctx.fillStyle = '#ffffff';
    sctx.fillRect(0, 0, 800, 600);
    sctx.fillStyle = '#d02020';
    sctx.fillRect(220, 160, 40, 40);
    sctx.fillStyle = '#2040d0';
    sctx.fillRect(540, 400, 40, 40);

    const singleBitmap = await createImageBitmap(singleCanvas);
    const singleSettings = {
      mode: 'document',
      corners: fullCorners(),
      split: null,
      straighten: false,
      filter: 'color',
      turns: 0,
      erasures: [],
    };
    const singleSpot = erasureToSource(singleBitmap, singleSettings, 0, {
      x: 240 / 800,
      y: 180 / 600,
      radius: 0.08,
    });
    singleSettings.erasures.push(singleSpot);

    const [singleBase] = renderPages(singleBitmap, singleSettings, 800);
    const singleCropSettings = {
      ...singleSettings,
      corners: [
        { x: 0.1, y: 0.1 },
        { x: 0.9, y: 0.1 },
        { x: 0.9, y: 0.9 },
        { x: 0.1, y: 0.9 },
      ],
    };
    const [singleCropped] = renderPages(singleBitmap, singleCropSettings, 800);
    const [singleRotated] = renderPages(singleBitmap, { ...singleCropSettings, turns: 1 }, 800);
    const [singleRotated2] = renderPages(singleBitmap, { ...singleCropSettings, turns: 2 }, 800);
    singleBitmap.close();

    const bookCanvas = document.createElement('canvas');
    bookCanvas.width = 1000;
    bookCanvas.height = 600;
    const bctx = bookCanvas.getContext('2d', { alpha: false });
    bctx.fillStyle = '#ffffff';
    bctx.fillRect(0, 0, 1000, 600);
    bctx.fillStyle = '#222222';
    for (let y = 70; y <= 520; y += 50) {
      for (let i = 0; i < 16; i++) {
        const x = 60 + i * 24;
        const bend = Math.round(14 * Math.sin((i / 15) * Math.PI));
        bctx.fillRect(x, y + bend, 14, 5);
      }
    }
    bctx.fillStyle = '#d02020';
    bctx.fillRect(210, 220, 36, 36);
    bctx.fillStyle = '#209030';
    bctx.fillRect(370, 420, 36, 36);
    bctx.fillStyle = '#2040d0';
    bctx.fillRect(720, 220, 36, 36);

    const bookBitmap = await createImageBitmap(bookCanvas);
    const bookSettings = {
      mode: 'book',
      corners: fullCorners(),
      split: 0.5,
      straighten: true,
      filter: 'color',
      turns: 0,
      erasures: [],
    };
    const bookSpot = erasureToSource(bookBitmap, bookSettings, 0, {
      x: 228 / 500,
      y: 238 / 600,
      radius: 0.08,
    });
    bookSettings.erasures.push(bookSpot);

    const [bookBaseLeft, bookBaseRight] = renderPages(bookBitmap, bookSettings, 1000);
    const [bookSplitLeft, bookSplitRight] = renderPages(bookBitmap, { ...bookSettings, split: 0.62 }, 1000);
    const [bookFlatLeft, bookFlatRight] = renderPages(bookBitmap, { ...bookSettings, straighten: false }, 1000);
    const [bookCroppedLeft, bookCroppedRight] = renderPages(bookBitmap, {
      ...bookSettings,
      split: 0.56,
      straighten: false,
      turns: 1,
      corners: [
        { x: 0.05, y: 0.08 },
        { x: 0.95, y: 0.08 },
        { x: 0.95, y: 0.92 },
        { x: 0.05, y: 0.92 },
      ],
    }, 1000);
    bookBitmap.close();

    return {
      singleBase: { red: countColor(singleBase, isRed), blue: countColor(singleBase, isBlue) },
      singleCropped: { red: countColor(singleCropped, isRed), blue: countColor(singleCropped, isBlue) },
      singleRotated: { red: countColor(singleRotated, isRed), blue: countColor(singleRotated, isBlue) },
      singleRotated2: { red: countColor(singleRotated2, isRed), blue: countColor(singleRotated2, isBlue) },
      bookBase: {
        leftRed: countColor(bookBaseLeft, isRed),
        leftGreen: countColor(bookBaseLeft, isGreen),
        rightBlue: countColor(bookBaseRight, isBlue),
      },
      bookSplit: {
        leftRed: countColor(bookSplitLeft, isRed),
        leftGreen: countColor(bookSplitLeft, isGreen),
        rightBlue: countColor(bookSplitRight, isBlue),
      },
      bookFlat: {
        leftRed: countColor(bookFlatLeft, isRed),
        leftGreen: countColor(bookFlatLeft, isGreen),
        rightBlue: countColor(bookFlatRight, isBlue),
      },
      bookCropped: {
        leftRed: countColor(bookCroppedLeft, isRed),
        leftGreen: countColor(bookCroppedLeft, isGreen),
        rightBlue: countColor(bookCroppedRight, isBlue),
      },
    };
  });

  for (const key of ['singleBase', 'singleCropped', 'singleRotated', 'singleRotated2']) {
    assert.equal(result[key].red, 0, `${key} keeps red marker erased`);
    assert.ok(result[key].blue > 500, `${key} keeps blue marker intact`);
  }
  for (const key of ['bookBase', 'bookSplit', 'bookFlat', 'bookCropped']) {
    assert.equal(result[key].leftRed, 0, `${key} keeps left red marker erased`);
    assert.ok(result[key].leftGreen > 400, `${key} keeps left green marker intact`);
    assert.ok(result[key].rightBlue > 400, `${key} keeps right blue marker intact`);
  }

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});

test('editor preserves erasure target across crop, rotation, book split, and dewarp in preview and saved output', { timeout: 45_000 }, async (t) => {
  const { page, errors, externalRequests } = await startBuiltApp(t);
  const fixtures = await createMarkerFixtures(page);

  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await importDocument(page, fixtures.single);
  await page.getByRole('heading', { name: 'markers-single' }).waitFor();

  const dialog = page.getByRole('dialog');
  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await dialog.getByLabel('색상').selectOption('color');
  await dialog.getByRole('button', { name: '전체 사진' }).click();
  const singleCanvas = await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '가림 지우기' }).click());
  const singleBox = await singleCanvas.boundingBox();
  assert.ok(singleBox);
  await waitForPreviewRender(page, () => page.mouse.click(
    singleBox.x + singleBox.width * (240 / 800),
    singleBox.y + singleBox.height * (180 / 600),
  ));

  const countCanvasColors = async (selector) => {
    await page.waitForFunction((sel) => {
      const el = document.querySelector(sel);
      return !el || el.tagName !== 'IMG' || (el.complete && el.naturalWidth > 0);
    }, selector);
    return page.locator(selector).evaluate((el) => {
    const canvas = document.createElement('canvas');
    canvas.width = el.naturalWidth || el.width;
    canvas.height = el.naturalHeight || el.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(el, 0, 0);
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let red = 0;
    let green = 0;
    let blue = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      if (r > 170 && g < 80 && b < 80) red++;
      if (g > 110 && r < 80 && b < 80) green++;
      if (b > 170 && r < 80 && g < 80) blue++;
    }
    return { red, green, blue };
    });
  };

  const beforeSingle = await countCanvasColors('.result-stage canvas');
  assert.equal(beforeSingle.red, 0);
  assert.ok(beforeSingle.blue > 300);

  await dialog.getByRole('button', { name: '테두리', exact: true }).click();
  const topLeft = dialog.getByRole('button', { name: '왼쪽 위 모서리' });
  await topLeft.focus();
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Shift+ArrowDown');
  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '미리보기', exact: true }).click());
  const afterCropSingle = await countCanvasColors('.result-stage canvas');
  assert.equal(afterCropSingle.red, 0);
  assert.ok(afterCropSingle.blue > 300);

  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '오른쪽으로 회전' }).click());
  const afterRotateSingle = await countCanvasColors('.result-stage canvas');
  assert.equal(afterRotateSingle.red, 0);
  assert.ok(afterRotateSingle.blue > 300);

  await dialog.getByRole('button', { name: '보정 저장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();
  await waitForDecodedPageImage(page);
  const savedSingle = await countCanvasColors('.page-view img');
  assert.equal(savedSingle.red, 0);
  assert.ok(savedSingle.blue > 500);

  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await importDocument(page, fixtures.book, { book: true });
  await page.getByRole('heading', { name: 'markers-book' }).waitFor();

  await page.getByRole('button', { name: /^2페이지/ }).click();
  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  await dialog.getByLabel('현재 페이지 텍스트').fill('오른쪽 교정 텍스트');
  await dialog.getByRole('button', { name: '텍스트 저장' }).click();
  await dialog.getByText('텍스트를 저장했어요.').waitFor();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: /^1페이지/ }).click();
  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await dialog.getByLabel('색상').selectOption('color');
  await dialog.getByRole('button', { name: '전체 사진' }).click();
  const bookCanvas = await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '가림 지우기' }).click());
  const bookBox = await bookCanvas.boundingBox();
  assert.ok(bookBox);
  await waitForPreviewRender(page, () => page.mouse.click(
    bookBox.x + bookBox.width * (228 / 500),
    bookBox.y + bookBox.height * (238 / 600),
  ));

  const beforeBook = await countCanvasColors('.result-stage canvas');
  assert.equal(beforeBook.red, 0);
  assert.ok(beforeBook.green > 200);

  await dialog.getByRole('button', { name: '보정 저장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: /^2페이지/ }).click();
  await page.getByText('텍스트 있음', { exact: true }).waitFor();

  await page.getByRole('button', { name: /^1페이지/ }).click();
  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await waitForPreviewRender(page, () => dialog.getByLabel('책등 위치').evaluate((el) => {
    el.value = '60';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }));
  const afterSplitBook = await countCanvasColors('.result-stage canvas');
  assert.equal(afterSplitBook.red, 0);
  assert.ok(afterSplitBook.green > 200);

  await waitForPreviewRender(page, () => dialog.getByLabel('책 곡면 펴기').uncheck());
  const afterFlatBook = await countCanvasColors('.result-stage canvas');
  assert.equal(afterFlatBook.red, 0);
  assert.ok(afterFlatBook.green > 200);

  await dialog.getByRole('button', { name: '보정 저장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await waitForDecodedPageImage(page);
  const savedBookLeft = await countCanvasColors('.page-view img');
  assert.equal(savedBookLeft.red, 0);
  assert.ok(savedBookLeft.green > 300);

  await page.getByRole('button', { name: /^2페이지/ }).click();
  await waitForDecodedPageImage(page);
  const savedBookRight = await countCanvasColors('.page-view img');
  assert.ok(savedBookRight.blue > 300);

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});

test('erasure follows its source position when the gutter crosses its centre to the opposite page', { timeout: 45_000 }, async (t) => {
  const { page, errors, externalRequests } = await startBuiltApp(t, { withHarness: true });

  const result = await page.evaluate(async () => {
    const { erasureToSource, fullCorners, renderPages } = window.__eraserTest;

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
    const isGreen = (r, g, b) => g > 110 && r < 80 && b < 80;
    const isBlue = (r, g, b) => b > 170 && r < 80 && g < 80;

    const bookCanvas = document.createElement('canvas');
    bookCanvas.width = 1000;
    bookCanvas.height = 600;
    const bctx = bookCanvas.getContext('2d', { alpha: false });
    bctx.fillStyle = '#ffffff';
    bctx.fillRect(0, 0, 1000, 600);
    bctx.fillStyle = '#d02020';
    bctx.fillRect(210, 220, 36, 36);
    bctx.fillStyle = '#209030';
    bctx.fillRect(370, 420, 36, 36);
    bctx.fillStyle = '#2040d0';
    bctx.fillRect(720, 220, 36, 36);

    const bookBitmap = await createImageBitmap(bookCanvas);
    const bookSettings = {
      mode: 'book',
      corners: fullCorners(),
      split: 0.5,
      straighten: false,
      filter: 'color',
      turns: 0,
      erasures: [],
    };
    const greenSpot = erasureToSource(bookBitmap, bookSettings, 0, {
      x: 388 / 500,
      y: 438 / 600,
      radius: 0.08,
    });
    const withSpot = { ...bookSettings, erasures: [greenSpot] };

    const [baseLeft, baseRight] = renderPages(bookBitmap, withSpot, 1000);
    const [crossedLeft, crossedRight] = renderPages(bookBitmap, { ...withSpot, split: 0.35 }, 1000);
    bookBitmap.close();

    return {
      spot: greenSpot,
      base: {
        leftRed: countColor(baseLeft, isRed),
        leftGreen: countColor(baseLeft, isGreen),
        rightGreen: countColor(baseRight, isGreen),
        rightBlue: countColor(baseRight, isBlue),
      },
      crossed: {
        leftRed: countColor(crossedLeft, isRed),
        leftGreen: countColor(crossedLeft, isGreen),
        leftBlue: countColor(crossedLeft, isBlue),
        rightRed: countColor(crossedRight, isRed),
        rightGreen: countColor(crossedRight, isGreen),
        rightBlue: countColor(crossedRight, isBlue),
      },
    };
  });

  assert.equal(result.spot.side, 0);
  assert.ok(Math.abs(result.spot.sx - 0.388) < 0.01, `green spot source x ${result.spot.sx}`);
  assert.ok(Math.abs(result.spot.sy - 0.73) < 0.01, `green spot source y ${result.spot.sy}`);
  assert.equal(result.base.leftGreen, 0);
  assert.ok(result.base.leftRed > 400);
  assert.ok(result.base.rightBlue > 400);
  assert.equal(result.crossed.leftGreen, 0);
  assert.ok(result.crossed.leftRed > 400);
  assert.equal(result.crossed.leftBlue, 0);
  assert.equal(result.crossed.rightRed, 0);
  assert.equal(result.crossed.rightGreen, 0);
  assert.ok(result.crossed.rightBlue > 400);

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});

test('editor keeps erasure on the opposite page after the gutter crosses its centre and allows undo there', { timeout: 45_000 }, async (t) => {
  const { page, errors, externalRequests } = await startBuiltApp(t);
  const fixtures = await createMarkerFixtures(page);

  const countCanvasColors = async (selector) => {
    await page.waitForFunction((sel) => {
      const el = document.querySelector(sel);
      return !el || el.tagName !== 'IMG' || (el.complete && el.naturalWidth > 0);
    }, selector);
    return page.locator(selector).evaluate((el) => {
    const canvas = document.createElement('canvas');
    canvas.width = el.naturalWidth || el.width;
    canvas.height = el.naturalHeight || el.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(el, 0, 0);
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let red = 0;
    let green = 0;
    let blue = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      if (r > 170 && g < 80 && b < 80) red++;
      if (g > 110 && r < 80 && b < 80) green++;
      if (b > 170 && r < 80 && g < 80) blue++;
    }
    return { red, green, blue };
    });
  };

  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await importDocument(page, fixtures.book, { book: true });
  await page.getByRole('heading', { name: 'markers-book' }).waitFor();
  await page.getByRole('button', { name: /^1페이지/ }).click();
  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('색상').selectOption('color');
  await dialog.getByRole('button', { name: '전체 사진' }).click();
  await dialog.getByLabel('지우개 크기').evaluate((el) => {
    el.value = '12';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const bookCanvas = await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '가림 지우기' }).click());
  const bookBox = await bookCanvas.boundingBox();
  assert.ok(bookBox);
  await waitForPreviewRender(page, () => page.mouse.click(
    bookBox.x + bookBox.width * (388 / 500),
    bookBox.y + bookBox.height * (438 / 600),
  ));

  const beforeCross = await countCanvasColors('.result-stage canvas');
  assert.equal(beforeCross.green, 0);
  assert.ok(beforeCross.red > 200);

  await waitForPreviewRender(page, () => dialog.getByLabel('책등 위치').evaluate((el) => {
    el.value = '35';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }));
  const crossedLeft = await countCanvasColors('.result-stage canvas');
  assert.ok(crossedLeft.red > 200);
  assert.equal(crossedLeft.green, 0);
  assert.equal(crossedLeft.blue, 0);

  await waitForPreviewRender(page, () => dialog.getByLabel('미리 볼 페이지').selectOption('1'));
  const crossedRight = await countCanvasColors('.result-stage canvas');
  assert.equal(crossedRight.green, 0);
  assert.ok(crossedRight.blue > 300);
  assert.equal(crossedRight.red, 0);

  await dialog.getByRole('button', { name: '보정 저장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: /^2페이지/ }).click();
  await page.waitForFunction(() => {
    const img = document.querySelector('.page-view img');
    return Boolean(img?.complete && img.alt.includes('2페이지'));
  });
  const savedRight = await countCanvasColors('.page-view img');
  assert.equal(savedRight.green, 0);
  assert.ok(savedRight.blue > 300);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '미리보기', exact: true }).click());
  const reopenedRight = await countCanvasColors('.result-stage canvas');
  assert.equal(reopenedRight.green, 0);
  assert.ok(reopenedRight.blue > 300);

  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '가림 지우기' }).click());
  const undoButton = dialog.getByRole('button', { name: '이 페이지에서 한 번 되돌리기' });
  assert.ok(await undoButton.isEnabled());
  await waitForPreviewRender(page, () => undoButton.click());
  const afterUndo = await countCanvasColors('.result-stage canvas');
  assert.ok(afterUndo.green > 200);
  assert.ok(afterUndo.blue > 300);

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});
