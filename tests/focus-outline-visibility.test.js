import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-focus-outline-'));
  const outDir = join(work, 'site');
  let server;
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server) await new Promise((resolve) => {
      server.httpServer.close(resolve);
      server.httpServer.closeAllConnections();
    });
    await rm(work, { recursive: true, force: true });
  });
  await build({ logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  browser = await launchChromium();
  return { browser, origin: `http://127.0.0.1:${server.httpServer.address().port}` };
}

async function openPage(browser, origin, t, { viewport = { width: 1280, height: 800 }, hasTouch = false, forcedColors = 'none' } = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport, hasTouch, forcedColors });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    const url = request.url();
    if (!url.startsWith('data:') && !url.startsWith('blob:') && new URL(url).origin !== origin) externalRequests.push(url);
  });
  await page.goto(origin);
  return { page, errors, externalRequests };
}

async function makeFixture(page, index) {
  const colors = ['#c0392b', '#2471a3', '#1e8449', '#7d3c98', '#b7950b', '#935116', '#117864', '#922b21'];
  const base64 = await page.evaluate((fill) => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 240;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = fill;
    ctx.fillRect(40, 40, 160, 100);
    return canvas.toDataURL('image/png').split(',')[1];
  }, colors[index % colors.length]);
  return { name: `page-${index + 1}.png`, mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') };
}

