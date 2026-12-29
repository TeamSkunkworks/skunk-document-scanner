import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startApp(t, launchOptions = {}) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-focus-handoff-'));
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
  browser = await launchChromium(launchOptions);
  return { browser, origin: `http://127.0.0.1:${server.httpServer.address().port}` };
}

async function createSampleImage(page) {
  const encoded = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 300;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 400, 300);
    ctx.fillStyle = '#15231c';
    ctx.fillRect(60, 60, 280, 180);
    return canvas.toDataURL('image/jpeg').split(',')[1];
  });
  return { name: 'sample.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(encoded, 'base64') };
}

async function importSampleDocument(page) {
  const fixture = await createSampleImage(page);
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type=file]').setInputFiles(fixture);
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-view img').waitFor();
}

async function activeDescriptor(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    return {
      tag: el?.tagName ?? '',
      action: el?.dataset?.action ?? '',
      id: el?.id ?? '',
      hasShutter: el?.hasAttribute?.('data-shutter') ?? false,
      hasStorageMessage: el?.hasAttribute?.('data-storage-message') ?? false,
      hasReload: el?.hasAttribute?.('data-library-reload') ?? false,
      hasViewport: el?.hasAttribute?.('data-page-viewport') ?? false,
      text: el?.textContent?.trim() ?? '',
      disabled: Boolean(el?.disabled),
      hidden: Boolean(el?.hidden || el?.closest?.('[hidden]')),
    };
  });
}

async function bumpStoredRevision(page) {
  await page.evaluate(async () => {
    const req = indexedDB.open('skunk-scan');
    const db = await new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['documents', 'summaries'], 'readwrite');
    for (const storeName of ['documents', 'summaries']) {
      const store = tx.objectStore(storeName);
      const entries = await new Promise((resolve) => {
        const r = store.getAll();
        r.onsuccess = () => resolve(r.result);
      });
      for (const entry of entries) {
        if (entry && typeof entry.revision === 'number') {
          entry.revision += 1;
          store.put(entry);
        }
      }
    }
    await new Promise((resolve) => { tx.oncomplete = resolve; });
    db.close();
  });
}

