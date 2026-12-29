import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startHarness(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-book-gutter-reuse-'));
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

  const virtualId = 'virtual:book-gutter-reuse-harness';
  const resolvedVirtualId = `\0${virtualId}`;
  const visionPath = fileURLToPath(new URL('../src/vision.js', import.meta.url));
  const editorPath = fileURLToPath(new URL('../src/editor.js', import.meta.url));
  await build({
    logLevel: 'error',
    plugins: [{
      name: 'book-gutter-reuse-harness',
      resolveId(id) {
        if (id === virtualId) return resolvedVirtualId;
      },
      load(id) {
        if (id === resolvedVirtualId) {
          return `import * as vision from ${JSON.stringify(visionPath)}; import { openEditor } from ${JSON.stringify(editorPath)}; window.__gutterTest = vision; window.__openEditor = openEditor;`;
        }
      },
    }],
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
  const harnessFile = (await readdir(join(outDir, 'assets'))).find((name) => /^harness-.*\.js$/.test(name));
  assert.ok(harnessFile, 'expected built harness chunk');
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  return { browser, origin, harnessFile };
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
}

test('renderPages with split null performs one readback and splits across all spreadTurns', { timeout: 60_000 }, async (t) => {
  const { browser, origin, harnessFile } = await startHarness(t);
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin);
  await page.evaluate((path) => import(path), `./assets/${harnessFile}`);

  const result = await page.evaluate(() => {
    const { createRenderCache, detectSpreadGutter, fullCorners, renderPages } = window.__gutterTest;
    const corners = fullCorners();
    const originalGetImageData = CanvasRenderingContext2D.prototype.getImageData;
    let readbacks = 0;

    function withReadbackCount(fn) {
      readbacks = 0;
      CanvasRenderingContext2D.prototype.getImageData = function (...args) {
        readbacks += 1;
        return originalGetImageData.apply(this, args);
      };
      try {
        const value = fn();
        return { value, readbacks };
      } finally {
        CanvasRenderingContext2D.prototype.getImageData = originalGetImageData;
      }
    }

    function makeSheet(width, height, paint) {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#f4f1e8';
      ctx.fillRect(0, 0, width, height);
      paint(ctx);
      return canvas;
    }

    function tally(canvas) {
      const { data, width, height } = originalGetImageData.call(
        canvas.getContext('2d', { willReadFrequently: true }),
        0,
        0,
        canvas.width,
        canvas.height,
      );
      let red = 0;
      let blue = 0;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        if (r > 180 && g < 90 && b < 90) red += 1;
        else if (b > 180 && r < 90 && g < 90) blue += 1;
      }
      return { red, blue, width, height };
    }

    const upright = makeSheet(960, 640, (ctx) => {
      ctx.fillStyle = '#3a342c';
      ctx.fillRect(420, 0, 36, 640);
      ctx.fillStyle = '#e02020';
      ctx.fillRect(140, 260, 80, 80);
      ctx.fillStyle = '#2020e0';
      ctx.fillRect(720, 260, 80, 80);
    });

    const horizontal = makeSheet(960, 640, (ctx) => {
      ctx.fillStyle = '#3a342c';
      ctx.fillRect(0, 280, 960, 36);
      ctx.fillStyle = '#e02020';
      ctx.fillRect(440, 70, 80, 80);
      ctx.fillStyle = '#2020e0';
      ctx.fillRect(440, 470, 80, 80);
    });

    const smallSpread = makeSheet(320, 220, (ctx) => {
      ctx.fillStyle = '#3a342c';
      ctx.fillRect(150, 0, 20, 220);
      ctx.fillStyle = '#e02020';
      ctx.fillRect(40, 80, 40, 40);
      ctx.fillStyle = '#2020e0';
      ctx.fillRect(240, 80, 40, 40);
    });

    function paintTextPage(ctx, x0, x1, y0, y1) {
      ctx.fillStyle = '#1f1c18';
      ctx.font = 'bold 16px sans-serif';
      const line = 'The quick brown fox jumps over the lazy dog 0123456789';
      for (let y = y0; y < y1; y += 26) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0, y - 16, x1 - x0, 22);
        ctx.clip();
        ctx.fillText(line + ' ' + line, x0, y);
        ctx.restore();
      }
    }

    const textUpright = makeSheet(1600, 1000, (ctx) => {
      paintTextPage(ctx, 90, 650, 110, 910);
      paintTextPage(ctx, 730, 1510, 110, 910);
    });

    const textHorizontal = makeSheet(1000, 1600, (ctx) => {
      ctx.save();
      ctx.translate(0, 1600);
      ctx.rotate(-Math.PI / 2);
      ctx.drawImage(textUpright, 0, 0);
      ctx.restore();
    });

    function runBook(source, spreadTurns, maxSide, option) {
      return withReadbackCount(() => renderPages(source, {
        mode: 'book',
        corners,
        split: null,
        straighten: false,
        filter: 'color',
        turns: 0,
        spreadTurns,
        erasures: [],
      }, maxSide, option));
    }

    const byTurns = {};
    for (const spreadTurns of [0, 1, 2, 3]) {
      const source = spreadTurns % 2 === 0 ? upright : horizontal;
      const expectedSplit = detectSpreadGutter(source, corners, spreadTurns);
      const cache = createRenderCache();
      const first = runBook(source, spreadTurns, 640, { cache });
      const second = runBook(source, spreadTurns, 640, { cache });
      byTurns[spreadTurns] = {
        readbacks: first.readbacks,
        cachedReadbacks: second.readbacks,
        expectedSplit,
        pages: first.value.map(tally),
      };
      first.value.forEach((canvas) => { canvas.width = 0; canvas.height = 0; });
      second.value.forEach((canvas) => { canvas.width = 0; canvas.height = 0; });
    }

    const tinyLimit = runBook(upright, 0, 160);
    const tinyPages = tinyLimit.value.map(tally);
    tinyLimit.value.forEach((canvas) => { canvas.width = 0; canvas.height = 0; });

    const smallExpectedSplit = detectSpreadGutter(smallSpread, corners, 0);
    const smallSource = runBook(smallSpread, 0, 640);
    const smallPages = smallSource.value.map(tally);
    smallSource.value.forEach((canvas) => { canvas.width = 0; canvas.height = 0; });

    const textValley = {};
    for (const [turns, source] of [[0, textUpright], [1, textHorizontal]]) {
      const expectedSplit = detectSpreadGutter(source, corners, turns);
      const rendered = runBook(source, turns, 1200);
      const pages = rendered.value.map((canvas) => ({ width: canvas.width, height: canvas.height }));
      rendered.value.forEach((canvas) => { canvas.width = 0; canvas.height = 0; });
      textValley[turns] = { readbacks: rendered.readbacks, expectedSplit, pages };
    }

    return {
      byTurns,
      tinyLimit: { readbacks: tinyLimit.readbacks, expectedSplit: byTurns[0].expectedSplit, pages: tinyPages },
      smallSource: { readbacks: smallSource.readbacks, expectedSplit: smallExpectedSplit, pages: smallPages },
      textValley,
    };
  });

  const splitTolerance = 0.015;
  for (const spreadTurns of [0, 1, 2, 3]) {
    const entry = result.byTurns[spreadTurns];
    assert.equal(entry.readbacks, 1, `spreadTurns ${spreadTurns} should read source once`);
    assert.equal(entry.cachedReadbacks, 0, `spreadTurns ${spreadTurns} with warm cache should avoid readback`);
    assert.equal(entry.pages.length, 2);
    const [left, right] = entry.pages;
    assert.ok(left.width > 0 && left.height > 0 && right.width > 0 && right.height > 0);
    const renderedSplit = left.width / (left.width + right.width);
    assert.ok(
      Math.abs(renderedSplit - entry.expectedSplit) <= splitTolerance,
      `spreadTurns ${spreadTurns} rendered split ${renderedSplit} should match detectSpreadGutter ${entry.expectedSplit}`,
    );
    const redOnLeft = spreadTurns === 0 || spreadTurns === 3;
    if (redOnLeft) {
      assert.ok(left.red > 200 && left.blue < 20, `red on left for spreadTurns ${spreadTurns}`);
      assert.ok(right.blue > 200 && right.red < 20, `blue on right for spreadTurns ${spreadTurns}`);
    } else {
      assert.ok(left.blue > 200 && left.red < 20, `blue on left for spreadTurns ${spreadTurns}`);
      assert.ok(right.red > 200 && right.blue < 20, `red on right for spreadTurns ${spreadTurns}`);
    }
  }

  assert.equal(result.tinyLimit.readbacks, 2, 'tiny maxSide below GUTTER_SIDE falls back to spreadGutter');
  const tinyRenderedSplit = result.tinyLimit.pages[0].width / (result.tinyLimit.pages[0].width + result.tinyLimit.pages[1].width);
  assert.ok(
    Math.abs(tinyRenderedSplit - result.tinyLimit.expectedSplit) <= splitTolerance,
    `tiny fallback split ${tinyRenderedSplit} should match detectSpreadGutter ${result.tinyLimit.expectedSplit}`,
  );
  assert.ok(result.tinyLimit.pages[0].red > 20 && result.tinyLimit.pages[0].blue === 0);
  assert.ok(result.tinyLimit.pages[1].blue > 20 && result.tinyLimit.pages[1].red === 0);

  assert.equal(result.smallSource.readbacks, 1, 'small source spread already at full resolution reuses spread image');
  const smallRenderedSplit = result.smallSource.pages[0].width / (result.smallSource.pages[0].width + result.smallSource.pages[1].width);
  assert.ok(
    Math.abs(smallRenderedSplit - result.smallSource.expectedSplit) <= splitTolerance,
    `small source split ${smallRenderedSplit} should match detectSpreadGutter ${result.smallSource.expectedSplit}`,
  );
  assert.ok(result.smallSource.pages[0].red > 100 && result.smallSource.pages[0].blue === 0);
  assert.ok(result.smallSource.pages[1].blue > 100 && result.smallSource.pages[1].red === 0);

  for (const turns of [0, 1]) {
    const entry = result.textValley[turns];
    assert.equal(entry.readbacks, 1, `text-valley spreadTurns ${turns} should read source once`);
    assert.ok(
      Math.abs(entry.expectedSplit - 0.5) >= 0.04,
      `text-valley spreadTurns ${turns} expected off-center split, got ${entry.expectedSplit}`,
    );
    const renderedSplit = entry.pages[0].width / (entry.pages[0].width + entry.pages[1].width);
    assert.ok(
      Math.abs(renderedSplit - entry.expectedSplit) <= splitTolerance,
      `text-valley spreadTurns ${turns} rendered split ${renderedSplit} should match detectSpreadGutter ${entry.expectedSplit}`,
    );
  }

  assert.deepEqual(errors, []);
});

