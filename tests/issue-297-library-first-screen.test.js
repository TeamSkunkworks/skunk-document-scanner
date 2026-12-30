import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { storageStatusCopy } from '../src/storage.js';
import { libraryView, storagePanel } from '../src/views.js';

const readyStatus = {
  estimate: { usage: 224 * 1024 * 1024, quota: 1024 * 1024 * 1024 },
  persisted: false,
  persistSupported: true,
  offlineReady: true,
  swState: 'ready',
};

test('normal storage state stays collapsed behind a one-line summary', () => {
  const normal = storageStatusCopy(readyStatus);
  assert.equal(normal.needsAttention, false);
  assert.match(normal.summaryLine, /남은 공간 약 800MB/);
  assert.match(normal.summaryLine, /22% 사용/);
  assert.match(normal.summaryLine, /오프라인 준비됨/);

  const panel = storagePanel(readyStatus);
  assert.doesNotMatch(panel, /data-storage-details open/);
  assert.doesNotMatch(panel, /<span[^>]*>\s*<h2/);
  assert.doesNotMatch(panel, /<p[^>]*aria-live="polite"[^>]*><strong>오프라인<\/strong>/);
  assert.match(panel, /<summary[^>]*id="storage-summary"[^>]*>.*<h2 id="storage-heading">/s);
  assert.match(panel, /남은 공간 약 800MB/);
  assert.match(panel, /자동 삭제 방지 꺼짐/);
  assert.match(panel, /내보내기로 PDF나 JPG 파일로 백업/);
  assert.match(panel, /지속 저장 요청하기/);
  assert.match(panel, /저장 상태 다시 확인/);
  assert.match(storagePanel(readyStatus, '저장 상태를 다시 확인했어요.'), /저장 상태를 다시 확인했어요\./);
  assert.match(storagePanel(readyStatus, '', { open: true }), /data-storage-details open/);
});

test('near-full and service worker states that need action expand the storage panel', () => {
  const nearFull = storageStatusCopy({ estimate: { usage: 950, quota: 1000 }, persisted: true, persistSupported: true, offlineReady: true, swState: 'ready' });
  assert.equal(nearFull.needsAttention, true);
  assert.match(nearFull.warningText, /백업이 끝난 문서만 삭제/);
  const nearFullPanel = storagePanel({ estimate: { usage: 950, quota: 1000 }, persisted: true, persistSupported: true, offlineReady: true, swState: 'ready' });
  assert.match(nearFullPanel, /data-storage-details open/);
  assert.match(nearFullPanel, /class="storage-warning"/);

  const waiting = storageStatusCopy({ ...readyStatus, swState: 'waiting' });
  assert.equal(waiting.needsAttention, true);
  assert.equal(waiting.swUpdateWaiting, true);
  assert.match(waiting.summaryLine, /새 버전 준비됨/);
  const waitingPanel = storagePanel({ ...readyStatus, swState: 'waiting' });
  assert.match(waitingPanel, /data-storage-details open/);
  assert.match(waitingPanel, /새 버전 적용하기/);

  const failed = storageStatusCopy({ ...readyStatus, offlineReady: false, swState: 'failed' });
  assert.equal(failed.needsAttention, true);
  assert.equal(failed.canRetrySw, true);
  assert.match(failed.summaryLine, /오프라인 설치 실패/);
  const failedPanel = storagePanel({ ...readyStatus, offlineReady: false, swState: 'failed' });
  assert.match(failedPanel, /data-storage-details open/);
  assert.match(failedPanel, /오프라인 설치 다시 시도/);

  const updateFailed = storageStatusCopy({ ...readyStatus, swState: 'update-failed' });
  assert.equal(updateFailed.needsAttention, true);
  assert.equal(updateFailed.canRetrySwUpdate, true);
  assert.match(updateFailed.summaryLine, /업데이트 실패/);
  const updateFailedPanel = storagePanel({ ...readyStatus, swState: 'update-failed' });
  assert.match(updateFailedPanel, /data-storage-details open/);
  assert.match(updateFailedPanel, /업데이트 다시 시도/);
});

