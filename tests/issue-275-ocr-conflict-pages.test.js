import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function createPageFixtures(browser, count, prefix = 'doc') {
  const page = await browser.newPage();
  try {
    const encoded = await page.evaluate(({ total, labelPrefix }) => {
      return Array.from({ length: total }, (_, index) => {
        const sheet = document.createElement('canvas');
        sheet.width = 800;
        sheet.height = 600;
        const ctx = sheet.getContext('2d');
        ctx.fillStyle = '#faf8f0';
        ctx.fillRect(0, 0, 800, 600);
        ctx.fillStyle = '#15231c';
        ctx.font = 'bold 48px Arial';
        ctx.fillText(`${labelPrefix} ${index + 1}`, 120, 200);
        return sheet.toDataURL('image/png').split(',')[1];
      });
    }, { total: count, labelPrefix: prefix.toUpperCase() });
    return encoded.map((data, index) => ({
      name: `${prefix}-${index + 1}.png`,
      mimeType: 'image/png',
      buffer: Buffer.from(data, 'base64'),
    }));
  } finally {
    await page.close();
  }
}

async function setupContextWithOcrMock(browser, t) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(() => {
    window.__ocrMock = {
      recognizeCalls: 0,
      resultsByCall: {},
    };
    window.Worker = class MockOcrWorker {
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
        }, 20);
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

async function setupTabs(browser, t) {
  const context = await setupContextWithOcrMock(browser, t);
  const tabA = await context.newPage();
  const tabB = await context.newPage();
  const errors = [];
  for (const tab of [tabA, tabB]) {
    tab.setDefaultTimeout(10_000);
    tab.on('pageerror', (error) => errors.push(error.message));
  }
  return { tabA, tabB, errors };
}

async function importFixtures(page, fixtures) {
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const scanDialog = page.getByRole('dialog');
  await scanDialog.locator('input[type="file"]').setInputFiles(fixtures);
  await scanDialog.getByRole('button', { name: `완료 · ${fixtures.length}장` }).click();
  await scanDialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: new RegExp(`^${fixtures.length}페이지`) }).waitFor();
}

async function addPagesInTab(page, fixtures, expectedTotal) {
  await page.bringToFront();
  await page.getByRole('button', { name: '사진 추가' }).click();
  const scanDialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await scanDialog.locator('input[type="file"]').setInputFiles(fixtures);
  await scanDialog.getByRole('button', { name: `완료 · ${fixtures.length}장` }).click();
  await scanDialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: new RegExp(`^${expectedTotal}페이지`) }).waitFor();
}

async function deletePageInTab(page, pageNumber) {
  await page.bringToFront();
  await page.getByRole('button', { name: new RegExp(`^${pageNumber}페이지`) }).click();
  await page.getByRole('button', { name: '페이지 삭제' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '삭제', exact: true }).click();
  await page.getByText('페이지를 삭제했어요.').waitFor();
}

async function scopeOptionValues(dialog) {
  return dialog.getByLabel('범위').locator('option').evaluateAll((options) => options.map((option) => option.value));
}

