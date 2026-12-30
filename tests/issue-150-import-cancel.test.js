import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { preview } from './test-vite.js';
import { describeCancelledImport, describeImportResult } from '../src/scanner.js';

test('describeCancelledImport stays empty without cancelled files and guides resume or reselect', () => {
  assert.equal(describeCancelledImport(0), '');
  const text = describeCancelledImport(2);
  assert.match(text, /남은 파일 2개는 중단해 아직 가져오지 않았어요/);
  assert.match(text, /중단한 파일 이어서 가져오기/);
  assert.match(text, /사진을 다시 선택하세요/);
});

test('import result uses neutral wording when cancellation left files unsaved', () => {
  const cancelled = describeImportResult({
    mode: 'document',
    attempted: 3,
    savedFiles: 0,
    failed: [],
    pageCount: 0,
    cancelledCount: 3,
  });
  assert.match(cancelled, /파일 3개를 아직 가져오지 않았어요/);
  assert.equal(cancelled.includes('저장하지 못했어요'), false);
  const partial = describeImportResult({
    mode: 'document',
    attempted: 3,
    savedFiles: 1,
    failed: [],
    pageCount: 1,
    cancelledCount: 2,
  });
  assert.match(partial, /파일 3개 중 1개를 저장했어요/);
});

async function openImportScanner(t) {
  let server;
  let browser;
  let context;
  t.after(async () => {
    await context?.close();
    await browser?.close();
    if (server) await new Promise((resolve) => {
      server.httpServer.close(resolve);
      server.httpServer.closeAllConnections();
    });
  });

  server = await preview({ logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.goto(origin);
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.getByRole('button', { name: /사진 또는 PDF를 선택하거나 여기에 놓기/ }).waitFor();
  return { page, dialog };
}

async function holdNextCanvasBlob(page) {
  await page.evaluate(() => {
    const original = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (...args) {
      HTMLCanvasElement.prototype.toBlob = original;
      window.releaseCapture = () => original.apply(this, args);
    };
  });
}

test('cancelling during sequential save keeps the confirmed file and resumes the rest in the open dialog', { timeout: 60_000 }, async (t) => {
  const { page, dialog } = await openImportScanner(t);
  await holdNextCanvasBlob(page);

  const buffer = await readFile(new URL('../public/scan-512.png', import.meta.url));
  const selection = ['first.png', 'second.png', 'third.png'].map((name) => ({ name, mimeType: 'image/png', buffer }));
  await dialog.locator('#scan-files').setInputFiles(selection);
  await page.waitForFunction(() => typeof window.releaseCapture === 'function');
  assert.equal(await dialog.getAttribute('data-busy'), 'true');

  const cancel = dialog.getByRole('button', { name: '남은 파일 중단' });
  await cancel.waitFor();
  assert.equal(await cancel.isEnabled(), true);
  assert.equal(await dialog.locator('[data-done]').isEnabled(), false);
  await cancel.click();
  assert.equal(await cancel.isEnabled(), false);
  assert.match(await cancel.textContent(), /중단하는 중/);

  await page.evaluate(() => window.releaseCapture());
  const resume = dialog.getByRole('button', { name: /중단한 파일 이어서 가져오기 \(2개\)/ });
  await resume.waitFor();
  const status = await dialog.locator('.scan-status').textContent();
  assert.match(status, /파일 3개 중 1개를 저장했어요/);
  assert.match(status, /남은 파일 2개는 중단해 아직 가져오지 않았어요/);
  assert.match(status, /중단한 파일 이어서 가져오기/);
  assert.match(status, /사진을 다시 선택하세요/);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');
  assert.equal(await dialog.locator('[data-retry-failed]').isVisible(), false);
  assert.equal(await dialog.locator('[data-import-failures]').textContent(), '');
  await page.waitForFunction(() => document.activeElement === document.querySelector('[data-resume-cancelled]'));

  await resume.click();
  await dialog.getByRole('button', { name: '완료 · 3장' }).waitFor();
  assert.match(await dialog.locator('.scan-status').textContent(), /파일 2개 중 2개를 저장했어요/);
  assert.equal(await dialog.locator('[data-resume-cancelled]').isVisible(), false);
  assert.equal(await dialog.locator('[data-cancel-import]').isVisible(), false);

  await dialog.locator('[data-done]').click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-row').first().waitFor();
  assert.equal(await page.locator('.page-row').count(), 3);
});

test('cancelling a failure retry moves the remaining file from failures to resume without duplicating it', { timeout: 60_000 }, async (t) => {
  const { page, dialog } = await openImportScanner(t);
  const broken = ['retry-a.png', 'retry-b.png'].map((name) => ({ name, mimeType: 'image/png', buffer: Buffer.from(`not-an-image-${name}`) }));
  await dialog.locator('#scan-files').setInputFiles(broken);
  await dialog.locator('[data-retry-failed]').waitFor({ state: 'visible' });
  assert.match(await dialog.locator('.scan-status').textContent(), /파일 2개를 저장하지 못했어요/);

  const buffer = await readFile(new URL('../public/scan-512.png', import.meta.url));
  await page.evaluate(({ bytes, pickedNames }) => {
    const raw = Uint8Array.from(atob(bytes), (character) => character.charCodeAt(0));
    const valid = new File([raw], 'ok.png', { type: 'image/png', lastModified: 111 });
    const original = window.createImageBitmap.bind(window);
    window.createImageBitmap = async (blob, options) => {
      if (pickedNames.includes(blob?.name)) return original(valid, options);
      return original(blob, options);
    };
  }, { bytes: buffer.toString('base64'), pickedNames: ['retry-a.png', 'retry-b.png'] });
  await holdNextCanvasBlob(page);
  await dialog.locator('[data-retry-failed]').click();
  await page.waitForFunction(() => typeof window.releaseCapture === 'function');

  await page.keyboard.press('Escape');
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await dialog.getByRole('button', { name: /중단하는 중/ }).isEnabled(), false);
  await page.evaluate(() => window.releaseCapture());
  await dialog.getByRole('button', { name: /중단한 파일 이어서 가져오기 \(1개\)/ }).waitFor();
  const status = await dialog.locator('.scan-status').textContent();
  assert.match(status, /파일 2개 중 1개를 저장했어요/);
  assert.match(status, /남은 파일 1개는 중단해 아직 가져오지 않았어요/);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');
  assert.equal(await dialog.locator('[data-retry-failed]').isVisible(), false);
  assert.equal(await dialog.locator('[data-import-failures]').textContent(), '');

  await dialog.getByRole('button', { name: /중단한 파일 이어서 가져오기/ }).click();
  await dialog.getByRole('button', { name: '완료 · 2장' }).waitFor();
  await dialog.locator('[data-done]').click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-row').first().waitFor();
  assert.equal(await page.locator('.page-row').count(), 2);
});

test('cancelling during hashing by keyboard writes no files and closing reports cancelled files separately', { timeout: 45_000 }, async (t) => {
  const { page, dialog } = await openImportScanner(t);
  await page.evaluate((targetName) => {
    const originalStream = Blob.prototype.stream;
    const originalArrayBuffer = Blob.prototype.arrayBuffer;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    window.releaseHash = () => release();
    Blob.prototype.stream = function () {
      if (this.name === targetName) throw new Error('사진을 읽지 못했어요.');
      return originalStream.call(this);
    };
    Blob.prototype.arrayBuffer = function () {
      if (this.name === targetName) {
        window.hashHeld = true;
        return gate.then(() => originalArrayBuffer.call(this));
      }
      return originalArrayBuffer.call(this);
    };
  }, 'hash-first.png');

  const buffer = await readFile(new URL('../public/scan-512.png', import.meta.url));
  const selection = ['hash-first.png', 'hash-second.png', 'hash-third.png'].map((name) => ({ name, mimeType: 'image/png', buffer }));
  await dialog.locator('#scan-files').setInputFiles(selection);
  await page.waitForFunction(() => window.hashHeld === true);
  assert.equal(await dialog.getAttribute('data-busy'), 'true');

  const cancel = dialog.getByRole('button', { name: '남은 파일 중단' });
  await cancel.focus();
  assert.equal(await cancel.evaluate((button) => button === document.activeElement), true);
  await page.keyboard.press('Enter');
  assert.equal(await cancel.isEnabled(), false);
  assert.match(await cancel.textContent(), /중단하는 중/);
  assert.equal(await dialog.isVisible(), true);

  await page.evaluate(() => window.releaseHash());
  const resume = dialog.getByRole('button', { name: /중단한 파일 이어서 가져오기 \(3개\)/ });
  await resume.waitFor();
  const status = await dialog.locator('.scan-status').textContent();
  assert.match(status, /파일 3개를 아직 가져오지 않았어요/);
  assert.match(status, /남은 파일 3개는 중단해 아직 가져오지 않았어요/);
  assert.equal(await dialog.locator('[data-done]').textContent(), '닫기');

  await dialog.locator('[data-done]').click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('중단해 가져오지 않은 사진'));
  const toast = await page.locator('#toast').textContent();
  assert.match(toast, /중단해 가져오지 않은 사진은 보관함에 없어요\. 총 3장이에요\./);
  assert.doesNotMatch(toast, /실패한 사진/);
  assert.equal(await page.locator('.page-row').count(), 0);
});

