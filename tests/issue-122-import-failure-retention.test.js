import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from 'vite';
import { mergeImportFailures } from '../src/scanner.js';

function fakeFile(name, size, lastModified) {
  return { name, size, lastModified };
}

test('mergeImportFailures keeps an unresolved failure when a later batch saves another file', () => {
  const failedA = { name: 'a.png', reason: '저장 공간이 부족해요', file: fakeFile('a.png', 1, 10), key: 'sha256:a.png:aaa' };
  assert.deepEqual(mergeImportFailures([failedA], [], ['sha256:b.png:bbb']), [failedA]);
});

test('mergeImportFailures removes only the failures resolved by a later batch', () => {
  const failedA = { name: 'a.png', reason: '저장 공간이 부족해요', file: fakeFile('a.png', 1, 10), key: 'sha256:a.png:aaa' };
  const failedC = { name: 'c.png', reason: '저장 공간이 부족해요', file: fakeFile('c.png', 3, 30), key: 'sha256:c.png:ccc' };
  assert.deepEqual(mergeImportFailures([failedA, failedC], [], new Set([failedA.key])), [failedC]);
});

test('mergeImportFailures replaces a repeated failure once and appends new failures in order', () => {
  const previousA = { name: 'a.png', reason: '이전 이유', file: fakeFile('a.png', 1, 10), key: 'sha256:a.png:aaa', quota: true };
  const nextA = { name: 'a.png', reason: '새 이유', file: fakeFile('a.png', 1, 10), key: 'sha256:a.png:aaa' };
  const failedC = { name: 'c.png', reason: '저장 공간이 부족해요', file: fakeFile('c.png', 3, 30), key: 'sha256:c.png:ccc' };
  assert.deepEqual(mergeImportFailures([previousA], [nextA, failedC]), [nextA, failedC]);
});

test('mergeImportFailures deduplicates failures that only carry file metadata', () => {
  const first = { name: 'broken.png', reason: '이전 이유', file: fakeFile('broken.png', 7, 70) };
  const second = { name: 'broken.png', reason: '새 이유', file: fakeFile('broken.png', 7, 70) };
  assert.deepEqual(mergeImportFailures([first], [second]), [second]);
});

test('mergeImportFailures removes a metadata-only failure when its file metadata is resolved', () => {
  const failed = { name: 'broken.png', reason: '읽지 못했어요', file: fakeFile('broken.png', 7, 70) };
  assert.deepEqual(mergeImportFailures([failed], [], [`${failed.file.name}\0${failed.file.size}\0${failed.file.lastModified}`]), []);
});

test('mergeImportFailures keeps same-name failures with different fingerprints separate', () => {
  const first = { name: 'same.png', reason: '저장 공간이 부족해요', file: fakeFile('same.png', 7, 70), key: 'sha256:same.png:aaa' };
  const second = { name: 'same.png', reason: '저장 공간이 부족해요', file: fakeFile('same.png', 7, 70), key: 'sha256:same.png:bbb' };
  assert.deepEqual(mergeImportFailures([first], [second]), [first, second]);
});

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-import-failure-retention-'));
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

async function dropFiles(page, validBytes, files) {
  await page.evaluate(({ bytes, picked }) => {
    const raw = Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0));
    const make = (spec) => spec.valid
      ? new File([raw], spec.name, { type: 'image/png', lastModified: spec.lastModified })
      : new File([spec.content], spec.name, { type: 'image/png', lastModified: spec.lastModified });
    const dataTransfer = new DataTransfer();
    for (const spec of picked) dataTransfer.items.add(make(spec));
    document.querySelector('.drop-zone').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  }, { bytes: validBytes, picked: files });
}

async function stubBrokenDecodeAsValid(page, validBytes, names) {
  await page.evaluate(({ bytes, pickedNames }) => {
    const raw = Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0));
    const valid = new File([raw], 'ok.png', { type: 'image/png', lastModified: 111 });
    const original = window.createImageBitmap.bind(window);
    window.createImageBitmap = async (blob, options) => {
      if (pickedNames.includes(blob?.name)) return original(valid, options);
      return original(blob, options);
    };
  }, { bytes: validBytes, pickedNames: names });
}

test('a later successful import keeps earlier failures until retry saves each once without duplicating the saved file', async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  t.after(async () => { await page.close(); });
  await page.goto(origin, { waitUntil: 'networkidle' });
  const validBytes = await validPngBase64(page);

  await page.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진 가져오기' });
  await dialog.waitFor({ state: 'visible' });
  const retry = dialog.locator('[data-retry-failed]');
  const failuresBox = dialog.locator('[data-import-failures]');
  const countOccurrences = (text, fragment) => text.split(fragment).length - 1;

  await dropFiles(page, validBytes, [{ name: 'broken-a.png', content: 'not-an-image-a', lastModified: 221 }]);
  await page.waitForFunction(() => document.querySelector('.scan-status')?.textContent.includes('파일 1개를 저장하지 못했어요'));
  await retry.waitFor({ state: 'visible' });
  assert.equal(countOccurrences(await failuresBox.textContent(), 'broken-a.png'), 1);

  await dropFiles(page, validBytes, [{ name: 'ok.png', valid: true, lastModified: 111 }]);
  await page.waitForFunction(() => document.querySelector('.scan-status')?.textContent.includes('파일 1개 중 1개'));
  await retry.waitFor({ state: 'visible' });
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');
  assert.equal(countOccurrences(await failuresBox.textContent(), 'broken-a.png'), 1);

  await dropFiles(page, validBytes, [{ name: 'broken-b.png', content: 'not-an-image-b', lastModified: 222 }]);
  await page.waitForFunction(() => document.querySelector('[data-import-failures]')?.textContent.includes('broken-b.png'));
  await retry.waitFor({ state: 'visible' });
  const failuresAfterSecondFailure = await failuresBox.textContent();
  assert.equal(countOccurrences(failuresAfterSecondFailure, 'broken-a.png'), 1);
  assert.equal(countOccurrences(failuresAfterSecondFailure, 'broken-b.png'), 1);

  await stubBrokenDecodeAsValid(page, validBytes, ['broken-a.png', 'broken-b.png']);
  await retry.click();
  await page.waitForFunction(() => document.querySelector('.scan-status')?.textContent.includes('파일 2개 중 2개'));
  await retry.waitFor({ state: 'hidden' });
  assert.equal(await failuresBox.textContent(), '');
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 3장');

  await dialog.locator('[data-done]').click();
  await page.locator('.page-row').first().waitFor();
  assert.equal(await page.locator('.page-row').count(), 3);
});
