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

async function createFixture(browser, { book = false } = {}) {
  const page = await browser.newPage();
  try {
    const data = await page.evaluate((isBook) => {
      const sheet = document.createElement('canvas');
      sheet.width = isBook ? 1040 : 800;
      sheet.height = isBook ? 690 : 600;
      const ctx = sheet.getContext('2d');
      ctx.fillStyle = '#263e36';
      ctx.fillRect(0, 0, sheet.width, sheet.height);
      ctx.fillStyle = '#faf8f0';
      ctx.fillRect(70, 50, sheet.width - 140, sheet.height - 100);
      if (isBook) {
        const spine = ctx.createLinearGradient(485, 0, 555, 0);
        spine.addColorStop(0, '#faf8f0');
        spine.addColorStop(0.5, '#6e695f');
        spine.addColorStop(1, '#faf8f0');
        ctx.fillStyle = spine;
        ctx.fillRect(485, 50, 70, sheet.height - 100);
      }
      ctx.fillStyle = '#1d2d25';
      ctx.font = 'bold 40px sans-serif';
      ctx.fillText(isBook ? 'LEFT' : 'DOC', 140, 200);
      if (isBook) ctx.fillText('RIGHT', 600, 200);
      return sheet.toDataURL('image/png').split(',')[1];
    }, book);
    return {
      name: book ? 'book-crossed.png' : 'doc-crossed.png',
      mimeType: 'image/png',
      buffer: Buffer.from(data, 'base64'),
    };
  } finally {
    await page.close();
  }
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-382-'));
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
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  return { browser, origin };
}

async function waitTwoFrames(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function openScenario(browser, origin, t) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    if (!isAllowedRequestUrl(request.url(), origin)) externalRequests.push(request.url());
  });
  t.after(async () => {
    await context.close();
  });
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  return { page, errors, externalRequests };
}

async function importPhoto(page, fixture, { book = false } = {}) {
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  if (book) await dialog.getByText('책 · 두 장', { exact: true }).click();
  await dialog.locator('input[type=file]').setInputFiles(fixture);
  await dialog.getByRole('button', { name: book ? '완료 · 2장' : '완료 · 1장' }).click();
  await dialog.waitFor({ state: 'hidden' });
}

async function crossTopRightPastBottomLeft(page, dialog) {
  const handle1 = dialog.locator('[data-corner="1"]');
  const handle3 = dialog.locator('[data-corner="3"]');
  const handle1Box = await handle1.boundingBox();
  const handle3Box = await handle3.boundingBox();
  assert.ok(handle1Box && handle3Box);
  await page.mouse.move(handle1Box.x + handle1Box.width / 2, handle1Box.y + handle1Box.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle3Box.x + handle3Box.width / 2 - 20, handle3Box.y + handle3Box.height / 2 + 20, { steps: 6 });
  await page.mouse.up();
  await waitTwoFrames(page);
}

async function verifyForcedFailedSaveKeepsDisabled(page, dialog, { expectFocusOnClose = false } = {}) {
  await page.evaluate(() => {
    const button = document.querySelector('[data-save]');
    button.disabled = false;
    button.focus();
    button.click();
  });
  await page.waitForFunction(() => {
    const el = document.querySelector('dialog[open]');
    return el && el.getAttribute('aria-busy') !== 'true';
  });
  await waitTwoFrames(page);
  assert.equal(await dialog.locator('[data-save]').isDisabled(), true);
  assert.match(await dialog.locator('.inline-message').textContent(), /문서 영역이 올바르지 않습니다/);
  if (expectFocusOnClose) {
    const focused = await page.evaluate(() => {
      const active = document.activeElement;
      return Boolean(active && active.hasAttribute('data-close'));
    });
    assert.equal(focused, true);
  }
}

test('document mode disables save on crossed corners, keeps it disabled after failed save, and re-enables when restored', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const fixture = await createFixture(browser, { book: false });
  const { page, errors, externalRequests } = await openScenario(browser, origin, t);

  await importPhoto(page, fixture, { book: false });
  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('[data-corner="1"]').waitFor();
  await waitTwoFrames(page);

  await crossTopRightPastBottomLeft(page, dialog);
  assert.equal(await dialog.locator('[data-save]').isDisabled(), true);
  assert.match(await dialog.locator('.inline-message').textContent(), /문서 영역이 올바르지 않습니다/);

  await verifyForcedFailedSaveKeepsDisabled(page, dialog);

  await dialog.getByRole('button', { name: '전체 사진' }).click();
  await waitTwoFrames(page);
  assert.equal(await dialog.locator('[data-save]').isDisabled(), false);
  assert.equal((await dialog.locator('.inline-message').textContent()).trim(), '');

  await dialog.getByRole('button', { name: '원래대로 되돌리기' }).click();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});

test('auto-spine book mode disables save on crossed corners, keeps it disabled after failed save, and re-enables when restored', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const fixture = await createFixture(browser, { book: true });
  const { page, errors, externalRequests } = await openScenario(browser, origin, t);

  await importPhoto(page, fixture, { book: true });
  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('[data-corner="1"]').waitFor();
  await waitTwoFrames(page);
  await dialog.getByRole('button', { name: '테두리', exact: true }).click();
  await waitTwoFrames(page);

  await crossTopRightPastBottomLeft(page, dialog);
  assert.equal(await dialog.locator('[data-save]').isDisabled(), true);
  assert.match(await dialog.locator('.inline-message').textContent(), /문서 영역이 올바르지 않습니다/);

  await verifyForcedFailedSaveKeepsDisabled(page, dialog, { expectFocusOnClose: true });

  await dialog.getByRole('button', { name: '전체 사진' }).click();
  await waitTwoFrames(page);
  assert.equal(await dialog.locator('[data-save]').isDisabled(), false);
  assert.equal((await dialog.locator('.inline-message').textContent()).trim(), '');

  await dialog.getByRole('button', { name: '원래대로 되돌리기' }).click();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});

test('manual-spine book mode disables save on crossed corners, keeps it disabled after failed save, and re-enables when restored', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const fixture = await createFixture(browser, { book: true });
  const { page, errors, externalRequests } = await openScenario(browser, origin, t);

  await importPhoto(page, fixture, { book: true });
  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('[data-corner="1"]').waitFor();
  await waitTwoFrames(page);

  const splitInput = dialog.locator('[data-split]');
  await splitInput.evaluate((el) => {
    el.valueAsNumber = 52;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await dialog.locator('.result-stage canvas').waitFor();
  await dialog.getByRole('button', { name: '테두리', exact: true }).click();
  await waitTwoFrames(page);

  await crossTopRightPastBottomLeft(page, dialog);
  assert.equal(await dialog.locator('[data-save]').isDisabled(), true);
  assert.match(await dialog.locator('.inline-message').textContent(), /문서 영역이 올바르지 않습니다/);

  await verifyForcedFailedSaveKeepsDisabled(page, dialog);

  await dialog.getByRole('button', { name: '전체 사진' }).click();
  await waitTwoFrames(page);
  assert.equal(await dialog.locator('[data-save]').isDisabled(), false);
  assert.equal((await dialog.locator('.inline-message').textContent()).trim(), '');

  await dialog.getByRole('button', { name: '원래대로 되돌리기' }).click();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});
