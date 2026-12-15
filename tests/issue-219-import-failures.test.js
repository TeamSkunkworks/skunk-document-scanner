import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from 'vite';
import { describeRemainingImportFailures, importFileKey, mergeImportFailures } from '../src/scanner.js';

function fakeFile(name, size, lastModified) {
  return { name, size, lastModified };
}

function countOccurrences(text, fragment) {
  return text.split(fragment).length - 1;
}

test('mergeImportFailures merges a metadata-only failure with a fingerprint failure for the same file', () => {
  const other = { name: 'other.png', reason: '저장 공간이 부족해요', file: fakeFile('other.png', 2, 20), key: 'sha256:other.png:bbb' };
  const metadataOnly = { name: 'a.png', reason: '사진을 읽지 못했어요', file: fakeFile('a.png', 1, 10) };
  const keyed = { name: 'a.png', reason: '저장 공간이 부족해 저장되지 않았어요', file: fakeFile('a.png', 1, 10), key: 'sha256:a.png:aaa', quota: true };
  assert.deepEqual(mergeImportFailures([metadataOnly, other], [keyed]), [keyed, other]);
  assert.deepEqual(mergeImportFailures([keyed, other], [metadataOnly]), [metadataOnly, other]);
});

test('mergeImportFailures resolves keyed failures by fingerprint and metadata-only failures by metadata', () => {
  const keyed = { name: 'a.png', reason: '저장 공간이 부족해요', file: fakeFile('a.png', 1, 10), key: 'sha256:a.png:aaa', quota: true };
  const other = { name: 'other.png', reason: '저장 공간이 부족해요', file: fakeFile('other.png', 2, 20), key: 'sha256:other.png:bbb' };
  assert.deepEqual(mergeImportFailures([keyed], [], [importFileKey(keyed.file)]), [keyed]);
  assert.deepEqual(mergeImportFailures([keyed], [], [keyed.key]), []);
  const metadataOnly = { name: 'a.png', reason: '사진을 읽지 못했어요', file: fakeFile('a.png', 1, 10) };
  assert.deepEqual(mergeImportFailures([metadataOnly, other], [], [keyed.key, importFileKey(keyed.file)]), [other]);
});

test('mergeImportFailures keeps same-name failures with different fingerprints separate', () => {
  const first = { name: 'same.png', reason: '저장 공간이 부족해요', file: fakeFile('same.png', 7, 70), key: 'sha256:same.png:aaa' };
  const second = { name: 'same.png', reason: '저장 공간이 부족해요', file: fakeFile('same.png', 7, 70), key: 'sha256:same.png:bbb' };
  assert.deepEqual(mergeImportFailures([first], [second]), [first, second]);
  assert.deepEqual(mergeImportFailures([first], [second], [first.key, importFileKey(first.file)]), [second]);
  assert.deepEqual(mergeImportFailures([second], [first], [first.key, importFileKey(first.file)]), [second]);
});

test('mergeImportFailures does not resolve a different-fingerprint failure by another file metadata', () => {
  const saved = { name: 'same.png', reason: '저장 공간이 부족해요', file: fakeFile('same.png', 7, 70), key: 'sha256:same.png:aaa' };
  const failed = { name: 'same.png', reason: '저장 공간이 부족해요', file: fakeFile('same.png', 7, 70), key: 'sha256:same.png:bbb' };
  const resolvedKeys = [saved.key, importFileKey(saved.file)];
  assert.deepEqual(mergeImportFailures([], [failed], resolvedKeys), [failed]);
  assert.deepEqual(mergeImportFailures([failed], [], resolvedKeys), [failed]);
  assert.deepEqual(mergeImportFailures([saved], [], resolvedKeys), []);
  assert.deepEqual(mergeImportFailures([], [saved], resolvedKeys), []);
});

test('describeRemainingImportFailures announces the accumulated failure count only when failures remain', () => {
  assert.equal(describeRemainingImportFailures(0), '');
  assert.equal(describeRemainingImportFailures(1), '아직 저장되지 않은 실패가 1개 남아 있어요.');
  assert.equal(describeRemainingImportFailures(3), '아직 저장되지 않은 실패가 3개 남아 있어요.');
});

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-219-'));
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

async function dropFiles(page, validBytes, specs) {
  await page.evaluate(({ bytes, picked }) => {
    const raw = Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0));
    const make = (spec) => spec.valid
      ? new File([raw], spec.name, { type: spec.type ?? 'image/png', lastModified: spec.lastModified })
      : new File([spec.content ?? ''], spec.name, { type: spec.type ?? 'image/png', lastModified: spec.lastModified });
    const dataTransfer = new DataTransfer();
    for (const spec of picked) dataTransfer.items.add(make(spec));
    document.querySelector('.drop-zone').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  }, { bytes: validBytes, picked: specs });
}