test('editor open, mode switch, and spread rotation with erasures detect gutter once', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startHarness(t);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.addInitScript(() => {
    window.__readbacks = [];
    const original = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = function (sx, sy, sw, sh) {
      window.__readbacks.push([sw, sh]);
      return original.call(this, sx, sy, sw, sh);
    };
  });

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1200;
    canvas.height = 800;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#f4f1e8';
    ctx.fillRect(0, 0, 1200, 800);
    ctx.fillStyle = '#3a342c';
    ctx.fillRect(580, 0, 40, 800);
    ctx.fillStyle = '#d02020';
    ctx.fillRect(240, 320, 60, 60);
    return canvas.toDataURL('image/png').split(',')[1];
  });

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('책 · 두 장', { exact: true }).click();
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'book.png',
    mimeType: 'image/png',
    buffer: Buffer.from(png, 'base64'),
  });
  await dialog.getByRole('button', { name: '완료 · 2장' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).first().click();
  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '가림 지우기' }).click());
  await dialog.locator('[data-erase-x]').fill('85');
  await dialog.locator('[data-erase-y]').fill('50');
  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '선택 위치 지우기' }).click());
  await dialog.getByRole('button', { name: '보정 저장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();

  await page.evaluate(() => { window.__readbacks = []; });
  await page.getByRole('button', { name: '자르기 · 보정' }).first().click();
  await dialog.locator('[data-split]').waitFor();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const openReadbacks = await page.evaluate(() => window.__readbacks.slice());
  assert.equal(openReadbacks.length, 1, `expected 1 gutter readback on open, got ${JSON.stringify(openReadbacks)}`);

  const dirtyOnOpen = await page.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  assert.equal(dirtyOnOpen, false);
  assert.equal(await dialog.locator('[data-reset]').isDisabled(), true);

  await waitForPreviewRender(page, () => dialog.getByText('문서 · 한 장', { exact: true }).click());

  await page.evaluate(() => { window.__readbacks = []; });
  await waitForPreviewRender(page, () => dialog.getByText('책 · 두 장', { exact: true }).click());
  const modeSwitchReadbacks = await page.evaluate(() => window.__readbacks.slice());
  const modeSwitchGutterReadbacks = modeSwitchReadbacks.filter(([w, h]) => Math.max(w, h) <= 800);
  assert.equal(modeSwitchGutterReadbacks.length, 0, `expected 0 gutter readbacks when returning to book mode with unchanged corners and spreadTurns, got ${JSON.stringify(modeSwitchReadbacks)}`);
  assert.equal(modeSwitchReadbacks.length, 1, `expected only 1 preview readback on unchanged mode switch, got ${JSON.stringify(modeSwitchReadbacks)}`);

  assert.equal(await dialog.locator('[data-undo]').isDisabled(), false);
  await waitForPreviewRender(page, () => dialog.locator('[data-split]').evaluate((input) => {
    input.value = '35';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }));
  assert.equal(await dialog.locator('[data-undo]').isDisabled(), true, 'manual split moving seam left of erasure should rebind erasure to right side');

  await page.evaluate(() => { window.__readbacks = []; });
  await waitForPreviewRender(page, () => dialog.locator('[data-auto-split]').click());
  assert.equal(await dialog.locator('[data-undo]').isDisabled(), false, 'returning to auto split should rebind erasure back to left side');
  const autoSplitReadbacks = await page.evaluate(() => window.__readbacks.slice());
  assert.equal(autoSplitReadbacks.length, 0, `expected 0 readbacks on cached auto split with warm renderCache, got ${JSON.stringify(autoSplitReadbacks)}`);

  await dialog.getByRole('button', { name: '테두리', exact: true }).click();
  const syncNudgeReadbacks = await page.evaluate(() => {
    window.__readbacks = [];
    document.querySelector('[data-nudge="1,0"]').click();
    return window.__readbacks.length;
  });
  assert.equal(syncNudgeReadbacks, 0, 'corner change should defer gutter detection until rAF');
  await page.waitForFunction(() => window.__readbacks.some(([width, height]) => Math.max(width, height) <= 800));
  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '미리보기', exact: true }).click());
  const cornerMoveReadbacks = await page.evaluate(() => window.__readbacks.slice());
  const cornerMoveGutterReadbacks = cornerMoveReadbacks.filter(([w, h]) => Math.max(w, h) <= 800);
  assert.equal(cornerMoveGutterReadbacks.length, 1, `expected 1 gutter readback after corner change, got ${JSON.stringify(cornerMoveReadbacks)}`);
  assert.equal(cornerMoveReadbacks.length, 2, `expected 1 gutter + 1 preview readback after corner change, got ${JSON.stringify(cornerMoveReadbacks)}`);

  await page.evaluate(() => { window.__readbacks = []; });
  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '펼친 면 회전' }).click());
  const rotateReadbacks = await page.evaluate(() => window.__readbacks.slice());
  const rotateGutterReadbacks = rotateReadbacks.filter(([w, h]) => Math.max(w, h) <= 800);
  assert.equal(rotateGutterReadbacks.length, 1, `expected 1 gutter readback on spread rotation, got ${JSON.stringify(rotateReadbacks)}`);
  assert.equal(rotateReadbacks.length, 2, `expected 1 gutter + 1 preview readback on spread rotation, got ${JSON.stringify(rotateReadbacks)}`);

  assert.deepEqual(errors, []);
  await context.close();
});

