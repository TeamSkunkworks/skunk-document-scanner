import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

const privateData = '비밀사진-secret-292';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-diagnostics-292-'));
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

async function openDiagnostics(page, from = page) {
  await from.getByRole('button', { name: '로컬 진단 정보', exact: true }).click();
  return diagnostics(page);
}

async function previewPayload(dialog) {
  const text = await dialog.getByRole('textbox', { name: '복사할 진단 정보' }).inputValue();
  assert.doesNotMatch(await dialog.innerText(), /secret-292/);
  assert.doesNotMatch(text, /secret-292/);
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

test('startup list and repeated rename quota failures are recorded without private data', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  await page.addInitScript((marker) => {
    delete Navigator.prototype.serviceWorker;
    let failList = new URLSearchParams(location.search).has('listfail');
    const originalTransaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args) {
      if (failList && args[0] === 'summaries') {
        failList = false;
        throw new DOMException(`${marker} ${location.href}`, 'QuotaExceededError');
      }
      return originalTransaction.apply(this, args);
    };
    const originalPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (window.__failPut) {
        window.__failPut = false;
        throw new DOMException(`${marker} ${location.href}`, 'QuotaExceededError');
      }
      return originalPut.apply(this, args);
    };
    window.__failPut = false;
  }, privateData);

  await page.goto(`${origin}/?listfail=1&credential=secret-292`);
  await page.getByRole('heading', { name: '보관함을 열 수 없어요' }).waitFor();
  const revision = await page.locator('meta[name="skunk-release"]').getAttribute('content');
  assert.match(revision, /^[0-9a-f]{16}$/);
  const listFailure = { operation: 'storage', step: 'list', code: 'quota', revision };
  const startupDialog = await openDiagnostics(page);
  await startupDialog.getByText(/보관함 목록 조회/).waitFor();
  assert.deepEqual(await previewPayload(startupDialog), [listFailure]);
  await closeDiagnostics(page);

  await page.getByRole('button', { name: '다시 시도' }).click();
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await importPhoto(page);

  await page.getByRole('button', { name: '문서 이름 변경' }).click();
  const renameDialog = page.getByRole('dialog', { name: '문서 이름 변경' });
  await renameDialog.getByLabel('문서 이름').fill(`${privateData}-변경`);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await page.evaluate(() => { window.__failPut = true; });
    await renameDialog.getByRole('button', { name: '이름 저장' }).click();
    await page.waitForFunction(() => window.__failPut === false);
    await renameDialog.getByText(/저장 공간이 부족해/).waitFor();
  }
  await renameDialog.getByRole('button', { name: '닫기' }).click();
  await renameDialog.waitFor({ state: 'hidden' });
  await page.locator('.desktop-rail').getByRole('button', { name: '내 보관함' }).click();

  const dialog = await openDiagnostics(page);
  await dialog.getByText(/2번 반복됐어요/).waitFor();
  await dialog.getByText(/보관함 목록 조회/).waitFor();
  assert.deepEqual(await previewPayload(dialog), [
    { operation: 'storage', step: 'rename', code: 'quota', revision },
    listFailure,
  ]);
});

