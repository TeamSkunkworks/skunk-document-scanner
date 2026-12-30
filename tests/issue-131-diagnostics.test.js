import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

const privateData = '비밀사진-secret-131';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-diagnostics-'));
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
  assert.doesNotMatch(await dialog.innerText(), /secret-131/);
  return text;
}

async function copyPayload(page, dialog) {
  const text = await previewPayload(dialog);
  const copies = await page.evaluate(() => window.copiedDiagnostics.length);
  await dialog.getByRole('button', { name: '진단 정보 복사' }).click();
  await dialog.getByText('진단 정보를 복사했어요.', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate((index) => window.copiedDiagnostics.slice(index), copies), [text]);
  return JSON.parse(text);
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

test('DB and export diagnostics are local, opt-in, allowlisted, and omit cancellation', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  await page.addInitScript((marker) => {
    delete Navigator.prototype.serviceWorker;
    window.copiedDiagnostics = [];
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text) => { window.copiedDiagnostics.push(text); } },
    });
    const open = indexedDB.open.bind(indexedDB);
    let failOnce = new URLSearchParams(location.search).has('credential');
    indexedDB.open = (...args) => {
      if (!failOnce) return open(...args);
      failOnce = false;
      throw new DOMException(`${marker} ${location.href}`, 'QuotaExceededError');
    };
  }, privateData);

  const leakedConsole = [];
  page.on('console', (message) => {
    if (message.text().includes(privateData)) leakedConsole.push(message.text());
  });
  const requests = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname !== '/scan.svg') requests.push(request.url());
  });
  await page.goto(`${origin}/?credential=secret-131`);
  await page.getByRole('heading', { name: '보관함을 열 수 없어요' }).waitFor();
  const revision = await page.locator('meta[name="skunk-release"]').getAttribute('content');
  assert.match(revision, /^[0-9a-f]{16}$/);
  assert.equal(await diagnostics(page).count(), 0);
  const dbFailure = { operation: 'storage', step: 'open', code: 'quota', revision };
  const requestCount = requests.length;
  const dbDialog = await openDiagnostics(page);
  await dbDialog.getByText(/저장 공간을 확보/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.copiedDiagnostics), []);
  assert.deepEqual(await copyPayload(page, dbDialog), [dbFailure]);
  assert.deepEqual(requests.slice(requestCount), []);
  await dbDialog.getByRole('button', { name: '닫기' }).click();
  await page.getByRole('button', { name: '다시 시도' }).click();
  await importPhoto(page);

  await page.getByRole('button', { name: '내보내기' }).click();
  const exporter = page.getByRole('dialog', { name: '내보내기' });
  await page.evaluate(() => {
    const original = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function () {
      if (this.type !== 'image/jpeg') return original.call(this);
      return new Promise((resolve) => {
        window.resumeExport = () => { resolve(original.call(this)); };
      });
    };
    window.restoreArrayBuffer = () => { Blob.prototype.arrayBuffer = original; };
  });
  await exporter.getByRole('button', { name: /PDF 문서 · A4 맞춤/ }).click();
  await page.waitForFunction(() => typeof window.resumeExport === 'function');
  await exporter.getByRole('button', { name: '파일 만들기 중단' }).click();
  await page.evaluate(() => {
    window.restoreArrayBuffer();
    window.resumeExport();
  });
  await exporter.getByText('파일 만들기를 중단했어요.', { exact: false }).waitFor();
  assert.equal(await exporter.getByRole('button', { name: '로컬 진단 정보' }).count(), 0);
  await exporter.getByRole('button', { name: '닫기' }).click();
  await page.locator('.desktop-rail').getByRole('button', { name: '내 보관함' }).click();
  const afterCancel = await openDiagnostics(page);
  assert.deepEqual(JSON.parse(await previewPayload(afterCancel)), [dbFailure]);
  await afterCancel.getByRole('button', { name: '닫기' }).click();

  await page.getByRole('button', { name: /비밀사진-secret-131/ }).click();
  await page.getByRole('button', { name: '내보내기' }).click();
  for (const failure of [
    { name: 'Error', message: '한 번에 PDF로 내보내기에는 문서가 너무 커요. JPG로 저장해 주세요.', code: 'unknown' },
    { name: 'Error', message: 'JPG ZIP 파일의 형식 한도를 넘었어요. 페이지를 나누어 각각 내보내 주세요.', code: 'unknown' },
    { name: 'QuotaExceededError', message: privateData, code: 'quota' },
    { name: 'Error', message: privateData, resourceCode: 'pdf-engine-unavailable', code: 'unavailable' },
    { name: 'Error', message: privateData, resourceCode: 'pdf-font-unavailable', code: 'unavailable' },
  ]) {
    await page.evaluate((failure) => {
      window.originalCreateObjectURL ??= URL.createObjectURL;
      URL.createObjectURL = () => {
        const error = new Error(failure.message);
        error.name = failure.name;
        error.code = failure.resourceCode;
        throw error;
      };
    }, failure);
    await exporter.getByRole('button', { name: /JPG 이미지/ }).click();
    if (failure.code === 'unknown') await exporter.getByText(failure.message, { exact: true }).waitFor();
    if (failure.code === 'quota') await exporter.getByText(/백업/).waitFor();
    if (failure.code === 'unavailable') {
      await exporter.getByText(/네트워크에 연결하거나/, { exact: false }).waitFor();
      const resourceDialog = await openDiagnostics(page, exporter);
      await resourceDialog.getByText(/필요한 리소스를 오프라인으로 준비/).waitFor();
      await resourceDialog.getByRole('button', { name: '닫기' }).click();
    }
  }
  await page.evaluate(() => { URL.createObjectURL = window.originalCreateObjectURL; });
  await page.evaluate((marker) => {
    const OriginalFile = window.File;
    window.File = class extends OriginalFile {
      constructor(parts, name, options) {
        if (name.includes(marker)) throw new DOMException(`${name} ${location.href}`, 'NetworkError');
        super(parts, name, options);
      }
    };
  }, privateData);
  await exporter.getByRole('button', { name: /JPG 이미지/ }).click();
  const exportDialog = await openDiagnostics(page, exporter);
  await exportDialog.getByText(/네트워크 연결을 확인/).waitFor();
  assert.deepEqual(await copyPayload(page, exportDialog), [
    { operation: 'export', step: 'create-file', code: 'connection', revision },
    { operation: 'export', step: 'create-file', code: 'unavailable', revision },
    { operation: 'export', step: 'create-file', code: 'quota', revision },
    { operation: 'export', step: 'create-file', code: 'unknown', revision },
    dbFailure,
  ]);
  assert.deepEqual(leakedConsole, []);
  await page.goto(origin);
  const afterReload = await openDiagnostics(page);
  await afterReload.getByText('이 탭에 기록된 실패가 없어요.').waitFor();
});

