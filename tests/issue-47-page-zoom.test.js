import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { clampZoom, clampedPan, formatZoom, maxPanOffset, nextZoom } from '../src/zoom.js';

function isAllowedRequestUrl(url, origin) {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin || parsed.protocol === 'data:' || parsed.protocol === 'blob:';
  } catch {
    return false;
  }
}

async function startBuiltApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-47-'));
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

async function createMarkerFixture(page, name) {
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 600;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 800, 600);
    ctx.fillStyle = '#d02020';
    ctx.fillRect(220, 160, 40, 40);
    ctx.fillStyle = '#2040d0';
    ctx.fillRect(540, 400, 40, 40);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  return { name, mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') };
}

async function importFixtures(page, fixtures) {
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const importDialog = page.getByRole('dialog');
  await importDialog.locator('input[type=file]').setInputFiles(fixtures);
  await importDialog.getByRole('button', { name: `완료 · ${fixtures.length}장` }).click();
  await importDialog.waitFor({ state: 'hidden' });
  await page.locator('.page-view img').waitFor();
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

async function countCanvasColors(page, selector) {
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
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      if (r > 170 && g < 80 && b < 80) red++;
      if (b > 170 && r < 80 && g < 80) blue++;
    }
    return { red, blue, width: canvas.width, height: canvas.height };
  });
}

function rectOf(page, selector) {
  return page.locator(selector).evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { x: rect.x, y: rect.y, pageY: rect.y + window.scrollY, width: rect.width, height: rect.height };
  });
}

test('zoom helpers step between levels and clamp pan to the scaled content', () => {
  assert.equal(clampZoom(0.5), 1);
  assert.equal(clampZoom(99), 4);
  assert.equal(clampZoom(Number.NaN), 1);
  assert.equal(nextZoom(1, 1), 1.5);
  assert.equal(nextZoom(1.5, 1), 2);
  assert.equal(nextZoom(3.6, 1), 4);
  assert.equal(nextZoom(4, 1), 4);
  assert.equal(nextZoom(4, -1), 3);
  assert.equal(nextZoom(1.2, -1), 1);
  assert.equal(nextZoom(1.2, 1), 1.5);
  assert.equal(nextZoom(1.2, 0), 1.2);
  assert.equal(maxPanOffset(100, 150, 1), 0);
  assert.equal(maxPanOffset(100, 150, 2), 25);
  assert.equal(maxPanOffset(Number.NaN, 150, 2), 0);
  assert.deepEqual(
    clampedPan({ x: 999, y: -999 }, { contentWidth: 200, contentHeight: 100, viewportWidth: 100, viewportHeight: 100, scale: 2 }),
    { x: 150, y: -50 },
  );
  assert.equal(formatZoom(1), '100%');
  assert.equal(formatZoom(1.5), '150%');
  assert.equal(formatZoom(2.5), '250%');
});

test('selected page can be zoomed, panned by drag buttons and keyboard, and reset to fit on a narrow screen', { timeout: 60_000 }, async (t) => {
  const { page, errors, externalRequests } = await startBuiltApp(t);
  const fixtures = [await createMarkerFixture(page, 'zoom-page-1.png'), await createMarkerFixture(page, 'zoom-page-2.png')];
  await importFixtures(page, fixtures);
  await page.setViewportSize({ width: 390, height: 844 });

  const level = page.locator('[data-zoom-level]');
  const zoomIn = page.getByRole('button', { name: '확대', exact: true });
  const zoomOut = page.getByRole('button', { name: '축소', exact: true });
  const zoomFit = page.getByRole('button', { name: /화면 맞춤/ });
  const panUp = page.locator('[data-action="pan-up"]');
  assert.equal(await level.textContent(), '100%');
  assert.equal(await zoomOut.isDisabled(), true);
  assert.equal(await zoomFit.isDisabled(), true);
  assert.equal(await panUp.isDisabled(), true);

  const fitRect = await rectOf(page, '.page-preview img');
  await zoomIn.click();
  assert.equal(await level.textContent(), '150%');
  const zoomedRect = await rectOf(page, '.page-preview img');
  assert.ok(zoomedRect.width > fitRect.width * 1.4);

  await zoomIn.click();
  assert.equal(await level.textContent(), '200%');
  const beforeDrag = await rectOf(page, '.page-preview img');
  await page.mouse.move(beforeDrag.x + beforeDrag.width / 2, beforeDrag.y + beforeDrag.height / 2);
  await page.mouse.down();
  await page.mouse.move(beforeDrag.x + beforeDrag.width / 2 + 70, beforeDrag.y + beforeDrag.height / 2 - 40, { steps: 5 });
  await page.mouse.up();
  const afterDrag = await rectOf(page, '.page-preview img');
  assert.ok(Math.abs(afterDrag.x - (beforeDrag.x + 70)) < 6);
  assert.ok(Math.abs(afterDrag.y - (beforeDrag.y - 40)) < 6);

  await page.getByRole('button', { name: '아래로 이동', exact: true }).click();
  const afterPanButton = await rectOf(page, '.page-preview img');
  assert.ok(Math.abs(afterPanButton.pageY - (afterDrag.pageY + 56)) < 6);

  await page.locator('[data-page-viewport]').focus();
  await page.keyboard.press('ArrowLeft');
  const afterKeyboardPan = await rectOf(page, '.page-preview img');
  assert.ok(Math.abs(afterKeyboardPan.x - (afterPanButton.x - 56)) < 6);
  await page.keyboard.press('+');
  assert.equal(await level.textContent(), '250%');
  await page.keyboard.press('0');
  assert.equal(await level.textContent(), '100%');
  assert.equal(await page.locator('.page-preview img').evaluate((el) => el.style.transform), '');
  const resetRect = await rectOf(page, '.page-preview img');
  assert.ok(Math.abs(resetRect.width - fitRect.width) < 3);
  assert.equal(await zoomOut.isDisabled(), true);

  await zoomIn.click();
  assert.equal(await level.textContent(), '150%');
  await page.locator('[data-action="page"]').nth(0).click();
  assert.equal(await level.textContent(), '100%');
  assert.equal(await zoomOut.isDisabled(), true);

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});

