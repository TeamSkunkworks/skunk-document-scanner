import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalSettingsKey, normalizeSettingsForCompare } from '../src/editor.js';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

test('canonicalSettingsKey normalizes spreadTurns, turns, split, mode, and key order', () => {
  const baseCorners = [
    { x: 0.05, y: 0.06 },
    { x: 0.95, y: 0.05 },
    { x: 0.94, y: 0.94 },
    { x: 0.04, y: 0.95 },
  ];
  const initialBook = {
    mode: 'book',
    corners: baseCorners,
    split: null,
    straighten: true,
    filter: 'auto',
    turns: 0,
    erasures: [],
  };
  const rotatedFourTimes = {
    erasures: [],
    filter: 'auto',
    turns: 0,
    straighten: true,
    split: null,
    corners: baseCorners.map(({ y, x }) => ({ y, x })),
    mode: 'book',
    spreadTurns: 0,
  };
  const wrappedTurns = {
    ...initialBook,
    turns: 4,
    spreadTurns: 4,
  };
  const missingDefaults = {
    mode: 'book',
    corners: baseCorners,
    straighten: true,
    filter: 'auto',
    erasures: [],
  };

  assert.equal(canonicalSettingsKey(initialBook), canonicalSettingsKey(rotatedFourTimes));
  assert.equal(canonicalSettingsKey(initialBook), canonicalSettingsKey(wrappedTurns));
  assert.equal(canonicalSettingsKey(initialBook), canonicalSettingsKey(missingDefaults));
  assert.deepEqual(
    normalizeSettingsForCompare(initialBook),
    normalizeSettingsForCompare(rotatedFourTimes),
  );

  assert.notEqual(
    canonicalSettingsKey(initialBook),
    canonicalSettingsKey({ ...initialBook, spreadTurns: 1 }),
  );
  assert.notEqual(
    canonicalSettingsKey(initialBook),
    canonicalSettingsKey({ ...initialBook, turns: 1 }),
  );
  assert.notEqual(
    canonicalSettingsKey(initialBook),
    canonicalSettingsKey({ ...initialBook, filter: 'gray' }),
  );
});

async function createBookFixture(browser) {
  const page = await browser.newPage();
  try {
    const encoded = await page.evaluate(() => {
      const sheet = document.createElement('canvas');
      sheet.width = 1040;
      sheet.height = 690;
      const ctx = sheet.getContext('2d');
      ctx.fillStyle = '#243e34';
      ctx.fillRect(0, 0, 1040, 690);
      ctx.fillStyle = '#f8f5eb';
      ctx.fillRect(70, 45, 900, 598);
      const spine = ctx.createLinearGradient(493, 0, 563, 0);
      spine.addColorStop(0, '#f8f5eb');
      spine.addColorStop(0.5, '#6e695f');
      spine.addColorStop(1, '#f8f5eb');
      ctx.fillStyle = spine;
      ctx.fillRect(493, 45, 70, 598);
      ctx.fillStyle = '#1c2720';
      ctx.font = 'bold 40px sans-serif';
      ctx.fillText('LEFT PAGE', 120, 180);
      ctx.fillText('RIGHT PAGE', 590, 180);
      return sheet.toDataURL('image/png').split(',')[1];
    });
    return { name: 'book.png', mimeType: 'image/png', buffer: Buffer.from(encoded, 'base64') };
  } finally {
    await page.close();
  }
}

async function waitForPreviewRender(page, action) {
  const previous = await page.evaluateHandle(() => document.querySelector('.result-stage canvas'));
  try {
    await action();
    await page.waitForFunction(
      (oldCanvas) => {
        const current = document.querySelector('.result-stage canvas');
        return Boolean(current && current !== oldCanvas);
      },
      previous,
    );
  } finally {
    await previous.dispose();
  }
}

test('rotating book spread 4 times clears dirty state and preserves OCR on filter-only save', { timeout: 60_000 }, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-288-'));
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
  const fixture = await createBookFixture(browser);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('책 · 두 장', { exact: true }).click();
  await dialog.locator('input[type=file]').setInputFiles(fixture);
  await dialog.getByRole('button', { name: '완료 · 2장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: 'book' }).waitFor();

  const savedOcrText = '펼친 면 회전 회귀 검증 교정문';
  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  await dialog.getByLabel('현재 페이지 텍스트').fill(savedOcrText);
  await dialog.getByRole('button', { name: '텍스트 저장' }).click();
  await dialog.getByText(/텍스트를 저장했어요\./).waitFor();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const spreadRotate = dialog.getByRole('button', { name: '펼친 면 회전' });
  for (let i = 0; i < 4; i += 1) {
    await waitForPreviewRender(page, () => spreadRotate.click());
  }

  const prevented = await page.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  assert.equal(prevented, false);

  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  for (let i = 0; i < 4; i += 1) {
    await waitForPreviewRender(page, () => spreadRotate.click());
  }
  await waitForPreviewRender(page, () => dialog.getByLabel('색상').selectOption('gray'));
  await dialog.getByRole('button', { name: '보정 저장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();

  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), savedOcrText);
  assert.equal(await dialog.locator('[data-preserved-panel]').isVisible(), false);
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  assert.deepEqual(errors, []);
  await context.close();
});