async function importDocuments(page, count) {
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  const fixtures = [];
  for (let index = 0; index < count; index += 1) fixtures.push(await makeFixture(page, index));
  await dialog.locator('input[type=file]').setInputFiles(fixtures);
  await dialog.getByRole('button', { name: `완료 · ${count}장` }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-view img').waitFor();
}

async function tabTo(page, locator, maxSteps = 80) {
  for (let step = 0; step < maxSteps; step += 1) {
    if (await locator.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  assert.fail('키보드 Tab으로 기대한 요소에 도달하지 못했어요');
}

async function measureOutline(locator, containerSelector) {
  return locator.evaluate((element, selector) => {
    const container = element.closest(selector);
    const rect = element.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const style = getComputedStyle(element);
    const outlineWidth = parseFloat(style.outlineWidth) || 0;
    const outlineOffset = parseFloat(style.outlineOffset) || 0;
    const outerDelta = outlineOffset + outlineWidth;
    const outlineLeft = rect.left - outerDelta;
    const outlineRight = rect.right + outerDelta;
    const outlineTop = rect.top - outerDelta;
    const outlineBottom = rect.bottom + outerDelta;
    const clipLeft = containerRect.left + container.clientLeft;
    const clipTop = containerRect.top + container.clientTop;
    const clipRight = clipLeft + container.clientWidth;
    const clipBottom = clipTop + container.clientHeight;
    return {
      focusVisible: element.matches(':focus-visible'),
      outlineStyle: style.outlineStyle,
      outlineWidth,
      outlineOffset,
      leftClear: outlineLeft >= clipLeft - 0.5,
      rightClear: outlineRight <= clipRight + 0.5,
      topClear: outlineTop >= clipTop - 0.5,
      bottomClear: outlineBottom <= clipBottom + 0.5,
      scrollTop: container.scrollTop,
      scrollLeft: container.scrollLeft,
    };
  }, containerSelector);
}

async function measurePreviewClearance(page) {
  return page.locator('.page-preview').evaluate((previewElement) => {
    const viewElement = previewElement.closest('.page-view');
    const previewStyle = getComputedStyle(previewElement);
    const viewStyle = getComputedStyle(viewElement);
    const previewRect = previewElement.getBoundingClientRect();
    const imgRect = previewElement.querySelector('img').getBoundingClientRect();
    const counterRect = previewElement.querySelector('.page-counter').getBoundingClientRect();
    const inset = Math.max(0, -(parseFloat(previewStyle.outlineOffset) || 0));
    const innerTopLeftRadius = Math.max(0, (parseFloat(viewStyle.borderTopLeftRadius) || 0) - (parseFloat(viewStyle.borderTopWidth) || 0));
    const innerTopRightRadius = Math.max(0, (parseFloat(viewStyle.borderTopRightRadius) || 0) - (parseFloat(viewStyle.borderTopWidth) || 0));
    return {
      imgLeftClear: imgRect.left >= previewRect.left + inset,
      imgRightClear: imgRect.right <= previewRect.right - inset,
      imgTopClear: imgRect.top >= previewRect.top + inset,
      imgBottomClear: imgRect.bottom <= previewRect.bottom - inset,
      counterLeftClear: counterRect.left >= previewRect.left + inset,
      counterRightClear: counterRect.right <= previewRect.right - inset,
      counterBottomClear: counterRect.bottom <= previewRect.bottom - inset,
      topLeftRadiusMatched: Math.abs((parseFloat(previewStyle.borderTopLeftRadius) || 0) - innerTopLeftRadius) <= 0.5,
      topRightRadiusMatched: Math.abs((parseFloat(previewStyle.borderTopRightRadius) || 0) - innerTopRightRadius) <= 0.5,
    };
  });
}

function assertOutlineUnclipped(metrics, { width, offset }) {
  assert.equal(metrics.focusVisible, true);
  assert.notEqual(metrics.outlineStyle, 'none');
  assert.equal(metrics.outlineWidth, width);
  assert.equal(metrics.outlineOffset, offset);
  assert.equal(metrics.leftClear, true);
  assert.equal(metrics.rightClear, true);
  assert.equal(metrics.topClear, true);
  assert.equal(metrics.bottomClear, true);
}

async function waitFocused(locator) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      if (await locator.evaluate((element) => element === document.activeElement)) return;
    } catch {
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail('기대한 요소에 포커스가 이동하지 않았어요');
}

test('focus outlines stay unclipped on page preview and scrollable page list', { timeout: 120_000 }, async (t) => {
  const { browser, origin } = await startApp(t);

  await t.test('desktop viewport keeps preview and boundary page row focus outlines unclipped', async (t) => {
    const { page, errors, externalRequests } = await openPage(browser, origin, t, {
      viewport: { width: 1280, height: 800 },
    });
    await importDocuments(page, 10);

    const listOverflow = await page.locator('.page-list').evaluate((list) => ({
      scrollHeight: list.scrollHeight,
      clientHeight: list.clientHeight,
    }));
    assert.ok(listOverflow.scrollHeight > listOverflow.clientHeight);

    const previewBox = page.locator('.page-preview');
    await tabTo(page, previewBox);
    assertOutlineUnclipped(await measureOutline(previewBox, '.page-view'), { width: 2, offset: -3 });

    const clearance = await measurePreviewClearance(page);
    assert.deepEqual(clearance, {
      imgLeftClear: true,
      imgRightClear: true,
      imgTopClear: true,
      imgBottomClear: true,
      counterLeftClear: true,
      counterRightClear: true,
      counterBottomClear: true,
      topLeftRadiusMatched: true,
      topRightRadiusMatched: true,
    });

    const rows = page.locator('.page-row');
    await tabTo(page, rows.first());
    assertOutlineUnclipped(await measureOutline(rows.first(), '.page-list'), { width: 2, offset: 3 });

    await tabTo(page, rows.last());
    const lastMetrics = await measureOutline(rows.last(), '.page-list');
    assertOutlineUnclipped(lastMetrics, { width: 2, offset: 3 });
    assert.ok(lastMetrics.scrollTop > 0);

    await page.locator('.page-list').evaluate((list) => { list.scrollTop = 0; });
    await rows.nth(8).evaluate((row) => row.focus({ preventScroll: true }));
    await page.keyboard.press('Enter');
    const currentRow = page.locator('.page-row[aria-current="true"]');
    await waitFocused(currentRow);
    const selectedMetrics = await measureOutline(currentRow, '.page-list');
    assertOutlineUnclipped(selectedMetrics, { width: 2, offset: 3 });
    assert.ok(selectedMetrics.scrollTop > 0);

    await page.locator('[data-action="move-after"]').focus();
    await page.keyboard.press('Enter');
    await page.getByText('페이지 순서를 바꿨어요.', { exact: true }).waitFor();
    await waitFocused(currentRow);
    const movedMetrics = await measureOutline(currentRow, '.page-list');
    assertOutlineUnclipped(movedMetrics, { width: 2, offset: 3 });
    assert.ok(movedMetrics.scrollTop > 0);

    assert.deepEqual(errors, []);
    assert.deepEqual(externalRequests, []);
  });

  await t.test('mobile viewport keeps preview and horizontally scrollable page row focus outlines unclipped', async (t) => {
    const { page, errors, externalRequests } = await openPage(browser, origin, t, {
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    await importDocuments(page, 8);

    const listOverflow = await page.locator('.page-list').evaluate((list) => ({
      scrollWidth: list.scrollWidth,
      clientWidth: list.clientWidth,
    }));
    assert.ok(listOverflow.scrollWidth > listOverflow.clientWidth);

    const previewBox = page.locator('.page-preview');
    await tabTo(page, previewBox);
    assertOutlineUnclipped(await measureOutline(previewBox, '.page-view'), { width: 2, offset: -3 });

    const clearance = await measurePreviewClearance(page);
    assert.deepEqual(clearance, {
      imgLeftClear: true,
      imgRightClear: true,
      imgTopClear: true,
      imgBottomClear: true,
      counterLeftClear: true,
      counterRightClear: true,
      counterBottomClear: true,
      topLeftRadiusMatched: true,
      topRightRadiusMatched: true,
    });

    const rows = page.locator('.page-row');
    await tabTo(page, rows.first());
    assertOutlineUnclipped(await measureOutline(rows.first(), '.page-list'), { width: 2, offset: 3 });

    await tabTo(page, rows.last());
    const lastMetrics = await measureOutline(rows.last(), '.page-list');
    assertOutlineUnclipped(lastMetrics, { width: 2, offset: 3 });
    assert.ok(lastMetrics.scrollLeft > 0);

    await page.locator('.page-list').evaluate((list) => { list.scrollLeft = 0; });
    await rows.nth(6).evaluate((row) => row.focus({ preventScroll: true }));
    await page.keyboard.press('Enter');
    const currentRow = page.locator('.page-row[aria-current="true"]');
    await waitFocused(currentRow);
    const selectedMetrics = await measureOutline(currentRow, '.page-list');
    assertOutlineUnclipped(selectedMetrics, { width: 2, offset: 3 });
    assert.ok(selectedMetrics.scrollLeft > 0);

    await page.locator('[data-action="move-after"]').focus();
    await page.keyboard.press('Enter');
    await page.getByText('페이지 순서를 바꿨어요.', { exact: true }).waitFor();
    await waitFocused(currentRow);
    const movedMetrics = await measureOutline(currentRow, '.page-list');
    assertOutlineUnclipped(movedMetrics, { width: 2, offset: 3 });
    assert.ok(movedMetrics.scrollLeft > 0);

    assert.deepEqual(errors, []);
    assert.deepEqual(externalRequests, []);
  });

  await t.test('forced-colors mode preserves negative outline offset on preview and distinguishes focused current row', async (t) => {
    const { page, errors, externalRequests } = await openPage(browser, origin, t, {
      viewport: { width: 1280, height: 800 },
      forcedColors: 'active',
    });
    await importDocuments(page, 2);

    const previewBox = page.locator('.page-preview');
    await tabTo(page, previewBox);
    assertOutlineUnclipped(await measureOutline(previewBox, '.page-view'), { width: 2, offset: -3 });

    const currentRow = page.locator('.page-row[aria-current="true"]');
    const unfocusedCurrent = await measureOutline(currentRow, '.page-list');
    assert.equal(unfocusedCurrent.focusVisible, false);
    assert.equal(unfocusedCurrent.outlineWidth, 2);
    assert.equal(unfocusedCurrent.outlineOffset, -2);

    const nonCurrentRow = page.locator('.page-row:not([aria-current])').first();
    await tabTo(page, nonCurrentRow);
    assertOutlineUnclipped(await measureOutline(nonCurrentRow, '.page-list'), { width: 2, offset: 2 });

    await tabTo(page, currentRow);
    assertOutlineUnclipped(await measureOutline(currentRow, '.page-list'), { width: 2, offset: 2 });

    assert.deepEqual(errors, []);
    assert.deepEqual(externalRequests, []);
  });
});