async function cancelSequentialSave(page, dialog) {
  await holdNextCanvasBlob(page);
  const buffer = await readFile(new URL('../public/scan-512.png', import.meta.url));
  const selection = ['first.png', 'second.png', 'third.png'].map((name) => ({ name, mimeType: 'image/png', buffer }));
  await dialog.locator('#scan-files').setInputFiles(selection);
  await page.waitForFunction(() => typeof window.releaseCapture === 'function');
  await dialog.getByRole('button', { name: '남은 파일 중단' }).waitFor();
  await dialog.getByRole('button', { name: '남은 파일 중단' }).click();
  await page.evaluate(() => window.releaseCapture());
  await dialog.getByRole('button', { name: /중단한 파일 이어서 가져오기 \(2개\)/ }).waitFor();
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');
  return buffer;
}

test('cancelled files survive a later successful import and can still be resumed', { timeout: 60_000 }, async (t) => {
  const { page, dialog } = await openImportScanner(t);
  const buffer = await cancelSequentialSave(page, dialog);

  await dialog.locator('#scan-files').setInputFiles([{ name: 'later.png', mimeType: 'image/png', buffer }]);
  await dialog.getByRole('button', { name: '완료 · 2장' }).waitFor();
  const resume = dialog.getByRole('button', { name: /중단한 파일 이어서 가져오기 \(2개\)/ });
  await resume.waitFor();
  const status = await dialog.locator('.scan-status').textContent();
  assert.match(status, /파일 1개 중 1개를 저장했어요/);
  assert.match(status, /남은 파일 2개는 중단해 아직 가져오지 않았어요/);

  await resume.click();
  await dialog.getByRole('button', { name: '완료 · 4장' }).waitFor();
  assert.equal(await dialog.locator('[data-resume-cancelled]').isVisible(), false);

  await dialog.locator('[data-done]').click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-row').first().waitFor();
  assert.equal(await page.locator('.page-row').count(), 4);
});

