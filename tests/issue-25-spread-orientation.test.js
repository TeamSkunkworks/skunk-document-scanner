import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build, preview } from 'vite';

async function startHarness(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-spread-orientation-'));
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

  const virtualId = 'virtual:spread-orientation-harness';
  const resolvedVirtualId = `\0${virtualId}`;
  const visionPath = fileURLToPath(new URL('../src/vision.js', import.meta.url));
  await build({
    logLevel: 'error',
    plugins: [{
      name: 'spread-orientation-harness',
      resolveId(id) {
        if (id === virtualId) return resolvedVirtualId;
      },
      load(id) {
        if (id === resolvedVirtualId) {
          return `import * as vision from ${JSON.stringify(visionPath)}; window.__spreadTest = vision;`;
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
  const harnessFile = (await readdir(join(outDir, 'assets'))).find((name) => /^harness-.*\.js$/.test(name));
  assert.ok(harnessFile, 'expected built harness chunk');
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH || undefined, headless: true });
  const page = await browser.newPage();
  await page.goto(origin);
  await page.evaluate((path) => import(path), `./assets/${harnessFile}`);
  return { page, browser, origin };
}

test('spread rotation splits a horizontal gutter without changing upright or document turns', { timeout: 60_000 }, async (t) => {
  const { page, browser, origin } = await startHarness(t);
  const result = await page.evaluate(async () => {
    const { detectSpreadGutter, erasureToSource, fullCorners, rebindSpreadErasures, renderPages } = window.__spreadTest;
    const corners = fullCorners();

    function sheet(width, height, paint) {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#f4f1e8';
      ctx.fillRect(0, 0, width, height);
      paint(ctx);
      return canvas;
    }

    const horizontal = sheet(960, 640, (ctx) => {
      ctx.fillStyle = '#3a342c';
      ctx.fillRect(0, 300, 960, 40);
      ctx.fillStyle = '#e02020';
      ctx.fillRect(440, 70, 80, 80);
      ctx.fillStyle = '#2020e0';
      ctx.fillRect(440, 470, 80, 80);
    });
    const upright = sheet(960, 640, (ctx) => {
      ctx.fillStyle = '#3a342c';
      ctx.fillRect(460, 0, 40, 640);
      ctx.fillStyle = '#e02020';
      ctx.fillRect(140, 260, 80, 80);
      ctx.fillStyle = '#2020e0';
      ctx.fillRect(720, 260, 80, 80);
    });
    const singleSheet = sheet(480, 360, (ctx) => {
      ctx.fillStyle = '#e02020';
      ctx.fillRect(36, 28, 48, 48);
    });

    function tally(canvas) {
      const { data, width, height } = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height);
      let red = 0;
      let blue = 0;
      let redX = 0;
      let redY = 0;
      let blueX = 0;
      let blueY = 0;
      for (let i = 0, p = 0; i < data.length; i += 4, p++) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        if (r > 180 && g < 90 && b < 90) {
          red++;
          redX += p % width;
          redY += Math.floor(p / width);
        } else if (b > 180 && r < 90 && g < 90) {
          blue++;
          blueX += p % width;
          blueY += Math.floor(p / width);
        }
      }
      return {
        red,
        blue,
        width,
        height,
        redAt: red ? { x: redX / red / Math.max(1, width - 1), y: redY / red / Math.max(1, height - 1) } : null,
        blueAt: blue ? { x: blueX / blue / Math.max(1, width - 1), y: blueY / blue / Math.max(1, height - 1) } : null,
      };
    }

    function book(source, extra, maxSide = 640) {
      return renderPages(source, {
        mode: 'book',
        corners,
        split: 0.5,
        straighten: false,
        filter: 'color',
        turns: 0,
        erasures: [],
        ...extra,
      }, maxSide);
    }

    const large = sheet(3200, 1600, (ctx) => {
      ctx.fillStyle = '#e02020';
      ctx.fillRect(310, 195, 100, 50);
      ctx.fillStyle = '#2020e0';
      ctx.fillRect(2500, 1025, 60, 90);
    });
    const largeFlat = book(large, { spreadTurns: 0 }, 2048).map(tally);
    const largeTurned = [1, 3].map((spreadTurns) => {
      const sideways = sheet(large.height, large.width, (ctx) => {
        if (spreadTurns === 1) ctx.setTransform(0, -1, 1, 0, 0, large.width);
        else ctx.setTransform(0, 1, -1, 0, large.height, 0);
        ctx.drawImage(large, 0, 0);
      });
      return book(sideways, { spreadTurns }, 2048).map(tally);
    });

    const turned = {};
    for (const spreadTurns of [1, 3]) {
      const pages = book(horizontal, { spreadTurns }).map(tally);
      const detected = detectSpreadGutter(horizontal, corners, spreadTurns);
      const autoPages = book(horizontal, { spreadTurns, split: null }).map(tally);
      turned[spreadTurns] = { pages, detected, autoPages };
    }

    const absent = book(upright, { spreadTurns: undefined, split: null }).map(tally);
    const zero = book(upright, { spreadTurns: 0, split: null }).map(tally);
    const saved = renderPages(upright, {
      mode: 'book',
      corners,
      split: 0.5,
      straighten: false,
      filter: 'color',
      turns: 0,
      erasures: [],
    }, 640).map(tally);

    const docBase = {
      mode: 'document',
      corners,
      split: null,
      straighten: false,
      filter: 'color',
      erasures: [],
    };
    const docFlat = tally(renderPages(singleSheet, { ...docBase, turns: 0 }, 480)[0]);
    const docTurned = tally(renderPages(singleSheet, { ...docBase, turns: 1 }, 480)[0]);
    const docSpreadIgnored = tally(renderPages(singleSheet, { ...docBase, turns: 1, spreadTurns: 1 }, 480)[0]);

    const erasures = [1, 3].map((spreadTurns) => {
      const { pages } = turned[spreadTurns];
      const side = pages[0].red > pages[1].red ? 0 : 1;
      const spot = erasureToSource(horizontal, {
        mode: 'book',
        corners,
        split: 0.5,
        straighten: false,
        filter: 'color',
        turns: 0,
        spreadTurns,
        erasures: [],
      }, side, { ...pages[side].redAt, radius: 0.12 });
      const erased = book(horizontal, { spreadTurns, erasures: [spot] }).map(tally);
      return { spot, erased, spreadTurns };
    });

    const crossed = sheet(800, 480, (ctx) => {
      ctx.fillStyle = '#3a342c';
      ctx.fillRect(0, 220, 800, 40);
      ctx.fillStyle = '#e02020';
      ctx.fillRect(60, 40, 70, 70);
      ctx.fillStyle = '#2020e0';
      ctx.fillRect(660, 360, 70, 70);
    });
    const flatBook = {
      mode: 'book',
      corners,
      split: 0.5,
      straighten: false,
      filter: 'color',
      turns: 0,
      spreadTurns: 0,
      erasures: [],
    };
    const flatPages = book(crossed, { spreadTurns: 0, split: 0.5 }).map(tally);
    const redSide = flatPages[0].red > flatPages[1].red ? 0 : 1;
    const blueSide = flatPages[0].blue > flatPages[1].blue ? 0 : 1;
    const drawn = [
      erasureToSource(crossed, flatBook, redSide, { ...flatPages[redSide].redAt, radius: 0.2 }),
      erasureToSource(crossed, flatBook, blueSide, { ...flatPages[blueSide].blueAt, radius: 0.2 }),
    ];
    const legacy = { side: 1, x: 0.2, y: 0.3, radius: 0.05 };
    const rotatedBook = { ...flatBook, spreadTurns: 1, split: null, erasures: [...drawn, legacy] };
    const rebound = rebindSpreadErasures(crossed, rotatedBook);
    const rotatedPages = book(crossed, { spreadTurns: 1, split: null }).map(tally);
    const erasedAfter = book(crossed, { spreadTurns: 1, split: null, erasures: rebound }).map(tally);
    const staleAfter = book(crossed, { spreadTurns: 1, split: null, erasures: drawn }).map(tally);
    const restored = rebindSpreadErasures(crossed, { ...flatBook, erasures: rebound });
    const halfTurn = rebindSpreadErasures(crossed, { ...flatBook, spreadTurns: 2, erasures: drawn });
    const docRebound = rebindSpreadErasures(singleSheet, { ...docBase, spreadTurns: 1, erasures: drawn });

    return {
      largeFlat, largeTurned, turned, absent, zero, saved, docFlat, docTurned, docSpreadIgnored, erasures,
      flatPages, drawn, rebound, rotatedPages, erasedAfter, staleAfter, restored, halfTurn, legacy, docRebound,
    };
  });

  const [largeLeft, largeRight] = result.largeFlat;
  assert.deepEqual(result.largeFlat.map(({ width, height }) => [width, height]), [[1600, 1600], [1600, 1600]]);
  assert.ok(largeLeft.red > 0 && largeLeft.blue === 0);
  assert.ok(largeRight.blue > 0 && largeRight.red === 0);
  for (const pages of result.largeTurned) assert.deepEqual(pages, result.largeFlat);

  for (const spreadTurns of [1, 3]) {
    const { pages, detected, autoPages } = result.turned[spreadTurns];
    assert.ok(detected > 0.4 && detected < 0.6, `detected gutter ${detected}`);
    const [left, right] = pages;
    const topOnRight = spreadTurns === 1;
    const top = topOnRight ? right : left;
    const bottom = topOnRight ? left : right;
    assert.ok(top.red > 200 && top.blue < 20, `top mark page ${spreadTurns}`);
    assert.ok(bottom.blue > 200 && bottom.red < 20, `bottom mark page ${spreadTurns}`);
    assert.deepEqual(autoPages.map(({ red, blue }) => ({ red: red > 100, blue: blue > 100 })), [
      { red: left.red > 100, blue: left.blue > 100 },
      { red: right.red > 100, blue: right.blue > 100 },
    ]);
  }

  for (const pages of [result.absent, result.zero, result.saved]) {
    assert.equal(pages.length, 2);
    assert.ok(pages[0].red > 200 && pages[0].blue < 20);
    assert.ok(pages[1].blue > 200 && pages[1].red < 20);
  }

  assert.ok(result.docFlat.red > 80);
  assert.ok(result.docFlat.width > result.docFlat.height);
  assert.ok(result.docTurned.height > result.docTurned.width);
  assert.ok(result.docTurned.red > 80);
  assert.deepEqual(result.docTurned, result.docSpreadIgnored);

  for (const { spot, erased, spreadTurns } of result.erasures) {
    const { side, sx, sy } = spot;
    const before = result.turned[spreadTurns].pages;
    assert.ok(Math.abs(sx - 0.5) < 0.005 && Math.abs(sy - 110 / 640) < 0.005, `erasure moved in source: ${JSON.stringify(spot)}`);
    assert.ok(erased[side].red < before[side].red, `erasure missed its page at ${spreadTurns * 90}°`);
    assert.deepEqual(erased[1 - side], before[1 - side]);
  }

  assert.equal(result.flatPages[0].red > 200 && result.flatPages[0].blue < 20, true);
  assert.equal(result.flatPages[1].blue > 200 && result.flatPages[1].red < 20, true);
  assert.deepEqual(result.drawn.map((spot) => spot.side), [0, 1]);
  const landed = result.rotatedPages.map((page) => ({
    red: page.red > page.blue,
    blue: page.blue > page.red,
  }));
  assert.deepEqual(landed, [{ red: false, blue: true }, { red: true, blue: false }]);
  assert.deepEqual(result.rebound.slice(0, 2).map((spot) => spot.side), [1, 0]);
  assert.deepEqual(result.rebound.slice(0, 2).map(({ sx, sy, sr }) => ({ sx, sy, sr })), result.drawn.map(({ sx, sy, sr }) => ({ sx, sy, sr })));
  assert.deepEqual(result.rebound[2], result.legacy);
  for (const color of ['red', 'blue']) {
    const page = result.rotatedPages.findIndex((item) => item[color] > 200);
    assert.ok(result.erasedAfter[page][color] < result.rotatedPages[page][color] * 0.35, `rebound missed ${color}`);
    assert.equal(result.staleAfter[page][color], result.rotatedPages[page][color], `stale side still covered ${color}`);
  }
  assert.deepEqual(result.restored.slice(0, 2).map((spot) => spot.side), [0, 1]);
  assert.deepEqual(result.halfTurn.map((spot) => spot.side), [1, 0]);
  assert.deepEqual(result.docRebound, result.drawn);

  const ui = await browser.newPage();
  const png = await ui.evaluate(() => {
    const sheet = document.createElement('canvas');
    sheet.width = 640;
    sheet.height = 420;
    const ctx = sheet.getContext('2d');
    ctx.fillStyle = '#f4f1e8';
    ctx.fillRect(0, 0, 640, 420);
    ctx.fillStyle = '#3a342c';
    ctx.fillRect(300, 0, 40, 420);
    return sheet.toDataURL('image/png').split(',')[1];
  });
  await ui.goto(origin);
  await ui.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await ui.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  const importDialog = ui.getByRole('dialog');
  await importDialog.getByText('책 · 두 장', { exact: true }).click();
  await importDialog.locator('input[type=file]').setInputFiles({
    name: 'spread.png',
    mimeType: 'image/png',
    buffer: Buffer.from(png, 'base64'),
  });
  await importDialog.getByRole('button', { name: '완료 · 2장' }).click();
  await importDialog.waitFor({ state: 'hidden' });
  await ui.getByRole('button', { name: '자르기 · 보정' }).first().click();
  const editor = ui.getByRole('dialog');
  await editor.getByRole('button', { name: '펼친 면 회전' }).click();
  await editor.getByText('가로 책등을 세운 뒤 나눕니다').waitFor();
  await editor.getByRole('button', { name: '오른쪽으로 회전' }).click();
  await editor.getByRole('button', { name: '펼친 면 회전' }).click();
  await editor.getByText('원래 방향으로 나눕니다').waitFor();
});
