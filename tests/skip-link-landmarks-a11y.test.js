import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startBuiltApp(t, viewport = { width: 1280, height: 800 }) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-skip-a11y-'));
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
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin);
  return { page, errors };
}

test('skip link reveals on focus and moves focus to #workspace without altering document hash', { timeout: 45_000 }, async (t) => {
  const { page, errors } = await startBuiltApp(t, { width: 1280, height: 800 });
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();

  const skipLink = page.getByRole('link', { name: '본문으로 건너뛰기' });
  assert.equal(await skipLink.count(), 1);
  assert.equal(await skipLink.getAttribute('href'), '#workspace');

  const hiddenState = await skipLink.evaluate((el) => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return { position: style.position, clipPath: style.clipPath, width: rect.width, height: rect.height };
  });
  assert.equal(hiddenState.position, 'fixed');
  assert.notEqual(hiddenState.clipPath, 'none');
  assert.ok(hiddenState.width <= 1 && hiddenState.height <= 1);

  await page.keyboard.press('Tab');
  assert.equal(await skipLink.evaluate((el) => el === document.activeElement), true);
  const focusedState = await skipLink.evaluate((el) => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return { position: style.position, clipPath: style.clipPath, zIndex: Number(style.zIndex), width: rect.width, height: rect.height };
  });
  assert.equal(focusedState.position, 'fixed');
  assert.equal(focusedState.clipPath, 'none');
  assert.ok(focusedState.zIndex > 3);
  assert.ok(focusedState.width > 40 && focusedState.height > 20);

  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'workspace');
  assert.equal(await page.evaluate(() => location.hash), '');

  const photo = {
    name: 'skip-test.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const importDialog = page.getByRole('dialog');
  await importDialog.locator('input[type=file]').setInputFiles(photo);
  await importDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await importDialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: 'skip-test' }).waitFor();

  const docHash = await page.evaluate(() => location.hash);
  assert.match(docHash, /^#doc=/);

  await skipLink.focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'workspace');
  assert.equal(await page.evaluate(() => location.hash), docHash);
  assert.equal(await page.getByRole('heading', { name: 'skip-test' }).isVisible(), true);

  assert.deepEqual(errors, []);
});

test('landmarks have distinct accessible names and editor tabs expose group role', { timeout: 45_000 }, async (t) => {
  const { page, errors } = await startBuiltApp(t, { width: 1280, height: 800 });
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();

  const primaryAside = page.getByRole('complementary', { name: '보관함 도구' });
  assert.equal(await primaryAside.count(), 1);
  assert.equal(await page.locator('aside.desktop-rail').getAttribute('aria-label'), '보관함 도구');
  assert.equal(await page.locator('main#workspace').getAttribute('tabindex'), '-1');

  const photo = {
    name: 'landmark-test.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const importDialog = page.getByRole('dialog');
  await importDialog.locator('input[type=file]').setInputFiles(photo);
  await importDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await importDialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: 'landmark-test' }).waitFor();

  assert.equal(await page.getByRole('complementary', { name: '보관함 도구' }).count(), 1);
  assert.equal(await page.getByRole('complementary', { name: '페이지 목록' }).count(), 1);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  const editTabs = dialog.locator('.edit-tabs');
  assert.equal(await editTabs.getAttribute('role'), 'group');
  assert.equal(await editTabs.getAttribute('aria-label'), '편집 화면');
  assert.equal(await dialog.getByRole('group', { name: '편집 화면', exact: true }).count(), 1);

  assert.deepEqual(errors, []);
});