test('editor crop zoom keeps handle ratios and saved corner coordinates unchanged', { timeout: 60_000 }, async (t) => {
  const { page, errors, externalRequests } = await startBuiltApp(t);
  const fixture = await createMarkerFixture(page, 'crop-zoom.png');
  await importFixtures(page, [fixture]);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('색상').selectOption('color');
  await dialog.getByRole('button', { name: '전체 사진' }).click();

  const level = dialog.locator('[data-zoom-level]');
  const zoomIn = dialog.getByRole('button', { name: '확대', exact: true });
  assert.equal(await level.textContent(), '100%');
  const fitRect = await rectOf(page, '.source-sheet');
  await zoomIn.click();
  await zoomIn.click();
  assert.equal(await level.textContent(), '200%');
  const zoomedRect = await rectOf(page, '.source-sheet');
  assert.ok(zoomedRect.width > fitRect.width * 1.8);

  const handleRatios = await page.evaluate(() => {
    const sheet = document.querySelector('.source-sheet').getBoundingClientRect();
    return [...document.querySelectorAll('[data-corner]')].map((handle) => {
      const rect = handle.getBoundingClientRect();
      return {
        x: (rect.x + rect.width / 2 - sheet.x) / sheet.width,
        y: (rect.y + rect.height / 2 - sheet.y) / sheet.height,
      };
    });
  });
  assert.deepEqual(handleRatios.map((ratio) => [Math.round(ratio.x * 100), Math.round(ratio.y * 100)]), [[0, 0], [100, 0], [100, 100], [0, 100]]);

  await dialog.locator('.crop-stage').focus();
  await page.keyboard.press('ArrowRight');
  const afterKeyboardPan = await rectOf(page, '.source-sheet');
  assert.ok(Math.abs(afterKeyboardPan.x - (zoomedRect.x + 56)) < 6);

  await dialog.getByRole('button', { name: '오른쪽 아래', exact: true }).click();
  for (let i = 0; i < 20; i++) {
    await dialog.getByRole('button', { name: '왼쪽, 선택한 모서리 이동' }).click();
    await dialog.getByRole('button', { name: '위, 선택한 모서리 이동' }).click();
  }
  assert.match(await dialog.locator('[data-editor-status]').textContent(), /오른쪽 아래 모서리 위치 가로 60%, 세로 60%/);
  assert.equal(await level.textContent(), '200%');

  await dialog.getByRole('button', { name: '보정 저장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();
  await page.locator('.page-view img').waitFor();

  const saved = await countCanvasColors(page, '.page-view img');
  assert.ok(saved.red > 300);
  assert.equal(saved.blue, 0);
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});

test('editor result zoom keeps the erasure click fraction and saved position unchanged', { timeout: 60_000 }, async (t) => {
  const { page, errors, externalRequests } = await startBuiltApp(t);
  const fixture = await createMarkerFixture(page, 'result-zoom.png');
  await importFixtures(page, [fixture]);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('색상').selectOption('color');
  await dialog.getByRole('button', { name: '전체 사진' }).click();
  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '가림 지우기' }).click());

  const level = dialog.locator('[data-zoom-level]');
  const zoomIn = dialog.getByRole('button', { name: '확대', exact: true });
  assert.equal(await level.textContent(), '100%');
  await zoomIn.click();
  await zoomIn.click();
  assert.equal(await level.textContent(), '200%');

  const canvasRect = await rectOf(page, '.result-stage canvas');
  const clickX = canvasRect.x + canvasRect.width * 0.3;
  const clickY = canvasRect.y + canvasRect.height * 0.3;
  await waitForPreviewRender(page, () => page.mouse.click(clickX, clickY));

  const status = dialog.locator('[data-editor-status]');
  assert.match(await status.textContent(), /가로 30%, 세로 30% 위치를 지웠습니다/);
  assert.equal(await dialog.locator('[data-erase-target]').getAttribute('aria-description'), '가로 30%, 세로 30%');
  const preview = await countCanvasColors(page, '.result-stage canvas');
  assert.equal(preview.red, 0);
  assert.ok(preview.blue > 300);

  await dialog.locator('.result-stage').focus();
  await page.keyboard.press('0');
  assert.equal(await level.textContent(), '100%');

  const saveButton = dialog.getByRole('button', { name: '보정 저장' });
  await saveButton.click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();
  await page.locator('.page-view img').waitFor();

  const saved = await countCanvasColors(page, '.page-view img');
  assert.equal(saved.red, 0);
  assert.ok(saved.blue > 500);
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});
