import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function createPageFixtures(browser, count) {
  const page = await browser.newPage();
  try {
    const encoded = await page.evaluate((total) => {
      return Array.from({ length: total }, (_, index) => {
        const sheet = document.createElement('canvas');
        sheet.width = 800;
        sheet.height = 600;
        const ctx = sheet.getContext('2d');
        ctx.fillStyle = '#faf8f0';
        ctx.fillRect(0, 0, 800, 600);
        ctx.fillStyle = '#15231c';
        ctx.font = 'bold 48px Arial';
        ctx.fillText(`PAGE ${index + 1}`, 120, 200);
        return sheet.toDataURL('image/png').split(',')[1];
      });
    }, count);
    return encoded.map((data, index) => ({
      name: `doc-${index + 1}.png`,
      mimeType: 'image/png',
      buffer: Buffer.from(data, 'base64'),
    }));
  } finally {
    await page.close();
  }
}

async function setupContextWithControlledOcr(browser, t) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(() => {
    window.__ocrMock = {
      recognizeCalls: 0,
      hangAtCall: 0,
      pendingJob: null,
      resultsByCall: {},
      resolvePending(text) {
        const job = this.pendingJob;
        if (!job || job.worker.terminated) return;
        this.pendingJob = null;
        job.worker.onmessage?.({
          data: {
            jobId: job.jobId,
            status: 'resolve',
            data: {
              text,
              blocks: text
                ? [{ paragraphs: [{ lines: [{ text, bbox: { x0: 10, y0: 10, x1: 100, y1: 40 } }] }] }]
                : [],
            },
          },
        });
      },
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
        if (window.__ocrMock.hangAtCall === callNumber) {
          window.__ocrMock.pendingJob = { worker: this, jobId, callNumber };
          return;
        }
        setTimeout(() => {
          if (this.terminated) return;
          const mapped = window.__ocrMock.resultsByCall[callNumber];
          const text = typeof mapped === 'string' ? mapped : `인식 결과 ${callNumber}`;
          this.onmessage?.({
            data: {
              jobId,
              status: 'resolve',
              data: {
                text,
                blocks: text
                  ? [{ paragraphs: [{ lines: [{ text, bbox: { x0: 10, y0: 10, x1: 100, y1: 40 } }] }] }]
                  : [],
              },
            },
          });
        }, 25);
      }
      terminate() {
        this.terminated = true;
      }
    };
  });
  t.after(async () => {
    await context.close();
  });
  return context;
}

async function importFixtures(page, fixtures) {
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const scanDialog = page.getByRole('dialog');
  await scanDialog.locator('input[type="file"]').setInputFiles(fixtures);
  await scanDialog.getByRole('button', { name: `완료 · ${fixtures.length}장` }).click();
  await scanDialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: new RegExp(`^${fixtures.length}페이지`) }).waitFor();
}

async function deleteDocumentInTab(page) {
  await page.bringToFront();
  await page.getByRole('button', { name: '문서 삭제' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '삭제', exact: true }).click();
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
}

