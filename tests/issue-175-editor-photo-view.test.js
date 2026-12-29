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

async function createFixture(browser) {
  const page = await browser.newPage();
  try {
    const encoded = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 800;
      canvas.height = 600;
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#faf8f0';
      ctx.fillRect(0, 0, 800, 600);
      ctx.fillStyle = '#d02020';
      ctx.fillRect(120, 100, 60, 60);
      ctx.fillStyle = '#2040d0';
      ctx.fillRect(560, 380, 60, 60);
      ctx.fillStyle = '#15231c';
      ctx.font = 'bold 54px Arial';
      ctx.fillText('QRX7 PAGE', 120, 280);
      return canvas.toDataURL('image/png').split(',')[1];
    });
    return { name: 'correction-page.png', mimeType: 'image/png', buffer: Buffer.from(encoded, 'base64') };
  } finally {
    await page.close();
  }
}

async function setupPage(browser, origin, t, options = {}) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    const url = request.url();
    if (!isAllowedRequestUrl(url, origin)) externalRequests.push(url);
  });
  t.after(async () => {
    await context.close();
  });
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  return { context, page, errors, externalRequests };
}

async function importFixture(page, fixture) {
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type=file]').setInputFiles([fixture]);
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-view img').waitFor();
}

async function fillCorrection(dialog, text, start, end) {
  const textarea = dialog.getByLabel('현재 페이지 텍스트');
  await textarea.fill(text);
  await textarea.evaluate((element, range) => {
    element.focus();
    element.setSelectionRange(range[0], range[1]);
    element.dispatchEvent(new Event('select', { bubbles: true }));
  }, [start, end]);
  return textarea;
}

function textareaState(dialog) {
  return dialog.getByLabel('현재 페이지 텍스트').evaluate((element) => ({
    value: element.value,
    start: element.selectionStart,
    end: element.selectionEnd,
    focused: document.activeElement === element,
    visible: element.getClientRects().length > 0,
  }));
}

function photoImageState(dialog) {
  return dialog.locator('[data-photo-image]').evaluate((element) => ({
    protocol: new URL(element.src).protocol,
    complete: element.complete,
    naturalWidth: element.naturalWidth,
    naturalHeight: element.naturalHeight,
    alt: element.alt,
    transform: element.style.transform,
  }));
}

async function rectOf(locator) {
  const rect = await locator.evaluate((element) => {
    const value = element.getBoundingClientRect();
    return { x: value.x, y: value.y, width: value.width, height: value.height };
  });
  return rect;
}

async function dispatchPinch(cdp, cx, cy, startHalf, endHalf) {
  const points = (half) => [
    { x: Math.round(cx - half), y: Math.round(cy), id: 1 },
    { x: Math.round(cx + half), y: Math.round(cy), id: 2 },
  ];
  const [first] = points(startHalf);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [first] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(startHalf) });
  for (const step of [0.35, 0.7, 1]) {
    const half = startHalf + (endHalf - startHalf) * step;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(half) });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