test('editor upgrades legacy erasures using the original spread orientation', { timeout: 60_000 }, async (t) => {
  const { browser, origin, harnessFile } = await startHarness(t);
  const page = await browser.newPage();
  await page.goto(origin);
  await page.evaluate((path) => import(path), `./assets/${harnessFile}`);

  for (const turns of [0, 1, 2, 3]) {
    const expected = await page.evaluate(async (spreadTurns) => {
      const { detectSpreadGutter, erasureToSource, fullCorners } = window.__gutterTest;
      const canvas = document.createElement('canvas');
      canvas.width = 800;
      canvas.height = 1200;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#eee';
      ctx.fillRect(0, 0, 800, 1200);
      ctx.fillStyle = '#222';
      ctx.fillRect(0, 700, 800, 35);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve));
      const corners = fullCorners();
      const legacy = { side: 0, x: 0.9, y: 0.5, radius: 0.06 };
      const modern = { side: 1, sx: 0.2, sy: 0.3, sr: 0.04 };
      const settings = { mode: 'book', corners, spreadTurns, split: null, erasures: [legacy, modern] };
      const split = detectSpreadGutter(canvas, corners, spreadTurns);
      const upgraded = erasureToSource(canvas, { ...settings, split }, legacy.side, legacy);
      window.__savedEditorSettings = null;
      await window.__openEditor({
        source: { blob, settings }, side: 0, isCurrent: () => true,
        save: async (value) => { window.__savedEditorSettings = structuredClone(value); },
        onSaved: () => {},
      });
      return { upgraded, modern };
    }, turns);
    const dialog = page.getByRole('dialog');
    await dialog.locator('[data-split]').evaluate((input) => {
      input.value = '45';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await dialog.getByRole('button', { name: '보정 저장' }).click();
    await dialog.waitFor({ state: 'hidden' });
    const saved = await page.evaluate(() => window.__savedEditorSettings);
    for (const key of ['sx', 'sy', 'sr']) {
      assert.equal(saved.erasures[0][key], expected.upgraded[key], `legacy ${key} with spreadTurns ${turns}`);
      assert.equal(saved.erasures[1][key], expected.modern[key], `source ${key} with spreadTurns ${turns}`);
    }
  }
});
