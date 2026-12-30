import assert from 'node:assert/strict';
import test from 'node:test';
import { preview } from './test-vite.js';
import { launchChromium } from './launch-chromium.js';

async function previewAfter(page, action) {
  const previous = await page.evaluateHandle(() => document.querySelector('.result-stage canvas'));
  try {
    await action();
    await page.waitForFunction((old) => {
      const canvas = document.querySelector('.result-stage canvas');
      return canvas && canvas !== old;
    }, previous);
  } finally {
    await previous.dispose();
  }
}

test('book preview round trips preserve OCR and unsaved book adjustments', { timeout: 90_000 }, async (t) => {
  const server = await preview({ logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => new Promise((resolve) => {
    server.httpServer.close(resolve);
    server.httpServer.closeAllConnections();
  }));
  const browser = await launchChromium();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}`);
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 520;
    canvas.height = 340;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#243e34';
    ctx.fillRect(0, 0, 520, 340);
    ctx.fillStyle = '#f8f5eb';
    ctx.fillRect(30, 20, 460, 300);
    ctx.fillStyle = '#6e695f';
    ctx.fillRect(257, 20, 6, 300);
    ctx.font = '24px sans-serif';
    ctx.fillText('LEFT PAGE', 65, 100);
    ctx.fillText('RIGHT PAGE', 305, 180);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  const dialog = page.getByRole('dialog');
  const close = dialog.getByRole('button', { name: '닫기', exact: true });
  const save = dialog.getByRole('button', { name: '보정 저장' });
  const editorButton = page.getByRole('button', { name: '자르기 · 보정' });
  const ocrButton = page.getByRole('button', { name: '문자 인식', exact: true });
  const text = dialog.getByLabel('현재 페이지 텍스트');
  const roundTrip = async () => {
    await previewAfter(page, () => dialog.getByText('문서 · 한 장', { exact: true }).click());
    await previewAfter(page, () => dialog.getByText('책 · 두 장', { exact: true }).click());
  };

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  await dialog.getByText('책 · 두 장', { exact: true }).click();
  await dialog.locator('input[type=file]').setInputFiles({ name: 'book.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await dialog.getByRole('button', { name: '완료 · 2장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await ocrButton.click();
  await text.fill('책 왕복 교정본');
  await dialog.getByRole('button', { name: '텍스트 저장' }).click();
  await dialog.getByText('텍스트를 저장했어요.').waitFor();
  await close.click();

  await editorButton.click();
  await roundTrip();
  await close.click();
  await dialog.waitFor({ state: 'hidden' });

  await editorButton.click();
  await roundTrip();
  await save.click();
  await dialog.waitFor({ state: 'hidden' });
  await ocrButton.click();
  assert.equal(await text.inputValue(), '책 왕복 교정본');
  assert.equal(await dialog.locator('[data-preserved-panel]').isVisible(), false);
  await close.click();

  await editorButton.click();
  const split = dialog.getByLabel('책등 위치');
  const straighten = dialog.getByLabel('책 곡면 펴기');
  await previewAfter(page, () => dialog.getByRole('button', { name: '펼친 면 회전' }).click());
  await previewAfter(page, () => split.fill('63'));
  await previewAfter(page, () => straighten.uncheck());
  const canvas = dialog.locator('.result-stage canvas');
  const dimensions = () => canvas.evaluate(({ width, height }) => [width, height]);
  const adjustedDimensions = await dimensions();
  await roundTrip();
  assert.equal(await split.inputValue(), '63');
  assert.equal(await straighten.isChecked(), false);
  assert.deepEqual(await dimensions(), adjustedDimensions);
  await save.click();
  await dialog.waitFor({ state: 'hidden' });
  await editorButton.click();
  assert.equal(await split.inputValue(), '63');
  assert.equal(await straighten.isChecked(), false);
});