test('a genuine service worker precache integrity failure exposes only its classified record', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const proxy = createServer((request, response) => {
    if (new URL(request.url, origin).pathname === '/scan-512.png') {
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end(privateData);
      return;
    }
    get(new URL(request.url, origin), (upstream) => {
      response.writeHead(upstream.statusCode, upstream.headers);
      upstream.pipe(response);
    }).on('error', () => { response.destroy(); });
  });
  t.after(() => stopServer(proxy));
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const page = await browser.newPage();
  await page.addInitScript(() => {
    navigator.serviceWorker.addEventListener('message', ({ data }) => {
      if (data?.type === 'skunk:install-failed') window.reportedFailure = data;
    });
  });
  await page.goto(`http://127.0.0.1:${proxy.address().port}/`);
  await page.waitForFunction(() => window.reportedFailure?.code === 'integrity');
  const revision = await page.evaluate(() => window.reportedFailure.revision);
  assert.match(revision, /^[0-9a-f]{16}$/);
  const dialog = await openDiagnostics(page);
  await dialog.getByText(/파일을 확인하지 못했어요/).waitFor();
  assert.deepEqual(JSON.parse(await previewPayload(dialog)), [{
    operation: 'offline', step: 'prepare', code: 'integrity', revision,
  }]);
});
