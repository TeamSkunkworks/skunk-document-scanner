import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build, preview } from 'vite';

async function startBuiltModules(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-crop-resolution-test-'));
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

  const virtualId = 'virtual:crop-test-harness';
  const resolvedVirtualId = `\0${virtualId}`;
  const visionPath = fileURLToPath(new URL('../src/vision.js', import.meta.url));
  const outputPath = fileURLToPath(new URL('../src/output.js', import.meta.url));

  await build({
    logLevel: 'error',
    plugins: [{
      name: 'crop-test-harness',
      resolveId(id) {
        if (id === virtualId) return resolvedVirtualId;
      },
      load(id) {
        if (id === resolvedVirtualId) {
          return `
            import * as vision from ${JSON.stringify(visionPath)};
            import * as output from ${JSON.stringify(outputPath)};
            window.__cropTest = { ...vision, ...output };
          `;
        }
      },
    }],
    build: {
      outDir,
      emptyOutDir: true,
      rollupOptions: {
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

  server = await preview({
    logLevel: 'error',
    build: { outDir },
    preview: { host: '127.0.0.1', port: 0 },
  });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({
    executablePath: process.env.BROWSER_PATH || undefined,
    headless: true,
  });

  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const pageErrors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  context.on('request', (request) => {
    try {
      const parsed = new URL(request.url());
      if (parsed.origin !== origin && parsed.protocol !== 'data:' && parsed.protocol !== 'blob:') {
        externalRequests.push(request.url());
      }
    } catch {
      externalRequests.push(request.url());
    }
  });
  await page.goto(origin);
  await page.evaluate((path) => import(path), `./assets/${harnessFile}`);

  return { page, context, pageErrors, externalRequests };
}

test('preserves native pixel resolution, 2px stroke contrast, and small text OCR accuracy for small crop in high-res photo', { timeout: 45_000 }, async (t) => {
  const { page, pageErrors, externalRequests } = await startBuiltModules(t);

  const result = await page.evaluate(async () => {
    const { renderPages, canvasBlob, recognizePages } = window.__cropTest;

    const fullWidth = 8000;
    const fullHeight = 6000;
    const cropX = 2400;
    const cropY = 1800;
    const cropWidth = 1200;
    const cropHeight = 900;

    const source = document.createElement('canvas');
    source.width = fullWidth;
    source.height = fullHeight;
    const ctx = source.getContext('2d', { alpha: false });
    ctx.fillStyle = '#20302a';
    ctx.fillRect(0, 0, fullWidth, fullHeight);

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(cropX, cropY, cropWidth, cropHeight);

    ctx.fillStyle = '#000000';
    for (let dx = 100; dx < 420; dx += 4) {
      ctx.fillRect(cropX + dx, cropY + 90, 2, 160);
    }
    for (let dy = 90; dy < 250; dy += 4) {
      ctx.fillRect(cropX + 520, cropY + dy, 320, 2);
    }

    ctx.font = 'bold 34px Arial, sans-serif';
    ctx.textBaseline = 'top';
    ctx.fillText('FINE PRINT 4829', cropX + 120, cropY + 420);
    ctx.font = 'bold 28px Arial, sans-serif';
    ctx.fillText('HIGH RES CROP CHECK', cropX + 120, cropY + 510);

    const bitmap = await createImageBitmap(source);
    try {
      const corners = [
        { x: cropX / fullWidth, y: cropY / fullHeight },
        { x: (cropX + cropWidth) / fullWidth, y: cropY / fullHeight },
        { x: (cropX + cropWidth) / fullWidth, y: (cropY + cropHeight) / fullHeight },
        { x: cropX / fullWidth, y: (cropY + cropHeight) / fullHeight },
      ];

      const [rendered] = renderPages(bitmap, {
        mode: 'document',
        corners,
        split: null,
        straighten: false,
        filter: 'auto',
        turns: 0,
        erasures: [],
      });

      const outCtx = rendered.getContext('2d', { willReadFrequently: true });
      const verticalStripeRow = outCtx.getImageData(100, 170, 320, 1).data;
      let verticalDarkMin = 255;
      let verticalLightMax = 0;
      let verticalTransitions = 0;
      let prevBright = null;
      for (let x = 0; x < 320; x++) {
        const luma = (77 * verticalStripeRow[x * 4] + 150 * verticalStripeRow[x * 4 + 1] + 29 * verticalStripeRow[x * 4 + 2]) >> 8;
        if (luma < verticalDarkMin) verticalDarkMin = luma;
        if (luma > verticalLightMax) verticalLightMax = luma;
        const bright = luma >= 128;
        if (prevBright !== null && bright !== prevBright) verticalTransitions++;
        prevBright = bright;
      }

      const horizontalStripeCol = outCtx.getImageData(680, 90, 1, 160).data;
      let horizontalDarkMin = 255;
      let horizontalLightMax = 0;
      let horizontalTransitions = 0;
      prevBright = null;
      for (let y = 0; y < 160; y++) {
        const luma = (77 * horizontalStripeCol[y * 4] + 150 * horizontalStripeCol[y * 4 + 1] + 29 * horizontalStripeCol[y * 4 + 2]) >> 8;
        if (luma < horizontalDarkMin) horizontalDarkMin = luma;
        if (luma > horizontalLightMax) horizontalLightMax = luma;
        const bright = luma >= 128;
        if (prevBright !== null && bright !== prevBright) horizontalTransitions++;
        prevBright = bright;
      }

      const tiltedCorners = [
        { x: (cropX + 8) / fullWidth, y: (cropY + 4) / fullHeight },
        { x: (cropX + cropWidth - 4) / fullWidth, y: (cropY + 12) / fullHeight },
        { x: (cropX + cropWidth - 10) / fullWidth, y: (cropY + cropHeight - 6) / fullHeight },
        { x: (cropX + 4) / fullWidth, y: (cropY + cropHeight - 10) / fullHeight },
      ];
      const [tilted] = renderPages(bitmap, {
        mode: 'document',
        corners: tiltedCorners,
        split: null,
        straighten: false,
        filter: 'color',
        turns: 0,
        erasures: [],
      });

      const jpeg = await canvasBlob(rendered);
      const ocrResults = await recognizePages([jpeg], 'eng');

      return {
        width: rendered.width,
        height: rendered.height,
        tiltedWidth: tilted.width,
        tiltedHeight: tilted.height,
        verticalContrast: verticalLightMax - verticalDarkMin,
        verticalTransitions,
        horizontalContrast: horizontalLightMax - horizontalDarkMin,
        horizontalTransitions,
        ocrText: ocrResults[0].text,
      };
    } finally {
      bitmap.close();
    }
  });

  assert.equal(result.width, 1200);
  assert.equal(result.height, 900);
  assert.ok(result.tiltedWidth > 1170 && result.tiltedWidth < 1200, `expected tilted width near 1187, got ${result.tiltedWidth}`);
  assert.ok(result.tiltedHeight > 870 && result.tiltedHeight < 900, `expected tilted height near 884, got ${result.tiltedHeight}`);
  assert.ok(result.verticalContrast >= 220, `expected high vertical 2px stroke contrast, got ${result.verticalContrast}`);
  assert.ok(result.verticalTransitions >= 150, `expected preserved 2px vertical stripe transitions, got ${result.verticalTransitions}`);
  assert.ok(result.horizontalContrast >= 220, `expected high horizontal 2px stroke contrast, got ${result.horizontalContrast}`);
  assert.ok(result.horizontalTransitions >= 75, `expected preserved 2px horizontal stripe transitions, got ${result.horizontalTransitions}`);
  assert.match(result.ocrText, /FINE PRINT 4829/);
  assert.match(result.ocrText, /HIGH RES CROP CHECK/);
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(pageErrors, []);
});

test('enforces MAX_PAGE_SIDE and MAX_PIXELS caps on full-frame high-res crops and preserves boundary clamping', { timeout: 30_000 }, async (t) => {
  const { page } = await startBuiltModules(t);

  const result = await page.evaluate(() => {
    const { renderPages, fullCorners } = window.__cropTest;
    const maxPixels = 8 * 1024 * 1024;
    const maxPageSide = 3072;

    const wide = document.createElement('canvas');
    wide.width = 8000;
    wide.height = 6000;
    const wideCtx = wide.getContext('2d', { alpha: false });
    wideCtx.fillStyle = '#ffffff';
    wideCtx.fillRect(0, 0, wide.width, wide.height);

    const [widePage] = renderPages(wide, {
      mode: 'document',
      corners: fullCorners(),
      split: null,
      straighten: false,
      filter: 'color',
      turns: 0,
      erasures: [],
    }, 4096);

    const square = document.createElement('canvas');
    square.width = 5000;
    square.height = 5000;
    const squareCtx = square.getContext('2d', { alpha: false });
    squareCtx.fillStyle = '#ffffff';
    squareCtx.fillRect(0, 0, square.width, square.height);

    const [squarePage] = renderPages(square, {
      mode: 'document',
      corners: fullCorners(),
      split: null,
      straighten: false,
      filter: 'color',
      turns: 0,
      erasures: [],
    }, 4096);

    const [bookLeft, bookRight] = renderPages(wide, {
      mode: 'book',
      corners: fullCorners(),
      split: 0.5,
      straighten: false,
      filter: 'color',
      turns: 0,
      erasures: [],
    }, 4096);

    const [rotatedBookLeft] = renderPages(square, {
      mode: 'book',
      corners: fullCorners(),
      split: 0.9,
      spreadTurns: 1,
      straighten: false,
      filter: 'color',
      turns: 0,
      erasures: [],
    }, 4096, 0);

    const edgeSource = document.createElement('canvas');
    edgeSource.width = 4800;
    edgeSource.height = 3600;
    const edgeCtx = edgeSource.getContext('2d', { alpha: false });
    edgeCtx.fillStyle = '#000000';
    edgeCtx.fillRect(0, 0, edgeSource.width, edgeSource.height);
    edgeCtx.fillStyle = '#20a050';
    edgeCtx.fillRect(0, 0, 900, 700);
    edgeCtx.fillStyle = '#c03040';
    edgeCtx.fillRect(3900, 2900, 900, 700);

    const [topLeftCrop] = renderPages(edgeSource, {
      mode: 'document',
      corners: [
        { x: 0, y: 0 },
        { x: 900 / 4800, y: 0 },
        { x: 900 / 4800, y: 700 / 3600 },
        { x: 0, y: 700 / 3600 },
      ],
      split: null,
      straighten: false,
      filter: 'color',
      turns: 0,
      erasures: [],
    });
    const topLeftPixel = topLeftCrop.getContext('2d').getImageData(450, 350, 1, 1).data;

    const [bottomRightCrop] = renderPages(edgeSource, {
      mode: 'document',
      corners: [
        { x: 3900 / 4800, y: 2900 / 3600 },
        { x: 1, y: 2900 / 3600 },
        { x: 1, y: 1 },
        { x: 3900 / 4800, y: 1 },
      ],
      split: null,
      straighten: false,
      filter: 'color',
      turns: 0,
      erasures: [],
    });
    const bottomRightPixel = bottomRightCrop.getContext('2d').getImageData(450, 350, 1, 1).data;

    return {
      maxPixels,
      maxPageSide,
      wide: { width: widePage.width, height: widePage.height },
      square: { width: squarePage.width, height: squarePage.height },
      bookLeft: { width: bookLeft.width, height: bookLeft.height },
      bookRight: { width: bookRight.width, height: bookRight.height },
      rotatedBookLeft: { width: rotatedBookLeft.width, height: rotatedBookLeft.height },
      topLeftCrop: { width: topLeftCrop.width, height: topLeftCrop.height, pixel: Array.from(topLeftPixel) },
      bottomRightCrop: { width: bottomRightCrop.width, height: bottomRightCrop.height, pixel: Array.from(bottomRightPixel) },
    };
  });

  assert.equal(result.wide.width, 3072);
  assert.equal(result.wide.height, 2304);
  assert.ok(result.wide.width * result.wide.height <= result.maxPixels);

  assert.equal(result.square.width, 2896);
  assert.equal(result.square.height, 2896);
  assert.ok(Math.max(result.square.width, result.square.height) <= result.maxPageSide);
  assert.ok(result.square.width * result.square.height <= result.maxPixels);

  for (const { width, height } of [result.bookLeft, result.bookRight, result.rotatedBookLeft]) {
    assert.ok(Math.max(width, height) <= result.maxPageSide);
    assert.ok(width * height <= result.maxPixels);
  }
  assert.equal(result.rotatedBookLeft.height, result.square.height);

  assert.equal(result.topLeftCrop.width, 900);
  assert.equal(result.topLeftCrop.height, 700);
  assert.ok(result.topLeftCrop.pixel[1] > result.topLeftCrop.pixel[0] + 80);

  assert.equal(result.bottomRightCrop.width, 900);
  assert.equal(result.bottomRightCrop.height, 700);
  assert.ok(result.bottomRightCrop.pixel[0] > result.bottomRightCrop.pixel[1] + 80);
});

test('keeps normal document and book spread crops consistent and detects gutter accurately on sub-region book crops', { timeout: 30_000 }, async (t) => {
  const { page } = await startBuiltModules(t);

  const result = await page.evaluate(() => {
    const { renderPages, detectGutter } = window.__cropTest;

    const normalDoc = document.createElement('canvas');
    normalDoc.width = 1280;
    normalDoc.height = 960;
    const docCtx = normalDoc.getContext('2d', { alpha: false });
    docCtx.fillStyle = '#263e36';
    docCtx.fillRect(0, 0, 1280, 960);
    docCtx.fillStyle = '#faf8f0';
    docCtx.beginPath();
    docCtx.moveTo(165, 82);
    docCtx.lineTo(1140, 106);
    docCtx.lineTo(1170, 871);
    docCtx.lineTo(125, 849);
    docCtx.fill();
    docCtx.fillStyle = '#15231c';
    docCtx.fillRect(280, 220, 420, 40);

    const docCorners = [
      { x: 165 / 1280, y: 82 / 960 },
      { x: 1140 / 1280, y: 106 / 960 },
      { x: 1170 / 1280, y: 871 / 960 },
      { x: 125 / 1280, y: 849 / 960 },
    ];
    const docPages = renderPages(normalDoc, {
      mode: 'document',
      corners: docCorners,
      split: null,
      straighten: true,
      filter: 'auto',
      turns: 0,
      erasures: [],
    });

    const bookScene = document.createElement('canvas');
    bookScene.width = 6400;
    bookScene.height = 4800;
    const bookCtx = bookScene.getContext('2d', { alpha: false });
    bookCtx.fillStyle = '#243e34';
    bookCtx.fillRect(0, 0, 6400, 4800);

    const bx = 1800;
    const by = 1400;
    const bw = 1600;
    const bh = 1000;
    const spineOffset = Math.round(bw * 0.43);

    bookCtx.fillStyle = '#f8f5eb';
    bookCtx.fillRect(bx, by, bw, bh);
    const spine = bookCtx.createLinearGradient(bx + spineOffset - 45, 0, bx + spineOffset + 45, 0);
    spine.addColorStop(0, '#f8f5eb');
    spine.addColorStop(0.5, '#4c463d');
    spine.addColorStop(1, '#f8f5eb');
    bookCtx.fillStyle = spine;
    bookCtx.fillRect(bx + spineOffset - 45, by, 90, bh);

    bookCtx.fillStyle = '#226a54';
    bookCtx.fillRect(bx + 80, by + 120, 460, 48);
    bookCtx.fillStyle = '#973443';
    bookCtx.fillRect(bx + spineOffset + 90, by + 120, 620, 48);

    bookCtx.fillStyle = '#181818';
    for (let dx = 120; dx < 420; dx += 4) {
      bookCtx.fillRect(bx + dx, by + 320, 2, 120);
    }
    for (let dx = spineOffset + 120; dx < spineOffset + 420; dx += 4) {
      bookCtx.fillRect(bx + dx, by + 320, 2, 120);
    }

    const bookCorners = [
      { x: bx / 6400, y: by / 4800 },
      { x: (bx + bw) / 6400, y: by / 4800 },
      { x: (bx + bw) / 6400, y: (by + bh) / 4800 },
      { x: bx / 6400, y: (by + bh) / 4800 },
    ];
    const detectedSplit = detectGutter(bookScene, bookCorners);
    const bookPages = renderPages(bookScene, {
      mode: 'book',
      corners: bookCorners,
      split: null,
      straighten: true,
      filter: 'color',
      turns: 0,
      erasures: [],
    });

    const leftMarker = bookPages[0].getContext('2d').getImageData(200, 144, 1, 1).data;
    const rightMarker = bookPages[1].getContext('2d').getImageData(200, 144, 1, 1).data;

    const rightStripes = bookPages[1].getContext('2d', { willReadFrequently: true }).getImageData(120, 380, 300, 1).data;
    let rightMin = 255;
    let rightMax = 0;
    for (let x = 0; x < 300; x++) {
      const luma = (77 * rightStripes[x * 4] + 150 * rightStripes[x * 4 + 1] + 29 * rightStripes[x * 4 + 2]) >> 8;
      if (luma < rightMin) rightMin = luma;
      if (luma > rightMax) rightMax = luma;
    }

    return {
      docCount: docPages.length,
      docWidth: docPages[0].width,
      docHeight: docPages[0].height,
      detectedSplit,
      bookCount: bookPages.length,
      leftSize: { width: bookPages[0].width, height: bookPages[0].height },
      rightSize: { width: bookPages[1].width, height: bookPages[1].height },
      leftMarker: Array.from(leftMarker),
      rightMarker: Array.from(rightMarker),
      rightStripeContrast: rightMax - rightMin,
    };
  });

  assert.equal(result.docCount, 1);
  assert.ok(result.docWidth > 950 && result.docWidth < 1060, `unexpected doc width: ${result.docWidth}`);
  assert.ok(result.docHeight > 740 && result.docHeight < 800, `unexpected doc height: ${result.docHeight}`);

  assert.equal(result.bookCount, 2);
  assert.ok(Math.abs(result.detectedSplit - 0.43) < 0.04, `expected gutter near 0.43, got ${result.detectedSplit}`);
  assert.equal(result.leftSize.width + result.rightSize.width, 1600);
  assert.equal(result.leftSize.height, 1000);
  assert.equal(result.rightSize.height, 1000);
  assert.ok(result.leftMarker[1] > result.leftMarker[0] + 40, 'left page should contain green header bar');
  assert.ok(result.rightMarker[0] > result.rightMarker[1] + 50, 'right page should contain red header bar');
  assert.ok(result.rightStripeContrast >= 180, `expected sharp book right-page strokes, got ${result.rightStripeContrast}`);
});
