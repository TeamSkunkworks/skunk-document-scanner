import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { importFileKey, partitionImport } from '../src/scanner.js';

function file(name, size, lastModified) {
  return { name, size, lastModified };
}

test('partitionImport deduplicates files within one batch without mutating savedKeys', () => {
  const saved = file('saved.png', 1, 10);
  const first = file('dup.png', 2, 20);
  const second = file('dup.png', 2, 20);
  const unique = file('unique.png', 3, 30);
  const savedKeys = new Set([importFileKey(saved)]);
  const { pending, skipped } = partitionImport([saved, first, unique, second], savedKeys);
  assert.deepEqual(pending, [first, unique]);
  assert.deepEqual(skipped, [saved, second]);
  assert.equal(savedKeys.size, 1);
  assert.equal(savedKeys.has(importFileKey(saved)), true);
  assert.equal(savedKeys.has(importFileKey(first)), false);
  assert.equal(savedKeys.has(importFileKey(unique)), false);
});

test('partitionImport deduplicates using a custom fingerprint keyOf function', () => {
  const a1 = { name: 'a.png', key: 'sha256:same' };
  const a2 = { name: 'a.png', key: 'sha256:same' };
  const b = { name: 'b.png', key: 'sha256:other' };
  const savedKeys = new Set();
  const { pending, skipped } = partitionImport([a1, a2, b, a2], savedKeys, (item) => item.key);
  assert.deepEqual(pending, [a1, b]);
  assert.deepEqual(skipped, [a2, a2]);
  assert.equal(savedKeys.size, 0);
});

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-batch-dup-'));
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

async function dropFiles(page, validBytes, kinds) {
  await page.evaluate(({ bytes, picked }) => {
    const raw = Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0));
    const make = (kind) => kind === 'valid'
      ? new File([raw], 'dup.png', { type: 'image/png', lastModified: 111 })
      : new File(['not-an-image'], 'broken.png', { type: 'image/png', lastModified: 222 });
    const dataTransfer = new DataTransfer();
    for (const kind of picked) dataTransfer.items.add(make(kind));
    const dropZone = document.querySelector('.drop-zone');
    dropZone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  }, { bytes: validBytes, picked: kinds });
}

test('dropping duplicate files in one batch saves once and keeps duplicate failures retryable', async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  t.after(async () => { await page.close(); });
  await page.goto(origin, { waitUntil: 'networkidle' });
  const validBytes = await validPngBase64(page);

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.waitFor({ state: 'visible' });
  const doneText = () => dialog.locator('[data-done]').textContent();
  const statusText = () => dialog.locator('.scan-status').textContent();
  const retry = dialog.locator('[data-retry-failed]');

  await dropFiles(page, validBytes, ['valid', 'valid']);
  await page.waitForFunction(() => {
    const status = document.querySelector('.scan-status')?.textContent ?? '';
    return status.includes('이미 저장한 파일 1개(dup.png)');
  });
  assert.equal(await doneText(), '완료 · 1장');
  assert.match(await statusText(), /파일 1개 중 1개를 저장했어요/);
  assert.match(await statusText(), /이미 저장한 파일 1개\(dup\.png\)는 다시 추가하지 않았어요/);

  await dropFiles(page, validBytes, ['corrupt', 'corrupt']);
  await page.waitForFunction(() => {
    const status = document.querySelector('.scan-status')?.textContent ?? '';
    const button = document.querySelector('[data-retry-failed]');
    return status.includes('파일 1개를 저장하지 못했어요') && button && !button.disabled;
  });
  assert.equal(await doneText(), '완료 · 1장');
  assert.equal((await statusText()).includes('broken.png)는 다시 추가하지 않았어요'), false);
  await retry.waitFor({ state: 'visible' });
  assert.match(await dialog.locator('[data-import-failures]').textContent(), /broken\.png/);
});
