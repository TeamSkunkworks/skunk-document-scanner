import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import {
  formatStorageBytes,
  isQuotaError,
  persistRequestMessage,
  quotaFailureGuidance,
  readStorageStatus,
  requestPersistentStorage,
  storageScannerNote,
  storageStatusCopy,
  summarizeStorage,
} from '../src/storage.js';
import { message } from '../src/ui.js';

test('formats storage bytes and distinguishes usage, quota, persisted and offline state', () => {
  assert.equal(formatStorageBytes(0), '0바이트');
  assert.equal(formatStorageBytes(512), '512바이트');
  assert.equal(formatStorageBytes(1536), '1.5KB');
  assert.equal(formatStorageBytes(224 * 1024 * 1024), '224MB');
  assert.equal(formatStorageBytes(Number.NaN), '알 수 없음');

  const supported = storageStatusCopy({
    estimate: { usage: 224 * 1024 * 1024, quota: 1024 * 1024 * 1024 },
    persisted: false,
    persistSupported: true,
    offlineReady: true,
  });
  assert.match(supported.usageLabel, /224MB/);
  assert.match(supported.usageLabel, /1GB/);
  assert.match(supported.usageLabel, /800MB/);
  assert.match(supported.usageLabel, /22%/);
  assert.equal(supported.persistedLabel, '자동 삭제 방지 꺼짐');
  assert.match(supported.persistedDetail, /자동으로 지울 수 있어요/);
  assert.match(supported.offlineLabel, /오프라인으로 다시 열 준비가 됐어요/);
  assert.equal(supported.canRequestPersist, true);
  assert.match(storageScannerNote({ estimate: { usage: 224 * 1024 * 1024, quota: 1024 * 1024 * 1024 }, persisted: false, persistSupported: true }), /남은 공간 약 800MB/);
  assert.match(storageScannerNote({ estimate: { usage: 224 * 1024 * 1024, quota: 1024 * 1024 * 1024 }, persisted: false, persistSupported: true }), /내보내 백업/);

  const persisted = storageStatusCopy({
    estimate: { usage: 10 * 1024 * 1024, quota: 100 * 1024 * 1024 },
    persisted: true,
    persistSupported: true,
    offlineReady: false,
  });
  assert.equal(persisted.persistedLabel, '자동 삭제 방지 켜짐');
  assert.match(persisted.persistedDetail, /직접 지우면 문서가 사라질 수 있어요/);
  assert.doesNotMatch(persisted.persistedDetail, /삭제되지 않아요|안전하게 보관돼요/);
  assert.match(persisted.offlineLabel, /아직 되지 않았어요/);
  assert.equal(persisted.canRequestPersist, false);
  assert.equal(persisted.exportGuidance.includes('내보내기로'), true);

  const nearFull = summarizeStorage({ estimate: { usage: 950, quota: 1000 } });
  assert.equal(nearFull.nearFull, true);
  assert.match(storageStatusCopy({ estimate: { usage: 950, quota: 1000 } }).warningText, /백업이 끝난 문서만 삭제/);
});

test('keeps storage work available when estimate or persisted state is unsupported or denied', async () => {
  const unknown = storageStatusCopy({});
  assert.match(unknown.usageLabel, /알려주지 않아요/);
  assert.equal(unknown.persistedLabel, '자동 삭제 방지 상태 알 수 없음');
  assert.match(unknown.persistedDetail, /내보내 백업/);
  assert.equal(unknown.canRequestPersist, false);
  assert.equal(unknown.status.supported, false);

  const usageOnly = storageStatusCopy({ estimate: { usage: 2048 } });
  assert.match(usageOnly.usageLabel, /한도는 브라우저가 알려주지 않았어요/);

  const read = await readStorageStatus({
    estimate: async () => ({ usage: 1024, quota: 2048 }),
    persisted: async () => false,
    persist: async () => true,
  }, true);
  assert.equal(read.supported, true);
  assert.equal(read.remaining, 1024);
  assert.equal(read.persisted, false);
  assert.equal(read.offlineReady, true);

  const failedRead = await readStorageStatus({
    estimate: async () => { throw new Error('estimate failed'); },
    persisted: async () => { throw new Error('persisted failed'); },
    persist: async () => true,
  });
  assert.equal(failedRead.usage, null);
  assert.equal(failedRead.persisted, null);
  assert.equal(failedRead.canRequestPersist, true);

  const granted = await requestPersistentStorage({
    estimate: async () => ({ usage: 1024, quota: 2048 }),
    persisted: async () => false,
    persist: async () => true,
  });
  assert.equal(granted.granted, true);
  assert.equal(granted.status.persisted, true);
  assert.match(persistRequestMessage(true), /직접 지우면/);
  assert.match(persistRequestMessage(true), /백업/);

  const denied = await requestPersistentStorage({
    estimate: async () => ({ usage: 1024, quota: 2048 }),
    persisted: async () => false,
    persist: async () => false,
  });
  assert.equal(denied.granted, false);
  assert.equal(denied.status.persisted, false);
  assert.match(persistRequestMessage(false), /계속할 수 있지만/);
  assert.match(persistRequestMessage(false), /내보내 백업/);

  const unsupported = await requestPersistentStorage({});
  assert.equal(unsupported.granted, null);
  assert.equal(unsupported.status.supported, false);
  assert.match(persistRequestMessage(null), /계속할 수 있지만/);
});

