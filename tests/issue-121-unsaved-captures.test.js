import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { describeUnsavedCaptures } from '../src/scanner.js';

test('describes unsaved captures with count and both choices', () => {
  const text = describeUnsavedCaptures(2);
  assert.match(text, /미저장 촬영분 2장이 있어요/);
  assert.match(text, /계속 작업/);
  assert.match(text, /다시 저장/);
  assert.match(text, /버리고 닫을까요/);
});

async function videoFixture(path) {
  const width = 320;
  const height = 240;
  const pixels = Buffer.alloc(width * height * 1.5, 128);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const paper = y >= 24 && y < 214 && x > 55 && x < 267;
      pixels[y * width + x] = paper ? (y > 57 && y < 185 && y % 20 < 4 ? 36 : 231) : 42;
    }
  }
  const frame = Buffer.concat([Buffer.from('FRAME\n'), pixels]);
  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F10:1 Ip A1:1 C420jpeg\n`);
  await writeFile(path, Buffer.concat([header, ...Array(300).fill(frame)]));
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-scan-unsaved-captures-'));
  const outDir = join(work, 'site');
  const feed = join(work, 'document.y4m');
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
  await Promise.all([build({ logLevel: 'error', build: { outDir, emptyOutDir: true } }), videoFixture(feed)]);
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium({
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${feed}`],
  });
  return { browser, origin };
}

function installQuotaFailure(page) {
  return page.evaluate(() => {
    window.__quotaFail = true;
    const originalPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (window.__quotaFail && this.name === 'documents') {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      return originalPut.apply(this, args);
    };
  });
}

async function openCameraScanner(page, origin) {
  await page.goto(origin);
  await page.locator('.hero').getByRole('button', { name: '새 스캔' }).click();
  const dialog = page.getByRole('dialog', { name: '새 스캔' });
  await dialog.getByRole('button', { name: '카메라 켜기' }).click();
  await page.waitForFunction(() => !document.querySelector('[data-shutter]')?.disabled);
  return dialog;
}

test('guards done, close button, and Escape while unsaved captures remain and discards only on explicit choice', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  await context.grantPermissions(['camera'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const dialog = await openCameraScanner(page, origin);
  const discardPrompt = dialog.locator('[data-discard-confirm]');
  const keepWorking = dialog.getByRole('button', { name: '계속 작업' });
  const discardCaptures = dialog.getByRole('button', { name: '촬영분 버리기' });
  const retrySave = dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' });

  assert.equal(await discardPrompt.isVisible(), false);
  await dialog.getByRole('button', { name: '촬영' }).click();
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();

  await installQuotaFailure(page);
  await dialog.getByRole('button', { name: '촬영' }).click();
  await retrySave.waitFor();
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');

  const photo = await readFile(new URL('../public/scan-512.png', import.meta.url));
  await dialog.locator('#scan-files').setInputFiles({ name: 'later.png', mimeType: 'image/png', buffer: photo });
  await dialog.getByText(/원본 사진 파일이 기기에 있으면 다시 선택해도 돼요/).waitFor();
  assert.doesNotMatch(await dialog.locator('.scan-status').textContent(), /촬영한 사진이 보관함에 저장되지 않았어요/);

  const assertPromptOpen = async () => {
    await discardPrompt.waitFor({ state: 'visible' });
    assert.equal(await dialog.isVisible(), true);
    assert.match(await dialog.locator('[data-discard-text]').textContent(), /미저장 촬영분 1장이 있어요/);
    assert.match(await dialog.locator('[data-discard-text]').textContent(), /버리고 닫을까요/);
    assert.equal(await keepWorking.evaluate((el) => el === document.activeElement), true);
    assert.equal(await retrySave.isVisible(), true);
    assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');
  };

  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await assertPromptOpen();
  await keepWorking.click();
  assert.equal(await discardPrompt.isVisible(), false);
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await retrySave.isVisible(), true);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');
  assert.equal(await dialog.getByRole('button', { name: '완료 · 1장' }).evaluate((el) => el === document.activeElement), true);

  await dialog.getByRole('button', { name: '닫기' }).click();
  await assertPromptOpen();
  await keepWorking.click();
  assert.equal(await discardPrompt.isVisible(), false);
  assert.equal(await dialog.getByRole('button', { name: '닫기' }).evaluate((el) => el === document.activeElement), true);

  await page.keyboard.press('Escape');
  await assertPromptOpen();
  await discardCaptures.click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-row').first().waitFor();
  assert.equal(await page.locator('.page-row').count(), 1);
  await context.close();
});

