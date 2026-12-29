import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { quotaFailureGuidance, storageStatusCopy, summarizeStorage } from '../src/storage.js';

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
  const work = await mkdtemp(join(tmpdir(), 'skunk-scan-issue-99-'));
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

test('omits 0% usage when quota is zero and aligns nearFull with rounded 90%', () => {
  const zeroQuota = storageStatusCopy({ estimate: { usage: 0, quota: 0 } });
  assert.equal(zeroQuota.status.percentUsed, null);
  assert.equal(zeroQuota.status.nearFull, false);
  assert.equal(zeroQuota.warning, false);
  assert.doesNotMatch(zeroQuota.usageLabel, /0% 사용/);
  assert.doesNotMatch(zeroQuota.usageLabel, /% 사용/);
  assert.match(zeroQuota.usageLabel, /남은 공간 약 0바이트/);

  const nonZeroWithZeroQuota = storageStatusCopy({ estimate: { usage: 1024, quota: 0 } });
  assert.equal(nonZeroWithZeroQuota.status.percentUsed, null);
  assert.doesNotMatch(nonZeroWithZeroQuota.usageLabel, /% 사용/);

  const roundedToNinety = storageStatusCopy({ estimate: { usage: 896, quota: 1000 } });
  assert.match(roundedToNinety.usageLabel, /90% 사용/);
  assert.equal(roundedToNinety.status.nearFull, true);
  assert.equal(roundedToNinety.warning, true);
  assert.notEqual(roundedToNinety.warningText, '');

  const halfToNinety = summarizeStorage({ estimate: { usage: 895, quota: 1000 } });
  assert.equal(halfToNinety.nearFull, true);

  const roundedToEightyNine = storageStatusCopy({ estimate: { usage: 894, quota: 1000 } });
  assert.match(roundedToEightyNine.usageLabel, /89% 사용/);
  assert.equal(roundedToEightyNine.status.nearFull, false);
  assert.equal(roundedToEightyNine.warning, false);
});

test('import quota failure guidance matches in-dialog retry flow', () => {
  const guidance = quotaFailureGuidance('import');
  assert.doesNotMatch(guidance, /이 창에서는 실패한 사진을 다시 저장할 수 없으니/);
  assert.match(guidance, /이 창에서 “실패한 파일만 다시 시도”를 눌러 주세요/);
  assert.match(guidance, /이미 저장된 문서는 그대로 있어요/);
  assert.match(guidance, /내보내/);
  assert.match(guidance, /원본 사진 파일이 기기에 있으면 다시 선택해도 돼요/);
});