test('OCR preparation and recognition failures expose diagnostics without private data', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  await page.addInitScript((marker) => {
    const fakeWorker = {
      postMessage(message, [port]) {
        if (message.type === 'skunk:optional-resources-status') {
          queueMicrotask(() => port.postMessage({
            type: 'skunk:optional-resources-status', state: 'missing', completed: 0, total: 1, missing: [`${marker}.traineddata`],
          }));
        } else if (message.type === 'skunk:prepare-optional-resources') {
          queueMicrotask(() => port.postMessage({
            type: 'skunk:optional-resources-status', state: 'error', code: 'integrity', completed: 0, total: 1, missing: [`${marker}.traineddata`],
          }));
        }
      },
    };
    try {
      Object.defineProperty(navigator.serviceWorker, 'getRegistrations', {
        configurable: true,
        value: async () => [{ scope: new URL('./', new URL('./sw.js', document.baseURI)).href, active: fakeWorker }],
      });
      Object.defineProperty(navigator.serviceWorker, 'register', {
        configurable: true,
        value: () => new Promise(() => {}),
      });
    } catch {}
  }, privateData);
  await page.route(/traineddata/, (route) => route.fulfill({ status: 404, body: privateData }));
  await page.goto(origin);
  await importPhoto(page);
  const revision = await page.locator('meta[name="skunk-release"]').getAttribute('content');
  assert.match(revision, /^[0-9a-f]{16}$/);

  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  const ocrDialog = page.getByRole('dialog', { name: '문자 인식' });
  const prepareButton = ocrDialog.locator('[data-prepare-ocr]');
  await prepareButton.waitFor({ state: 'visible' });
  await prepareButton.click();
  await ocrDialog.getByText(/인식 모델을 준비하지 못했어요/).waitFor();
  const prepareDialog = await openDiagnostics(page, ocrDialog);
  assert.deepEqual(await previewPayload(prepareDialog), [
    { operation: 'offline', step: 'prepare', code: 'integrity', revision },
  ]);
  await closeDiagnostics(page);

  await ocrDialog.getByRole('button', { name: '문자 인식 시작' }).click();
  await ocrDialog.getByText(/파일을 불러올 수 없습니다/).waitFor();
  const ocrFailureDialog = await openDiagnostics(page, ocrDialog);
  await ocrFailureDialog.getByText(/네트워크 연결을 확인한 뒤 다시 시도해 주세요\./).waitFor();
  assert.deepEqual(await previewPayload(ocrFailureDialog), [
    { operation: 'ocr', step: 'recognize', code: 'connection', revision },
    { operation: 'offline', step: 'prepare', code: 'integrity', revision },
  ]);
  await closeDiagnostics(page);
  await ocrDialog.getByRole('button', { name: '닫기' }).click();
  await ocrDialog.waitFor({ state: 'hidden' });
});

test('backup creation and corrupt restore failures expose diagnostics without private data', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  await page.addInitScript(() => {
    delete Navigator.prototype.serviceWorker;
  });
  await page.goto(origin);
  await importPhoto(page);
  const revision = await page.locator('meta[name="skunk-release"]').getAttribute('content');
  assert.match(revision, /^[0-9a-f]{16}$/);

  await page.getByRole('button', { name: '백업', exact: true }).click();
  const backupDialog = page.getByRole('dialog', { name: '문서 백업' });
  await page.evaluate((marker) => {
    window.originalCreateObjectURL ??= URL.createObjectURL;
    URL.createObjectURL = () => {
      throw new DOMException(`${marker} ${location.href}`, 'NetworkError');
    };
  }, privateData);
  await backupDialog.getByRole('button', { name: /백업 파일 만들기/ }).click();
  const backupDiagnosticsButton = backupDialog.getByRole('button', { name: '로컬 진단 정보', exact: true });
  await backupDiagnosticsButton.waitFor({ state: 'visible' });
  await page.evaluate(() => { URL.createObjectURL = window.originalCreateObjectURL; });
  const createFailure = { operation: 'backup', step: 'create', code: 'connection', revision };
  const createDialog = await openDiagnostics(page, backupDialog);
  assert.deepEqual(await previewPayload(createDialog), [createFailure]);
  await closeDiagnostics(page);
  await backupDialog.getByRole('button', { name: '닫기' }).click();
  await backupDialog.waitFor({ state: 'hidden' });

  await page.locator('.desktop-rail').getByRole('button', { name: '내 보관함' }).click();
  await page.getByRole('button', { name: '백업 복원하기' }).click();
  const restoreDialog = page.getByRole('dialog', { name: '백업 복원' });
  await restoreDialog.locator('input[type=file]').setInputFiles({
    name: `${privateData}.zip`, mimeType: 'application/zip', buffer: Buffer.from(privateData),
  });
  await restoreDialog.getByText(/손상되어 복원할 수 없어요/).waitFor();
  const restoreDiagnosticsButton = restoreDialog.getByRole('button', { name: '로컬 진단 정보', exact: true });
  await restoreDiagnosticsButton.waitFor({ state: 'visible' });
  const restoreFailureDialog = await openDiagnostics(page, restoreDialog);
  assert.deepEqual(await previewPayload(restoreFailureDialog), [
    { operation: 'backup', step: 'restore', code: 'corrupt', revision },
    createFailure,
  ]);
  await closeDiagnostics(page);
});
