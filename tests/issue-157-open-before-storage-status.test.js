import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { readStorageStatus, storageScannerNote, storageStatusCopy, summarizeStorage } from '../src/storage.js';

test('pending storage read is summarized as checking without offering persistence', () => {
  const pending = summarizeStorage({ loading: true, persisted: false, persistSupported: true });
  assert.equal(pending.loading, true);
  assert.equal(pending.canRequestPersist, false);
  const copy = storageStatusCopy({ loading: true, persisted: false, persistSupported: true });
  assert.match(copy.usageLabel, /확인하는 중/);
  assert.equal(copy.persistedLabel, '자동 삭제 방지 상태 확인 중…');
  assert.match(copy.compactUsage, /확인 중/);
  assert.match(storageScannerNote({ loading: true }), /확인 중/);
  assert.equal(summarizeStorage({}).loading, false);
  assert.match(storageStatusCopy({}).usageLabel, /알려주지 않아요/);
});

test('reads estimate and persisted concurrently while either response is held', async () => {
  let releaseEstimate;
  let releasePersisted;
  let persistedCalled = false;
  const estimatePromise = new Promise((resolve) => { releaseEstimate = resolve; });
  const persistedPromise = new Promise((resolve) => { releasePersisted = resolve; });
  const reading = readStorageStatus({
    estimate: () => estimatePromise,
    persisted: async () => {
      persistedCalled = true;
      return persistedPromise;
    },
    persist: async () => true,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(persistedCalled, true);
  releasePersisted(false);
  releaseEstimate({ usage: 1024, quota: 2048 });
  const read = await reading;
  assert.equal(read.loading, false);
  assert.equal(read.remaining, 1024);
  assert.equal(read.persisted, false);
});

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-scan-held-storage-'));
  const outDir = join(work, 'site');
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
  await build({ logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  return { browser, origin };
}

test('opens an existing library and document while estimate or persisted is held, then updates only storage status', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  await context.addInitScript(() => {
    const held = (key) => {
      try {
        return sessionStorage.getItem(key) === '1';
      } catch {
        return false;
      }
    };
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: async () => {
          window.__estimateCalled157 = true;
          if (held('holdEstimate157')) {
            return await new Promise((resolve) => { window.__releaseEstimate157 = resolve; });
          }
          return { usage: 224 * 1024 * 1024, quota: 1024 * 1024 * 1024 };
        },
        persisted: async () => {
          window.__persistedCalled157 = true;
          if (held('holdPersisted157')) {
            return await new Promise((resolve) => { window.__releasePersisted157 = () => resolve(false); });
          }
          return false;
        },
        persist: async () => true,
      },
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(origin);
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  const photo = await readFile(new URL('../public/scan-512.png', import.meta.url));
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.locator('input[type=file]').setInputFiles({ name: 'existing.png', mimeType: 'image/png', buffer: photo });
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await page.getByRole('heading', { name: 'existing' }).waitFor();
  await page.locator('.page-row').first().waitFor();

  await page.evaluate(() => sessionStorage.setItem('holdEstimate157', '1'));
  await page.reload();
  await page.getByRole('heading', { name: 'existing' }).waitFor();
  assert.equal(await page.evaluate(() => window.__estimateCalled157), true);
  assert.equal(await page.locator('.page-row').count(), 1);

  await page.goto(`${origin}/?held157=library`);
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await page.getByRole('button', { name: /existing/ }).waitFor();
  const heldPanelText = await page.locator('[data-storage-panel]').textContent();
  assert.match(heldPanelText, /확인하는 중/);
  assert.doesNotMatch(heldPanelText, /224MB/);

  await page.evaluate(() => {
    sessionStorage.removeItem('holdEstimate157');
    window.__releaseEstimate157?.({ usage: 224 * 1024 * 1024, quota: 1024 * 1024 * 1024 });
  });
  await page.waitForFunction(() => document.querySelector('[data-storage-panel]')?.textContent.includes('224MB'));
  const releasedPanelText = await page.locator('[data-storage-panel]').textContent();
  assert.match(releasedPanelText, /자동 삭제 방지 꺼짐/);
  assert.doesNotMatch(releasedPanelText, /확인하는 중/);
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();

  await page.evaluate(() => sessionStorage.setItem('holdPersisted157', '1'));
  await page.goto(`${origin}/?held157=persisted`);
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await page.getByRole('button', { name: /existing/ }).waitFor();
  const persistedHeldPanelText = await page.locator('[data-storage-panel]').textContent();
  assert.match(persistedHeldPanelText, /확인하는 중/);

  await page.evaluate(() => {
    sessionStorage.removeItem('holdPersisted157');
    window.__releasePersisted157?.();
  });
  await page.waitForFunction(() => document.querySelector('[data-storage-panel]')?.textContent.includes('자동 삭제 방지 꺼짐'));
  assert.match(await page.locator('[data-storage-panel]').textContent(), /224MB/);

  await page.getByRole('button', { name: /existing/ }).click();
  await page.getByRole('heading', { name: 'existing' }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 1);
  await context.close();
});
