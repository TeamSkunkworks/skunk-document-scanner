import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { build, preview } from 'vite';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-40-'));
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
  browser = await chromium.launch({
    executablePath: process.env.BROWSER_PATH || undefined,
    headless: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  return { browser, origin: `http://127.0.0.1:${server.httpServer.address().port}` };
}

async function assertFocused(locator) {
  assert.equal(await locator.evaluate((el) => el === document.activeElement), true);
}

async function activate(page, button) {
  await button.focus();
  await page.keyboard.press('Enter');
  assert.equal(await button.isDisabled(), true);
}

async function focusThenBlur(page, locator) {
  await locator.focus();
  await assertFocused(locator);
  await locator.evaluate((el) => el.blur());
  await assertFocused(page.locator('body'));
}

async function importPhoto(page) {
  const jpeg = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 120;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, 160, 120);
    return canvas.toDataURL('image/jpeg').split(',')[1];
  });
  await page.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진 가져오기' });
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'focus.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(jpeg, 'base64'),
  });
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
}

test('pending modal actions only hand off focus when the user stayed with the action', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t);

  await t.test('camera focuses retry or shutter and leaves moved or closed focus alone', async (t) => {
    const page = await browser.newPage({ permissions: ['camera'], serviceWorkers: 'block' });
    t.after(() => page.close());
    page.setDefaultTimeout(7000);
    await page.addInitScript(() => {
      const devices = navigator.mediaDevices;
      const getUserMedia = devices.getUserMedia.bind(devices);
      devices.getUserMedia = (options) => new Promise((resolve, reject) => {
        window.finishCamera = (success) => {
          delete window.finishCamera;
          if (!success) return reject(new DOMException('Permission denied', 'NotAllowedError'));
          return getUserMedia(options).then((stream) => {
            resolve(stream);
            return stream;
          }, reject);
        };
      });
    });
    await page.goto(origin);
    const opener = page.getByRole('button', { name: '새 스캔' });
    const dialog = page.locator('dialog.scanner-dialog');
    const close = dialog.getByRole('button', { name: '닫기' });
    const start = dialog.getByRole('button', { name: '카메라 켜기' });
    const shutter = dialog.getByRole('button', { name: '촬영', exact: true });
    const files = dialog.getByRole('button', { name: '사진 선택' });
    const video = dialog.locator('video');
    const denied = dialog.getByText(/^카메라 권한이 거부됐어요/);
    const finish = (success) => page.evaluate(async (success) => {
      const stream = await window.finishCamera(success);
      return stream?.getVideoTracks()[0].readyState;
    }, success);

    await opener.click();
    await activate(page, start);
    assert.equal(await shutter.isDisabled(), true);
    await finish(false);
    await denied.waitFor();
    await assertFocused(start);

    await page.keyboard.press('Enter');
    assert.equal(await start.isDisabled(), true);
    await finish(true);
    await video.waitFor();
    assert.equal(await shutter.isDisabled(), false);
    await assertFocused(shutter);
    await close.click();
    await dialog.waitFor({ state: 'detached' });

    await opener.click();
    await activate(page, start);
    await focusThenBlur(page, files);
    await finish(false);
    await denied.waitFor();
    await assertFocused(page.locator('body'));

    await activate(page, start);
    await files.focus();
    await finish(true);
    await video.waitFor();
    await assertFocused(files);
    await close.click();
    await dialog.waitFor({ state: 'detached' });

    await opener.click();
    await activate(page, start);
    await close.click();
    await dialog.waitFor({ state: 'detached' });
    await assertFocused(opener);
    assert.equal(await finish(true), 'ended');
    await assertFocused(opener);
  });

  await t.test('export focuses the selected format or download and leaves moved or closed focus alone', async (t) => {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    t.after(() => page.close());
    page.setDefaultTimeout(7000);
    await page.goto(origin);
    await importPhoto(page);
    const opener = page.getByRole('button', { name: '내보내기' });
    await opener.click();
    const dialog = page.locator('dialog.action-dialog');
    const close = dialog.getByRole('button', { name: '닫기' });
    const format = dialog.getByRole('button', { name: /PDF 문서 · A4 맞춤/ });
    const txt = dialog.getByRole('button', { name: /텍스트 파일/ });
    const download = dialog.getByRole('link', { name: '파일 저장' });
    const status = dialog.getByRole('status', { includeHidden: true }).and(dialog.locator('.inline-message'));
    const failure = dialog.getByText('파일을 만들지 못했어요.', { exact: true });
    await status.evaluate((el) => { el.tabIndex = -1; });

    async function begin() {
      await page.evaluate(() => {
        const arrayBuffer = Blob.prototype.arrayBuffer;
        Blob.prototype.arrayBuffer = function () {
          if (this.type !== 'image/jpeg') return arrayBuffer.call(this);
          Blob.prototype.arrayBuffer = arrayBuffer;
          return new Promise((resolve, reject) => {
            window.finishExport = (success) => {
              delete window.finishExport;
              if (success) resolve(arrayBuffer.call(this));
              else reject(new Error('Image read failed'));
            };
          });
        };
      });
      await activate(page, format);
      await page.waitForFunction(() => typeof window.finishExport === 'function');
    }
    const finish = (success) => page.evaluate((success) => window.finishExport(success), success);

    await begin();
    assert.equal(await close.isDisabled(), true);
    assert.equal(await txt.isDisabled(), true);
    await finish(false);
    await failure.waitFor();
    await assertFocused(format);

    await begin();
    await finish(true);
    await download.waitFor();
    await assertFocused(download);
    assert.equal(await close.isEnabled(), true);
    assert.equal(await txt.isDisabled(), true);

    await begin();
    await status.focus();
    await finish(false);
    await failure.waitFor();
    await assertFocused(status);

    await begin();
    await focusThenBlur(page, status);
    await finish(true);
    await download.waitFor();
    await assertFocused(page.locator('body'));

    await begin();
    const pending = await dialog.elementHandle();
    await pending.evaluate((el) => el.close());
    await dialog.waitFor({ state: 'detached' });
    await assertFocused(opener);
    await finish(true);
    await page.waitForFunction((el) => !el.hasAttribute('aria-busy'), pending);
    await assertFocused(opener);
  });
});
