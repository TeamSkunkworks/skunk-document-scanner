import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function createReceiptFixture(browser) {
  const page = await browser.newPage();
  try {
    const encoded = await page.evaluate(() => {
      const sheet = document.createElement('canvas');
      sheet.width = 960;
      sheet.height = 720;
      const ctx = sheet.getContext('2d');
      ctx.fillStyle = '#263e36';
      ctx.fillRect(0, 0, 960, 720);
      ctx.fillStyle = '#d8d4c8';
      ctx.fillRect(90, 60, 780, 600);
      ctx.fillStyle = '#6c6a62';
      ctx.font = 'bold 54px Arial';
      ctx.fillText('FAINT RECEIPT 4820', 150, 260);
      ctx.font = '38px Arial';
      ctx.fillText('TOTAL 14300 KRW', 150, 380);
      return sheet.toDataURL('image/png').split(',')[1];
    });
    return { name: 'receipt.png', mimeType: 'image/png', buffer: Buffer.from(encoded, 'base64') };
  } finally {
    await page.close();
  }
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-tone-editor-'));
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
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  return { browser, origin };
}

async function importSingle(page, fixture) {
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type=file]').setInputFiles(fixture);
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await dialog.waitFor({ state: 'hidden' });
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
  return page.locator('.result-stage canvas');
}

async function setRangeValue(locator, value) {
  await locator.evaluate((el, nextValue) => {
    el.value = String(nextValue);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
}

async function canvasMeanLuma(canvas) {
  return canvas.evaluate((el) => {
    const ctx = el.getContext('2d');
    const { data } = ctx.getImageData(0, 0, el.width, el.height);
    let sum = 0;
    for (let p = 0; p < data.length; p += 4) {
      sum += (data[p] + data[p + 1] + data[p + 2]) / 3;
    }
    return sum / (data.length / 4);
  });
}

function rectsOverlap(a, b, epsilon = 0.5) {
  return (
    a.left < b.right - epsilon
    && a.right > b.left + epsilon
    && a.top < b.bottom - epsilon
    && a.bottom > b.top + epsilon
  );
}

test('editor brightness and contrast sliders update preview, reset cleanly, persist across reload, and preserve OCR', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const receipt = await createReceiptFixture(browser);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await importSingle(page, receipt);
  await page.getByRole('heading', { name: 'receipt' }).waitFor();

  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const savedOcrText = '영수증 수동 교정 텍스트 14,300원';
  await dialog.getByLabel('현재 페이지 텍스트').fill(savedOcrText);
  await dialog.getByRole('button', { name: '텍스트 저장' }).click();
  await dialog.getByText('텍스트를 저장했어요.').waitFor();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await dialog.waitFor({ state: 'visible' });

  const brightnessInput = dialog.locator('#scan-brightness');
  const contrastInput = dialog.locator('#scan-contrast');
  const brightnessOutput = dialog.locator('[data-brightness-value]');
  const contrastOutput = dialog.locator('[data-contrast-value]');
  const toneResetButton = dialog.getByRole('button', { name: '밝기·대비 초기화' });
  const globalResetButton = dialog.getByRole('button', { name: '원래대로 되돌리기' });

  assert.equal(await brightnessInput.inputValue(), '0');
  assert.equal(await contrastInput.inputValue(), '0');
  assert.equal(await brightnessOutput.textContent(), '0');
  assert.equal(await contrastOutput.textContent(), '0');
  assert.equal(await toneResetButton.isDisabled(), true);
  assert.equal(await globalResetButton.isDisabled(), true);

  const initialCanvas = await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '미리보기' }).click());
  const initialLuma = await canvasMeanLuma(initialCanvas);

  await dialog.getByRole('button', { name: '테두리', exact: true }).click();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.evaluate(() => {
    window.__toneCanvasAdditions = 0;
    const stage = document.querySelector('.result-sheet');
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeName === 'CANVAS') window.__toneCanvasAdditions += 1;
        }
      }
    });
    observer.observe(stage, { childList: true });
    window.__stopToneObserver = () => observer.disconnect();
  });
  const brighterCanvas = await waitForPreviewRender(page, () => brightnessInput.evaluate((el) => {
    for (const value of [10, 20, 35]) {
      el.value = String(value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }));
  await page.waitForTimeout(250);
  const renderCount = await page.evaluate(() => {
    window.__stopToneObserver?.();
    return window.__toneCanvasAdditions;
  });
  assert.equal(renderCount, 1);
  assert.equal(await dialog.locator('[data-tab="result"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await brightnessOutput.textContent(), '+35');
  assert.equal(await toneResetButton.isDisabled(), false);
  assert.equal(await globalResetButton.isDisabled(), false);
  const brighterLuma = await canvasMeanLuma(brighterCanvas);
  assert.ok(brighterLuma > initialLuma + 8, `expected brighter preview (${brighterLuma} > ${initialLuma})`);

  await waitForPreviewRender(page, () => setRangeValue(contrastInput, -25));
  assert.equal(await contrastOutput.textContent(), '-25');

  const resetToneCanvas = await waitForPreviewRender(page, () => toneResetButton.click());
  assert.equal(await brightnessInput.inputValue(), '0');
  assert.equal(await contrastInput.inputValue(), '0');
  assert.equal(await brightnessOutput.textContent(), '0');
  assert.equal(await contrastOutput.textContent(), '0');
  assert.equal(await toneResetButton.isDisabled(), true);
  assert.equal(await globalResetButton.isDisabled(), true);
  assert.ok(Math.abs((await canvasMeanLuma(resetToneCanvas)) - initialLuma) < 0.5);

  await waitForPreviewRender(page, () => setRangeValue(brightnessInput, 15));
  await waitForPreviewRender(page, () => setRangeValue(contrastInput, 25));
  assert.equal(await brightnessOutput.textContent(), '+15');
  assert.equal(await contrastOutput.textContent(), '+25');

  await dialog.getByRole('button', { name: '보정 저장' }).click();
  await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();
  await page.getByText('텍스트 있음', { exact: true }).waitFor();

  await page.reload();
  await page.getByRole('heading', { name: 'receipt' }).waitFor();

  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), savedOcrText);
  assert.equal(await dialog.locator('[data-preserved-panel]').isVisible(), false);
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await dialog.waitFor({ state: 'visible' });
  assert.equal(await brightnessInput.inputValue(), '15');
  assert.equal(await contrastInput.inputValue(), '25');
  assert.equal(await brightnessOutput.textContent(), '+15');
  assert.equal(await contrastOutput.textContent(), '+25');
  assert.equal(await toneResetButton.isDisabled(), false);
  assert.equal(await globalResetButton.isDisabled(), true);

  await waitForPreviewRender(page, () => toneResetButton.click());
  assert.equal(await brightnessInput.inputValue(), '0');
  assert.equal(await contrastInput.inputValue(), '0');
  assert.equal(await toneResetButton.isDisabled(), true);
  assert.equal(await globalResetButton.isDisabled(), false);

  await waitForPreviewRender(page, () => globalResetButton.click());
  assert.equal(await brightnessInput.inputValue(), '15');
  assert.equal(await contrastInput.inputValue(), '25');
  assert.equal(await brightnessOutput.textContent(), '+15');
  assert.equal(await contrastOutput.textContent(), '+25');
  assert.equal(await toneResetButton.isDisabled(), false);
  assert.equal(await globalResetButton.isDisabled(), true);

  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
});

