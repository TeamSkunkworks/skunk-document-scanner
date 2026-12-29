import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function createPageFixture(browser) {
  const page = await browser.newPage();
  try {
    const encoded = await page.evaluate(() => {
      const sheet = document.createElement('canvas');
      sheet.width = 800;
      sheet.height = 600;
      const ctx = sheet.getContext('2d');
      ctx.fillStyle = '#faf8f0';
      ctx.fillRect(0, 0, 800, 600);
      ctx.fillStyle = '#15231c';
      ctx.font = 'bold 48px Arial';
      ctx.fillText('FIRST', 120, 200);
      return sheet.toDataURL('image/png').split(',')[1];
    });
    return [{
      name: 'doc-1.png',
      mimeType: 'image/png',
      buffer: Buffer.from(encoded, 'base64'),
    }];
  } finally {
    await page.close();
  }
}

async function setupPage(browser, origin, t) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(() => {
    window.__ocrMock = {
      recognizeCalls: 0,
      hangAtCall: 0,
    };
    window.Worker = class ControlledOcrWorker {
      constructor() {
        this.terminated = false;
      }
      postMessage({ jobId, action }) {
        if (this.terminated) return;
        if (action !== 'recognize') {
          queueMicrotask(() => {
            if (this.terminated) return;
            this.onmessage?.({ data: { jobId, status: 'resolve', data: {} } });
          });
          return;
        }
        window.__ocrMock.recognizeCalls += 1;
        const callNumber = window.__ocrMock.recognizeCalls;
        if (window.__ocrMock.hangAtCall === callNumber) return;
        setTimeout(() => {
          if (this.terminated) return;
          const text = `인식 결과 ${callNumber}`;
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
        }, 25);
      }
      terminate() {
        this.terminated = true;
      }
    };
    window.__prepMock = {
      statusState: 'missing',
      autoRelease: true,
      prepareCalls: 0,
      pendingPort: null,
      releaseReady() {
        const port = this.pendingPort;
        this.pendingPort = null;
        this.statusState = 'ready';
        port?.postMessage({ type: 'skunk:optional-resources-status', state: 'ready' });
      },
    };
    const fakeOptionalWorker = {
      postMessage(message, transfer) {
        const port = transfer?.[0];
        if (!port) return;
        if (message.type === 'skunk:optional-resources-status') {
          queueMicrotask(() => port.postMessage({ type: 'skunk:optional-resources-status', state: window.__prepMock.statusState }));
          return;
        }
        if (message.type !== 'skunk:prepare-optional-resources') return;
        window.__prepMock.prepareCalls += 1;
        window.__prepMock.pendingPort = port;
        if (window.__prepMock.autoRelease) queueMicrotask(() => window.__prepMock.releaseReady());
      },
    };
    try {
      Object.defineProperty(navigator.serviceWorker, 'getRegistrations', {
        configurable: true,
        value: async () => [{
          scope: new URL('./', new URL('./sw.js', document.baseURI)).href,
          active: fakeOptionalWorker,
        }],
      });
    } catch {}
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(async () => {
    await context.close();
  });
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  return { page, errors };
}

async function assertDialogLocked(dialog) {
  assert.equal(await dialog.getAttribute('data-busy'), 'true');
  assert.equal(await dialog.getByLabel('언어').isDisabled(), true);
  assert.equal(await dialog.getByLabel('범위').isDisabled(), true);
  assert.equal(await dialog.getByRole('button', { name: '문자 인식 시작' }).isDisabled(), true);
  assert.equal(await dialog.getByLabel('현재 페이지 텍스트').isDisabled(), true);
  assert.equal(await dialog.getByRole('button', { name: '닫기' }).isDisabled(), true);
}

async function assertDialogUnlocked(dialog) {
  assert.equal(await dialog.getAttribute('data-busy'), null);
  assert.equal(await dialog.getByLabel('언어').isDisabled(), false);
  assert.equal(await dialog.getByLabel('범위').isDisabled(), false);
  assert.equal(await dialog.getByRole('button', { name: '문자 인식 시작' }).isDisabled(), false);
  assert.equal(await dialog.getByLabel('현재 페이지 텍스트').isDisabled(), false);
  assert.equal(await dialog.getByRole('button', { name: '닫기' }).isDisabled(), false);
}

test('E2E: 모델 준비 완료가 진행 중인 문자 인식의 입력 잠금을 풀지 않고 인식 중단과 단독 완료 뒤 복구를 유지한다', { timeout: 90_000 }, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-120-e2e-'));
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
  const fixtures = await createPageFixture(browser);
  const { page, errors } = await setupPage(browser, origin, t);

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const scanDialog = page.getByRole('dialog');
  await scanDialog.locator('input[type="file"]').setInputFiles(fixtures);
  await scanDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await scanDialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: /^1페이지/ }).waitFor();

  await page.getByRole('button', { name: /^1페이지/ }).click();
  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const prepareButton = dialog.locator('[data-prepare-ocr]');
  const cancelButton = dialog.locator('[data-ocr-cancel]');

  await prepareButton.waitFor({ state: 'visible' });
  await prepareButton.click();
  await dialog.getByText('한국어 + 영어 인식 모델을 오프라인으로 사용할 수 있어요.', { exact: true }).waitFor();
  await assertDialogUnlocked(dialog);
  assert.equal(await cancelButton.isHidden(), true);
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.evaluate(() => {
    window.__prepMock.statusState = 'missing';
    window.__prepMock.autoRelease = false;
    window.__prepMock.prepareCalls = 0;
    window.__ocrMock.hangAtCall = 1;
    window.__ocrMock.recognizeCalls = 0;
  });

  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  await prepareButton.waitFor({ state: 'visible' });
  await prepareButton.click();
  await page.waitForFunction(() => window.__prepMock.prepareCalls === 1);

  await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
  await page.waitForFunction(() => window.__ocrMock.recognizeCalls === 1);
  await cancelButton.waitFor({ state: 'visible' });
  assert.equal(await cancelButton.isDisabled(), false);
  await assertDialogLocked(dialog);

  await page.evaluate(() => window.__prepMock.releaseReady());
  await dialog.getByText('한국어 + 영어 인식 모델을 오프라인으로 사용할 수 있어요.', { exact: true }).waitFor();
  await assertDialogLocked(dialog);
  assert.equal(await cancelButton.isVisible(), true);
  assert.equal(await cancelButton.isDisabled(), false);
  assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '');
  assert.equal(await page.evaluate(() => window.__ocrMock.recognizeCalls), 1);

  await cancelButton.click();
  await dialog.getByText('문자 인식을 중단했어요.', { exact: true }).waitFor();
  await assertDialogUnlocked(dialog);
  assert.equal(await cancelButton.isHidden(), true);
  assert.equal(await page.evaluate(() => window.__ocrMock.recognizeCalls), 1);

  await page.evaluate(() => {
    window.__ocrMock.hangAtCall = 0;
    window.__ocrMock.recognizeCalls = 0;
  });
  await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
  await dialog.getByText('문자 인식을 완료했어요.', { exact: true }).waitFor();
  assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '인식 결과 1');
  await assertDialogUnlocked(dialog);
  assert.equal(await cancelButton.isHidden(), true);
  assert.deepEqual(errors, []);
});