test('library view compacts the hero only when documents already exist', () => {
  const withDocuments = libraryView('', 'newest', readyStatus, '', true);
  assert.match(withDocuments, /class="hero hero-compact"/);
  assert.doesNotMatch(withDocuments, /<span[^>]*>\s*<h2/);
  assert.match(withDocuments, /<summary[^>]*id="backup-summary"[^>]*>.*<h2 id="backup-heading">/s);
  assert.ok(withDocuments.indexOf('data-storage-panel') < withDocuments.indexOf('id="library-results"'));
  assert.ok(withDocuments.indexOf('id="library-results"') < withDocuments.indexOf('hero-compact'));
  assert.match(withDocuments, /백업과 복원/);
  assert.match(withDocuments, /전체 백업 만들기/);
  assert.doesNotMatch(withDocuments, /data-action="backup-library" disabled/);
  assert.match(withDocuments, /백업 복원하기/);

  const empty = libraryView('', 'newest', readyStatus, '', false);
  assert.match(empty, /class="hero" aria-label="스캔 시작"/);
  assert.doesNotMatch(empty, /hero-compact/);
  assert.match(empty, /종이 위의 기록/);
  assert.match(empty, /data-action="backup-library" disabled/);
});

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-scan-issue-297-'));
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

async function openContext(browser, { usage = 224 * 1024 * 1024, quota = 1024 * 1024 * 1024, swMode = 'ready', viewport } = {}) {
  const context = await browser.newContext(viewport ? { viewport } : {});
  await context.addInitScript(([estimateUsage, estimateQuota, mode]) => {
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: async () => ({ usage: estimateUsage, quota: estimateQuota }),
        persisted: async () => false,
        persist: async () => true,
      },
    });
    const makeWorker = () => ({
      state: 'activated',
      postMessage: (message, ports) => {
        if (message?.type === 'skunk:precache-status') {
          ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
        }
      },
    });
    const active = makeWorker();
    const registration = {
      installing: null,
      waiting: mode === 'waiting' ? makeWorker() : null,
      active,
      addEventListener: () => {},
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: null,
        register: async () => {
          if (mode === 'failed') throw new DOMException('네트워크 연결 실패', 'NetworkError');
          return registration;
        },
        addEventListener: () => {},
        startMessages: () => {},
      },
    });
  }, [usage, quota, swMode]);
  return context;
}

async function importOneDocument(page) {
  const photo = await readFile(new URL('../public/scan-512.png', import.meta.url));
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.locator('input[type=file]').setInputFiles({ name: 'first.png', mimeType: 'image/png', buffer: photo });
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await page.getByRole('heading', { name: 'first' }).waitFor();
  await page.locator('.back-link').click();
  await page.locator('.document-card').waitFor();
}

test('search box and document card are above the fold with documents present', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);

  const desktopContext = await openContext(browser, { viewport: { width: 1280, height: 800 } });
  const desktop = await desktopContext.newPage();
  desktop.setDefaultTimeout(7000);
  await desktop.goto(origin);
  await desktop.getByRole('heading', { name: '내 보관함' }).waitFor();
  await importOneDocument(desktop);
  await desktop.waitForFunction(() => document.querySelector('.storage-summary-line')?.textContent.includes('오프라인 준비됨'));
  assert.equal(await desktop.evaluate(() => document.querySelector('[data-storage-details]')?.open), false);
  assert.equal(await desktop.evaluate(() => document.querySelector('#live-polite')?.textContent), '앱 파일을 오프라인으로 다시 열 준비가 됐어요.');
  const desktopSearch = await desktop.locator('#document-search').boundingBox();
  const desktopCard = await desktop.locator('.document-card').first().boundingBox();
  const desktopScan = await desktop.locator('.hero').getByRole('button', { name: '새 스캔' }).boundingBox();
  t.diagnostic(`desktop search=${JSON.stringify(desktopSearch)} card=${JSON.stringify(desktopCard)} scan=${JSON.stringify(desktopScan)}`);
  assert.ok(desktopSearch && desktopSearch.y >= 0 && desktopSearch.y + desktopSearch.height <= 800);
  assert.ok(desktopCard && desktopCard.y >= 0 && desktopCard.y + desktopCard.height <= 800);
  assert.ok(desktopScan && desktopScan.y >= 0 && desktopScan.y + desktopScan.height <= 800);
  assert.equal(await desktop.getByRole('button', { name: '전체 백업 만들기' }).isVisible(), true);
  assert.equal(await desktop.getByRole('button', { name: '백업 복원하기' }).isVisible(), true);
  assert.equal(await desktop.getByRole('button', { name: '지속 저장 요청하기' }).isVisible(), true);
  assert.equal(await desktop.getByRole('button', { name: '저장 상태 다시 확인' }).isVisible(), true);
  await desktopContext.close();

  const mobileContext = await openContext(browser, { viewport: { width: 390, height: 844 } });
  const mobile = await mobileContext.newPage();
  mobile.setDefaultTimeout(7000);
  await mobile.goto(origin);
  await mobile.getByRole('heading', { name: '내 보관함' }).waitFor();
  await importOneDocument(mobile);
  await mobile.waitForFunction(() => document.querySelector('.storage-summary-line')?.textContent.includes('오프라인 준비됨'));
  assert.equal(await mobile.evaluate(() => document.querySelector('[data-storage-details]')?.open), false);
  const mobileSearch = await mobile.locator('#document-search').boundingBox();
  const mobileCard = await mobile.locator('.document-card').first().boundingBox();
  const mobileHeroMetrics = await mobile.evaluate(() => {
    const hero = document.querySelector('.hero.hero-compact');
    if (!hero) return null;
    const style = getComputedStyle(hero);
    const rect = hero.getBoundingClientRect();
    return {
      minHeight: style.minHeight,
      paddingTop: style.paddingTop,
      paddingRight: style.paddingRight,
      paddingBottom: style.paddingBottom,
      paddingLeft: style.paddingLeft,
      height: rect.height,
    };
  });
  t.diagnostic(`mobile search=${JSON.stringify(mobileSearch)} card=${JSON.stringify(mobileCard)} hero=${JSON.stringify(mobileHeroMetrics)}`);
  assert.ok(mobileSearch && mobileSearch.y >= 0 && mobileSearch.y + mobileSearch.height <= 844);
  assert.ok(mobileCard && mobileCard.y >= 0 && mobileCard.y + mobileCard.height <= 844);
  assert.equal(mobileHeroMetrics?.minHeight, '0px');
  assert.equal(mobileHeroMetrics?.paddingTop, '13px');
  assert.equal(mobileHeroMetrics?.paddingBottom, '13px');
  assert.equal(mobileHeroMetrics?.paddingLeft, '15px');
  assert.equal(mobileHeroMetrics?.paddingRight, '15px');
  assert.ok(mobileHeroMetrics && mobileHeroMetrics.height < 100);
  assert.equal(await mobile.getByRole('button', { name: '카메라 스캔' }).first().isVisible(), true);
  await mobileContext.close();
});

