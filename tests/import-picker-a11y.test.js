import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-import-a11y-'));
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

async function createPhotoFixtures(page) {
  const encoded = await page.evaluate(() => {
    const sheet = document.createElement('canvas');
    sheet.width = 640;
    sheet.height = 480;
    const ctx = sheet.getContext('2d');
    ctx.fillStyle = '#263e36';
    ctx.fillRect(0, 0, 640, 480);
    ctx.fillStyle = '#faf8f0';
    ctx.fillRect(70, 50, 500, 380);
    ctx.fillStyle = '#15231c';
    ctx.font = 'bold 36px Arial';
    ctx.fillText('SINGLE PAGE', 140, 240);
    const single = sheet.toDataURL('image/png').split(',')[1];

    sheet.width = 840;
    sheet.height = 540;
    ctx.fillStyle = '#243e34';
    ctx.fillRect(0, 0, 840, 540);
    ctx.fillStyle = '#f8f5eb';
    ctx.fillRect(50, 35, 740, 470);
    const spine = ctx.createLinearGradient(395, 0, 445, 0);
    spine.addColorStop(0, '#f8f5eb');
    spine.addColorStop(0.5, '#6e695f');
    spine.addColorStop(1, '#f8f5eb');
    ctx.fillStyle = spine;
    ctx.fillRect(395, 35, 50, 470);
    ctx.fillStyle = '#1c2720';
    ctx.font = 'bold 30px Arial';
    ctx.fillText('LEFT', 130, 150);
    ctx.fillText('RIGHT', 540, 150);
    const book = sheet.toDataURL('image/png').split(',')[1];

    return { single, book };
  });
  return {
    single: { name: 'page.png', mimeType: 'image/png', buffer: Buffer.from(encoded.single, 'base64') },
    book: { name: 'book.png', mimeType: 'image/png', buffer: Buffer.from(encoded.book, 'base64') },
  };
}

test('import picker exposes button role, opens single file chooser on Enter/Space/click/touch, and preserves drop, multi-select, and book mode', async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ hasTouch: true });
  t.after(async () => { await context.close(); });
  const page = await context.newPage();
  await page.goto(origin, { waitUntil: 'networkidle' });

  const fixtures = await createPhotoFixtures(page);

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.waitFor({ state: 'visible' });

  const picker = dialog.getByRole('button', { name: '사진 또는 PDF를 선택하거나 여기에 놓기' });
  await picker.waitFor({ state: 'visible' });

  const meta = await picker.evaluate((el) => {
    const describedBy = el.getAttribute('aria-describedby');
    const description = describedBy ? document.getElementById(describedBy)?.textContent?.trim() : '';
    const rect = el.getBoundingClientRect();
    return {
      tagName: el.tagName,
      type: el.getAttribute('type'),
      description,
      width: rect.width,
      height: rect.height,
    };
  });
  assert.equal(meta.tagName, 'BUTTON');
  assert.equal(meta.type, 'button');
  assert.equal(meta.description, 'JPG, PNG, HEIC, PDF 파일을 한 번에 가져올 수 있어요.');
  assert.ok(meta.width > 300, `expected full-width button, got ${meta.width}`);
  assert.ok(meta.height >= 200, `expected drop-zone height, got ${meta.height}`);

  let chooserCount = 0;
  page.on('filechooser', () => { chooserCount += 1; });

  chooserCount = 0;
  await picker.focus();
  await Promise.all([page.waitForEvent('filechooser'), page.keyboard.press('Enter')]);
  await page.waitForTimeout(50);
  assert.equal(chooserCount, 1);

  chooserCount = 0;
  await picker.focus();
  await Promise.all([page.waitForEvent('filechooser'), page.keyboard.press('Space')]);
  await page.waitForTimeout(50);
  assert.equal(chooserCount, 1);

  chooserCount = 0;
  await Promise.all([page.waitForEvent('filechooser'), picker.tap()]);
  await page.waitForTimeout(50);
  assert.equal(chooserCount, 1);

  chooserCount = 0;
  const [multiChooser] = await Promise.all([page.waitForEvent('filechooser'), picker.click()]);
  await page.waitForTimeout(50);
  assert.equal(chooserCount, 1);
  assert.equal(multiChooser.isMultiple(), true);
  await multiChooser.setFiles([fixtures.single, { ...fixtures.single, name: 'page-2.png' }]);

  const doneButton = dialog.locator('[data-done]');
  await doneButton.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('[data-done]')?.textContent === '완료 · 2장');

  await picker.evaluate((el, bytes) => {
    const dragOver = new Event('dragover', { bubbles: true, cancelable: true });
    el.dispatchEvent(dragOver);
    if (!el.classList.contains('over')) throw new Error('missing .over class on dragover');

    const raw = Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0));
    const file = new File([raw], 'dropped.png', { type: 'image/png' });
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    const dropEvent = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer });
    el.dispatchEvent(dropEvent);
  }, fixtures.single.buffer.toString('base64'));

  await page.waitForFunction(() => document.querySelector('[data-done]')?.textContent === '완료 · 3장');

  await dialog.getByRole('radio', { name: '책 · 두 장' }).click({ force: true });
  const [bookChooser] = await Promise.all([page.waitForEvent('filechooser'), picker.click()]);
  await bookChooser.setFiles([fixtures.book]);

  await page.waitForFunction(() => document.querySelector('[data-done]')?.textContent === '완료 · 5장');
});
