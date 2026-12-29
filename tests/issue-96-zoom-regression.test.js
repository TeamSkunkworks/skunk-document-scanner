import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-96-'));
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

async function waitForNextFrame(page) {
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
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
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  });
}

function assertRectClose(actual, expected, tolerance = 2) {
  assert.ok(Math.abs(actual.x - expected.x) < tolerance, `x mismatch: ${actual.x} vs ${expected.x}`);
  assert.ok(Math.abs(actual.y - expected.y) < tolerance, `y mismatch: ${actual.y} vs ${expected.y}`);
  assert.ok(Math.abs(actual.width - expected.width) < tolerance, `width mismatch: ${actual.width} vs ${expected.width}`);
  assert.ok(Math.abs(actual.height - expected.height) < tolerance, `height mismatch: ${actual.height} vs ${expected.height}`);
}

async function ctrlWheel(page, selector, deltaY) {
  const rect = await rectOf(page, selector);
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await page.keyboard.down('Control');
  try {
    await page.mouse.wheel(0, deltaY);
  } finally {
    await page.keyboard.up('Control');
  }
}

test('editor crop and result tabs preserve independent zoom and pan states', { timeout: 60_000 }, async (t) => {
  const { page, errors, externalRequests } = await startBuiltApp(t);
  const fixture = await createMarkerFixture(page, 'tab-zoom.png');
  await importFixtures(page, [fixture]);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('색상').selectOption('color');
  await dialog.getByRole('button', { name: '전체 사진' }).click();

  const cropTab = dialog.getByRole('button', { name: '테두리', exact: true });
  const resultTab = dialog.getByRole('button', { name: '미리보기', exact: true });
  const level = dialog.locator('[data-zoom-level]');
  const zoomIn = dialog.getByRole('button', { name: '확대', exact: true });
  const zoomOut = dialog.getByRole('button', { name: '축소', exact: true });
  const zoomFit = dialog.getByRole('button', { name: /화면 맞춤/ });
  const panRight = dialog.getByRole('button', { name: '오른쪽으로 이동', exact: true });
  const panDown = dialog.getByRole('button', { name: '아래로 이동', exact: true });
  const panLeft = dialog.getByRole('button', { name: '왼쪽으로 이동', exact: true });
  const panUp = dialog.getByRole('button', { name: '위로 이동', exact: true });

  assert.equal(await cropTab.getAttribute('aria-pressed'), 'true');
  assert.equal(await level.textContent(), '100%');
  assert.equal(await zoomOut.isDisabled(), true);
  assert.equal(await zoomFit.isDisabled(), true);

  await zoomIn.click();
  await zoomIn.click();
  assert.equal(await level.textContent(), '200%');
  assert.equal(await zoomOut.isDisabled(), false);
  assert.equal(await zoomFit.isDisabled(), false);
  const cropUnpannedRect = await rectOf(page, '.source-sheet');

  await panRight.click();
  await panDown.click();
  const cropPannedRect = await rectOf(page, '.source-sheet');
  assert.ok(cropPannedRect.x > cropUnpannedRect.x + 20);
  assert.ok(cropPannedRect.y > cropUnpannedRect.y + 20);

  await waitForPreviewRender(page, () => resultTab.click());
  assert.equal(await resultTab.getAttribute('aria-pressed'), 'true');
  assert.equal(await level.textContent(), '100%');
  assert.equal(await zoomOut.isDisabled(), true);
  assert.equal(await zoomFit.isDisabled(), true);
  const resultFitRect = await rectOf(page, '.result-sheet');

  await zoomIn.click();
  assert.equal(await level.textContent(), '150%');
  assert.equal(await zoomOut.isDisabled(), false);
  assert.equal(await zoomFit.isDisabled(), false);
  const resultUnpannedRect = await rectOf(page, '.result-sheet');
  assert.ok(resultUnpannedRect.width > resultFitRect.width * 1.4);

  await panLeft.click();
  await panUp.click();
  const resultPannedRect = await rectOf(page, '.result-sheet');
  assert.ok(resultPannedRect.x < resultUnpannedRect.x - 20);
  assert.ok(resultPannedRect.y < resultUnpannedRect.y - 20);

  await cropTab.click();
  await waitForNextFrame(page);
  assert.equal(await cropTab.getAttribute('aria-pressed'), 'true');
  assert.equal(await level.textContent(), '200%');
  assert.equal(await zoomOut.isDisabled(), false);
  assert.equal(await zoomFit.isDisabled(), false);
  assertRectClose(await rectOf(page, '.source-sheet'), cropPannedRect);

  await waitForPreviewRender(page, () => resultTab.click());
  assert.equal(await resultTab.getAttribute('aria-pressed'), 'true');
  assert.equal(await level.textContent(), '150%');
  assert.equal(await zoomOut.isDisabled(), false);
  assert.equal(await zoomFit.isDisabled(), false);
  assertRectClose(await rectOf(page, '.result-sheet'), resultPannedRect);

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});

