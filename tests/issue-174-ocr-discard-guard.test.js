import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import * as actions from '../src/actions.js';

const { hasUnappliedOcrResults, unappliedOcrPages } = actions;

test('unit: unappliedOcrPages only counts recognized pages that were not applied yet', () => {
  const pages = [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }];
  assert.deepEqual(unappliedOcrPages(null), []);
  assert.equal(hasUnappliedOcrResults(null), false);
  assert.equal(hasUnappliedOcrResults(undefined), false);
  assert.equal(hasUnappliedOcrResults({ pages, resultsByPageId: new Map(), appliedIds: new Set() }), false);

  const partial = {
    pages,
    resultsByPageId: new Map([['p1', { text: '첫째' }], ['p2', { text: '둘째' }]]),
    appliedIds: new Set(),
  };
  assert.deepEqual(unappliedOcrPages(partial).map((item) => item.id), ['p1', 'p2']);
  assert.equal(hasUnappliedOcrResults(partial), true);

  const applied = { ...partial, appliedIds: new Set(['p1', 'p2']) };
  assert.deepEqual(unappliedOcrPages(applied), []);
  assert.equal(hasUnappliedOcrResults(applied), false);

  const partlyApplied = { ...partial, appliedIds: new Set(['p1']) };
  assert.deepEqual(unappliedOcrPages(partlyApplied).map((item) => item.id), ['p2']);
  assert.equal(hasUnappliedOcrResults(partlyApplied), true);

  const saveFailed = {
    pages,
    resultsByPageId: new Map(pages.map((item) => [item.id, { text: item.id }])),
    appliedIds: new Set(),
    outcome: 'save-error',
  };
  assert.equal(hasUnappliedOcrResults(saveFailed), true);
});

async function createPageFixtures(browser) {
  const page = await browser.newPage();
  try {
    const encoded = await page.evaluate(() => {
      return ['FIRST', 'SECOND', 'THIRD'].map((label) => {
        const sheet = document.createElement('canvas');
        sheet.width = 800;
        sheet.height = 600;
        const ctx = sheet.getContext('2d');
        ctx.fillStyle = '#faf8f0';
        ctx.fillRect(0, 0, 800, 600);
        ctx.fillStyle = '#15231c';
        ctx.font = 'bold 48px Arial';
        ctx.fillText(label, 120, 200);
        return sheet.toDataURL('image/png').split(',')[1];
      });
    });
    return encoded.map((data, index) => ({
      name: `doc-${index + 1}.png`,
      mimeType: 'image/png',
      buffer: Buffer.from(data, 'base64'),
    }));
  } finally {
    await page.close();
  }
}

async function setupControlledOcrPage(browser, origin, t) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(() => {
    window.__ocrMock = {
      recognizeCalls: 0,
      hangAtCall: 0,
      pendingJob: null,
      terminatedWorkers: 0,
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
        if (!this.terminated) {
          this.terminated = true;
          window.__ocrMock.terminatedWorkers += 1;
        }
      }
    };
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

async function importFixtures(page, fixtures) {
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const scanDialog = page.getByRole('dialog');
  await scanDialog.locator('input[type="file"]').setInputFiles(fixtures);
  await scanDialog.getByRole('button', { name: `완료 · ${fixtures.length}장` }).click();
  await scanDialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: new RegExp(`^${fixtures.length}페이지`) }).waitFor();
}

async function createPartialSession(page, dialog) {
  await page.evaluate(() => {
    window.__ocrMock.hangAtCall = 2;
    window.__ocrMock.recognizeCalls = 0;
  });
  await dialog.getByLabel('범위').selectOption('all');
  await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
  await page.waitForFunction(() => window.__ocrMock.pendingJob?.callNumber === 2);
  await dialog.locator('[data-ocr-cancel]').click();
  await dialog.getByText(/총 3장 중 1페이지 인식을 완료했고, 2페이지에서 중단됐어요/).waitFor();
  await dialog.locator('[data-ocr-apply-partial]').waitFor({ state: 'visible' });
  assert.equal(await dialog.locator('[data-ocr-apply-partial]').textContent(), '완료한 1장 적용');
  assert.equal(await dialog.locator('[data-ocr-resume]').textContent(), '남은 2장 이어서 인식');
}

