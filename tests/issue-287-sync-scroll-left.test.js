import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-scan-test-'));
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

async function importPhotos(dialog, files) {
  await dialog.locator('input[type=file]').setInputFiles(files);
  await dialog.getByRole('button', { name: `완료 · ${files.length}장` }).click();
}

test('cross-tab sync preserves horizontal scrollLeft of mobile page list', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  context.setDefaultTimeout(10000);
  const [first, second] = await Promise.all([context.newPage(), context.newPage()]);
  const buffer = await readFile(new URL('../public/scan-512.png', import.meta.url));
  const files = Array.from({ length: 8 }, (_, index) => ({
    name: `page-${index + 1}.png`,
    mimeType: 'image/png',
    buffer,
  }));

  await first.goto(origin);
  await first.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  await importPhotos(first.getByRole('dialog'), files);
  await first.getByRole('button', { name: /^8페이지/ }).waitFor();

  await second.goto(first.url());
  await second.getByRole('button', { name: /^8페이지/ }).waitFor();

  const before = await second.evaluate(() => {
    const list = document.querySelector('.page-list');
    const max = Math.max(0, list.scrollWidth - list.clientWidth);
    list.scrollLeft = Math.min(200, max);
    return { scrollLeft: list.scrollLeft, max };
  });
  assert.ok(before.max > 0, 'mobile .page-list should overflow horizontally');
  assert.ok(before.scrollLeft > 0, 'mobile .page-list scrollLeft should be greater than 0 before sync');

  await first.bringToFront();
  await first.getByRole('button', { name: '문서 이름 변경' }).click();
  const dialog = first.getByRole('dialog');
  await dialog.getByLabel('문서 이름').fill('가로 스크롤 유지 문서');
  await dialog.getByRole('button', { name: '이름 저장' }).click();
  await first.getByRole('heading', { name: '가로 스크롤 유지 문서' }).waitFor();

  await second.getByRole('heading', { name: '가로 스크롤 유지 문서' }).waitFor();
  await second.getByText('다른 탭에서 문서가 변경되어 최신 내용을 불러왔어요.').waitFor();

  const after = await second.evaluate(() => document.querySelector('.page-list')?.scrollLeft ?? 0);
  assert.equal(after, before.scrollLeft);
});

test('cross-tab sync shows update toast when synced document has zero pages', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const [first, second] = await Promise.all([context.newPage(), context.newPage()]);
  const errors = [];
  second.on('pageerror', (error) => errors.push(error));
  const buffer = await readFile(new URL('../public/scan-512.png', import.meta.url));
  const file = [{ name: 'single.png', mimeType: 'image/png', buffer }];

  await first.goto(origin);
  await first.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  await importPhotos(first.getByRole('dialog'), file);
  await first.getByRole('heading', { name: 'single' }).waitFor();

  await second.goto(first.url());
  await second.getByRole('heading', { name: 'single' }).waitFor();

  await first.bringToFront();
  await first.getByRole('button', { name: '페이지 삭제' }).click();
  await first.getByRole('dialog').getByRole('button', { name: '삭제', exact: true }).click();
  await first.getByText('페이지를 삭제했어요.').waitFor();

  await second.getByRole('heading', { name: '페이지가 없어요' }).waitFor();
  await second.getByText('다른 탭에서 문서가 변경되어 최신 내용을 불러왔어요.').waitFor();
  assert.equal(await second.locator('.page-row').count(), 0);
  assert.equal(errors.length, 0);

  await second.evaluate(() => {
    document.querySelector('.page-list')?.remove();
  });

  await first.bringToFront();
  await first.getByRole('button', { name: '문서 이름 변경' }).click();
  const dialog = first.getByRole('dialog');
  await dialog.getByLabel('문서 이름').fill('빈 문서 이름 변경');
  await dialog.getByRole('button', { name: '이름 저장' }).click();
  await first.getByRole('heading', { name: '빈 문서 이름 변경' }).waitFor();

  await second.getByRole('heading', { name: '빈 문서 이름 변경' }).waitFor();
  await second.getByText('다른 탭에서 문서가 변경되어 최신 내용을 불러왔어요.').waitFor();
  assert.equal(errors.length, 0);
});