test('quota guidance preserves existing documents and explains retry for captures and imports', () => {
  assert.equal(isQuotaError({ name: 'QuotaExceededError' }), true);
  assert.equal(isQuotaError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' }), true);
  assert.equal(isQuotaError({ code: 22 }), true);
  assert.equal(isQuotaError(new Error('quota has been exceeded')), true);
  assert.equal(isQuotaError(new Error('다른 오류')), false);

  for (const kind of ['save', 'capture', 'import']) {
    const guidance = quotaFailureGuidance(kind);
    assert.match(guidance, /이미 저장된 문서는 그대로 있어요/);
    assert.match(guidance, /내보내/);
  }
  assert.match(quotaFailureGuidance('capture'), /이 창을 닫으면 촬영한 사진이 사라질 수 있어요/);
  assert.match(quotaFailureGuidance('capture'), /다시 저장/);
  assert.match(quotaFailureGuidance('import'), /원본 사진 파일이 기기에 있으면 다시 선택해도 돼요/);
  assert.match(message({ name: 'QuotaExceededError' }), /이 화면에서 다시 시도/);
  assert.match(message({ name: 'QuotaExceededError' }), /백업이 끝난 문서만 삭제/);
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

async function startApp(t, camera = false) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-scan-storage-'));
  const outDir = join(work, 'site');
  const feed = camera ? join(work, 'document.y4m') : null;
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
  await Promise.all([build({ logLevel: 'error', build: { outDir, emptyOutDir: true } }), feed && videoFixture(feed)]);
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium({
    args: feed ? ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${feed}`] : [],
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

function installAsyncQuotaFailure(page, errorName = 'QuotaExceededError') {
  return page.evaluate((name) => {
    window.__asyncQuotaFail = true;
    window.__asyncQuotaAborts = 0;
    const originalPut = IDBObjectStore.prototype.put;
    const sabotagedTransactions = new WeakSet();
    IDBObjectStore.prototype.put = function (...args) {
      const request = originalPut.apply(this, args);
      const transaction = this.transaction;
      if (window.__asyncQuotaFail && this.name === 'documents' && transaction && !sabotagedTransactions.has(transaction)) {
        sabotagedTransactions.add(transaction);
        const abortWithQuotaError = () => {
          window.__asyncQuotaAborts += 1;
          Object.defineProperty(transaction, 'error', {
            configurable: true,
            value: new DOMException('quota exceeded', name),
          });
          transaction.abort();
        };
        request.addEventListener('success', abortWithQuotaError);
      }
      return request;
    };
  }, errorName);
}

async function storedSummaries(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction('summaries').objectStore('summaries').getAll();
        request.onsuccess = () => resolve(request.result.map(({ id, title, pageCount, revision }) => ({ id, title, pageCount, revision })));
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  });
}

test('shows storage panel before work, requests persistence, and keeps imports working when unsupported', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t);

  const supportedContext = await browser.newContext();
  await supportedContext.addInitScript(() => {
    let persisted = false;
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: async () => ({ usage: 224 * 1024 * 1024, quota: 1024 * 1024 * 1024 }),
        persisted: async () => persisted,
        persist: async () => {
          persisted = true;
          window.__persistRequested = true;
          return true;
        },
      },
    });
  });
  const supportedPage = await supportedContext.newPage();
  await supportedPage.goto(origin);
  await supportedPage.getByRole('heading', { name: '내 보관함' }).waitFor();
  await supportedPage.waitForFunction(() => document.querySelector('[data-storage-panel]')?.textContent.includes('224MB'));
  const panel = supportedPage.locator('[data-storage-panel]');
  const panelText = await panel.textContent();
  assert.match(panelText, /1GB/);
  assert.match(panelText, /800MB/);
  assert.match(panelText, /자동 삭제 방지 꺼짐/);
  assert.match(panelText, /문서가 오래 보관되는 것은 별개/);
  assert.equal(await supportedPage.locator('[data-local]').first().textContent(), '이 브라우저에 저장');
  await supportedPage.getByRole('button', { name: '지속 저장 요청하기' }).click();
  await supportedPage.waitForFunction(() => document.querySelector('[data-storage-panel]')?.textContent.includes('자동 삭제 방지 켜짐'));
  assert.equal(await supportedPage.evaluate(() => window.__persistRequested), true);
  const afterText = await panel.textContent();
  assert.match(afterText, /자동 삭제 방지를 켰어요/);
  assert.match(afterText, /직접 지우면 문서가 사라질 수 있어요/);
  assert.doesNotMatch(afterText, /삭제되지 않아요|안전하게 보관돼요/);
  await supportedContext.close();

  const unsupportedContext = await browser.newContext();
  await unsupportedContext.addInitScript(() => {
    Object.defineProperty(navigator, 'storage', { configurable: true, value: {} });
  });
  const unsupportedPage = await unsupportedContext.newPage();
  await unsupportedPage.goto(origin);
  await unsupportedPage.getByRole('heading', { name: '내 보관함' }).waitFor();
  await unsupportedPage.waitForFunction(() => document.querySelector('[data-storage-panel]')?.textContent.includes('알려주지 않아요'));
  const unsupportedPanelText = await unsupportedPage.locator('[data-storage-panel]').textContent();
  assert.match(unsupportedPanelText, /자동 삭제 방지 상태 알 수 없음/);
  assert.match(unsupportedPanelText, /내보내기로 PDF나 JPG 파일로 백업/);
  assert.equal(await unsupportedPage.getByRole('button', { name: '지속 저장 요청하기' }).count(), 0);
  await unsupportedPage.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = unsupportedPage.getByRole('dialog', { name: '사진·PDF 가져오기' });
  const file = {
    name: 'unsupported.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };
  await dialog.locator('input[type=file]').setInputFiles(file);
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await unsupportedPage.getByRole('heading', { name: 'unsupported' }).waitFor();
  await unsupportedContext.close();
});

test('quota failure on import keeps failed photos for retry and leaves existing documents unchanged', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(origin);
  const photo = await readFile(new URL('../public/scan-512.png', import.meta.url));

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  let dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.locator('input[type=file]').setInputFiles({ name: 'existing.png', mimeType: 'image/png', buffer: photo });
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await page.getByRole('heading', { name: 'existing' }).waitFor();
  await page.locator('.back-link').click();
  await page.getByRole('button', { name: /existing/ }).waitFor();

  await installQuotaFailure(page);
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.locator('input[type=file]').setInputFiles([
    { name: 'second.png', mimeType: 'image/png', buffer: photo },
    { name: 'third.png', mimeType: 'image/png', buffer: photo },
  ]);
  await dialog.getByText(/저장 공간이 부족해 실패한 사진은 보관함에 저장되지 않았어요/).waitFor();
  const retry = dialog.getByRole('button', { name: '실패한 파일만 다시 시도' });
  await retry.waitFor();
  assert.match(await dialog.locator('.scan-status').textContent(), /이미 저장된 문서는 그대로 있어요/);
  assert.match(await dialog.locator('.scan-status').textContent(), /원본 사진 파일이 기기에 있으면 다시 선택해도 돼요/);
  assert.equal(await dialog.locator('[data-done]').textContent(), '닫기');

  await page.evaluate(() => { window.__quotaFail = false; });
  await retry.click();
  await dialog.getByRole('button', { name: '완료 · 2장' }).waitFor();
  await dialog.getByRole('button', { name: '완료 · 2장' }).click();
  await page.getByRole('heading', { name: 'second' }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 2);

  await page.locator('.back-link').click();
  await page.getByRole('button', { name: /existing/ }).click();
  await page.getByRole('heading', { name: 'existing' }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 1);
  await page.close();
});

test('quota failure on camera capture keeps the captured photo in the scanner for retry', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t, true);
  const context = await browser.newContext();
  await context.grantPermissions(['camera'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(origin);
  await installQuotaFailure(page);

  await page.locator('.hero').getByRole('button', { name: '새 스캔' }).click();
  const dialog = page.getByRole('dialog', { name: '새 스캔' });
  await dialog.getByRole('button', { name: '카메라 켜기' }).click();
  await page.waitForFunction(() => !document.querySelector('[data-shutter]')?.disabled);
  await dialog.getByRole('button', { name: '촬영' }).click();
  await dialog.getByText(/이 창을 닫으면 촬영한 사진이 사라질 수 있어요/).waitFor();
  const retry = dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' });
  await retry.waitFor();
  assert.match(await dialog.locator('.scan-status').textContent(), /이미 저장된 문서는 그대로 있어요/);

  await page.evaluate(() => { window.__quotaFail = false; });
  await retry.click();
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await page.locator('.page-row').first().waitFor();
  assert.equal(await page.locator('.page-row').count(), 1);
  await context.close();
});

test('async quota failure on import aborts the transaction and leaves the existing document unchanged', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(origin);
  const photo = await readFile(new URL('../public/scan-512.png', import.meta.url));

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  let dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.locator('input[type=file]').setInputFiles({ name: 'existing.png', mimeType: 'image/png', buffer: photo });
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await page.getByRole('heading', { name: 'existing' }).waitFor();
  await page.locator('.page-row').first().waitFor();
  assert.equal(await page.locator('.page-row').count(), 1);

  await installAsyncQuotaFailure(page, 'NS_ERROR_DOM_QUOTA_REACHED');
  await page.getByRole('button', { name: '사진 추가' }).click();
  dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.locator('input[type=file]').setInputFiles([
    { name: 'second.png', mimeType: 'image/png', buffer: photo },
    { name: 'third.png', mimeType: 'image/png', buffer: photo },
  ]);
  await dialog.getByText(/저장 공간이 부족해 실패한 사진은 보관함에 저장되지 않았어요/).waitFor();
  const retry = dialog.getByRole('button', { name: '실패한 파일만 다시 시도' });
  await retry.waitFor();
  assert.equal(await retry.isEnabled(), true);
  assert.match(await dialog.locator('.scan-status').textContent(), /이미 저장된 문서는 그대로 있어요/);
  assert.match(await dialog.locator('.scan-status').textContent(), /원본 사진 파일이 기기에 있으면 다시 선택해도 돼요/);
  assert.match(await dialog.locator('[data-import-failures]').textContent(), /second\.png/);
  assert.match(await dialog.locator('[data-import-failures]').textContent(), /third\.png/);

  const storedAfterFailure = await storedSummaries(page);
  assert.deepEqual(storedAfterFailure.map(({ title, pageCount }) => ({ title, pageCount })), [{ title: 'existing', pageCount: 1 }]);

  await page.evaluate(() => { window.__asyncQuotaFail = false; });
  await retry.click();
  await dialog.getByRole('button', { name: '완료 · 2장' }).waitFor();
  await dialog.getByRole('button', { name: '완료 · 2장' }).click();
  await page.locator('.page-row').nth(2).waitFor();
  assert.equal(await page.locator('.page-row').count(), 3);

  const storedAfterRetry = await storedSummaries(page);
  assert.deepEqual(storedAfterRetry.map(({ title, pageCount }) => ({ title, pageCount })), [{ title: 'existing', pageCount: 3 }]);
  await page.close();
});

test('camera capture retry that fails again keeps the photo queued and releases the scanner lock', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t, true);
  const context = await browser.newContext();
  await context.grantPermissions(['camera'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(origin);
  await installAsyncQuotaFailure(page);

  await page.locator('.hero').getByRole('button', { name: '새 스캔' }).click();
  const dialog = page.getByRole('dialog', { name: '새 스캔' });
  await dialog.getByRole('button', { name: '카메라 켜기' }).click();
  await page.waitForFunction(() => !document.querySelector('[data-shutter]')?.disabled);
  await dialog.getByRole('button', { name: '촬영' }).click();
  await dialog.getByText(/이 창을 닫으면 촬영한 사진이 사라질 수 있어요/).waitFor();
  const retry = dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' });
  await retry.waitFor();
  assert.equal(await retry.isEnabled(), true);
  assert.equal(await dialog.locator('[data-done]').isEnabled(), true);
  assert.equal(await page.evaluate(() => window.__asyncQuotaAborts), 1);
  assert.deepEqual(await storedSummaries(page), []);

  await retry.click();
  await page.waitForFunction(() => window.__asyncQuotaAborts === 2);
  await page.waitForFunction(() => {
    const retryButton = document.querySelector('[data-retry-save]');
    const shutter = document.querySelector('[data-shutter]');
    const done = document.querySelector('[data-done]');
    return !retryButton?.disabled
      && !shutter?.disabled
      && !done?.disabled
      && document.querySelector('.scan-status')?.textContent.includes('저장 공간이 부족해 촬영한 사진이 보관함에 저장되지 않았어요');
  });
  assert.equal(await retry.isEnabled(), true);
  assert.equal(await retry.textContent(), '실패한 사진 다시 저장 (1장)');
  assert.equal(await dialog.getByRole('button', { name: '촬영' }).isEnabled(), true);
  assert.equal(await dialog.locator('[data-done]').isEnabled(), true);
  assert.match(await dialog.locator('.scan-status').textContent(), /이미 저장된 문서는 그대로 있어요/);
  assert.match(await dialog.locator('.scan-status').textContent(), /이 창을 닫으면 촬영한 사진이 사라질 수 있어요/);
  assert.deepEqual(await storedSummaries(page), []);

  await page.evaluate(() => { window.__asyncQuotaFail = false; });
  await retry.click();
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await page.locator('.page-row').first().waitFor();
  assert.equal(await page.locator('.page-row').count(), 1);
  assert.deepEqual((await storedSummaries(page)).map(({ pageCount }) => pageCount), [1]);
  await context.close();
});
