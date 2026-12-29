import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { describeImportResult, describeSkippedImport, importFileKey, partitionImport, renderImportFailures } from '../src/scanner.js';

function file(name, size, lastModified) {
  return { name, size, lastModified };
}

test('partitionImport skips saved keys and keeps pending order', () => {
  const files = [file('a.jpg', 1, 10), file('b.jpg', 2, 20), file('c.jpg', 3, 30)];
  const savedKeys = new Set([importFileKey(files[1])]);
  const { pending, skipped } = partitionImport(files, savedKeys);
  assert.deepEqual(pending.map((item) => item.name), ['a.jpg', 'c.jpg']);
  assert.deepEqual(skipped.map((item) => item.name), ['b.jpg']);
});

test('book result states file count and page count separately', () => {
  const text = describeImportResult({
    mode: 'book',
    attempted: 2,
    savedFiles: 2,
    failed: [],
    pageCount: 4,
  });
  assert.match(text, /파일 2/);
  assert.match(text, /페이지 4/);
  assert.equal(text.includes('4개 파일을 저장'), false);
  assert.equal(text.includes('4장 파일'), false);
  assert.equal(text.includes('2장 파일'), false);
});

test('mixed run names the failed file and escapes markup', () => {
  const name = '<img onerror=alert(1)>';
  const reason = '이미지를 열 수 없습니다';
  const text = describeImportResult({
    mode: 'document',
    attempted: 3,
    savedFiles: 2,
    failed: [{ name: 'a.jpg', reason }],
    pageCount: 4,
  });
  assert.match(text, /파일 3개 중 2개/);
  assert.match(text, /페이지 4장/);
  assert.match(text, /a\.jpg — 이미지를 열 수 없습니다/);
  assert.equal(text.includes('4개 파일을 저장'), false);
  const html = renderImportFailures([{ name, reason }]);
  assert.match(html, /&lt;img onerror=alert\(1\)&gt;/);
  assert.equal(html.includes('<img'), false);
  assert.equal(renderImportFailures([]), '');
});

test('zero successes do not claim files were saved', () => {
  const text = describeImportResult({
    mode: 'document',
    attempted: 1,
    savedFiles: 0,
    failed: [{ name: 'bad.png', reason: '이미지 파일만 가져올 수 있어요.' }],
    pageCount: 0,
  });
  assert.equal(/저장했어요/.test(text), false);
  assert.match(text, /bad\.png — 이미지 파일만 가져올 수 있어요\./);
});

test('retry planning keeps only the failed file after a success key is recorded', () => {
  const saved = file('ok.jpg', 10, 1);
  const failed = file('bad.jpg', 11, 2);
  const savedKeys = new Set([importFileKey(saved)]);
  const original = [saved, failed];
  const { pending, skipped } = partitionImport([...original, failed], savedKeys);
  assert.deepEqual(pending, [failed]);
  assert.deepEqual(skipped, [saved, failed]);
  assert.deepEqual(partitionImport(original, savedKeys).pending, [failed]);
});

test('book mode with no successes does not add a zero page phrase', () => {
  const text = describeImportResult({
    mode: 'book',
    attempted: 1,
    savedFiles: 0,
    failed: [{ name: 'broken.png', reason: '이미지를 열 수 없습니다.' }],
    pageCount: 0,
  });
  assert.equal(text.includes('페이지 0장'), false);
  assert.match(text, /파일 1개를 저장하지 못했어요\./);
});

test('skipped summary names the skipped files', () => {
  assert.equal(describeSkippedImport([]), '');
  assert.equal(
    describeSkippedImport([{ name: 'ok.png' }]),
    '이미 저장한 파일 1개(ok.png)는 다시 추가하지 않았어요.',
  );
  assert.match(describeSkippedImport([{ name: 'a.png' }, { name: 'b.png' }]), /2개\(a\.png, b\.png\)/);
});

test('duplicate keys inside one batch keep only the first pending', () => {
  const picked = file('same.png', 7, 70);
  const { pending, skipped } = partitionImport([picked, picked], new Set());
  assert.deepEqual(pending, [picked]);
  assert.deepEqual(skipped, [picked]);
});

test('a later failure does not drop an earlier success key', () => {
  const first = file('first.jpg', 4, 40);
  const failed = file('mid.jpg', 5, 50);
  const third = file('last.jpg', 6, 60);
  const savedKeys = new Set([importFileKey(first)]);
  const { pending, skipped } = partitionImport([first, failed, third], savedKeys);
  assert.deepEqual(skipped, [first]);
  assert.deepEqual(pending, [failed, third]);
  assert.equal(savedKeys.has(importFileKey(first)), true);
  assert.equal(savedKeys.has(importFileKey(failed)), false);
});

async function startRetryApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-import-retry-'));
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

async function dropImport(page, validBytes, kinds) {
  await page.evaluate(({ bytes, picked }) => {
    const raw = Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0));
    const make = (kind) => kind === 'valid'
      ? new File([raw], 'ok.png', { type: 'image/png', lastModified: 111 })
      : new File(['not-an-image'], 'broken.png', { type: 'image/png', lastModified: 222 });
    const dataTransfer = new DataTransfer();
    for (const kind of picked) dataTransfer.items.add(make(kind));
    const dropZone = document.querySelector('.drop-zone');
    dropZone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  }, { bytes: validBytes, picked: kinds });
}

async function waitForStatus(page, fragment) {
  const expected = Array.isArray(fragment) ? fragment : [fragment];
  await page.waitForFunction((fragments) => {
    const status = document.querySelector('.scan-status')?.textContent ?? '';
    const retry = document.querySelector('[data-retry-failed]');
    return fragments.every((item) => status.includes(item)) && retry && !retry.disabled;
  }, expected);
}

test('mixed import shows the failed file, retry keeps prior failures, and successes are never duplicated', async (t) => {
  const { browser, origin } = await startRetryApp(t);
  const page = await browser.newPage();
  t.after(async () => { await page.close(); });
  await page.goto(origin, { waitUntil: 'networkidle' });
  const validBytes = await validPngBase64(page);

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.waitFor({ state: 'visible' });
  const retry = dialog.locator('[data-retry-failed]');
  const failuresBox = dialog.locator('[data-import-failures]');
  const doneText = () => dialog.locator('[data-done]').textContent();

  await dropImport(page, validBytes, ['valid', 'corrupt']);
  await waitForStatus(page, '파일 2개 중 1개');
  assert.equal(await doneText(), '완료 · 1장');
  await retry.waitFor({ state: 'visible' });
  assert.match(await failuresBox.textContent(), /broken\.png/);

  await retry.click();
  await waitForStatus(page, '파일 1개를 저장하지 못했어요');
  assert.equal(await doneText(), '완료 · 1장');
  await retry.waitFor({ state: 'visible' });
  assert.match(await failuresBox.textContent(), /broken\.png/);

  await dropImport(page, validBytes, ['valid']);
  await waitForStatus(page, '이미 저장한 파일 1개(ok.png)');
  assert.equal(await doneText(), '완료 · 1장');
  await retry.waitFor({ state: 'visible' });
  assert.match(await failuresBox.textContent(), /broken\.png/);

  await dropImport(page, validBytes, ['valid', 'corrupt']);
  await waitForStatus(page, ['파일 1개를 저장하지 못했어요', '이미 저장한 파일 1개(ok.png)는 다시 추가하지 않았어요']);
  assert.equal(await doneText(), '완료 · 1장');
  await retry.waitFor({ state: 'visible' });
  assert.match(await failuresBox.textContent(), /broken\.png/);
});