test('E2E: unapplied OCR results are kept on cancel and discarded only explicitly', { timeout: 240_000 }, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-174-e2e-'));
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
  const fixtures = await createPageFixtures(browser);
  const discardPanel = (dialog) => dialog.locator('[data-ocr-discard-confirm]');
  const discardButton = (dialog) => dialog.locator('[data-ocr-discard-results]');

  await t.test('changing scope or language asks before discarding and cancel keeps the recovery session', async (sub) => {
    const { page, errors } = await setupControlledOcrPage(browser, origin, sub);
    await importFixtures(page, fixtures);
    await page.getByRole('button', { name: /^1페이지/ }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await createPartialSession(page, dialog);

    await dialog.getByLabel('범위').selectOption('current');
    await discardPanel(dialog).waitFor({ state: 'visible' });
    assert.equal(await discardButton(dialog).textContent(), '버리고 설정 변경');
    assert.match(await dialog.locator('[data-ocr-discard-message]').textContent(), /아직 적용하지 않은 인식 결과가 1장 있어요/);
    assert.equal(await dialog.getByLabel('범위').inputValue(), 'all');
    assert.equal(await dialog.locator('[data-ocr-apply-partial]').isVisible(), true);

    await dialog.locator('[data-ocr-keep-results]').click();
    await discardPanel(dialog).waitFor({ state: 'hidden' });
    await dialog.getByText('인식 결과를 유지했어요. 완료한 결과를 적용하거나 남은 페이지를 이어서 인식할 수 있어요.').waitFor();
    assert.equal(await dialog.getByLabel('범위').inputValue(), 'all');
    assert.equal(await dialog.locator('[data-ocr-apply-partial]').isVisible(), true);
    assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-ocr-apply-partial')), true);

    await dialog.getByLabel('언어').selectOption('eng');
    await discardPanel(dialog).waitFor({ state: 'visible' });
    assert.equal(await dialog.getByLabel('언어').inputValue(), 'kor+eng');

    await discardButton(dialog).click();
    await discardPanel(dialog).waitFor({ state: 'hidden' });
    await dialog.locator('[data-ocr-recovery]').waitFor({ state: 'hidden' });
    await dialog.getByText('인식 결과를 버리고 설정을 변경했어요.').waitFor();
    assert.equal(await dialog.getByLabel('언어').inputValue(), 'eng');
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '');
    assert.deepEqual(errors, []);
  });

  await t.test('starting a new recognition asks before replacing unapplied results and shows no guard when none remain', async (sub) => {
    const { page, errors } = await setupControlledOcrPage(browser, origin, sub);
    await importFixtures(page, fixtures);
    await page.getByRole('button', { name: /^1페이지/ }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await createPartialSession(page, dialog);

    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await discardPanel(dialog).waitFor({ state: 'visible' });
    assert.equal(await discardButton(dialog).textContent(), '버리고 새로 인식');
    assert.equal(await dialog.locator('[data-ocr-apply-partial]').isVisible(), true);

    await dialog.locator('[data-ocr-keep-results]').click();
    await discardPanel(dialog).waitFor({ state: 'hidden' });
    assert.equal(await dialog.locator('[data-ocr-apply-partial]').isVisible(), true);

    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await discardPanel(dialog).waitFor({ state: 'visible' });
    await page.evaluate(() => {
      window.__ocrMock.hangAtCall = 0;
      window.__ocrMock.recognizeCalls = 0;
    });
    await discardButton(dialog).click();
    await dialog.getByText('문자 인식을 완료했어요.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__ocrMock.recognizeCalls), 3);
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '인식 결과 1');
    await dialog.locator('[data-ocr-recovery]').waitFor({ state: 'hidden' });

    await dialog.getByLabel('언어').selectOption('eng');
    await discardPanel(dialog).waitFor({ state: 'hidden' });
    assert.equal(await dialog.getByLabel('언어').inputValue(), 'eng');
    await dialog.getByLabel('범위').selectOption('current');
    await discardPanel(dialog).waitFor({ state: 'hidden' });
    assert.equal(await dialog.getByLabel('범위').inputValue(), 'current');

    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
  });

  await t.test('closing with fully recognized but unsaved results asks first and explicit discard leaves saved text untouched', async (sub) => {
    const { page, errors } = await setupControlledOcrPage(browser, origin, sub);
    await importFixtures(page, fixtures.slice(0, 2));
    await page.evaluate(() => {
      window.__saveControl = { failNext: true };
      const originalPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, ...rest) {
        if (value?.pages && window.__saveControl.failNext) {
          window.__saveControl.failNext = false;
          throw new DOMException('save failed', 'UnknownError');
        }
        return originalPut.call(this, value, ...rest);
      };
    });
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('범위').selectOption('all');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.getByText('인식은 완료했지만 저장하지 못했어요. 완료한 결과를 적용하거나 다시 저장해 주세요.').waitFor();
    await dialog.locator('[data-ocr-apply-partial]').waitFor({ state: 'visible' });
    assert.equal(await dialog.locator('[data-ocr-apply-partial]').textContent(), '완료한 2장 적용');

    await dialog.getByRole('button', { name: '닫기' }).click();
    await discardPanel(dialog).waitFor({ state: 'visible' });
    assert.equal(await discardButton(dialog).textContent(), '버리고 닫기');
    assert.equal(await dialog.isVisible(), true);

    await dialog.locator('[data-ocr-keep-results]').click();
    await discardPanel(dialog).waitFor({ state: 'hidden' });
    await dialog.getByText('인식 결과를 유지했어요. 완료한 결과를 적용할 수 있어요.').waitFor();
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await dialog.locator('[data-ocr-apply-partial]').isVisible(), true);

    await dialog.getByRole('button', { name: '닫기' }).click();
    await discardPanel(dialog).waitFor({ state: 'visible' });
    await discardButton(dialog).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    await dialog.getByLabel('현재 페이지 텍스트').waitFor();
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '');
    assert.deepEqual(errors, []);
  });

  await t.test('already applied results need no discard confirmation and stay saved', async (sub) => {
    const { page, errors } = await setupControlledOcrPage(browser, origin, sub);
    await importFixtures(page, fixtures);
    await page.getByRole('button', { name: /^1페이지/ }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await createPartialSession(page, dialog);

    await dialog.locator('[data-ocr-apply-partial]').click();
    await dialog.getByText('완료한 1페이지 결과를 적용했어요. 남은 2장을 이어서 인식할 수 있어요.').waitFor();
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '인식 결과 1');
    assert.equal(await dialog.locator('[data-ocr-apply-partial]').isVisible(), false);
    assert.equal(await dialog.locator('[data-ocr-resume]').isVisible(), true);

    await dialog.getByLabel('언어').selectOption('eng');
    await discardPanel(dialog).waitFor({ state: 'hidden' });
    await dialog.locator('[data-ocr-recovery]').waitFor({ state: 'hidden' });
    assert.equal(await dialog.getByLabel('언어').inputValue(), 'eng');
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '인식 결과 1');

    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
  });
});
