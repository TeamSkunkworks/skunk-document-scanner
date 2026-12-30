import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function pngFile(page, name) {
  const png = await page.evaluate(() => {
    const sheet = document.createElement('canvas');
    sheet.width = 640;
    sheet.height = 480;
    const ctx = sheet.getContext('2d');
    ctx.fillStyle = '#f4f1e8';
    ctx.fillRect(0, 0, 640, 480);
    ctx.fillStyle = '#1c2720';
    ctx.fillRect(48, 36, 544, 408);
    ctx.fillStyle = '#f4f1e8';
    ctx.font = 'bold 42px sans-serif';
    ctx.fillText('PAGE', 80, 120);
    return sheet.toDataURL('image/png').split(',')[1];
  });
  return { name, mimeType: 'image/png', buffer: Buffer.from(png, 'base64') };
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-back-nav-'));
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

test('browser Back from a saved import does not reopen the document', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const kept = await pngFile(page, 'kept.png');
  const finished = await pngFile(page, 'finished.png');
  const held = await pngFile(page, 'held.png');

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.evaluate(() => history.pushState(null, '', location.href));

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const importDialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await importDialog.locator('input[type=file]').setInputFiles(kept);
  await importDialog.getByRole('button', { name: '완료 · 1장' }).waitFor();
  await page.goBack();
  await importDialog.waitFor({ state: 'hidden' });
  const afterBack = await page.evaluate(() => location.hash);
  assert.equal(afterBack.includes('doc='), false);
  await page.locator('.document-card', { hasText: 'kept' }).waitFor();
  await page.locator('.document-card .page-chip', { hasText: '1장' }).waitFor();

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const finishDialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await finishDialog.locator('input[type=file]').setInputFiles(finished);
  await finishDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await finishDialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: 'finished', exact: true }).waitFor();
  await page.locator('.page-preview img').waitFor();
  const opened = await page.evaluate(() => location.hash);
  assert.match(opened, /^#doc=/);

  await page.evaluate(() => {
    const original = window.createImageBitmap.bind(window);
    window.createImageBitmap = (...args) => new Promise((resolve, reject) => {
      window.createImageBitmap = original;
      window.releaseHeldImport = () => original(...args).then(resolve, reject);
    });
  });
  await page.getByRole('button', { name: '사진 추가' }).click();
  const busyDialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await busyDialog.locator('input[type=file]').setInputFiles(held);
  await page.waitForFunction(() => document.querySelector('dialog[open]')?.getAttribute('data-busy') === 'true');
  await page.goBack();
  await page.waitForFunction(() => location.hash.startsWith('#doc='));
  assert.equal(await busyDialog.getAttribute('data-busy'), 'true');
  assert.equal(await page.evaluate(() => location.hash), opened);
  await page.evaluate(() => window.releaseHeldImport());
  await page.waitForFunction(() => !document.querySelector('dialog[open]')?.hasAttribute('data-busy'));
  await busyDialog.getByRole('button', { name: '완료 · 1장' }).waitFor();
  assert.deepEqual(errors, []);
});