test('focus handoff utilities preserve keyboard focus across all six workflows', { timeout: 120_000 }, async (t) => {
  const { browser, origin } = await startApp(t, {
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });

  await t.test('scanner shoot() returns focus to shutter and hands off to startButton when camera disconnects', async (sub) => {
    const page = await browser.newPage({ permissions: ['camera'], serviceWorkers: 'block' });
    sub.after(() => page.close());
    page.setDefaultTimeout(10_000);
    await page.addInitScript(() => {
      const devices = navigator.mediaDevices;
      const getUserMedia = devices.getUserMedia.bind(devices);
      devices.getUserMedia = async (options) => {
        const stream = await getUserMedia(options);
        window.__activeStream = stream;
        return stream;
      };
    });
    await page.goto(origin);
    await page.getByRole('button', { name: '새 스캔' }).click();
    const dialog = page.locator('dialog.scanner-dialog');
    const startButton = dialog.locator('[data-start]');
    const shutter = dialog.locator('[data-shutter]');
    await startButton.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const btn = document.querySelector('dialog.scanner-dialog [data-shutter]');
      return Boolean(btn && !btn.disabled);
    });
    await shutter.focus();
    await page.keyboard.press('Enter');
    await dialog.getByText(/저장했어요/).waitFor();
    await page.waitForFunction(() => {
      const btn = document.querySelector('dialog.scanner-dialog [data-shutter]');
      return Boolean(btn && !btn.disabled && document.activeElement === btn);
    });
    assert.equal((await activeDescriptor(page)).hasShutter, true);

    await page.evaluate(() => {
      const origToBlob = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (...args) {
        HTMLCanvasElement.prototype.toBlob = origToBlob;
        for (const track of window.__activeStream?.getTracks?.() ?? []) {
          track.stop();
          track.dispatchEvent(new Event('ended'));
        }
        return origToBlob.apply(this, args);
      };
    });
    await shutter.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const btn = document.querySelector('dialog.scanner-dialog [data-start]');
      return Boolean(btn && !btn.disabled && document.activeElement === btn);
    });
    assert.equal(await startButton.evaluate((el) => el === document.activeElement), true);
  });

  await t.test('page zoom transfers focus before disabling zoom-in, zoom-out, and zoom-fit at bounds', async (sub) => {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    sub.after(() => page.close());
    page.setDefaultTimeout(10_000);
    await page.goto(origin);
    await importSampleDocument(page);

    const zoomIn = page.locator('[data-action="zoom-in"]');
    const zoomOut = page.locator('[data-action="zoom-out"]');
    const zoomFit = page.locator('[data-action="zoom-fit"]');

    await zoomIn.focus();
    for (let step = 0; step < 20; step += 1) {
      if (await zoomIn.isDisabled()) break;
      await page.keyboard.press('Enter');
    }
    assert.equal(await zoomIn.isDisabled(), true);
    assert.equal((await activeDescriptor(page)).action, 'zoom-out');

    await zoomFit.focus();
    await page.keyboard.press('Enter');
    assert.equal(await zoomFit.isDisabled(), true);
    assert.equal((await activeDescriptor(page)).action, 'zoom-in');

    await zoomIn.focus();
    await page.keyboard.press('Enter');
    await zoomOut.focus();
    await page.keyboard.press('Enter');
    assert.equal(await zoomOut.isDisabled(), true);
    assert.equal((await activeDescriptor(page)).action, 'zoom-in');
  });

  await t.test('OCR discard, save, restore, dismiss, and conflict cancel keep focus on textarea or visible control', async (sub) => {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    sub.after(() => page.close());
    page.setDefaultTimeout(10_000);
    await page.goto(origin);
    await importSampleDocument(page);

    await page.evaluate(async () => {
      const req = indexedDB.open('skunk-scan');
      const db = await new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const tx = db.transaction('documents', 'readwrite');
      const store = tx.objectStore('documents');
      const entries = await new Promise((resolve) => {
        const r = store.getAll();
        r.onsuccess = () => resolve(r.result);
      });
      for (const entry of entries) {
        if (Array.isArray(entry?.pages) && entry.pages.length > 0) {
          entry.pages[0].ocr = { text: '기존 텍스트', lines: [], edited: true };
          entry.pages[0].preservedOcr = { text: '보존된 텍스트', lines: [], reason: 'recognize', savedAt: Date.now() };
          store.put(entry);
        } else if (entry?.page && typeof entry.page === 'object') {
          entry.page.ocr = { text: '기존 텍스트', lines: [], edited: true };
          entry.page.preservedOcr = { text: '보존된 텍스트', lines: [], reason: 'recognize', savedAt: Date.now() };
          store.put(entry);
        }
      }
      await new Promise((resolve) => { tx.oncomplete = resolve; });
      db.close();
    });
    await page.reload();
    await page.locator('.page-view img').waitFor();

    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.locator('dialog.ocr-dialog');
    const textarea = dialog.locator('textarea');
    const saveButton = dialog.locator('[data-text-save]');
    const discardButton = dialog.locator('[data-text-discard]');
    const restoreButton = dialog.locator('[data-restore-preserved]');
    const dismissButton = dialog.locator('[data-dismiss-preserved]');

    await textarea.fill('수정 중 텍스트');
    await discardButton.focus();
    await page.keyboard.press('Enter');
    assert.equal(await discardButton.isHidden(), true);
    assert.equal(await textarea.evaluate((el) => el === document.activeElement), true);

    await textarea.fill('저장할 새 텍스트');
    await saveButton.focus();
    await page.keyboard.press('Enter');
    await dialog.getByText('텍스트를 저장했어요.').waitFor();
    assert.equal(await saveButton.isDisabled(), true);
    assert.equal(await textarea.evaluate((el) => el === document.activeElement), true);

    await restoreButton.focus();
    await page.keyboard.press('Enter');
    await dialog.getByText('보존된 교정 텍스트를 복구했어요.').waitFor();
    const afterRestore = await activeDescriptor(page);
    assert.notEqual(afterRestore.tag, 'BODY');
    assert.equal(afterRestore.disabled, false);
    assert.equal(afterRestore.hidden, false);

    await dismissButton.focus();
    await page.keyboard.press('Enter');
    await dialog.getByText('보관된 교정 텍스트를 삭제했어요.').waitFor();
    assert.equal(await textarea.evaluate((el) => el === document.activeElement), true);

    await bumpStoredRevision(page);
    await textarea.fill('충돌 테스트 텍스트');
    await saveButton.focus();
    await page.keyboard.press('Enter');
    const conflictCancel = dialog.locator('[data-conflict-cancel]');
    await conflictCancel.waitFor({ state: 'visible' });
    await conflictCancel.focus();
    await page.keyboard.press('Enter');
    assert.equal(await textarea.evaluate((el) => el === document.activeElement), true);

    await textarea.fill('충돌 다시 적용 테스트');
    await saveButton.focus();
    await page.keyboard.press('Enter');
    const conflictReapply = dialog.locator('[data-conflict-reapply]');
    await conflictReapply.waitFor({ state: 'visible' });
    await conflictReapply.focus();
    await page.keyboard.press('Enter');
    await dialog.getByText('텍스트를 저장했어요.').waitFor();
    assert.equal(await textarea.evaluate((el) => el === document.activeElement), true);

    await bumpStoredRevision(page);
    await textarea.fill('충돌 따로 보관 테스트');
    await saveButton.focus();
    await page.keyboard.press('Enter');
    const conflictPreserve = dialog.locator('[data-conflict-preserve]');
    await conflictPreserve.waitFor({ state: 'visible' });
    await conflictPreserve.focus();
    await page.keyboard.press('Enter');
    await dialog.getByText('수정 내용을 새 문서로 따로 보관했어요.').waitFor();
    assert.equal(await textarea.evaluate((el) => el === document.activeElement), true);

    const photoToggle = dialog.locator('[data-photo-toggle]');
    const photoZoomIn = dialog.locator('[data-photo-zoom-in]');
    const photoZoomOut = dialog.locator('[data-photo-zoom-out]');
    const photoZoomFit = dialog.locator('[data-photo-zoom-fit]');
    await photoToggle.click();
    await photoZoomIn.waitFor({ state: 'visible' });
    await photoZoomIn.focus();
    for (let step = 0; step < 20; step += 1) {
      if (await photoZoomIn.isDisabled()) break;
      await page.keyboard.press('Enter');
    }
    assert.equal(await photoZoomIn.isDisabled(), true);
    assert.equal(await photoZoomOut.evaluate((el) => el === document.activeElement), true);

    await photoZoomFit.focus();
    await page.keyboard.press('Enter');
    assert.equal(await photoZoomFit.isDisabled(), true);
    assert.equal(await photoZoomIn.evaluate((el) => el === document.activeElement), true);

    await photoZoomIn.focus();
    await page.keyboard.press('Enter');
    await photoZoomOut.focus();
    await page.keyboard.press('Enter');
    assert.equal(await photoZoomOut.isDisabled(), true);
    assert.equal(await photoZoomIn.evaluate((el) => el === document.activeElement), true);
  });

  await t.test('openRename, openConfirm, and editor attemptSave restore focus on async error', async (sub) => {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    sub.after(() => page.close());
    page.setDefaultTimeout(10_000);
    await page.goto(origin);
    await importSampleDocument(page);

    await page.evaluate(() => {
      const origTx = IDBDatabase.prototype.transaction;
      window.__failNextWrite = false;
      IDBDatabase.prototype.transaction = function (stores, mode, ...rest) {
        if (window.__failNextWrite && mode === 'readwrite') {
          window.__failNextWrite = false;
          throw new DOMException('Simulated write failure', 'UnknownError');
        }
        return origTx.call(this, stores, mode, ...rest);
      };
    });

    await page.locator('[data-action="rename"]').click();
    const renameDialog = page.locator('dialog.action-dialog');
    const titleInput = renameDialog.locator('input[name="title"]');
    const submitBtn = renameDialog.locator('button[type="submit"]');
    await titleInput.fill('새 이름 오류 테스트');
    await page.evaluate(() => { window.__failNextWrite = true; });
    await submitBtn.focus();
    await page.keyboard.press('Enter');
    await renameDialog.getByText('이름을 저장하지 못했어요.').waitFor();
    assert.equal(await submitBtn.evaluate((el) => el === document.activeElement), true);
    await bumpStoredRevision(page);
    await submitBtn.focus();
    await page.keyboard.press('Enter');
    const renameConflictPreserve = renameDialog.locator('[data-conflict-preserve]');
    const renameConflictReapply = renameDialog.locator('[data-conflict-reapply]');
    await renameConflictPreserve.waitFor({ state: 'visible' });
    await page.evaluate(() => { window.__failNextWrite = true; });
    await renameConflictPreserve.focus();
    await page.keyboard.press('Enter');
    await renameDialog.getByText('새 문서로 따로 보관하지 못했어요.').waitFor();
    assert.equal(await renameConflictPreserve.evaluate((el) => el === document.activeElement), true);
    await page.evaluate(() => { window.__failNextWrite = true; });
    await renameConflictReapply.focus();
    await page.keyboard.press('Enter');
    await renameDialog.getByText('이름을 저장하지 못했어요.').waitFor();
    assert.equal(await titleInput.evaluate((el) => el === document.activeElement), true);
    await renameDialog.locator('[data-close]').click();
    await renameDialog.waitFor({ state: 'detached' });

    await page.locator('[data-action="delete-doc"]').click();
    const confirmDialog = page.locator('dialog.action-dialog');
    const confirmBtn = confirmDialog.locator('[data-confirm]');
    await page.evaluate(() => { window.__failNextWrite = true; });
    await confirmBtn.focus();
    await page.keyboard.press('Enter');
    await confirmDialog.getByText('삭제하지 못했어요.').waitFor();
    assert.equal(await confirmBtn.evaluate((el) => el === document.activeElement), true);
    await confirmDialog.locator('[data-cancel]').click();
    await confirmDialog.waitFor({ state: 'detached' });

    await page.locator('[data-action="edit"]').click();
    const editorDialog = page.locator('dialog.editor-dialog');
    const rotateBtn = editorDialog.locator('[data-rotate]');
    const saveBtn = editorDialog.locator('[data-save]');
    await rotateBtn.click();
    await page.evaluate(() => { window.__failNextWrite = true; });
    await saveBtn.focus();
    await page.keyboard.press('Enter');
    await editorDialog.getByText('보정을 저장하지 못했어요.').waitFor();
    assert.equal(await saveBtn.evaluate((el) => el === document.activeElement), true);
    await bumpStoredRevision(page);
    await saveBtn.focus();
    await page.keyboard.press('Enter');
    const editorConflictPreserve = editorDialog.locator('[data-conflict-preserve]');
    await editorConflictPreserve.waitFor({ state: 'visible' });
    await page.evaluate(() => { window.__failNextWrite = true; });
    await editorConflictPreserve.focus();
    await page.keyboard.press('Enter');
    await editorDialog.getByText('보정을 저장하지 못했어요.').waitFor();
    assert.equal(await saveBtn.evaluate((el) => el === document.activeElement), true);
  });

  await t.test('storage actions focus message only when non-empty and otherwise keep focus on a panel button', async (sub) => {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    sub.after(() => page.close());
    page.setDefaultTimeout(10_000);
    await page.addInitScript(() => {
      window.__failStorageAccess = false;
      const storageStub = {
        estimate: async () => ({ usage: 1024 * 1024, quota: 100 * 1024 * 1024 }),
        persisted: async () => false,
        persist: async () => false,
      };
      Object.defineProperty(navigator, 'storage', {
        configurable: true,
        get() {
          if (window.__failStorageAccess) {
            window.__failStorageAccess = false;
            throw new Error('Simulated storage failure');
          }
          return storageStub;
        },
      });
    });
    await page.goto(origin);
    await page.getByRole('heading', { name: '내 보관함' }).waitFor();
    const retrySw = page.locator('[data-action="retry-sw"]');
    await retrySw.waitFor();
    await retrySw.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-action="retry-sw"]');
      return Boolean(btn && !btn.disabled);
    });
    const afterRetry = await activeDescriptor(page);
    assert.equal(afterRetry.hasStorageMessage, false, JSON.stringify(afterRetry));
    assert.equal(afterRetry.action, 'retry-sw');

    const refreshBtn = page.locator('[data-action="refresh-storage"]');
    await refreshBtn.waitFor();
    await refreshBtn.focus();
    await page.keyboard.press('Enter');
    await page.locator('[data-storage-message]').filter({ hasText: '저장 상태를 다시 확인했어요.' }).waitFor();
    const afterRefresh = await activeDescriptor(page);
    assert.equal(afterRefresh.hasStorageMessage, true, JSON.stringify(afterRefresh));

    const persistBtn = page.locator('[data-action="request-persist"]');
    await persistBtn.focus();
    await page.keyboard.press('Enter');
    await page.locator('[data-storage-message]').filter({ hasText: '계속할 수 있지만' }).waitFor();
    assert.equal((await activeDescriptor(page)).hasStorageMessage, true);

    await page.evaluate(() => { window.__failStorageAccess = true; });
    await page.locator('[data-action="refresh-storage"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-action="refresh-storage"]');
      return Boolean(btn && !btn.disabled && btn.textContent?.trim() !== '확인하는 중…');
    });
    const afterRefreshError = await activeDescriptor(page);
    assert.equal(afterRefreshError.action, 'refresh-storage');
    assert.equal(afterRefreshError.disabled, false);

    await page.evaluate(() => { window.__failStorageAccess = true; });
    await page.locator('[data-action="request-persist"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-action="request-persist"]');
      return Boolean(btn && !btn.disabled && btn.textContent?.trim() !== '요청하는 중…');
    });
    const afterPersistError = await activeDescriptor(page);
    assert.equal(afterPersistError.action, 'request-persist');
    assert.equal(afterPersistError.disabled, false);
  });

  await t.test('apply-sw-update 6-second timeout focuses [data-storage-message]', async (sub) => {
    const page = await browser.newPage();
    sub.after(() => page.close());
    page.setDefaultTimeout(10_000);
    await page.addInitScript(() => {
      const createWorker = (state) => ({
        state,
        addEventListener() {},
        postMessage(msg, ports) {
          if (msg?.type === 'skunk:precache-status') {
            ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
          } else if (msg?.type === 'SKIP_WAITING') {
            ports?.[0]?.postMessage({ type: 'SKIP_WAITING', applied: true });
          }
        },
      });
      const activeWorker = createWorker('activated');
      const waitingWorker = createWorker('installed');
      const registration = {
        installing: null,
        waiting: waitingWorker,
        active: activeWorker,
        addEventListener() {},
      };
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: {
          controller: activeWorker,
          register: async () => registration,
          addEventListener() {},
        },
      });
    });
    await page.goto(origin);
    const applyBtn = page.locator('[data-action="apply-sw-update"]');
    await applyBtn.waitFor();
    await applyBtn.focus();
    await page.keyboard.press('Enter');
    await page.locator('[data-storage-message]').filter({ hasText: '새 버전으로 전환하지 못했어요' }).waitFor({ timeout: 10_000 });
    assert.equal((await activeDescriptor(page)).hasStorageMessage, true);
  });

  await t.test('showLibraryVersionChangedScreen focuses [data-library-reload] immediately', async (sub) => {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    sub.after(() => page.close());
    page.setDefaultTimeout(10_000);
    await page.goto(origin);
    await page.getByRole('heading', { name: '내 보관함' }).waitFor();

    await page.evaluate(() => {
      indexedDB.open('skunk-scan', 999);
    });
    const reloadBtn = page.locator('[data-library-reload]');
    await reloadBtn.waitFor();
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-library-reload]');
      return Boolean(btn && document.activeElement === btn);
    });
    assert.equal((await activeDescriptor(page)).hasReload, true);
  });
});