test('reselecting a cancelled file removes only that file from the preserved queue', { timeout: 60_000 }, async (t) => {
  const { page, dialog } = await openImportScanner(t);
  const buffer = await cancelSequentialSave(page, dialog);

  await dialog.locator('#scan-files').setInputFiles([{ name: 'second.png', mimeType: 'image/png', buffer }]);
  await dialog.getByRole('button', { name: '완료 · 2장' }).waitFor();
  await dialog.getByRole('button', { name: /중단한 파일 이어서 가져오기 \(1개\)/ }).waitFor();
  const status = await dialog.locator('.scan-status').textContent();
  assert.match(status, /남은 파일 1개는 중단해 아직 가져오지 않았어요/);

  await dialog.locator('[data-done]').click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-row').first().waitFor();
  assert.equal(await page.locator('.page-row').count(), 2);
  await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('중단해 가져오지 않은 사진'));
  const toast = await page.locator('#toast').textContent();
  assert.match(toast, /중단해 가져오지 않은 사진 1장은 보관함에 없어요\./);
  assert.doesNotMatch(toast, /실패한 사진/);
});

test('cancelled files survive failing and retrying a later import', { timeout: 60_000 }, async (t) => {
  const { page, dialog } = await openImportScanner(t);
  const buffer = await cancelSequentialSave(page, dialog);

  await dialog.locator('#scan-files').setInputFiles([{ name: 'broken-later.png', mimeType: 'image/png', buffer: Buffer.from('not-an-image-broken-later') }]);
  await dialog.locator('[data-retry-failed]').waitFor({ state: 'visible' });
  let status = await dialog.locator('.scan-status').textContent();
  assert.match(status, /파일 1개를 저장하지 못했어요/);
  assert.match(status, /남은 파일 2개는 중단해 아직 가져오지 않았어요/);
  await dialog.getByRole('button', { name: /중단한 파일 이어서 가져오기 \(2개\)/ }).waitFor();

  await page.evaluate(({ bytes, pickedNames }) => {
    const raw = Uint8Array.from(atob(bytes), (character) => character.charCodeAt(0));
    const valid = new File([raw], 'ok.png', { type: 'image/png', lastModified: 111 });
    const original = window.createImageBitmap.bind(window);
    window.createImageBitmap = async (blob, options) => {
      if (pickedNames.includes(blob?.name)) return original(valid, options);
      return original(blob, options);
    };
  }, { bytes: buffer.toString('base64'), pickedNames: ['broken-later.png'] });
  await dialog.locator('[data-retry-failed]').click();
  await dialog.getByRole('button', { name: '완료 · 2장' }).waitFor();
  await dialog.getByRole('button', { name: /중단한 파일 이어서 가져오기 \(2개\)/ }).waitFor();
  assert.equal(await dialog.locator('[data-retry-failed]').isVisible(), false);

  await dialog.getByRole('button', { name: /중단한 파일 이어서 가져오기 \(2개\)/ }).click();
  await dialog.getByRole('button', { name: '완료 · 4장' }).waitFor();
  status = await dialog.locator('.scan-status').textContent();
  assert.match(status, /파일 2개 중 2개를 저장했어요/);

  await dialog.locator('[data-done]').click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-row').first().waitFor();
  assert.equal(await page.locator('.page-row').count(), 4);
});