test('refreshes library usage and warnings after deleting pages and documents', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.addInitScript(() => {
    window.estimatedUsage = 960;
    Object.defineProperty(navigator.storage, 'estimate', {
      value: async () => ({ usage: window.estimatedUsage, quota: 1000 }),
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(origin);

  const panel = page.locator('[data-storage-panel]');
  const warning = panel.locator('.storage-warning');
  const checkUsage = async (percent, nearFull) => {
    await panel.locator('.storage-summary-line', { hasText: new RegExp(`${percent}% 사용`) }).waitFor();
    await warning.waitFor({ state: nearFull ? 'visible' : 'hidden' });
  };
  await checkUsage(96, true);

  const photo = await readFile(new URL('../public/scan-512.png', import.meta.url));
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const importer = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await importer.locator('input[type=file]').setInputFiles(['first.png', 'second.png'].map((name) => ({ name, mimeType: 'image/png', buffer: photo })));
  await importer.getByRole('button', { name: '완료 · 2장' }).click();
  await page.locator('.back-link').click();
  await checkUsage(96, true);

  const card = page.locator('.document-card-open');
  const confirmDelete = (tab) => tab.getByRole('dialog').getByRole('button', { name: '삭제', exact: true }).click();
  const pageDeleted = (tab) => tab.getByText('페이지를 삭제했어요.', { exact: true }).waitFor();
  await card.click();
  await page.locator('[data-action="delete-page"]').click();
  await page.evaluate(() => { window.estimatedUsage = 700; });
  await confirmDelete(page);
  await pageDeleted(page);
  await page.locator('.back-link').click();
  await checkUsage(70, false);

  await card.click();
  await page.locator('[data-action="delete-page"]').click();
  const other = await context.newPage();
  other.setDefaultTimeout(7000);
  await other.goto(page.url());
  await other.locator('[data-action="delete-page"]').click();
  await confirmDelete(other);
  await pageDeleted(other);
  await other.close();
  await page.evaluate(() => { window.estimatedUsage = 950; });
  await confirmDelete(page);
  await pageDeleted(page);
  await page.locator('.back-link').click();
  await checkUsage(95, true);

  await card.click();
  await page.locator('[data-action="delete-doc"]').click();
  await page.evaluate(() => { window.estimatedUsage = 600; });
  await confirmDelete(page);
  await card.waitFor({ state: 'hidden' });
  await checkUsage(60, false);
});

test('clears stale storageMessage after navigating and after scan refresh', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: async () => ({ usage: 100 * 1024 * 1024, quota: 1024 * 1024 * 1024 }),
        persisted: async () => false,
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
  let dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.locator('input[type=file]').setInputFiles({ name: 'first.png', mimeType: 'image/png', buffer: photo });
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await page.getByRole('heading', { name: 'first' }).waitFor();
  await page.locator('.back-link').click();
  await page.getByRole('button', { name: /first/ }).waitFor();

  await page.getByRole('button', { name: '저장 상태 다시 확인' }).click();
  await page.waitForFunction(() => document.querySelector('[data-storage-message]')?.textContent.includes('저장 상태를 다시 확인했어요.'));

  await page.getByRole('button', { name: /first/ }).click();
  await page.getByRole('heading', { name: 'first' }).waitFor();
  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  assert.equal(await page.locator('[data-storage-message]').textContent(), '');

  await page.getByRole('button', { name: '저장 상태 다시 확인' }).click();
  await page.waitForFunction(() => document.querySelector('[data-storage-message]')?.textContent.includes('저장 상태를 다시 확인했어요.'));

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.locator('input[type=file]').setInputFiles({ name: 'second.png', mimeType: 'image/png', buffer: photo });
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();
  await page.evaluate(() => document.querySelector('dialog.scanner-dialog')?.close());
  await page.waitForFunction(() => document.querySelector('[data-storage-message]')?.textContent === '');
  assert.equal(await page.locator('[data-storage-message]').textContent(), '');

  await context.close();
});

test('preserves newer offlineReady across refreshStorageStatus, request-persist, and boot', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  await context.addInitScript(() => {
    let persisted = false;
    let resolveEstimateGate;
    let resolvePersistGate;
    let resolveBootGate;
    let resolveSwReady;
    const swReady = new Promise((resolve) => { resolveSwReady = resolve; });
    const swListeners = new Map();
    const registrationListeners = new Map();
    const activeWorker = {
      state: 'activated',
      postMessage: (msg, ports) => {
        if (msg?.type === 'skunk:precache-status') {
          ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
        }
      },
    };
    const registration = {
      installing: null,
      waiting: null,
      active: null,
      addEventListener: (type, fn) => {
        const list = registrationListeners.get(type) ?? [];
        list.push(fn);
        registrationListeners.set(type, list);
      },
    };

    window.__gateNextEstimate = () => new Promise((resolve) => { resolveEstimateGate = resolve; });
    window.__gateNextPersist = () => new Promise((resolve) => { resolvePersistGate = resolve; });
    window.__gateBootRead = () => new Promise((resolve) => { resolveBootGate = resolve; });
    window.__releaseEstimate = () => { const r = resolveEstimateGate; resolveEstimateGate = null; r?.(); };
    window.__releasePersist = () => { const r = resolvePersistGate; resolvePersistGate = null; r?.(); };
    window.__releaseBoot = () => { const r = resolveBootGate; resolveBootGate = null; r?.(); };
    window.__markOfflineReady = () => {
      registration.active = activeWorker;
      resolveSwReady?.(registration);
      for (const fn of registrationListeners.get('updatefound') ?? []) fn();
    };

    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: null,
        register: async () => registration,
        ready: swReady,
        addEventListener: (type, fn) => {
          const list = swListeners.get(type) ?? [];
          list.push(fn);
          swListeners.set(type, list);
        },
      },
    });
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: async () => {
          if (resolveEstimateGate) await window.__pendingEstimate;
          if (resolveBootGate) await window.__pendingBoot;
          return { usage: 50 * 1024 * 1024, quota: 1024 * 1024 * 1024 };
        },
        persisted: async () => persisted,
        persist: async () => {
          if (resolvePersistGate) await window.__pendingPersist;
          persisted = true;
          return true;
        },
      },
    });
  });

  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(origin);
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await page.waitForFunction(() => document.querySelector('[data-storage-panel]')?.textContent.includes('설치하는 중이에요'));

  await page.evaluate(() => { window.__pendingEstimate = window.__gateNextEstimate(); });
  await page.getByRole('button', { name: '저장 상태 다시 확인' }).click();
  await page.evaluate(() => window.__markOfflineReady());
  await page.waitForFunction(() => document.querySelector('[data-storage-panel]')?.textContent.includes('오프라인으로 다시 열 준비가 됐어요'));
  await page.evaluate(() => window.__releaseEstimate());
  await page.waitForFunction(() => document.querySelector('[data-storage-message]')?.textContent.includes('저장 상태를 다시 확인했어요.'));
  assert.match(await page.locator('[data-storage-panel]').textContent(), /오프라인으로 다시 열 준비가 됐어요/);

  await page.evaluate(() => { window.__pendingPersist = window.__gateNextPersist(); });
  await page.getByRole('button', { name: '지속 저장 요청하기' }).click();
  await page.evaluate(() => window.__releasePersist());
  await page.waitForFunction(() => document.querySelector('[data-storage-panel]')?.textContent.includes('자동 삭제 방지 켜짐'));
  assert.match(await page.locator('[data-storage-panel]').textContent(), /오프라인으로 다시 열 준비가 됐어요/);

  await context.close();

  const persistRaceContext = await browser.newContext();
  await persistRaceContext.addInitScript(() => {
    let persisted = false;
    let releasePersist;
    let resolveSwReady;
    const swReady = new Promise((resolve) => { resolveSwReady = resolve; });
    window.__gatePersist = () => new Promise((resolve) => { releasePersist = resolve; });
    window.__releasePersist = () => { const r = releasePersist; releasePersist = null; r?.(); };
    const registrationListeners = new Map();
    const activeWorker = {
      state: 'activated',
      postMessage: (msg, ports) => {
        if (msg?.type === 'skunk:precache-status') {
          ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
        }
      },
    };
    const registration = {
      installing: null,
      waiting: null,
      active: null,
      addEventListener: (type, fn) => {
        const list = registrationListeners.get(type) ?? [];
        list.push(fn);
        registrationListeners.set(type, list);
      },
    };
    window.__markOfflineReady = () => {
      registration.active = activeWorker;
      resolveSwReady?.(registration);
      for (const fn of registrationListeners.get('updatefound') ?? []) fn();
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { controller: null, register: async () => registration, ready: swReady, addEventListener: () => {} },
    });
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: async () => ({ usage: 50 * 1024 * 1024, quota: 1024 * 1024 * 1024 }),
        persisted: async () => persisted,
        persist: async () => {
          if (window.__pendingPersist) await window.__pendingPersist;
          persisted = true;
          return true;
        },
      },
    });
  });
  const persistRacePage = await persistRaceContext.newPage();
  persistRacePage.setDefaultTimeout(7000);
  await persistRacePage.goto(origin);
  await persistRacePage.getByRole('heading', { name: '내 보관함' }).waitFor();
  await persistRacePage.evaluate(() => { window.__pendingPersist = window.__gatePersist(); });
  await persistRacePage.getByRole('button', { name: '지속 저장 요청하기' }).click();
  await persistRacePage.evaluate(() => window.__markOfflineReady());
  await persistRacePage.waitForFunction(() => document.querySelector('[data-storage-panel]')?.textContent.includes('오프라인으로 다시 열 준비가 됐어요'));
  await persistRacePage.evaluate(() => window.__releasePersist());
  await persistRacePage.waitForFunction(() => document.querySelector('[data-storage-panel]')?.textContent.includes('자동 삭제 방지 켜짐'));
  assert.match(await persistRacePage.locator('[data-storage-panel]').textContent(), /오프라인으로 다시 열 준비가 됐어요/);
  await persistRaceContext.close();

  const bootRaceContext = await browser.newContext();
  await bootRaceContext.addInitScript(() => {
    let dbOpenCalls = 0;
    const originalOpen = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (...args) {
      dbOpenCalls += 1;
      if (dbOpenCalls === 1) {
        const fakeRequest = {};
        queueMicrotask(() => {
          Object.defineProperty(fakeRequest, 'error', { value: new DOMException('blocked', 'AbortError') });
          fakeRequest.onerror?.({ target: fakeRequest });
        });
        return fakeRequest;
      }
      return originalOpen.apply(this, args);
    };

    let releaseEstimate;
    let resolveSwReady;
    const swReady = new Promise((resolve) => { resolveSwReady = resolve; });
    window.__gateBootEstimate = () => {
      window.__pendingBootEstimate = new Promise((resolve) => { releaseEstimate = resolve; });
    };
    window.__releaseBootEstimate = () => { const r = releaseEstimate; releaseEstimate = null; r?.(); };
    const registrationListeners = new Map();
    const activeWorker = {
      state: 'activated',
      postMessage: (msg, ports) => {
        if (msg?.type === 'skunk:precache-status') {
          ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
        }
      },
    };
    const registration = {
      installing: null,
      waiting: null,
      active: null,
      addEventListener: (type, fn) => {
        const list = registrationListeners.get(type) ?? [];
        list.push(fn);
        registrationListeners.set(type, list);
      },
    };
    window.__markOfflineReady = () => {
      registration.active = activeWorker;
      resolveSwReady?.(registration);
      for (const fn of registrationListeners.get('updatefound') ?? []) fn();
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { controller: null, register: async () => registration, ready: swReady, addEventListener: () => {} },
    });
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: async () => {
          if (window.__pendingBootEstimate) await window.__pendingBootEstimate;
          return { usage: 50 * 1024 * 1024, quota: 1024 * 1024 * 1024 };
        },
        persisted: async () => false,
        persist: async () => true,
      },
    });
  });
  const bootRacePage = await bootRaceContext.newPage();
  bootRacePage.setDefaultTimeout(7000);
  await bootRacePage.goto(origin);
  await bootRacePage.getByRole('heading', { name: '보관함을 열 수 없어요' }).waitFor();
  await bootRacePage.evaluate(() => window.__gateBootEstimate());
  await bootRacePage.getByRole('button', { name: '다시 시도' }).click();
  await bootRacePage.evaluate(() => window.__markOfflineReady());
  await bootRacePage.evaluate(() => window.__releaseBootEstimate());
  await bootRacePage.getByRole('heading', { name: '내 보관함' }).waitFor();
  assert.match(await bootRacePage.locator('[data-storage-panel]').textContent(), /오프라인으로 다시 열 준비가 됐어요/);
  await bootRaceContext.close();
});

