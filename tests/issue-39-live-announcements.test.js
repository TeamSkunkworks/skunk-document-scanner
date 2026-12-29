import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-39-'));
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
  browser = await launchChromium();
  return { browser, origin: `http://127.0.0.1:${server.httpServer.address().port}` };
}

async function recordStatus(page, selector) {
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    window.__announcements = [];
    window.__announcementObserver = new MutationObserver(() => {
      const openDialog = document.querySelector('dialog[open]');
      window.__announcements.push({
        text: el.textContent,
        busy: openDialog?.getAttribute('data-busy') ?? null,
        ariaBusy: openDialog?.getAttribute('aria-busy') ?? null,
        ownBusy: el.getAttribute('aria-busy'),
      });
    });
    window.__announcementObserver.observe(el, { childList: true, characterData: true, subtree: true });
  }, selector);
}

async function announcements(page) {
  return page.evaluate(() => window.__announcements ?? []);
}

async function recordLiveRegionFromStart(page, selector) {
  await page.addInitScript((sel) => {
    window.__announcements = [];
    const attach = () => {
      const el = document.querySelector(sel);
      if (!el || window.__announcementObserver) return Boolean(el);
      window.__announcementObserver = new MutationObserver(() => {
        window.__announcements.push({ text: el.textContent });
      });
      window.__announcementObserver.observe(el, { childList: true, characterData: true, subtree: true });
      return true;
    };
    if (!attach()) {
      const watcher = new MutationObserver(() => {
        if (attach()) watcher.disconnect();
      });
      watcher.observe(document, { childList: true, subtree: true });
    }
  }, selector);
}

async function assertEmptyLiveRegion(page, selector) {
  await page.locator(selector).waitFor({ state: 'attached' });
  const state = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    const rect = el.getBoundingClientRect();
    return { text: el.textContent, display: getComputedStyle(el).display, width: rect.width, height: rect.height, ownBusy: el.getAttribute('aria-busy') };
  }, selector);
  assert.equal(state.text, '');
  assert.notEqual(state.display, 'none');
  assert.ok(state.width <= 1 && state.height <= 1, `expected visually hidden empty region, got ${JSON.stringify(state)}`);
  assert.equal(state.ownBusy, 'false');
}

async function jpegBuffer(page) {
  const data = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 120;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, 160, 120);
    return canvas.toDataURL('image/jpeg').split(',')[1];
  });
  return Buffer.from(data, 'base64');
}

async function importValidPhoto(page) {
  const jpeg = await jpegBuffer(page);
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'announce.jpg', mimeType: 'image/jpeg', buffer: jpeg,
  });
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await dialog.waitFor({ state: 'detached' });
}

async function importValidPhotos(page, count) {
  const jpeg = await jpegBuffer(page);
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.locator('input[type=file]').setInputFiles(
    Array.from({ length: count }, (_, index) => ({
      name: `announce-${index + 1}.jpg`, mimeType: 'image/jpeg', buffer: jpeg,
    })),
  );
  await dialog.getByRole('button', { name: `완료 · ${count}장` }).click();
  await dialog.waitFor({ state: 'detached' });
}

const missingToast = '요청한 문서를 찾을 수 없어요. 이 브라우저의 이 사이트에 저장된 문서만 링크로 열 수 있어요.';
const blockedMessage = '보관함 업그레이드를 기다리는 중이에요. 다른 탭이나 창에서 스컹크 스캔이 열려 있어 보관함을 업그레이드하지 못하고 있어요. 열려 있는 다른 탭을 닫으면 자동으로 열립니다.';
const startupErrorMessage = '보관함을 열 수 없어요. 브라우저의 사이트 데이터 저장을 허용한 뒤 다시 시도해 주세요.';