test('E2E: issue #275 OCR conflict recovery syncs pages list and scope options', { timeout: 240_000 }, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-275-e2e-'));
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

  await t.test('deleted page (3 -> 2) runs OCR on remaining pages without throwing', async (sub) => {
    const { tabA, tabB, errors } = await setupTabs(browser, sub);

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
    await dialog.getByLabel('현재 페이지 텍스트').fill('탭 B 1페이지 교정');

    await deletePageInTab(tabA, 3);

    await tabB.bringToFront();
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.locator('[data-conflict-panel]').waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: '최신 버전에 다시 적용' }).click();
    await dialog.getByText('텍스트를 저장했어요.').waitFor();

    assert.deepEqual(await scopeOptionValues(dialog), ['current', 'all']);
    await tabB.evaluate(() => { window.__ocrMock.recognizeCalls = 0; });
    await dialog.getByLabel('범위').selectOption('all');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.getByRole('button', { name: '교정본도 교체' }).click();
    await dialog.getByText(/문자 인식을 완료했어요/).waitFor();

    assert.equal(await tabB.evaluate(() => window.__ocrMock.recognizeCalls), 2);
    assert.deepEqual(errors, []);
  });

  await t.test('deleted page (2 -> 1) removes all option and resets scope to current', async (sub) => {
    const { tabA, tabB, errors } = await setupTabs(browser, sub);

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
    await dialog.getByLabel('범위').selectOption('all');
    await dialog.getByLabel('현재 페이지 텍스트').fill('탭 B 1페이지 교정');

    await deletePageInTab(tabA, 2);

    await tabB.bringToFront();
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.locator('[data-conflict-panel]').waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: '최신 버전에 다시 적용' }).click();
    await dialog.getByText('텍스트를 저장했어요.').waitFor();

    assert.deepEqual(await scopeOptionValues(dialog), ['current']);
    assert.equal(await dialog.getByLabel('범위').inputValue(), 'current');

    await tabB.evaluate(() => { window.__ocrMock.recognizeCalls = 0; });
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.getByRole('button', { name: '교체하고 다시 인식' }).click();
    await dialog.getByText(/문자 인식을 완료했어요/).waitFor();

    assert.equal(await tabB.evaluate(() => window.__ocrMock.recognizeCalls), 1);
    assert.deepEqual(errors, []);
  });

  await t.test('deleted current page reports an empty target after applying other page results', async (sub) => {
    const { tabA, tabB, errors } = await setupTabs(browser, sub);
    await tabA.goto(origin);
    await tabA.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
    await importFixtures(tabA, await createPageFixtures(browser, 2));
    await tabB.goto(tabA.url());
    await tabB.getByRole('button', { name: /^1페이지/ }).click();
    await tabB.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = tabB.getByRole('dialog');
    await dialog.getByLabel('현재 페이지 텍스트').fill('보존할 교정본');
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.getByText('텍스트를 저장했어요.').waitFor();

    await tabA.reload();
    await deletePageInTab(tabA, 1);
    await tabB.bringToFront();
    await dialog.getByLabel('범위').selectOption('all');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.getByRole('button', { name: '교정본 제외하고 인식' }).click();
    await dialog.locator('[data-conflict-panel]').waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: '최신 버전에 다시 적용' }).click();
    await dialog.getByText(/문자 인식을 완료했어요/).waitFor();
    assert.deepEqual(await scopeOptionValues(dialog), ['current']);
    assert.equal(await dialog.getByLabel('범위').inputValue(), 'current');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.getByText('인식할 페이지가 없어요. 문서를 다시 열어 페이지를 선택해 주세요.').waitFor();
    assert.equal(await tabB.evaluate(() => window.__ocrMock.recognizeCalls), 1);
    assert.deepEqual(errors, []);
  });

  await t.test('added page (1 -> 2) adds all option and includes the new page in OCR', async (sub) => {
    const { tabA, tabB, errors } = await setupTabs(browser, sub);

    await tabA.goto(origin);
    await tabA.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
    const initial = await createPageFixtures(browser, 1, 'init');
    const added = await createPageFixtures(browser, 1, 'added');
    await importFixtures(tabA, initial);
    const docUrl = tabA.url();

    await tabB.goto(docUrl);
    await tabB.getByRole('button', { name: /^1페이지/ }).click();
    await tabB.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = tabB.getByRole('dialog');
    assert.deepEqual(await scopeOptionValues(dialog), ['current']);
    await dialog.getByLabel('현재 페이지 텍스트').fill('탭 B 1페이지 교정');

    await addPagesInTab(tabA, added, 2);

    await tabB.bringToFront();
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.locator('[data-conflict-panel]').waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: '최신 버전에 다시 적용' }).click();
    await dialog.getByText('텍스트를 저장했어요.').waitFor();

    assert.deepEqual(await scopeOptionValues(dialog), ['current', 'all']);
    await tabB.evaluate(() => { window.__ocrMock.recognizeCalls = 0; });
    await dialog.getByLabel('범위').selectOption('all');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.getByRole('button', { name: '교정본도 교체' }).click();
    await dialog.getByText(/문자 인식을 완료했어요/).waitFor();

    assert.equal(await tabB.evaluate(() => window.__ocrMock.recognizeCalls), 2);
    assert.deepEqual(errors, []);
  });
});