test('expanded storage details stay open after refreshing storage status', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await openContext(browser, { viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(origin);
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await page.waitForFunction(() => document.querySelector('.storage-summary-line')?.textContent.includes('오프라인 준비됨'));

  await page.locator('#storage-summary').click();
  assert.equal(await page.evaluate(() => document.querySelector('[data-storage-details]')?.open), true);

  await page.getByRole('button', { name: '저장 상태 다시 확인' }).click();
  await page.waitForFunction(() => document.querySelector('[data-storage-message]')?.textContent.includes('다시 확인'));
  assert.equal(await page.evaluate(() => document.querySelector('[data-storage-details]')?.open), true);
  assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-storage-message')), true);

  await context.close();
});

test('warning states expand storage details without another click', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);

  const fullContext = await openContext(browser, { usage: 950, quota: 1000 });
  const fullPage = await fullContext.newPage();
  fullPage.setDefaultTimeout(7000);
  await fullPage.goto(origin);
  await fullPage.getByRole('heading', { name: '내 보관함' }).waitFor();
  await fullPage.waitForFunction(() => document.querySelector('[data-storage-panel]')?.textContent.includes('95% 사용'));
  assert.equal(await fullPage.evaluate(() => document.querySelector('[data-storage-details]')?.open), true);
  assert.equal(await fullPage.locator('.storage-warning').isVisible(), true);
  assert.match(await fullPage.locator('.storage-warning').textContent(), /백업이 끝난 문서만 삭제/);
  await fullContext.close();

  const waitingContext = await openContext(browser, { swMode: 'waiting' });
  const waitingPage = await waitingContext.newPage();
  waitingPage.setDefaultTimeout(7000);
  await waitingPage.goto(origin);
  await waitingPage.getByRole('heading', { name: '내 보관함' }).waitFor();
  await waitingPage.getByRole('button', { name: '새 버전 적용하기' }).waitFor();
  assert.equal(await waitingPage.getByRole('button', { name: '새 버전 적용하기' }).isVisible(), true);
  assert.equal(await waitingPage.evaluate(() => document.querySelector('[data-storage-details]')?.open), true);
  await waitingContext.close();

  const failedContext = await openContext(browser, { swMode: 'failed' });
  const failedPage = await failedContext.newPage();
  failedPage.setDefaultTimeout(7000);
  await failedPage.goto(origin);
  await failedPage.getByRole('heading', { name: '내 보관함' }).waitFor();
  await failedPage.getByRole('button', { name: '오프라인 설치 다시 시도' }).waitFor();
  assert.equal(await failedPage.getByRole('button', { name: '오프라인 설치 다시 시도' }).isVisible(), true);
  assert.equal(await failedPage.evaluate(() => document.querySelector('[data-storage-details]')?.open), true);
  await failedContext.close();
});