test('live regions exist before the first message and announce import, OCR and export without moving focus to the region', { timeout: 120_000 }, async (t) => {
  const { browser, origin } = await startApp(t);

  await t.test('repeating an announcement in one region is not cancelled by the other region', async () => {
    class FakeRegion {
      constructor() {
        this.textContent = '';
        this.isConnected = true;
        this.attributes = new Map();
      }

      hasAttribute(name) {
        return this.attributes.has(name);
      }

      setAttribute(name, value) {
        this.attributes.set(name, value);
      }
    }
    const polite = new FakeRegion();
    const assertive = new FakeRegion();
    globalThis.document = {
      querySelector: (selector) => selector === '#live-polite' ? polite : selector === '#live-assertive' ? assertive : null,
      body: { appendChild: (element) => element },
      createElement: () => new FakeRegion(),
    };
    try {
      const { announce } = await import('../src/ui.js');
      announce('반복 안내입니다.');
      announce('반복 안내입니다.');
      assert.equal(polite.textContent, '');
      announce('긴급 안내입니다.', { assertive: true });
      await new Promise((resolve) => setTimeout(resolve, 90));
      assert.equal(polite.textContent, '반복 안내입니다.');
      assert.equal(assertive.textContent, '긴급 안내입니다.');

      announce('긴급 안내입니다.', { assertive: true });
      assert.equal(assertive.textContent, '');
      announce('다른 안내입니다.');
      await new Promise((resolve) => setTimeout(resolve, 90));
      assert.equal(assertive.textContent, '긴급 안내입니다.');
      assert.equal(polite.textContent, '다른 안내입니다.');
    } finally {
      delete globalThis.document;
    }
  });

  await t.test('desktop toast region exists empty before its first message', async (t) => {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto(origin);
    await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
    const toastState = await page.evaluate(() => {
      const el = document.getElementById('toast');
      const rect = el.getBoundingClientRect();
      return { text: el.textContent, display: getComputedStyle(el).display, width: rect.width, height: rect.height };
    });
    assert.equal(toastState.text, '');
    assert.notEqual(toastState.display, 'none');
    assert.ok(toastState.width <= 1 && toastState.height <= 1);
    assert.equal(await page.getByRole('status').and(page.locator('#toast')).count(), 1);
    assert.equal(await page.getByRole('alert').count(), 1);

    await recordStatus(page, '#toast');
    await page.goto(`${origin}/#doc=missing`);
    await page.locator('#toast').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#toast').textContent(), missingToast);
    let recorded = await announcements(page);
    assert.ok(recorded.some((entry) => entry.text === missingToast));
    assert.equal(await page.evaluate(() => document.activeElement?.id), '');

    await page.goto(`${origin}/#doc=missing-again`);
    await page.waitForFunction(
      (expected) => (window.__announcements ?? []).filter((entry) => entry.text === expected).length >= 2,
      missingToast,
    );
    recorded = await announcements(page);
    const firstIndex = recorded.findIndex((entry) => entry.text === missingToast);
    const secondIndex = recorded.findIndex((entry, index) => index > firstIndex && entry.text === missingToast);
    assert.ok(firstIndex >= 0 && secondIndex > firstIndex, `expected repeated toast announcement, got ${JSON.stringify(recorded)}`);
    assert.ok(
      recorded.slice(firstIndex + 1, secondIndex).some((entry) => entry.text === ''),
      `expected toast region to clear before repeating the same message, got ${JSON.stringify(recorded)}`,
    );
    assert.equal(await page.locator('#toast').textContent(), missingToast);
    assert.deepEqual(errors, []);
  });

  await t.test('mobile toast region exists empty before its first message', async (t) => {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);

    await page.goto(origin);
    await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
    assert.equal(await page.getByRole('status').and(page.locator('#toast')).count(), 1);
    await recordStatus(page, '#toast');
    await page.goto(`${origin}/#doc=missing`);
    await page.locator('#toast').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#toast').textContent(), missingToast);
    const recorded = await announcements(page);
    assert.ok(recorded.some((entry) => entry.text === missingToast));
  });

  await t.test('import failure and export completion are announced from dialog status regions that exist beforehand', async (t) => {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto(origin);
    await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

    await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
    const scanDialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
    await scanDialog.waitFor();
    assert.ok(await scanDialog.getByRole('status').count() >= 1);
    await recordStatus(page, '.scan-status');
    await scanDialog.locator('.drop-zone').focus();
    await scanDialog.locator('input[type=file]').setInputFiles({
      name: '깨진 사진.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('not an image'),
    });
    await scanDialog.locator('.scan-status').filter({ hasText: '파일 1개를 저장하지 못했어요.' }).waitFor();
    let recorded = await announcements(page);
    assert.ok(recorded.some((entry) => entry.text.includes('사진을 보정하는 중…') && entry.busy === 'true' && entry.ariaBusy === null && entry.ownBusy === 'false'));
    assert.ok(recorded.some((entry) => entry.text.includes('파일 1개를 저장하지 못했어요.') && entry.text.includes('실패 1개')));
    assert.equal(await scanDialog.locator('[data-retry-failed]').evaluate((button) => button === document.activeElement), true);
    await scanDialog.locator('[data-done]').click();
    await scanDialog.waitFor({ state: 'detached' });

    await importValidPhoto(page);
    await page.getByRole('button', { name: '내보내기' }).click();
    const exportDialog = page.locator('dialog.action-dialog');
    await assertEmptyLiveRegion(page, '.inline-message');
    assert.equal(await exportDialog.getByRole('status').and(exportDialog.locator('.inline-message')).count(), 1);
    await recordStatus(page, '.inline-message');
    await exportDialog.getByRole('button', { name: /PDF 문서 · A4 맞춤/ }).click();
    await exportDialog.locator('.export-ready').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('.inline-message')?.textContent.startsWith('파일을 준비했어요'));
    recorded = await announcements(page);
    assert.ok(recorded.some((entry) => entry.text === '이 기기에서 파일을 만드는 중…' && entry.busy === 'true' && entry.ariaBusy === null && entry.ownBusy === 'false'));
    assert.ok(recorded.some((entry) => entry.text.startsWith('파일을 준비했어요')));
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('.export-ready a')), true);
    assert.deepEqual(errors, []);
  });

  await t.test('export progress is throttled to 25% milestones for a multi-page document', async (t) => {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto(origin);
    await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
    await importValidPhotos(page, 8);
    await page.getByRole('button', { name: '내보내기' }).click();
    const exportDialog = page.locator('dialog.action-dialog');
    await assertEmptyLiveRegion(page, '.inline-message');
    await recordStatus(page, '.inline-message');
    await exportDialog.getByRole('button', { name: /PDF 문서 · A4 맞춤/ }).click();
    await exportDialog.locator('.export-ready').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('.inline-message')?.textContent.startsWith('파일을 준비했어요'));
    const recorded = await announcements(page);
    const progressAnnouncements = recorded.filter((entry) => entry.text.startsWith('파일을 만드는 중…'));
    assert.ok(progressAnnouncements.length >= 1, `expected at least one export progress announcement, got ${JSON.stringify(recorded)}`);
    assert.ok(progressAnnouncements.length <= 4, `expected milestone-only export progress announcements, got ${progressAnnouncements.length}: ${JSON.stringify(progressAnnouncements)}`);
    assert.ok(
      progressAnnouncements.every((entry) => /^파일을 만드는 중… [2468]\/8장$/.test(entry.text)),
      `expected 25% milestone progress texts, got ${JSON.stringify(progressAnnouncements)}`,
    );
    assert.ok(recorded.some((entry) => entry.text.startsWith('파일을 준비했어요')));
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('.export-ready a')), true);
    assert.deepEqual(errors, []);
  });

  await t.test('blocked upgrade is announced in the pre-existing polite live region', async (t) => {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    t.after(() => context.close());
    const blockerPage = await context.newPage();
    await blockerPage.route(`${origin}/blocker.html`, (route) => {
      route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body>blocker</body></html>' });
    });
    await blockerPage.goto(`${origin}/blocker.html`);
    await blockerPage.evaluate(() => new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        const documents = db.createObjectStore('documents', { keyPath: 'id' });
        db.createObjectStore('sources', { keyPath: 'id' });
        documents.put({ id: 'legacy-1', title: '기존 보관 문서', createdAt: 1, updatedAt: 1, pages: [] });
      };
      request.onsuccess = () => {
        window.__blockingDb = request.result;
        resolve();
      };
      request.onerror = () => reject(request.error);
    }));

    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await recordLiveRegionFromStart(page, '#live-polite');
    await page.goto(origin);
    await page.getByRole('heading', { name: '보관함 업그레이드를 기다리는 중이에요' }).waitFor();
    await page.waitForFunction(
      (expected) => document.querySelector('#live-polite')?.textContent === expected,
      blockedMessage,
    );
    const recorded = await announcements(page);
    assert.ok(recorded.some((entry) => entry.text === blockedMessage), `expected blocked announcement, got ${JSON.stringify(recorded)}`);
    assert.equal(await page.evaluate(() => document.querySelector('#live-assertive')?.textContent), '');
    assert.deepEqual(errors, []);
  });

  await t.test('startup error is announced in the pre-existing assertive live region', async (t) => {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await recordLiveRegionFromStart(page, '#live-assertive');
    await page.addInitScript(() => {
      const originalOpen = indexedDB.open.bind(indexedDB);
      let failOnce = true;
      indexedDB.open = function (name, version) {
        if (failOnce) {
          failOnce = false;
          const fake = {};
          queueMicrotask(() => {
            fake.error = new DOMException('blocked', 'SecurityError');
            fake.onerror?.();
          });
          return fake;
        }
        return originalOpen(name, version);
      };
    });
    await page.goto(origin);
    await page.getByRole('heading', { name: '보관함을 열 수 없어요' }).waitFor();
    await page.waitForFunction(
      (expected) => document.querySelector('#live-assertive')?.textContent === expected,
      startupErrorMessage,
    );
    const recorded = await announcements(page);
    assert.ok(recorded.some((entry) => entry.text === startupErrorMessage), `expected startup error announcement, got ${JSON.stringify(recorded)}`);
    assert.equal(await page.evaluate(() => document.querySelector('#live-polite')?.textContent), '');
    assert.deepEqual(errors, []);
  });

  await t.test('OCR start is not missed, progress is throttled to milestones, and completion keeps focus in the dialog', async (t) => {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
    t.after(() => context.close());
    await context.addInitScript(() => {
      const nativeSetTimeout = window.setTimeout.bind(window);
      window.Worker = class ProgressOcrWorker {
        constructor() {
          this.terminated = false;
        }
        postMessage({ jobId, action }) {
          if (this.terminated) return;
          if (action !== 'recognize') {
            queueMicrotask(() => {
              if (!this.terminated) this.onmessage?.({ data: { jobId, status: 'resolve', data: {} } });
            });
            return;
          }
          for (let step = 1; step <= 20; step += 1) {
            nativeSetTimeout(() => {
              if (this.terminated) return;
              this.onmessage?.({ data: { jobId, status: 'progress', data: { status: 'recognizing text', progress: step / 20 } } });
            }, step * 60);
          }
          nativeSetTimeout(() => {
            if (this.terminated) return;
            const text = '인식 결과';
            this.onmessage?.({
              data: {
                jobId,
                status: 'resolve',
                data: {
                  text,
                  blocks: [{ paragraphs: [{ lines: [{ text, bbox: { x0: 10, y0: 10, x1: 100, y1: 40 } }] }] }],
                },
              },
            });
          }, 20 * 60 + 80);
        }
        terminate() {
          this.terminated = true;
        }
      };
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto(origin);
    await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
    await importValidPhoto(page);
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.locator('dialog.action-dialog');
    await assertEmptyLiveRegion(page, '.inline-message');
    assert.equal(await dialog.getByRole('status').and(dialog.locator('.inline-message')).count(), 1);
    await recordStatus(page, '.inline-message');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.getByText('문자 인식을 완료했어요.', { exact: true }).waitFor();
    assert.equal(await dialog.locator('.inline-message').textContent(), '문자 인식을 완료했어요.');

    const recorded = await announcements(page);
    assert.ok(recorded.some((entry) => entry.text === '문자 인식기를 여는 중…' && entry.busy === 'true' && entry.ariaBusy === null && entry.ownBusy === 'false'));
    const progressAnnouncements = recorded.filter((entry) => entry.text.startsWith('글자를 읽는 중…'));
    assert.ok(progressAnnouncements.length >= 1, `expected at least one progress announcement, got ${JSON.stringify(recorded)}`);
    assert.ok(progressAnnouncements.length <= 4, `expected milestone-only progress announcements, got ${progressAnnouncements.length}: ${JSON.stringify(progressAnnouncements)}`);
    assert.ok(recorded.some((entry) => entry.text === '문자 인식을 완료했어요.'));
    assert.equal(await page.evaluate(() => {
      const openDialog = document.querySelector('dialog[open]');
      return openDialog ? openDialog.contains(document.activeElement) : false;
    }), true);
    assert.deepEqual(errors, []);
  });
});
