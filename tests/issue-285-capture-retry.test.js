import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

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
  const work = await mkdtemp(join(tmpdir(), 'skunk-scan-capture-retry-'));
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

function installTransientFailure(page) {
  return page.evaluate(() => {
    window.__transientFail = true;
    const originalPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (window.__transientFail && this.name === 'documents') {
        throw new DOMException('Transaction inactive', 'TransactionInactiveError');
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

test('keeps captures in retry queue on transient IndexedDB errors and allows retry saving', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  await context.grantPermissions(['camera'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const dialog = await openCameraScanner(page, origin);
  const retrySave = dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' });

  await installTransientFailure(page);
  await dialog.getByRole('button', { name: '촬영' }).click();
  await retrySave.waitFor({ state: 'visible' });
  const statusText = await dialog.locator('.scan-status').textContent();
  assert.match(statusText, /실패한 사진 다시 저장/);
  assert.doesNotMatch(statusText, /저장 공간/);

  await dialog.getByRole('button', { name: '완료' }).click();
  await dialog.locator('[data-discard-confirm]').waitFor({ state: 'visible' });
  assert.match(await dialog.locator('[data-discard-text]').textContent(), /미저장 촬영분 1장이 있어요/);
  await dialog.getByRole('button', { name: '계속 작업' }).click();

  await page.evaluate(() => { window.__transientFail = false; });
  await retrySave.click();
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-done]');
    return button.textContent === '완료 · 1장' && !button.disabled;
  });
  assert.equal(await dialog.locator('.retry-save-row').isHidden(), true);
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-row').first().waitFor();
  assert.equal(await page.locator('.page-row').count(), 1);
  await context.close();
});

test('reports transient capture failures as non-quota failures in close summary when discarded', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  await context.grantPermissions(['camera'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const dialog = await openCameraScanner(page, origin);

  await installTransientFailure(page);
  await dialog.getByRole('button', { name: '촬영' }).click();
  await dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' }).waitFor({ state: 'visible' });

  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.locator('[data-discard-confirm]').waitFor({ state: 'visible' });
  await dialog.getByRole('button', { name: '촬영분 버리기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  const toast = page.locator('#toast');
  await toast.filter({ hasText: '실패한 사진은 보관함에 저장되지 않았어요. 총 1장이에요.' }).waitFor();
  assert.doesNotMatch(await toast.textContent(), /저장 공간/);
  await context.close();
});

async function distinctPhoto(page, label) {
  const base64 = await page.evaluate((text) => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 120;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 160, 120);
    ctx.fillStyle = '#111111';
    ctx.fillText(text, 20, 60);
    return canvas.toDataURL().split(',')[1];
  }, label);
  return { name: `${label}.png`, mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') };
}

test('disables resume-cancelled button while scanner is locked during capture', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  await context.grantPermissions(['camera'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const dialog = await openCameraScanner(page, origin);

  const photos = [
    await distinctPhoto(page, 'one'),
    await distinctPhoto(page, 'two'),
    await distinctPhoto(page, 'three'),
  ];
  await page.evaluate(() => {
    window.__holdCanvasBlob = () => {
      const original = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (...args) {
        HTMLCanvasElement.prototype.toBlob = original;
        window.__releaseBlob = () => original.apply(this, args);
      };
    };
    window.__holdCanvasBlob();
  });

  await dialog.locator('#scan-files').setInputFiles(photos);
  await page.waitForFunction(() => typeof window.__releaseBlob === 'function');
  await dialog.locator('[data-cancel-import]').click();
  await page.evaluate(() => {
    const release = window.__releaseBlob;
    window.__releaseBlob = null;
    release();
  });
  const resumeButton = dialog.locator('[data-resume-cancelled]');
  await resumeButton.waitFor({ state: 'visible' });
  assert.equal(await resumeButton.isDisabled(), false);

  await page.evaluate(() => { window.__holdCanvasBlob(); });
  await dialog.getByRole('button', { name: '촬영' }).click();
  await page.waitForFunction(() => typeof window.__releaseBlob === 'function');
  assert.equal(await resumeButton.isDisabled(), true);

  await page.evaluate(() => {
    const release = window.__releaseBlob;
    window.__releaseBlob = null;
    release();
  });
  await page.waitForFunction(() => !document.querySelector('[data-resume-cancelled]').disabled);
  assert.equal(await resumeButton.isDisabled(), false);
  await context.close();
});

test('commits capture without issuing a follow-up documents store get or queueing a retry', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  await context.grantPermissions(['camera'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const dialog = await openCameraScanner(page, origin);

  await page.evaluate(() => {
    window.__putCount = 0;
    window.__followUpGetCount = 0;
    const originalPut = IDBObjectStore.prototype.put;
    const originalGet = IDBObjectStore.prototype.get;
    window.__restoreIdbMocks = () => {
      IDBObjectStore.prototype.put = originalPut;
      IDBObjectStore.prototype.get = originalGet;
    };
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'documents') window.__putCount += 1;
      return originalPut.apply(this, args);
    };
    IDBObjectStore.prototype.get = function (...args) {
      if (this.name === 'documents' && window.__putCount > 0) {
        window.__followUpGetCount += 1;
        throw new DOMException('Transaction inactive', 'TransactionInactiveError');
      }
      return originalGet.apply(this, args);
    };
  });

  await dialog.getByRole('button', { name: '촬영' }).click();
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-done]');
    return button.textContent === '완료 · 1장' && !button.disabled;
  });
  assert.equal(await dialog.locator('.retry-save-row').isHidden(), true);
  assert.equal(await page.evaluate(() => window.__followUpGetCount), 0);
  await page.evaluate(() => window.__restoreIdbMocks());
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-row').first().waitFor();
  assert.equal(await page.locator('.page-row').count(), 1);
  await context.close();
});

test('appends multiple pages without reloading the full document from IndexedDB', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(origin);
  await page.locator('.hero').getByRole('button', { name: '새 스캔' }).click();
  const dialog = page.getByRole('dialog', { name: '새 스캔' });

  const pageCount = 10;
  const photos = [];
  for (let i = 1; i <= pageCount; i += 1) {
    photos.push(await distinctPhoto(page, `page-${i}`));
  }

  await page.evaluate(() => {
    window.__documentGetKeys = [];
    const originalGet = IDBObjectStore.prototype.get;
    window.__restoreIdbGet = () => {
      IDBObjectStore.prototype.get = originalGet;
    };
    IDBObjectStore.prototype.get = function (key, ...rest) {
      if (this.name === 'documents') window.__documentGetKeys.push(String(key));
      return originalGet.call(this, key, ...rest);
    };
  });

  await dialog.locator('#scan-files').setInputFiles(photos);
  await page.waitForFunction((expected) => {
    const button = document.querySelector('[data-done]');
    return button?.textContent === `완료 · ${expected}장` && !button.disabled;
  }, pageCount);

  const documentGetKeys = await page.evaluate(() => {
    window.__restoreIdbGet();
    return window.__documentGetKeys;
  });
  const reloadKeys = documentGetKeys.filter((key) => !key.endsWith('\0tail'));
  assert.equal(reloadKeys.length, 0);
  assert.ok(documentGetKeys.length <= pageCount - 1);

  await dialog.getByRole('button', { name: `완료 · ${pageCount}장` }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-row').first().waitFor();
  assert.equal(await page.locator('.page-row').count(), pageCount);
  await context.close();
});