async function dispatchSwipe(cdp, x, startY, endY) {
  const points = (y) => [{ x: Math.round(x), y: Math.round(y), id: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(startY) });
  for (const step of [0.25, 0.5, 0.75, 1]) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: points(startY + (endY - startY) * step),
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

test('OCR correction photo view keeps draft, focus and cursor while zooming on a wide screen', { timeout: 240_000 }, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-175-'));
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
  const fixture = await createFixture(browser);
  const correctionText = '모호한 글자 QRX7를 확인한 교정 문장입니다.';
  const selectionStart = 4;
  const selectionEnd = 10;

  await t.test('wide screen shows the photo beside the correction and restores the cursor on return', async (sub) => {
    const { page, errors, externalRequests } = await setupPage(browser, origin, sub, {
      viewport: { width: 1280, height: 800 },
    });
    await importFixture(page, fixture);
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const textarea = await fillCorrection(dialog, correctionText, selectionStart, selectionEnd);
    assert.deepEqual((await textareaState(dialog)).start, selectionStart);
    const toggle = dialog.locator('[data-photo-toggle]');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await dialog.locator('[data-photo-panel]').isVisible(), false);
    assert.equal(await dialog.getByRole('button', { name: '텍스트 저장' }).isEnabled(), true);

    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await dialog.getByRole('button', { name: '현재 페이지 사진 숨기기' }).isVisible(), true);
    const panel = dialog.locator('[data-photo-panel]');
    await panel.waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const image = document.querySelector('[data-photo-image]');
      return Boolean(image?.complete && image.naturalWidth > 0);
    });
    const imageState = await photoImageState(dialog);
    assert.equal(imageState.protocol, 'blob:');
    assert.ok(imageState.naturalWidth > 0);
    assert.match(imageState.alt, /1페이지 사진/);
    assert.equal((await textareaState(dialog)).value, correctionText);
    assert.equal((await textareaState(dialog)).start, selectionStart);
    assert.equal((await textareaState(dialog)).end, selectionEnd);

    const photoBox = await rectOf(panel);
    const textBox = await rectOf(textarea);
    assert.ok(photoBox.x + photoBox.width <= textBox.x + 2, `expected photo beside text, got ${JSON.stringify({ photoBox, textBox })}`);
    assert.equal(await textarea.isVisible(), true);

    const level = dialog.locator('[data-photo-zoom-level]');
    const image = dialog.locator('[data-photo-image]');
    await dialog.locator('[data-photo-viewport]').scrollIntoViewIfNeeded();
    const fitRect = await rectOf(image);
    assert.equal(await level.textContent(), '100%');
    assert.equal(await dialog.getByRole('button', { name: '사진 축소', exact: true }).isDisabled(), true);
    assert.equal(await dialog.getByRole('button', { name: '사진 화면 맞춤' }).isDisabled(), true);

    await dialog.getByRole('button', { name: '사진 확대', exact: true }).click();
    assert.equal(await level.textContent(), '150%');
    const zoomedRect = await rectOf(image);
    assert.ok(zoomedRect.width > fitRect.width * 1.4);
    await dialog.getByRole('button', { name: '사진 확대', exact: true }).click();
    assert.equal(await level.textContent(), '200%');

    const beforeDrag = await rectOf(image);
    const centerX = beforeDrag.x + beforeDrag.width / 2;
    const centerY = beforeDrag.y + beforeDrag.height / 2;
    await page.mouse.move(centerX, centerY);
    await page.mouse.down();
    await page.mouse.move(centerX + 70, centerY - 40, { steps: 5 });
    await page.mouse.up();
    const afterDrag = await rectOf(image);
    assert.ok(Math.abs(afterDrag.x - (beforeDrag.x + 70)) < 6);
    assert.ok(Math.abs(afterDrag.y - (beforeDrag.y - 40)) < 6);

    await dialog.getByRole('button', { name: '사진 아래로 이동', exact: true }).click();
    const afterPanButton = await rectOf(image);
    assert.ok(Math.abs(afterPanButton.y - (afterDrag.y + 56)) < 6);
    assert.equal((await textareaState(dialog)).value, correctionText);

    await dialog.locator('[data-photo-viewport]').focus();
    await page.keyboard.press('ArrowLeft');
    const afterKeyboardPan = await rectOf(image);
    assert.ok(Math.abs(afterKeyboardPan.x - (afterPanButton.x - 56)) < 6);
    await page.keyboard.press('+');
    assert.equal(await level.textContent(), '250%');
    await dialog.locator('[data-photo-viewport]').evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -100, bubbles: true, cancelable: true }));
    });
    const wheelPercent = Number.parseInt((await level.textContent()) || '100', 10);
    assert.ok(wheelPercent > 250, `expected wheel zoom above 250%, got ${wheelPercent}`);
    await page.keyboard.press('0');
    assert.equal(await level.textContent(), '100%');
    assert.equal(await image.evaluate((element) => element.style.transform), '');

    await dialog.getByRole('button', { name: '사진 확대', exact: true }).click();
    assert.equal(await level.textContent(), '150%');
    await page.setViewportSize({ width: 390, height: 844 });
    await dialog.locator('[data-photo-viewport]').scrollIntoViewIfNeeded();
    assert.equal(await level.textContent(), '150%');
    assert.equal(await textarea.isVisible(), true);
    const narrowPhotoBox = await rectOf(panel);
    const narrowTextBox = await rectOf(textarea);
    assert.ok(narrowPhotoBox.y + narrowPhotoBox.height <= narrowTextBox.y + 2, `expected photo stacked above text, got ${JSON.stringify({ narrowPhotoBox, narrowTextBox })}`);
    assert.equal((await textareaState(dialog)).value, correctionText);
    await page.setViewportSize({ width: 1280, height: 800 });
    await dialog.locator('[data-photo-viewport]').scrollIntoViewIfNeeded();
    assert.equal(await level.textContent(), '150%');
    assert.equal(await textarea.isVisible(), true);
    const restoredPhotoBox = await rectOf(panel);
    const restoredTextBox = await rectOf(textarea);
    assert.ok(restoredPhotoBox.x + restoredPhotoBox.width <= restoredTextBox.x + 2);
    await dialog.getByRole('button', { name: '사진 화면 맞춤' }).click();
    assert.equal(await level.textContent(), '100%');

    await dialog.getByRole('button', { name: '현재 페이지 사진 숨기기' }).click();
    await panel.waitFor({ state: 'hidden' });
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    const restored = await textareaState(dialog);
    assert.equal(restored.value, correctionText);
    assert.equal(restored.focused, true);
    assert.equal(restored.start, selectionStart);
    assert.equal(restored.end, selectionEnd);

    await page.keyboard.press('Z');
    const afterTyping = await textareaState(dialog);
    assert.equal(afterTyping.value, `${correctionText.slice(0, selectionStart)}Z${correctionText.slice(selectionEnd)}`);
    assert.equal(afterTyping.start, selectionStart + 1);
    assert.equal(afterTyping.end, selectionStart + 1);
    assert.equal(await dialog.getByRole('button', { name: '텍스트 저장' }).isEnabled(), true);
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });

  await t.test('narrow touch screen pinches the photo and returns to the same correction cursor', async (sub) => {
    const { context, page, errors, externalRequests } = await setupPage(browser, origin, sub, {
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    await importFixture(page, fixture);
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const textarea = await fillCorrection(dialog, correctionText, selectionStart, selectionEnd);
    await dialog.getByRole('button', { name: '현재 페이지 사진 보기' }).click();
    const panel = dialog.locator('[data-photo-panel]');
    await panel.waitFor({ state: 'visible' });
    await dialog.locator('[data-photo-viewport]').scrollIntoViewIfNeeded();
    await page.waitForFunction(() => {
      const image = document.querySelector('[data-photo-image]');
      return Boolean(image?.complete && image.naturalWidth > 0);
    });
    assert.equal((await photoImageState(dialog)).protocol, 'blob:');
    assert.equal(await textarea.isVisible(), true);
    const stackedPhotoBox = await rectOf(panel);
    const stackedTextBox = await rectOf(textarea);
    assert.ok(stackedPhotoBox.y + stackedPhotoBox.height <= stackedTextBox.y + 2, `expected photo stacked above text, got ${JSON.stringify({ stackedPhotoBox, stackedTextBox })}`);
    assert.equal((await textareaState(dialog)).value, correctionText);

    const viewportBox = await dialog.locator('[data-photo-viewport]').boundingBox();
    assert.ok(viewportBox);
    const centerX = viewportBox.x + viewportBox.width / 2;
    const centerY = viewportBox.y + viewportBox.height / 2;
    const cdp = await context.newCDPSession(page);
    await dispatchPinch(cdp, centerX, centerY, 40, 120);
    const level = dialog.locator('[data-photo-zoom-level]');
    const pinchPercent = Number.parseInt((await level.textContent()) || '100', 10);
    assert.ok(pinchPercent > 150, `expected pinch zoom above 150%, got ${pinchPercent}`);

    const image = dialog.locator('[data-photo-image]');
    const beforeSwipe = await rectOf(image);
    await dispatchSwipe(cdp, centerX, centerY, centerY - 45);
    const afterSwipe = await rectOf(image);
    assert.ok(afterSwipe.y < beforeSwipe.y - 25, `expected touch swipe to pan the photo, got ${beforeSwipe.y} -> ${afterSwipe.y}`);
    await cdp.detach();

    await dialog.locator('[data-photo-viewport]').focus();
    await page.keyboard.press('0');
    assert.equal(await level.textContent(), '100%');
    assert.equal((await textareaState(dialog)).value, correctionText);

    await dialog.getByRole('button', { name: '현재 페이지 사진 숨기기' }).click();
    await panel.waitFor({ state: 'hidden' });
    assert.equal(await textarea.isVisible(), true);
    const restored = await textareaState(dialog);
    assert.equal(restored.value, correctionText);
    assert.equal(restored.focused, true);
    assert.equal(restored.start, selectionStart);
    assert.equal(restored.end, selectionEnd);
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });

  await t.test('long narrow screen uses Escape from the photo to return before the draft close guard', async (sub) => {
    const { page, errors, externalRequests } = await setupPage(browser, origin, sub, {
      viewport: { width: 390, height: 1200 },
    });
    await importFixture(page, fixture);
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await fillCorrection(dialog, correctionText, selectionStart, selectionEnd);
    await dialog.getByRole('button', { name: '현재 페이지 사진 보기' }).click();
    await dialog.locator('[data-photo-panel]').waitFor({ state: 'visible' });
    await dialog.locator('[data-photo-viewport]').scrollIntoViewIfNeeded();
    await dialog.locator('[data-photo-viewport]').focus();
    await page.keyboard.press('Escape');
    await dialog.locator('[data-photo-panel]').waitFor({ state: 'hidden' });
    assert.equal(await dialog.isVisible(), true);
    const restored = await textareaState(dialog);
    assert.equal(restored.value, correctionText);
    assert.equal(restored.focused, true);
    assert.equal(restored.start, selectionStart);
    assert.equal(restored.end, selectionEnd);

    await page.keyboard.press('Escape');
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await dialog.locator('[data-photo-panel]').isVisible(), false);
    await dialog.getByText('닫으려면 수정한 텍스트를 저장하거나 수정을 취소해 주세요.').waitFor();
    assert.equal((await textareaState(dialog)).value, correctionText);
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });

  await t.test('Escape from the photo without prior text focus returns focus to the photo toggle', async (sub) => {
    const { page, errors, externalRequests } = await setupPage(browser, origin, sub, {
      viewport: { width: 1280, height: 800 },
    });
    await importFixture(page, fixture);
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const toggle = dialog.locator('[data-photo-toggle]');
    assert.equal((await textareaState(dialog)).focused, false);
    await toggle.click();
    await dialog.locator('[data-photo-panel]').waitFor({ state: 'visible' });
    assert.equal((await textareaState(dialog)).focused, false);
    await dialog.locator('[data-photo-viewport]').focus();
    assert.equal(await dialog.locator('[data-photo-viewport]').evaluate((element) => document.activeElement === element), true);
    await page.keyboard.press('Escape');
    await dialog.locator('[data-photo-panel]').waitFor({ state: 'hidden' });
    assert.equal(await dialog.isVisible(), true);
    assert.equal((await textareaState(dialog)).focused, false);
    assert.equal(await toggle.evaluate((element) => document.activeElement === element), true);
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });
});
