import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-import-retry-focus-'));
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

async function validPngBase64(page) {
  return page.evaluate(() => {
    const sheet = document.createElement('canvas');
    sheet.width = 640;
    sheet.height = 480;
    const ctx = sheet.getContext('2d');
    ctx.fillStyle = '#263e36';
    ctx.fillRect(0, 0, 640, 480);
    ctx.fillStyle = '#faf8f0';
    ctx.fillRect(70, 50, 500, 380);
    ctx.fillStyle = '#15231c';
    ctx.font = 'bold 36px Arial';
    ctx.fillText('SINGLE PAGE', 140, 240);
    return sheet.toDataURL('image/png').split(',')[1];
  });
}

async function dropCorrupt(page) {
  await page.evaluate(() => {
    const file = new File(['not-an-image'], 'broken.png', { type: 'image/png', lastModified: 222 });
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    const dropZone = document.querySelector('.drop-zone');
    dropZone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  });
}

async function waitForStatus(page, fragment) {
  await page.waitForFunction((expected) => {
    const status = document.querySelector('.scan-status')?.textContent ?? '';
    const retry = document.querySelector('[data-retry-failed]');
    return status.includes(expected) && retry && !retry.disabled;
  }, fragment);
}

async function isActiveElement(page, selector) {
  return page.evaluate((selected) => document.activeElement === document.querySelector(selected), selector);
}

async function activateRetryWithKeyboard(page, retry) {
  await retry.focus();
  assert.equal(await isActiveElement(page, '[data-retry-failed]'), true);
  await page.keyboard.press('Enter');
}

async function stubCorruptDecodeAsValid(page, validBytes) {
  await page.evaluate((bytes) => {
    const raw = Uint8Array.from(atob(bytes), (character) => character.charCodeAt(0));
    const valid = new File([raw], 'ok.png', { type: 'image/png', lastModified: 111 });
    const original = window.createImageBitmap.bind(window);
    window.createImageBitmap = async (blob, options) => {
      if (blob?.name === 'broken.png') return original(valid, options);
      return original(blob, options);
    };
  }, validBytes);
}

test('retry restores keyboard focus to the retry button when failures remain and to done after a successful retry', async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  t.after(async () => { await page.close(); });
  await page.goto(origin, { waitUntil: 'networkidle' });
  const validBytes = await validPngBase64(page);

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.waitFor({ state: 'visible' });
  const retry = dialog.locator('[data-retry-failed]');
  const done = dialog.locator('[data-done]');

  await dropCorrupt(page);
  await waitForStatus(page, '파일 1개를 저장하지 못했어요');
  await retry.waitFor({ state: 'visible' });

  await activateRetryWithKeyboard(page, retry);
  await waitForStatus(page, '파일 1개를 저장하지 못했어요');
  await retry.waitFor({ state: 'visible' });
  assert.equal(await isActiveElement(page, '[data-retry-failed]'), true);
  assert.equal(await retry.isEnabled(), true);

  await stubCorruptDecodeAsValid(page, validBytes);
  await activateRetryWithKeyboard(page, retry);
  await waitForStatus(page, '파일 1개 중 1개');
  await retry.waitFor({ state: 'hidden' });
  assert.equal(await done.textContent(), '완료 · 1장');
  assert.equal(await isActiveElement(page, '[data-done]'), true);
});