async function waitForStatus(page, fragments) {
  const expected = Array.isArray(fragments) ? fragments : [fragments];
  await page.waitForFunction((items) => {
    const status = document.querySelector('.scan-status')?.textContent ?? '';
    return items.every((item) => status.includes(item));
  }, expected);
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

async function installFingerprintFailure(page, name) {
  await page.evaluate((targetName) => {
    window.__issue219FingerprintFail = true;
    const originalStream = Blob.prototype.stream;
    const originalArrayBuffer = Blob.prototype.arrayBuffer;
    Blob.prototype.stream = function () {
      if (window.__issue219FingerprintFail && this.name === targetName) throw new Error('사진을 읽지 못했어요.');
      return originalStream.call(this);
    };
    Blob.prototype.arrayBuffer = function () {
      if (window.__issue219FingerprintFail && this.name === targetName) return Promise.reject(new Error('사진을 읽지 못했어요.'));
      return originalArrayBuffer.call(this);
    };
  }, name);
}

async function setFingerprintFailure(page, enabled) {
  await page.evaluate((value) => { window.__issue219FingerprintFail = value; }, enabled);
}

async function installQuotaFailure(page) {
  await page.evaluate(() => {
    window.__issue219QuotaFail = true;
    const originalPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (window.__issue219QuotaFail && this.name === 'documents') {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      return originalPut.apply(this, args);
    };
  });
}

async function setQuotaFailure(page, enabled) {
  await page.evaluate((value) => { window.__issue219QuotaFail = value; }, enabled);
}

test('a quota failure kept after a later success is announced in the status and in the close toast', async (t) => {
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

  await installQuotaFailure(page);
  await dropFiles(page, validBytes, [{ name: 'quota.png', valid: true, lastModified: 301 }]);
  await waitForStatus(page, ['저장 공간이 부족해 실패한 사진은 보관함에 저장되지 않았어요', '아직 저장되지 않은 실패가 1개 남아 있어요.']);
  await retry.waitFor({ state: 'visible' });
  assert.equal(countOccurrences(await failuresBox.textContent(), 'quota.png'), 1);

  await setQuotaFailure(page, false);
  await dropFiles(page, validBytes, [{ name: 'ok.png', valid: true, lastModified: 302 }]);
  await waitForStatus(page, ['파일 1개 중 1개', '아직 저장되지 않은 실패가 1개 남아 있어요.']);
  await retry.waitFor({ state: 'visible' });
  assert.equal(countOccurrences(await failuresBox.textContent(), 'quota.png'), 1);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');

  await dialog.locator('[data-done]').click();
  await page.locator('.page-row').first().waitFor();
  await page.waitForFunction(() => document.querySelector('#toast')?.textContent?.includes('저장 공간이 부족해'));
  const toast = await page.locator('#toast').textContent();
  assert.match(toast, /1장을 보관함에 저장했어요/);
  assert.match(toast, /실패한 사진 1장은 저장 공간이 부족해 보관함에 없어요/);
  assert.equal(await page.locator('.page-row').count(), 1);
});

test('metadata-only failures survive a later success and retries that go through bring again', async (t) => {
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

  await installFingerprintFailure(page, 'fp.png');
  await dropFiles(page, validBytes, [{ name: 'note.txt', content: 'hello', type: 'text/plain', lastModified: 401 }]);
  await waitForStatus(page, ['note.txt — 이미지 파일만 가져올 수 있어요.', '아직 저장되지 않은 실패가 1개 남아 있어요.']);
  await retry.waitFor({ state: 'visible' });
  assert.equal(countOccurrences(await failuresBox.textContent(), 'note.txt'), 1);

  await dropFiles(page, validBytes, [{ name: 'fp.png', valid: true, lastModified: 402 }]);
  await waitForStatus(page, ['fp.png — 사진을 읽지 못했어요.', '아직 저장되지 않은 실패가 2개 남아 있어요.']);
  await retry.waitFor({ state: 'visible' });
  assert.equal(countOccurrences(await failuresBox.textContent(), 'note.txt'), 1);
  assert.equal(countOccurrences(await failuresBox.textContent(), 'fp.png'), 1);

  await dropFiles(page, validBytes, [{ name: 'ok.png', valid: true, lastModified: 403 }]);
  await waitForStatus(page, ['파일 1개 중 1개', '아직 저장되지 않은 실패가 2개 남아 있어요.']);
  await retry.waitFor({ state: 'visible' });
  assert.equal(countOccurrences(await failuresBox.textContent(), 'note.txt'), 1);
  assert.equal(countOccurrences(await failuresBox.textContent(), 'fp.png'), 1);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');

  await retry.click();
  await waitForStatus(page, ['파일 2개를 저장하지 못했어요.', '아직 저장되지 않은 실패가 2개 남아 있어요.']);
  await retry.waitFor({ state: 'visible' });
  assert.equal(countOccurrences(await failuresBox.textContent(), 'note.txt'), 1);
  assert.equal(countOccurrences(await failuresBox.textContent(), 'fp.png'), 1);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');

  await setFingerprintFailure(page, false);
  await retry.click();
  await waitForStatus(page, ['파일 2개 중 1개', '아직 저장되지 않은 실패가 1개 남아 있어요.']);
  await retry.waitFor({ state: 'visible' });
  assert.equal(countOccurrences(await failuresBox.textContent(), 'note.txt'), 1);
  assert.equal(countOccurrences(await failuresBox.textContent(), 'fp.png'), 0);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 2장');
});

test('a partial retry keeps the remaining failure and an all-skipped import removes a resolved failure', async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  t.after(async () => { await page.close(); });
  await page.goto(origin, { waitUntil: 'networkidle' });
  const validBytes = await validPngBase64(page);

  await page.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  let dialog = page.getByRole('dialog', { name: '사진 가져오기' });
  await dialog.waitFor({ state: 'visible' });
  await dropFiles(page, validBytes, [{ name: 'already.png', valid: true, lastModified: 501 }]);
  await waitForStatus(page, '파일 1개 중 1개');
  await dialog.locator('[data-done]').click();
  await page.locator('.page-row').first().waitFor();

  await page.getByRole('button', { name: '사진 추가' }).click();
  dialog = page.getByRole('dialog', { name: '사진 가져오기' });
  await dialog.waitFor({ state: 'visible' });
  const retry = dialog.locator('[data-retry-failed]');
  const failuresBox = dialog.locator('[data-import-failures]');

  await dropFiles(page, validBytes, [
    { name: 'retry-a.png', content: 'not-an-image-a', lastModified: 502 },
    { name: 'retry-b.png', content: 'not-an-image-b', lastModified: 503 },
  ]);
  await waitForStatus(page, ['파일 2개를 저장하지 못했어요.', '아직 저장되지 않은 실패가 2개 남아 있어요.']);
  await retry.waitFor({ state: 'visible' });
  assert.equal(countOccurrences(await failuresBox.textContent(), 'retry-a.png'), 1);
  assert.equal(countOccurrences(await failuresBox.textContent(), 'retry-b.png'), 1);

  await stubBrokenDecodeAsValid(page, validBytes, ['retry-a.png']);
  await retry.click();
  await waitForStatus(page, ['파일 2개 중 1개', '아직 저장되지 않은 실패가 1개 남아 있어요.']);
  await retry.waitFor({ state: 'visible' });
  assert.equal(countOccurrences(await failuresBox.textContent(), 'retry-a.png'), 0);
  assert.equal(countOccurrences(await failuresBox.textContent(), 'retry-b.png'), 1);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');

  await installFingerprintFailure(page, 'already.png');
  await dropFiles(page, validBytes, [{ name: 'already.png', valid: true, lastModified: 501 }]);
  await waitForStatus(page, ['already.png — 사진을 읽지 못했어요.', '아직 저장되지 않은 실패가 2개 남아 있어요.']);
  await retry.waitFor({ state: 'visible' });
  assert.equal(countOccurrences(await failuresBox.textContent(), 'already.png'), 1);
  assert.equal(countOccurrences(await failuresBox.textContent(), 'retry-b.png'), 1);

  await setFingerprintFailure(page, false);
  await dropFiles(page, validBytes, [{ name: 'already.png', valid: true, lastModified: 501 }]);
  await waitForStatus(page, ['이미 저장한 파일 1개(already.png)는 다시 추가하지 않았어요.', '아직 저장되지 않은 실패가 1개 남아 있어요.']);
  await retry.waitFor({ state: 'visible' });
  assert.equal(countOccurrences(await failuresBox.textContent(), 'already.png'), 0);
  assert.equal(countOccurrences(await failuresBox.textContent(), 'retry-b.png'), 1);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');

  await stubBrokenDecodeAsValid(page, validBytes, ['retry-b.png']);
  await retry.click();
  await page.waitForFunction(() => {
    const status = document.querySelector('.scan-status')?.textContent ?? '';
    const failures = document.querySelector('[data-import-failures]')?.textContent ?? '';
    return status.includes('파일 1개 중 1개') && failures === '';
  });
  await retry.waitFor({ state: 'hidden' });
  assert.equal(await failuresBox.textContent(), '');
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 2장');

  await dialog.locator('[data-done]').click();
  await page.locator('.page-row').nth(2).waitFor();
  assert.equal(await page.locator('.page-row').count(), 3);
});