test('E2E: OCR conflict preserve clears recovery panel when skipped empty edited pages leave zero remaining', { timeout: 240_000 }, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-286-e2e-'));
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

  await t.test('full session conflict preserve clears recovery panel and close discard guard', async (sub) => {
    const context = await setupContextWithControlledOcr(browser, sub);
    const tabA = await context.newPage();
    tabA.setDefaultTimeout(10_000);
    const tabB = await context.newPage();
    tabB.setDefaultTimeout(10_000);
    const errors = [];
    tabA.on('pageerror', (error) => errors.push(error.message));
    tabB.on('pageerror', (error) => errors.push(error.message));

    await tabA.goto(origin);
    await tabA.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
    const fixtures = await createPageFixtures(browser, 2);
    await importFixtures(tabA, fixtures);
    const docUrl = tabA.url();

    await tabB.goto(docUrl);
    await tabB.getByRole('button', { name: /^2페이지/ }).waitFor();
    await tabB.getByRole('button', { name: /^1페이지/ }).click();
    await tabB.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = tabB.getByRole('dialog');
    await dialog.getByLabel('현재 페이지 텍스트').fill('교정된 1페이지');
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.getByText('텍스트를 저장했어요.').waitFor();

    await tabB.evaluate(() => {
      window.__ocrMock.recognizeCalls = 0;
      window.__ocrMock.hangAtCall = 2;
      window.__ocrMock.resultsByCall = { 1: '' };
    });
    await dialog.getByLabel('범위').selectOption('all');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.getByRole('button', { name: '교정본도 교체' }).click();
    await tabB.waitForFunction(() => window.__ocrMock.pendingJob?.callNumber === 2);

    await deleteDocumentInTab(tabA);

    await tabB.bringToFront();
    await tabB.evaluate(() => window.__ocrMock.resolvePending('인식 결과 2'));
    await dialog.locator('[data-conflict-panel]').waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: '새 문서로 따로 보관' }).click();

    await dialog.getByText('완료한 결과를 새 문서로 따로 보관했어요.', { exact: true }).waitFor();
    assert.equal(await dialog.locator('[data-conflict-panel]').isVisible(), false);
    assert.equal(await dialog.locator('[data-ocr-recovery]').isVisible(), false);

    await tabB.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
  });

  await t.test('partial apply conflict preserve marks skipped empty edited pages applied and keeps remaining pages', async (sub) => {
    const context = await setupContextWithControlledOcr(browser, sub);
    const tabA = await context.newPage();
    tabA.setDefaultTimeout(10_000);
    const tabB = await context.newPage();
    tabB.setDefaultTimeout(10_000);
    const errors = [];
    tabA.on('pageerror', (error) => errors.push(error.message));
    tabB.on('pageerror', (error) => errors.push(error.message));

    await tabA.goto(origin);
    await tabA.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
    const fixtures = await createPageFixtures(browser, 3);
    await importFixtures(tabA, fixtures);
    const docUrl = tabA.url();

    await tabB.goto(docUrl);
    await tabB.getByRole('button', { name: /^3페이지/ }).waitFor();
    await tabB.getByRole('button', { name: /^1페이지/ }).click();
    await tabB.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = tabB.getByRole('dialog');
    await dialog.getByLabel('현재 페이지 텍스트').fill('교정된 1페이지');
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.getByText('텍스트를 저장했어요.').waitFor();

    await tabB.evaluate(() => {
      window.__ocrMock.recognizeCalls = 0;
      window.__ocrMock.hangAtCall = 3;
      window.__ocrMock.resultsByCall = { 1: '', 2: '인식 결과 2' };
    });
    await dialog.getByLabel('범위').selectOption('all');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.getByRole('button', { name: '교정본도 교체' }).click();
    await tabB.waitForFunction(() => window.__ocrMock.pendingJob?.callNumber === 3);
    await dialog.locator('[data-ocr-cancel]').click();
    await dialog.locator('[data-ocr-apply-partial]').waitFor({ state: 'visible' });
    assert.equal(await dialog.locator('[data-ocr-apply-partial]').textContent(), '완료한 2장 적용');

    await deleteDocumentInTab(tabA);

    await tabB.bringToFront();
    await dialog.locator('[data-ocr-apply-partial]').click();
    await dialog.locator('[data-conflict-panel]').waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: '새 문서로 따로 보관' }).click();

    await dialog.getByText('완료한 결과를 새 문서로 따로 보관했어요. 남은 페이지 인식은 새 문서에서 이어갈 수 있어요.', { exact: true }).waitFor();
    assert.equal(await dialog.locator('[data-conflict-panel]').isVisible(), false);
    assert.equal(await dialog.locator('[data-ocr-recovery]').isVisible(), true);
    assert.equal(await dialog.locator('[data-ocr-apply-partial]').isVisible(), false);
    assert.equal(await dialog.locator('[data-ocr-resume]').textContent(), '남은 1장 이어서 인식');

    await tabB.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
  });
});
