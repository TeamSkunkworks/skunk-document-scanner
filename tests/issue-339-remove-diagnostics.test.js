import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

const privateData = '비밀문서-secret-339';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-diagnostics-339-'));
  const outDir = join(work, 'site');
  let server;
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server) await stopServer(server.httpServer);
    await rm(work, { recursive: true, force: true });
  });
  await build({ logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  browser = await launchChromium();
  return { browser, origin: `http://127.0.0.1:${server.httpServer.address().port}` };
}

function stopServer(server) {
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

function diagnostics(page) {
  return page.getByRole('dialog', { name: '로컬 진단 정보' });
}

async function openDiagnostics(page) {
  await page.getByRole('button', { name: '로컬 진단 정보', exact: true }).click();
  return diagnostics(page);
}

async function previewPayload(dialog) {
  const text = await dialog.getByRole('textbox', { name: '복사할 진단 정보' }).inputValue();
  assert.doesNotMatch(await dialog.innerText(), /secret-339/);
  assert.doesNotMatch(text, /secret-339/);
  return JSON.parse(text);
}

async function closeDiagnostics(page) {
  await diagnostics(page).getByRole('button', { name: '닫기' }).click();
  await diagnostics(page).waitFor({ state: 'hidden' });
}

async function importPhoto(page) {
  const buffer = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 96;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, 128, 96);
    ctx.fillStyle = '#123';
    ctx.fillRect(16, 16, 96, 64);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const importer = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await importer.locator('input[type=file]').setInputFiles({
    name: `${privateData}.png`, mimeType: 'image/png', buffer: Buffer.from(buffer, 'base64'),
  });
  await importer.getByRole('button', { name: '완료 · 1장' }).click();
  await page.getByRole('heading', { name: privateData }).waitFor();
}

test('delete-doc conflict refetch and bulk delete failures record remove diagnostics without private data', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  await page.addInitScript((marker) => {
    delete Navigator.prototype.serviceWorker;
    const originalGet = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (...args) {
      if (window.__failReadonlyDocGet && this.name === 'documents' && this.transaction.mode === 'readonly') {
        window.__failReadonlyDocGet = false;
        throw new DOMException(`${marker} ${location.href}`, 'QuotaExceededError');
      }
      return originalGet.apply(this, args);
    };
    window.__failReadonlyDocGet = false;
  }, privateData);

  await page.goto(origin);
  await importPhoto(page);
  const revision = await page.locator('meta[name="skunk-release"]').getAttribute('content');
  assert.match(revision, /^[0-9a-f]{16}$/);

  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('summaries', 'readwrite');
      const store = tx.objectStore('summaries');
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const value = cursor.value;
        store.put({ ...value, revision: (value.revision ?? 0) + 1 });
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    window.__failReadonlyDocGet = true;
  });

  await page.getByRole('button', { name: '문서 삭제', exact: true }).click();
  const deleteDialog = page.getByRole('dialog', { name: '문서를 삭제할까요?' });
  await deleteDialog.getByRole('button', { name: '삭제', exact: true }).click();
  await page.waitForFunction(() => window.__failReadonlyDocGet === false);
  await deleteDialog.getByText(/저장 공간이 부족해/).waitFor();
  await deleteDialog.getByRole('button', { name: '닫기' }).click();
  await deleteDialog.waitFor({ state: 'hidden' });

  await page.locator('.desktop-rail').getByRole('button', { name: '내 보관함' }).click();
  const firstDialog = await openDiagnostics(page);
  await firstDialog.getByText(/보관함 문서 삭제/).waitFor();
  assert.deepEqual(await previewPayload(firstDialog), [
    { operation: 'storage', step: 'remove', code: 'quota', revision },
  ]);
  await closeDiagnostics(page);

  await page.getByRole('button', { name: '문서 선택' }).click();
  await page.locator('[data-select-doc]').first().check();
  await page.evaluate(() => { window.__failReadonlyDocGet = true; });
  await page.getByRole('button', { name: '선택 문서 삭제' }).click();
  const bulkDialog = page.getByRole('dialog', { name: '선택한 문서를 삭제할까요?' });
  await bulkDialog.getByRole('button', { name: '선택 문서 1개 삭제' }).click();
  await page.waitForFunction(() => window.__failReadonlyDocGet === false);
  await bulkDialog.getByText(/저장 공간이 부족해/).waitFor();
  await bulkDialog.getByRole('button', { name: '닫기' }).click();
  await bulkDialog.waitFor({ state: 'hidden' });

  const secondDialog = await openDiagnostics(page);
  await secondDialog.getByText(/보관함 문서 삭제/).waitFor();
  await secondDialog.getByText(/2번 반복됐어요/).waitFor();
  assert.deepEqual(await previewPayload(secondDialog), [
    { operation: 'storage', step: 'remove', code: 'quota', revision },
  ]);
  await closeDiagnostics(page);
});
