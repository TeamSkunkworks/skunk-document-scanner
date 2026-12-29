import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-387-'));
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
  browser = await launchChromium();
  return { browser, origin: `http://127.0.0.1:${server.httpServer.address().port}` };
}

async function openPage(browser, origin, t, viewport) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    const url = request.url();
    if (!url.startsWith('data:') && !url.startsWith('blob:') && new URL(url).origin !== origin) externalRequests.push(url);
  });
  await page.goto(origin);
  return { page, errors, externalRequests };
}

async function makeFixture(page, index) {
  const colors = ['#2c6e49', '#24527a'];
  const base64 = await page.evaluate((fill) => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 240;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = fill;
    ctx.fillRect(40, 40, 160, 100);
    return canvas.toDataURL('image/png').split(',')[1];
  }, colors[index % colors.length]);
  return { name: `page-${index + 1}.png`, mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') };
}

async function importTwoPages(page) {
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  const fixtures = [await makeFixture(page, 0), await makeFixture(page, 1)];
  await dialog.locator('input[type=file]').setInputFiles(fixtures);
  await dialog.getByRole('button', { name: '완료 · 2장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-view img').waitFor();
}

test('mobile viewport renders sort, page move, and export range inputs at >=16px without overflow', async (t) => {
  const { browser, origin } = await startApp(t);
  const { page, errors, externalRequests } = await openPage(browser, origin, t, { width: 390, height: 844 });

  const sortLocator = page.locator('#document-sort');
  await sortLocator.waitFor({ state: 'visible' });
  const libraryCheck = await page.evaluate(() => {
    const el = document.querySelector('#document-sort');
    const rect = el.getBoundingClientRect();
    return {
      fontSize: parseFloat(getComputedStyle(el).fontSize),
      right: rect.right,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  });
  assert.ok(libraryCheck.fontSize >= 16, `#document-sort fontSize should be >= 16px, got ${libraryCheck.fontSize}`);
  assert.ok(libraryCheck.scrollWidth <= libraryCheck.innerWidth, `library horizontal overflow: ${libraryCheck.scrollWidth} > ${libraryCheck.innerWidth}`);
  assert.ok(libraryCheck.right <= libraryCheck.innerWidth + 1, `#document-sort overflows viewport: ${libraryCheck.right} > ${libraryCheck.innerWidth}`);

  await importTwoPages(page);

  const pageMoveInput = page.locator('[data-page-move] input[name="position"]');
  await pageMoveInput.waitFor({ state: 'visible' });
  const documentCheck = await page.evaluate(() => {
    const el = document.querySelector('[data-page-move] input[name="position"]');
    const form = el.closest('[data-page-move]');
    const elRect = el.getBoundingClientRect();
    const formRect = form.getBoundingClientRect();
    return {
      fontSize: parseFloat(getComputedStyle(el).fontSize),
      elRight: elRect.right,
      formRight: formRect.right,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  });
  assert.ok(documentCheck.fontSize >= 16, `page move input fontSize should be >= 16px, got ${documentCheck.fontSize}`);
  assert.ok(documentCheck.scrollWidth <= documentCheck.innerWidth, `document horizontal overflow: ${documentCheck.scrollWidth} > ${documentCheck.innerWidth}`);
  assert.ok(documentCheck.elRight <= documentCheck.formRight + 1, `page move input overflows form: ${documentCheck.elRight} > ${documentCheck.formRight}`);
  assert.ok(documentCheck.formRight <= documentCheck.innerWidth + 1, `page move form overflows viewport: ${documentCheck.formRight} > ${documentCheck.innerWidth}`);

  await page.locator('.document-header').getByRole('button', { name: '내보내기' }).click();
  const exportDialog = page.getByRole('dialog');
  await exportDialog.waitFor({ state: 'visible' });
  await exportDialog.locator('input[name="export-scope"][value="custom"]').check();
  const rangeInput = exportDialog.locator('[data-export-range]');
  await rangeInput.waitFor({ state: 'visible' });

  const exportCheck = await page.evaluate(() => {
    const el = document.querySelector('[data-export-range]');
    const dialog = el.closest('dialog');
    const elRect = el.getBoundingClientRect();
    const dialogRect = dialog.getBoundingClientRect();
    return {
      fontSize: parseFloat(getComputedStyle(el).fontSize),
      elRight: elRect.right,
      dialogRight: dialogRect.right,
      dialogScrollWidth: dialog.scrollWidth,
      dialogClientWidth: dialog.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  });
  assert.ok(exportCheck.fontSize >= 16, `export range input fontSize should be >= 16px, got ${exportCheck.fontSize}`);
  assert.ok(exportCheck.scrollWidth <= exportCheck.innerWidth, `export viewport overflow: ${exportCheck.scrollWidth} > ${exportCheck.innerWidth}`);
  assert.ok(exportCheck.dialogScrollWidth <= exportCheck.dialogClientWidth + 1, `export dialog overflow: ${exportCheck.dialogScrollWidth} > ${exportCheck.dialogClientWidth}`);
  assert.ok(exportCheck.elRight <= exportCheck.dialogRight + 1, `export range input overflows dialog: ${exportCheck.elRight} > ${exportCheck.dialogRight}`);

  assert.deepEqual(errors, []);
  assert.deepEqual(externalRequests, []);
});

test('desktop viewport keeps compact font sizes for sort, page move, and export range inputs', async (t) => {
  const { browser, origin } = await startApp(t);
  const { page, errors, externalRequests } = await openPage(browser, origin, t, { width: 1280, height: 800 });

  await page.locator('#document-sort').waitFor({ state: 'visible' });
  const sortFontSize = await page.locator('#document-sort').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  assert.ok(sortFontSize < 16, `desktop #document-sort fontSize should remain < 16px, got ${sortFontSize}`);

  await importTwoPages(page);

  const moveFontSize = await page.locator('[data-page-move] input[name="position"]').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  assert.ok(moveFontSize < 16, `desktop page move input fontSize should remain < 16px, got ${moveFontSize}`);

  await page.locator('.document-header').getByRole('button', { name: '내보내기' }).click();
  const exportDialog = page.getByRole('dialog');
  await exportDialog.waitFor({ state: 'visible' });
  await exportDialog.locator('input[name="export-scope"][value="custom"]').check();
  const rangeFontSize = await exportDialog.locator('[data-export-range]').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  assert.ok(rangeFontSize < 16, `desktop export range input fontSize should remain < 16px, got ${rangeFontSize}`);

  assert.deepEqual(errors, []);
  assert.deepEqual(externalRequests, []);
});