test('editor corner drag updates coordinates accurately while zoomed and panned', { timeout: 60_000 }, async (t) => {
  const { page, errors, externalRequests } = await startBuiltApp(t);
  const fixture = await createMarkerFixture(page, 'zoom-corner-drag.png');
  await importFixtures(page, [fixture]);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('색상').selectOption('color');
  await dialog.getByRole('button', { name: '전체 사진' }).click();

  const level = dialog.locator('[data-zoom-level]');
  const zoomIn = dialog.getByRole('button', { name: '확대', exact: true });
  await zoomIn.click();
  await zoomIn.click();
  assert.equal(await level.textContent(), '200%');
  const unpannedRect = await rectOf(page, '.source-sheet');

  const panLeft = dialog.getByRole('button', { name: '왼쪽으로 이동', exact: true });
  const panUp = dialog.getByRole('button', { name: '위로 이동', exact: true });
  for (let i = 0; i < 4; i++) {
    await panLeft.click();
    await panUp.click();
  }

  const sheetRect = await rectOf(page, '.source-sheet');
  assert.ok(sheetRect.x < unpannedRect.x - 50);
  assert.ok(sheetRect.y < unpannedRect.y - 50);

  const stageRect = await rectOf(page, '.crop-stage');
  const handleRect = await rectOf(page, '[data-corner="2"]');
  const startX = handleRect.x + handleRect.width / 2;
  const startY = handleRect.y + handleRect.height / 2;
  assert.ok(startX >= stageRect.x && startX <= stageRect.x + stageRect.width);
  assert.ok(startY >= stageRect.y && startY <= stageRect.y + stageRect.height);

  const targetX = sheetRect.x + sheetRect.width * 0.6;
  const targetY = sheetRect.y + sheetRect.height * 0.6;
  assert.ok(targetX >= stageRect.x && targetX <= stageRect.x + stageRect.width);
  assert.ok(targetY >= stageRect.y && targetY <= stageRect.y + stageRect.height);

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(targetX, targetY, { steps: 5 });
  await page.mouse.up();

  assert.equal(await level.textContent(), '200%');
  const afterHandleRect = await rectOf(page, '[data-corner="2"]');
  const afterSheetRect = await rectOf(page, '.source-sheet');
  const ratioX = (afterHandleRect.x + afterHandleRect.width / 2 - afterSheetRect.x) / afterSheetRect.width;
  const ratioY = (afterHandleRect.y + afterHandleRect.height / 2 - afterSheetRect.y) / afterSheetRect.height;
  assert.ok(Math.abs(ratioX - 0.6) < 0.02, `expected ratioX ~0.6, got ${ratioX}`);
  assert.ok(Math.abs(ratioY - 0.6) < 0.02, `expected ratioY ~0.6, got ${ratioY}`);
  assert.match(await dialog.locator('[data-editor-status]').textContent(), /오른쪽 아래 모서리.*가로 60%, 세로 60%/);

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

test('ctrl+wheel zooms in and out on document view and both editor stages', { timeout: 60_000 }, async (t) => {
  const { page, errors, externalRequests } = await startBuiltApp(t);
  const fixture = await createMarkerFixture(page, 'ctrl-wheel-zoom.png');
  await importFixtures(page, [fixture]);

  const docLevel = page.locator('[data-zoom-level]');
  const docZoomOut = page.getByRole('button', { name: '축소', exact: true });
  const docZoomFit = page.getByRole('button', { name: /화면 맞춤/ });
  assert.equal(await docLevel.textContent(), '100%');
  assert.equal(await docZoomOut.isDisabled(), true);
  assert.equal(await docZoomFit.isDisabled(), true);

  const docFitRect = await rectOf(page, '.page-preview img');
  await ctrlWheel(page, '[data-page-viewport]', -240);
  const docZoomedText = await docLevel.textContent();
  const docZoomedPercent = Number.parseInt(docZoomedText, 10);
  assert.ok(docZoomedPercent > 100, `expected zoomed percent > 100, got ${docZoomedText}`);
  assert.equal(await docZoomOut.isDisabled(), false);
  assert.equal(await docZoomFit.isDisabled(), false);
  const docZoomedRect = await rectOf(page, '.page-preview img');
  assert.ok(docZoomedRect.width > docFitRect.width * 1.2);

  await ctrlWheel(page, '[data-page-viewport]', 360);
  assert.equal(await docLevel.textContent(), '100%');
  assert.equal(await docZoomOut.isDisabled(), true);
  assert.equal(await docZoomFit.isDisabled(), true);
  assertRectClose(await rectOf(page, '.page-preview img'), docFitRect, 3);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '전체 사진' }).click();

  const editorLevel = dialog.locator('[data-zoom-level]');
  const editorZoomOut = dialog.getByRole('button', { name: '축소', exact: true });
  const editorZoomFit = dialog.getByRole('button', { name: /화면 맞춤/ });

  assert.equal(await editorLevel.textContent(), '100%');
  assert.equal(await editorZoomOut.isDisabled(), true);
  assert.equal(await editorZoomFit.isDisabled(), true);
  const cropFitRect = await rectOf(page, '.source-sheet');

  await ctrlWheel(page, '.crop-stage', -240);
  const cropZoomedText = await editorLevel.textContent();
  assert.ok(Number.parseInt(cropZoomedText, 10) > 100, `expected crop zoomed percent > 100, got ${cropZoomedText}`);
  assert.equal(await editorZoomOut.isDisabled(), false);
  assert.equal(await editorZoomFit.isDisabled(), false);
  const cropZoomedRect = await rectOf(page, '.source-sheet');
  assert.ok(cropZoomedRect.width > cropFitRect.width * 1.2);

  await ctrlWheel(page, '.crop-stage', 360);
  assert.equal(await editorLevel.textContent(), '100%');
  assert.equal(await editorZoomOut.isDisabled(), true);
  assert.equal(await editorZoomFit.isDisabled(), true);
  assertRectClose(await rectOf(page, '.source-sheet'), cropFitRect, 3);

  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '미리보기', exact: true }).click());
  assert.equal(await editorLevel.textContent(), '100%');
  assert.equal(await editorZoomOut.isDisabled(), true);
  assert.equal(await editorZoomFit.isDisabled(), true);
  const resultFitRect = await rectOf(page, '.result-sheet');

  await ctrlWheel(page, '.result-stage', -240);
  const resultZoomedText = await editorLevel.textContent();
  assert.ok(Number.parseInt(resultZoomedText, 10) > 100, `expected result zoomed percent > 100, got ${resultZoomedText}`);
  assert.equal(await editorZoomOut.isDisabled(), false);
  assert.equal(await editorZoomFit.isDisabled(), false);
  const resultZoomedRect = await rectOf(page, '.result-sheet');
  assert.ok(resultZoomedRect.width > resultFitRect.width * 1.2);

  await ctrlWheel(page, '.result-stage', 360);
  assert.equal(await editorLevel.textContent(), '100%');
  assert.equal(await editorZoomOut.isDisabled(), true);
  assert.equal(await editorZoomFit.isDisabled(), true);
  assertRectClose(await rectOf(page, '.result-sheet'), resultFitRect, 3);

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});