test('keeping the scanner open lets unsaved captures be saved again and then closes immediately', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  await context.grantPermissions(['camera'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const dialog = await openCameraScanner(page, origin);
  const discardPrompt = dialog.locator('[data-discard-confirm]');
  await installQuotaFailure(page);

  await dialog.getByRole('button', { name: '촬영' }).click();
  await dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' }).waitFor();

  await dialog.getByRole('button', { name: '완료' }).click();
  await discardPrompt.waitFor({ state: 'visible' });
  await dialog.getByRole('button', { name: '계속 작업' }).click();
  assert.equal(await discardPrompt.isVisible(), false);
  assert.equal(await dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' }).isVisible(), true);

  const retrySave = dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' });
  await retrySave.press('Enter');
  await page.waitForFunction(() => !document.querySelector('[data-retry-save]').disabled);
  assert.equal(await retrySave.evaluate((el) => el === document.activeElement), true);

  await retrySave.evaluate((retry) => {
    const other = document.createElement('button');
    other.textContent = '다른 작업';
    retry.closest('dialog').append(other);
    const observer = new MutationObserver(() => {
      if (!retry.disabled) return;
      observer.disconnect();
      other.focus();
    });
    observer.observe(retry, { attributes: true, attributeFilter: ['disabled'] });
  });
  await retrySave.press('Enter');
  await page.waitForFunction(() => !document.querySelector('[data-retry-save]').disabled);
  const other = dialog.getByRole('button', { name: '다른 작업' });
  assert.equal(await other.evaluate((el) => el === document.activeElement), true);

  await page.evaluate(() => { window.__quotaFail = false; });
  await retrySave.press('Enter');
  const done = dialog.getByRole('button', { name: '완료 · 1장' });
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-done]');
    return button.textContent === '완료 · 1장' && !button.disabled;
  });
  assert.equal(await done.evaluate((el) => el === document.activeElement), true);
  await done.click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-row').first().waitFor();
  assert.equal(await page.locator('.page-row').count(), 1);
  await context.close();
});

test('discarding unsaved captures after Back shows the page saved while appending to an existing document', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  await context.grantPermissions(['camera'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);

  const firstDialog = await openCameraScanner(page, origin);
  await firstDialog.getByRole('button', { name: '촬영' }).click();
  await firstDialog.getByRole('button', { name: '완료 · 1장' }).waitFor();
  await firstDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await firstDialog.waitFor({ state: 'hidden' });
  await page.locator('.page-row').first().waitFor();
  assert.equal(await page.locator('.page-row').count(), 1);

  await page.getByRole('button', { name: '페이지 촬영' }).click();
  const dialog = page.getByRole('dialog', { name: '새 스캔' });
  await dialog.getByRole('button', { name: '카메라 켜기' }).click();
  await page.waitForFunction(() => !document.querySelector('[data-shutter]')?.disabled);
  await dialog.getByRole('button', { name: '촬영' }).click();
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();

  await installQuotaFailure(page);
  await dialog.getByRole('button', { name: '촬영' }).click();
  await dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' }).waitFor();

  await page.goBack();
  await dialog.locator('[data-discard-confirm]').waitFor({ state: 'visible' });
  assert.equal(await dialog.isVisible(), true);
  await dialog.getByRole('button', { name: '촬영분 버리기' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelectorAll('.page-row').length === 2);
  assert.equal(await page.locator('.page-row').count(), 2);
  await context.close();
});
