import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startVisionHarness(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue24-vision-'));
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

  const virtualId = 'virtual:issue24-harness';
  const resolvedVirtualId = `\0${virtualId}`;
  const visionPath = fileURLToPath(new URL('../src/vision.js', import.meta.url));

  await build({
    logLevel: 'error',
    plugins: [{
      name: 'issue24-harness',
      resolveId(id) {
        if (id === virtualId) return resolvedVirtualId;
      },
      load(id) {
        if (id === resolvedVirtualId) {
          return `
            import { detectDocument, sceneDifference } from ${JSON.stringify(visionPath)};
            window.__visionTest = { detectDocument, sceneDifference };
          `;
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

  const assetFiles = await readdir(join(outDir, 'assets'));
  const harnessFile = assetFiles.find((name) => /^harness-.*\.js$/.test(name));
  assert.ok(harnessFile, 'expected built harness chunk');

  server = await preview({
    logLevel: 'error',
    build: { outDir },
    preview: { host: '127.0.0.1', port: 0 },
  });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  const page = await browser.newPage();
  await page.goto(origin);
  await page.addScriptTag({ url: `${origin}/assets/${harnessFile}`, type: 'module' });
  await page.waitForFunction(() => Boolean(window.__visionTest));
  return page;
}

async function writeAutoCaptureFixture(path) {
  const width = 320;
  const height = 240;
  function makeFrame(kind) {
    const pixels = Buffer.alloc(width * height * 1.5, 128);
    const shiftX = kind === 'jitter' ? 3 : 0;
    const shiftY = kind === 'jitter' ? 2 : 0;
    const brightOffset = kind === 'lighting' ? 24 : 0;
    const bg = 40 + brightOffset;
    const paperVal = Math.min(255, 228 + brightOffset);
    const inkVal = 32 + brightOffset;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const sx = x - shiftX;
        const sy = y - shiftY;
        const paper = sy >= 24 && sy < 216 && sx >= 48 && sx < 272;
        if (!paper) {
          pixels[y * width + x] = bg;
          continue;
        }
        let ink = false;
        if (kind === 'replaced') {
          ink = (sx >= 70 && sx < 250 && sy >= 56 && sy < 192 && sy % 16 < 5 && (sx + sy) % 19 < 14);
        } else {
          const headerLine = sy >= 44 && sy < 50 && sx >= 68 && sx < 200;
          const bodyLine = sx >= 68 && sx < 248 && sy >= 78 && sy < 186 && sy % 24 < 4;
          const badgeA = kind !== 'numberChanged' && sx >= 224 && sx < 248 && sy >= 40 && sy < 62 && (sx < 231 || sy < 46 || sy >= 56);
          const badgeB = kind === 'numberChanged' && sx >= 224 && sx < 248 && sy >= 40 && sy < 62 && (sx >= 241 || sy < 46 || (sy >= 49 && sy < 54) || sy >= 56);
          ink = headerLine || bodyLine || badgeA || badgeB;
        }
        pixels[y * width + x] = ink ? inkVal : paperVal;
      }
    }
    return Buffer.concat([Buffer.from('FRAME\n'), pixels]);
  }

  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F10:1 Ip A1:1 C420jpeg\n`);
  const frames = [
    ...Array(24).fill(makeFrame('base')),
    ...Array(16).fill(makeFrame('lighting')),
    ...Array(16).fill(makeFrame('jitter')),
    ...Array(24).fill(makeFrame('numberChanged')),
  ];
  await writeFile(path, Buffer.concat([header, ...frames]));
}

test('sceneDifference distinguishes small number change and page replacement from lighting change and jitter', { timeout: 20_000 }, async (t) => {
  const page = await startVisionHarness(t);
  const metrics = await page.evaluate(() => {
    const { detectDocument, sceneDifference } = window.__visionTest;
    function renderForm(kind, font = 'bold 34px monospace') {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 480;
      const ctx = canvas.getContext('2d');
      ctx.font = font;
      const shiftX = kind === 'jitter' ? 4 : 0;
      const shiftY = kind === 'jitter' ? 3 : 0;
      const delta = kind === 'lightingBright' ? 28 : kind === 'lightingDark' ? -28 : 0;
      const clampByte = (v) => Math.max(0, Math.min(255, v));
      const bg = clampByte(40 + delta);
      const paper = clampByte(226 + delta);
      const ink = clampByte(28 + delta);
      ctx.fillStyle = `rgb(${bg},${bg},${bg})`;
      ctx.fillRect(0, 0, 640, 480);
      ctx.fillStyle = `rgb(${paper},${paper},${paper})`;
      ctx.fillRect(96 + shiftX, 48 + shiftY, 448, 384);
      ctx.fillStyle = `rgb(${ink},${ink},${ink})`;
      if (kind === 'replaced') {
        for (let y = 100; y < 380; y += 30) {
          ctx.fillRect(140, y, 340, 12);
        }
      } else {
        ctx.fillRect(136 + shiftX, 88 + shiftY, 260, 14);
        for (let y = 156; y < 372; y += 44) {
          ctx.fillRect(136 + shiftX, y + shiftY, 360, 8);
        }
        const drawDigit = (segments, x, y) => {
          const w = 12;
          const h = 20;
          const t = 3;
          const rects = {
            top: [x, y, w, t],
            upperLeft: [x, y, t, h / 2],
            upperRight: [x + w - t, y, t, h / 2],
            middle: [x, y + h / 2 - t / 2, w, t],
            lowerLeft: [x, y + h / 2, t, h / 2],
            lowerRight: [x + w - t, y + h / 2, t, h / 2],
            bottom: [x, y + h - t, w, t],
          };
          for (const segment of segments) {
            const [rx, ry, rw, rh] = rects[segment];
            ctx.fillRect(rx, ry, rw, rh);
          }
        };
        drawDigit(['top', 'upperLeft', 'upperRight', 'lowerLeft', 'lowerRight', 'bottom'], 444 + shiftX, 84 + shiftY);
        drawDigit(kind === 'numberChanged' ? ['top', 'upperRight', 'middle', 'lowerLeft', 'bottom'] : ['upperRight', 'lowerRight'], 458 + shiftX, 84 + shiftY);
      }
      let rasterHash = 2166136261;
      for (const byte of ctx.getImageData(0, 0, canvas.width, canvas.height).data) {
        rasterHash = Math.imul(rasterHash ^ byte, 16777619);
      }
      const detection = detectDocument(canvas, 'document');
      return detection && Object.assign(detection, { rasterHash });
    }

    const base = renderForm('base');
    const numberChanged = renderForm('numberChanged');
    const replaced = renderForm('replaced');
    const lightingBright = renderForm('lightingBright');
    const lightingDark = renderForm('lightingDark');
    const jitter = renderForm('jitter');
    const fixtures = { base, numberChanged, replaced, lightingBright, lightingDark, jitter };
    const fontComparisons = [];
    for (const font of ['bold 34px Consolas', 'bold 34px "Courier New"', 'bold 34px Arial']) {
      for (const [kind, expected] of Object.entries(fixtures)) {
        const actual = renderForm(kind, font);
        fontComparisons.push({
          kind,
          font,
          sameRaster: actual.rasterHash === expected.rasterHash,
          sameFingerprint: actual.fingerprint?.every((value, i) => value === expected.fingerprint[i]) ?? false,
          sameCorners: JSON.stringify(actual.corners) === JSON.stringify(expected.corners),
        });
      }
    }

    return {
      fontComparisons,
      hasAll: Boolean(base && numberChanged && replaced && lightingBright && lightingDark && jitter),
      numberChanged: sceneDifference(base, numberChanged),
      replaced: sceneDifference(base, replaced),
      lightingBright: sceneDifference(base, lightingBright),
      lightingDark: sceneDifference(base, lightingDark),
      jitter: sceneDifference(base, jitter),
    };
  });

  for (const comparison of metrics.fontComparisons) {
    assert.equal(comparison.sameRaster, true, `font-dependent fixture pixels: ${JSON.stringify(comparison)}`);
    assert.equal(comparison.sameFingerprint, true, `font-dependent fingerprint: ${JSON.stringify(comparison)}`);
    assert.equal(comparison.sameCorners, true, `font-dependent outline: ${JSON.stringify(comparison)}`);
  }
  assert.equal(metrics.hasAll, true);
  assert.ok(metrics.numberChanged.drift < 0.02, `expected fixed outline drift, got ${metrics.numberChanged.drift}`);
  assert.ok(metrics.numberChanged.light < 4, `expected global brightness diff < 4, got ${metrics.numberChanged.light}`);
  const isChanged = (m) => m.drift > 0.052 || m.detail > 0.14 || m.peak - 4 * m.detail > 0.34;
  assert.equal(isChanged(metrics.numberChanged), true,
    `expected small number change to exceed threshold: ${JSON.stringify(metrics.numberChanged)}`);
  assert.equal(isChanged(metrics.replaced), true,
    `expected page replacement to exceed threshold: ${JSON.stringify(metrics.replaced)}`);
  assert.equal(isChanged(metrics.lightingBright), false,
    `expected bright lighting change to stay below threshold: ${JSON.stringify(metrics.lightingBright)}`);
  assert.equal(isChanged(metrics.lightingDark), false,
    `expected dark lighting change to stay below threshold: ${JSON.stringify(metrics.lightingDark)}`);
  assert.equal(isChanged(metrics.jitter), false,
    `expected same-page jitter to stay below threshold: ${JSON.stringify(metrics.jitter)}`);
});

test('auto-capture skips lighting/jitter false positives, keeps manual shutter & count, and captures small number change', { timeout: 30_000 }, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue24-e2e-'));
  const outDir = join(work, 'site');
  const feed = join(work, 'issue24.y4m');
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

  await Promise.all([
    build({ logLevel: 'error', build: { outDir, emptyOutDir: true } }),
    writeAutoCaptureFixture(feed),
  ]);
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium({
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-video-capture=${feed}`,
    ],
  });

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.grantPermissions(['camera'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);

  await page.goto(origin);
  await page.getByRole('button', { name: '새 스캔' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '카메라 켜기' }).click();
  await dialog.locator('.camera-outline:not([hidden])').waitFor();
  await dialog.getByLabel('자동 촬영').check();

  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();
  await dialog.getByText('페이지를 넘기면 다음 장을 촬영합니다.').waitFor();

  const shutter = dialog.locator('[data-shutter]');
  assert.equal(await shutter.isEnabled(), true);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');

  await dialog.getByRole('button', { name: '완료 · 2장' }).waitFor();
  await dialog.getByRole('button', { name: '완료 · 2장' }).click();
  await page.getByRole('img', { name: '스캔 문서 2페이지' }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 2);
});