test('non-quota retry failure unlocks scanner and avoids quota-only close toast', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t, true);
  const context = await browser.newContext();
  await context.grantPermissions(['camera'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(origin);

  await page.evaluate(() => {
    window.__failMode = 'quota';
    const originalPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'documents') {
        if (window.__failMode === 'quota') throw new DOMException('quota exceeded', 'QuotaExceededError');
        if (window.__failMode === 'other') throw new Error('disk io failure');
      }
      return originalPut.apply(this, args);
    };
  });

  await page.locator('.hero').getByRole('button', { name: '새 스캔' }).click();
  let dialog = page.getByRole('dialog', { name: '새 스캔' });
  await dialog.getByRole('button', { name: '카메라 켜기' }).click();
  await page.waitForFunction(() => !document.querySelector('[data-shutter]')?.disabled);
  await dialog.getByRole('button', { name: '촬영' }).click();
  await dialog.getByText(/이 창을 닫으면 촬영한 사진이 사라질 수 있어요/).waitFor();

  await page.evaluate(() => { window.__failMode = 'other'; });
  const retry = dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' });
  await retry.click();
  await dialog.getByText(/촬영한 사진을 저장하지 못했어요/).waitFor();
  assert.equal(await retry.isEnabled(), true);
  assert.equal(await dialog.getByRole('button', { name: '완료' }).isEnabled(), true);
  assert.equal(await dialog.getAttribute('data-busy'), null);

  await dialog.getByRole('button', { name: '완료' }).click();
  await dialog.getByRole('button', { name: '촬영분 버리기' }).click();
  await page.waitForFunction(() =>
    document.querySelector('#toast')?.textContent?.includes('실패한 사진은 보관함에 저장되지 않았어요'));
  const zeroSavedToast = await page.locator('#toast').textContent();
  assert.doesNotMatch(zeroSavedToast, /저장 공간이 부족해/);
  assert.match(zeroSavedToast, /실패한 사진은 보관함에 저장되지 않았어요/);
  assert.match(zeroSavedToast, /이미 저장된 문서는 그대로 있어요/);

  await page.evaluate(() => { window.__failMode = 'quota'; });
  await page.locator('.hero').getByRole('button', { name: '새 스캔' }).click();
  dialog = page.getByRole('dialog', { name: '새 스캔' });
  await dialog.getByRole('button', { name: '카메라 켜기' }).click();
  await page.waitForFunction(() => !document.querySelector('[data-shutter]')?.disabled);
  await dialog.getByRole('button', { name: '촬영' }).click();
  await dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' }).waitFor();
  await dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' }).click();
  await dialog.getByText(/이 창을 닫으면 촬영한 사진이 사라질 수 있어요/).waitFor();
  await dialog.getByRole('button', { name: '완료' }).click();
  await dialog.getByRole('button', { name: '촬영분 버리기' }).click();
  await page.waitForFunction(() =>
    document.querySelector('#toast')?.textContent?.includes('실패한 사진은 저장 공간이 부족해 보관함에 저장되지 않았어요'));
  const quotaOnlyToast = await page.locator('#toast').textContent();
  assert.match(quotaOnlyToast, /저장 공간이 부족해 보관함에 저장되지 않았어요/);

  await page.evaluate(() => { window.__failMode = 'none'; });
  await page.locator('.hero').getByRole('button', { name: '새 스캔' }).click();
  dialog = page.getByRole('dialog', { name: '새 스캔' });
  await dialog.getByRole('button', { name: '카메라 켜기' }).click();
  await page.waitForFunction(() => !document.querySelector('[data-shutter]')?.disabled);
  await dialog.getByRole('button', { name: '촬영' }).click();
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();

  await page.evaluate(() => { window.__failMode = 'quota'; });
  await dialog.getByRole('button', { name: '촬영' }).click();
  await dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' }).waitFor();

  await page.evaluate(() => { window.__failMode = 'other'; });
  await dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' }).click();
  await dialog.getByText(/촬영한 사진을 저장하지 못했어요/).waitFor();
  assert.equal(await dialog.getByRole('button', { name: '완료 · 1장' }).isEnabled(), true);
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await dialog.getByRole('button', { name: '촬영분 버리기' }).click();

  await page.waitForFunction(() =>
    document.querySelector('#toast')?.textContent?.includes('1장을 보관함에 저장했어요'));
  const partialSavedToast = await page.locator('#toast').textContent();
  assert.doesNotMatch(partialSavedToast, /저장 공간이 부족해/);
  assert.match(partialSavedToast, /1장을 보관함에 저장했어요/);
  assert.match(partialSavedToast, /실패한 사진 1장은 보관함에 저장되지 않았어요/);
  assert.match(partialSavedToast, /이미 저장된 문서는 그대로 있어요/);

  await context.close();
});