test('tone controls do not overlap or overflow on mobile and desktop viewports', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const receipt = await createReceiptFixture(browser);

  for (const viewport of [
    { width: 360, height: 640 },
    { width: 1280, height: 800 },
  ]) {
    await t.test(`${viewport.width}x${viewport.height}`, async (sub) => {
      const context = await browser.newContext({ viewport });
      sub.after(() => context.close());
      const page = await context.newPage();
      page.setDefaultTimeout(8000);

      await page.goto(origin);
      await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
      await importSingle(page, receipt);
      await page.getByRole('heading', { name: 'receipt' }).waitFor();

      await page.getByRole('button', { name: '자르기 · 보정' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.waitFor({ state: 'visible' });

      const layout = await dialog.locator('.edit-controls').evaluate((container) => {
        const cRect = container.getBoundingClientRect();
        const tone = container.querySelector('.tone-controls');
        const tRect = tone.getBoundingClientRect();
        const children = [...container.children]
          .filter((el) => !el.hidden && getComputedStyle(el).display !== 'none')
          .map((el) => {
            const r = el.getBoundingClientRect();
            return { className: el.className, left: r.left, top: r.top, right: r.right, bottom: r.bottom };
          });
        return {
          containerWidth: cRect.width,
          containerRight: cRect.right,
          toneWidth: tRect.width,
          toneRight: tRect.right,
          children,
        };
      });

      assert.ok(layout.toneRight <= layout.containerRight + 1);
      assert.ok(layout.toneWidth >= layout.containerWidth - 2);
      for (let i = 0; i < layout.children.length; i += 1) {
        for (let j = i + 1; j < layout.children.length; j += 1) {
          assert.equal(rectsOverlap(layout.children[i], layout.children[j]), false);
        }
      }

      await dialog.getByRole('button', { name: '닫기' }).click();
      await dialog.waitFor({ state: 'hidden' });
    });
  }
});
