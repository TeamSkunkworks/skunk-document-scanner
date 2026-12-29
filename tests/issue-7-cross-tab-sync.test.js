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

async function importInto(page, photo, name) {
  await page.locator('input[type=file]').setInputFiles({ ...photo, name });
  await page.getByRole('button', { name: '완료 · 1장' }).click();
}

test('library reflects add rename and delete from another tab without reload', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(7000);
  const [first, second] = await Promise.all([context.newPage(), context.newPage()]);
  const photo = {
    name: 'shared.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };

  await first.goto(origin);
  await second.goto(origin);
  await first.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  await importInto(first.getByRole('dialog'), photo, 'shared.png');
  await first.getByRole('heading', { name: 'shared' }).waitFor();

  await first.getByRole('button', { name: '내 보관함' }).first().click();
  await second.getByRole('button', { name: /shared/ }).waitFor();

  second.bringToFront();
  await second.getByRole('button', { name: /shared/ }).click();
  await second.getByRole('heading', { name: 'shared' }).waitFor();
  await first.bringToFront();
  await first.getByRole('button', { name: /shared/ }).click();
  await first.getByRole('button', { name: '문서 이름 변경' }).click();
  const firstDialog = first.getByRole('dialog');
  await firstDialog.getByLabel('문서 이름').fill('바뀐 이름');
  await firstDialog.getByRole('button', { name: '이름 저장' }).click();
  await first.getByRole('heading', { name: '바뀐 이름' }).waitFor();
  await second.getByRole('heading', { name: '바뀐 이름' }).waitFor();

  await first.getByRole('button', { name: '내 보관함' }).first().click();
  await first.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  await importInto(first.getByRole('dialog'), photo, 'second.png');
  await first.getByRole('heading', { name: 'second' }).waitFor();
  await second.getByRole('button', { name: '내 보관함' }).first().click();
  await second.getByRole('button', { name: /second/ }).waitFor();

  await first.getByRole('button', { name: '문서 삭제' }).click();
  await firstDialog.getByRole('button', { name: '삭제', exact: true }).click();
  await first.waitForFunction(() => !document.querySelector('#library-results')?.textContent.includes('second'));
  await first.getByRole('button', { name: /바뀐 이름/ }).waitFor();
  await second.waitForFunction(() => !document.querySelector('#library-results')?.textContent.includes('second'));
  await second.getByRole('button', { name: /바뀐 이름/ }).waitFor();
});

test('scanner append rebases onto the latest version and delete page applies to the latest page list', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(7000);
  const [first, stale] = await Promise.all([context.newPage(), context.newPage()]);
  const photo = {
    name: 'shared.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };

  await first.goto(origin);
  await first.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  await importInto(first.getByRole('dialog'), photo, 'shared.png');
  await first.getByRole('heading', { name: 'shared' }).waitFor();
  await stale.goto(first.url());
  await stale.getByRole('heading', { name: 'shared' }).waitFor();

  await stale.bringToFront();
  await stale.getByRole('button', { name: '사진 추가' }).click();
  const staleScanner = stale.getByRole('dialog', { name: '사진·PDF 가져오기' });

  await first.bringToFront();
  await first.getByRole('button', { name: '사진 추가' }).click();
  await importInto(first.getByRole('dialog', { name: '사진·PDF 가져오기' }), photo, 'added-first.png');
  await first.getByRole('button', { name: /^2페이지/ }).waitFor();

  await stale.bringToFront();
  await importInto(staleScanner, photo, 'added-stale.png');
  await stale.getByRole('button', { name: /^3페이지/ }).waitFor();
  await first.getByRole('button', { name: /^3페이지/ }).waitFor();

  await stale.getByRole('button', { name: '페이지 삭제' }).click();
  const staleConfirm = stale.getByRole('dialog', { name: '이 페이지를 삭제할까요?' });
  await first.bringToFront();
  await first.getByRole('button', { name: '사진 추가' }).click();
  await importInto(first.getByRole('dialog', { name: '사진·PDF 가져오기' }), photo, 'added-later.png');
  await first.getByRole('button', { name: /^4페이지/ }).waitFor();

  await stale.bringToFront();
  await staleConfirm.getByRole('button', { name: '삭제', exact: true }).click();
  await stale.getByText('페이지를 삭제했어요.').waitFor();
  assert.equal(await stale.locator('.page-row').count(), 3);
  await stale.getByRole('button', { name: /^3페이지/ }).waitFor();
});

test('scanner keeps captures as a separate document when the target was deleted', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(7000);
  const [first, stale] = await Promise.all([context.newPage(), context.newPage()]);
  const photo = {
    name: 'shared.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };

  await first.goto(origin);
  await first.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  await importInto(first.getByRole('dialog'), photo, 'shared.png');
  await first.getByRole('heading', { name: 'shared' }).waitFor();
  const deletedDocUrl = first.url();
  await stale.goto(deletedDocUrl);
  await stale.getByRole('heading', { name: 'shared' }).waitFor();

  await stale.bringToFront();
  await stale.getByRole('button', { name: '사진 추가' }).click();
  await first.bringToFront();
  await first.getByRole('button', { name: '문서 삭제' }).click();
  await first.getByRole('dialog').getByRole('button', { name: '삭제', exact: true }).click();
  await first.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

  await stale.bringToFront();
  await importInto(stale.getByRole('dialog', { name: '사진·PDF 가져오기' }), photo, 'kept.png');
  await stale.getByRole('heading', { name: 'shared' }).waitFor();
  assert.equal(await stale.locator('.page-row').count(), 1);
  await stale.getByText(/새 문서로 따로 저장했어요/).waitFor();
  await first.getByRole('button', { name: /shared/ }).waitFor();

  await first.goto(deletedDocUrl);
  await first.getByText('요청한 문서를 찾을 수 없어요.').waitFor();
});

test('editor reapplies onto the latest version and preserves edits as a new document after deletion', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const [first, stale] = await Promise.all([context.newPage(), context.newPage()]);
  const photo = {
    name: 'shared.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };

  await first.goto(origin);
  await first.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  await importInto(first.getByRole('dialog'), photo, 'shared.png');
  await first.getByRole('heading', { name: 'shared' }).waitFor();
  await stale.goto(first.url());
  await stale.getByRole('heading', { name: 'shared' }).waitFor();

  await stale.bringToFront();
  await stale.getByRole('button', { name: '자르기 · 보정' }).click();
  const staleEditor = stale.getByRole('dialog', { name: '자르기 · 보정' });
  await staleEditor.getByRole('button', { name: '오른쪽으로 회전' }).click();

  await first.bringToFront();
  await first.getByRole('button', { name: '문서 이름 변경' }).click();
  const firstDialog = first.getByRole('dialog');
  await firstDialog.getByLabel('문서 이름').fill('먼저 바꾼 이름');
  await firstDialog.getByRole('button', { name: '이름 저장' }).click();
  await first.getByRole('heading', { name: '먼저 바꾼 이름' }).waitFor();

  await stale.bringToFront();
  await staleEditor.getByRole('button', { name: '보정 저장' }).click();
  await staleEditor.locator('[data-conflict-panel]').getByText(/문서가 변경됐어요/).waitFor();
  await staleEditor.getByRole('button', { name: '최신 버전에 다시 적용' }).click();
  await stale.getByText('보정을 저장했어요.').waitFor();
  await stale.getByRole('heading', { name: '먼저 바꾼 이름' }).waitFor();

  const deletedDocUrl = stale.url();
  await stale.getByRole('button', { name: '자르기 · 보정' }).click();
  const staleEditorAgain = stale.getByRole('dialog', { name: '자르기 · 보정' });
  await staleEditorAgain.getByRole('button', { name: '오른쪽으로 회전' }).click();
  await first.bringToFront();
  await first.getByRole('button', { name: '문서 삭제' }).click();
  await firstDialog.getByRole('button', { name: '삭제', exact: true }).click();
  await first.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

  await stale.bringToFront();
  await staleEditorAgain.getByRole('button', { name: '보정 저장' }).click();
  await staleEditorAgain.locator('[data-conflict-panel]').getByText(/문서가 삭제됐어요/).waitFor();
  assert.equal(await staleEditorAgain.getByRole('button', { name: '최신 버전에 다시 적용' }).count(), 0);
  await staleEditorAgain.getByRole('button', { name: '새 문서로 따로 보관' }).click();
  await stale.getByText('보정을 새 문서로 따로 저장했어요.').waitFor();
  await stale.getByRole('heading', { name: '먼저 바꾼 이름' }).waitFor();
  await first.getByRole('button', { name: /먼저 바꾼 이름/ }).waitFor();

  await first.goto(deletedDocUrl);
  await first.getByText('요청한 문서를 찾을 수 없어요.').waitFor();
});

async function createTwoPageDocument(first, photo) {
  await first.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  await importInto(first.getByRole('dialog'), photo, 'shared.png');
  await first.getByRole('heading', { name: 'shared' }).waitFor();
  await first.getByRole('button', { name: '사진 추가' }).click();
  await importInto(first.getByRole('dialog', { name: '사진·PDF 가져오기' }), photo, 'shared-2.png');
  await first.getByRole('button', { name: /^2페이지/ }).waitFor();
}

async function preserveByRename(first, stale, preservedTitle) {
  await stale.bringToFront();
  await stale.getByRole('button', { name: '문서 이름 변경' }).click();
  const staleDialog = stale.getByRole('dialog');
  await staleDialog.getByLabel('문서 이름').fill(preservedTitle);
  await first.bringToFront();
  await first.getByRole('button', { name: '문서 이름 변경' }).click();
  const firstDialog = first.getByRole('dialog');
  await firstDialog.getByLabel('문서 이름').fill('먼저 바꾼 이름');
  await firstDialog.getByRole('button', { name: '이름 저장' }).click();
  await first.getByRole('heading', { name: '먼저 바꾼 이름' }).waitFor();
  await stale.bringToFront();
  await staleDialog.getByRole('button', { name: '이름 저장' }).click();
  await staleDialog.locator('[data-conflict-panel]').getByText(/문서가 변경됐어요/).waitFor();
  await staleDialog.getByRole('button', { name: '새 문서로 따로 보관' }).click();
  await stale.getByRole('heading', { name: preservedTitle }).waitFor();
  await stale.getByText('수정 내용을 새 문서로 따로 보관했어요.').waitFor();
  return { firstDialog, staleDialog };
}

async function deleteCurrentDocument(page, dialog) {
  await page.getByRole('button', { name: '문서 삭제' }).click();
  await dialog.getByRole('button', { name: '삭제', exact: true }).click();
}

async function editCurrentPage(page) {
  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const editor = page.getByRole('dialog', { name: '자르기 · 보정' });
  await editor.getByRole('button', { name: '보정 저장' }).waitFor();
  await editor.getByRole('button', { name: '오른쪽으로 회전' }).click();
  await editor.getByRole('button', { name: '보정 저장' }).click();
  await page.getByText('보정을 저장했어요.').waitFor();
}

test('preserved copy keeps its own originals after the source document is deleted', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const [first, stale] = await Promise.all([context.newPage(), context.newPage()]);
  const photo = {
    name: 'shared.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };

  await first.goto(origin);
  await first.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  await importInto(first.getByRole('dialog'), photo, 'shared.png');
  await first.getByRole('heading', { name: 'shared' }).waitFor();
  await stale.goto(first.url());
  await stale.getByRole('heading', { name: 'shared' }).waitFor();

  const { firstDialog } = await preserveByRename(first, stale, '보관한 이름');

  await first.bringToFront();
  await first.getByRole('button', { name: '내 보관함' }).first().click();
  await first.getByRole('button', { name: /먼저 바꾼 이름/ }).click();
  await first.getByRole('heading', { name: '먼저 바꾼 이름' }).waitFor();
  await deleteCurrentDocument(first, firstDialog);
  await first.getByRole('button', { name: /보관한 이름/ }).waitFor();

  await stale.bringToFront();
  await editCurrentPage(stale);
});

test('source document keeps its own originals after the preserved copy is deleted', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const [first, stale] = await Promise.all([context.newPage(), context.newPage()]);
  const photo = {
    name: 'shared.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };

  await first.goto(origin);
  await first.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  await importInto(first.getByRole('dialog'), photo, 'shared.png');
  await first.getByRole('heading', { name: 'shared' }).waitFor();
  await stale.goto(first.url());
  await stale.getByRole('heading', { name: 'shared' }).waitFor();

  const { staleDialog } = await preserveByRename(first, stale, '보관한 이름');

  await stale.bringToFront();
  await deleteCurrentDocument(stale, staleDialog);
  await stale.getByRole('button', { name: '내 보관함' }).first().click();
  await stale.getByRole('button', { name: /먼저 바꾼 이름/ }).click();
  await stale.getByRole('heading', { name: '먼저 바꾼 이름' }).waitFor();
  await editCurrentPage(stale);
});

test('editor preserved copy can edit its other pages after the source document is deleted', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const [first, stale] = await Promise.all([context.newPage(), context.newPage()]);
  const photo = {
    name: 'shared.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };

  await first.goto(origin);
  await createTwoPageDocument(first, photo);
  await stale.goto(first.url());
  await stale.getByRole('heading', { name: 'shared' }).waitFor();

  await stale.bringToFront();
  await stale.getByRole('button', { name: '자르기 · 보정' }).click();
  const staleEditor = stale.getByRole('dialog', { name: '자르기 · 보정' });
  await staleEditor.getByRole('button', { name: '오른쪽으로 회전' }).click();

  await first.bringToFront();
  await deleteCurrentDocument(first, first.getByRole('dialog'));

  await stale.bringToFront();
  await staleEditor.getByRole('button', { name: '보정 저장' }).click();
  await staleEditor.locator('[data-conflict-panel]').getByText(/문서가 삭제됐어요/).waitFor();
  await staleEditor.getByRole('button', { name: '새 문서로 따로 보관' }).click();
  await stale.getByText('보정을 새 문서로 따로 저장했어요.').waitFor();
  assert.equal(await stale.locator('.page-row').count(), 2);

  await stale.getByRole('button', { name: /^2페이지/ }).click();
  await editCurrentPage(stale);
});

test('OCR reapply reports a page deleted in another tab instead of saving', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const [first, stale] = await Promise.all([context.newPage(), context.newPage()]);
  const photo = {
    name: 'shared.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };

  await first.goto(origin);
  await createTwoPageDocument(first, photo);
  await stale.goto(first.url());
  await stale.getByRole('heading', { name: 'shared' }).waitFor();

  await stale.bringToFront();
  await stale.getByRole('button', { name: '문자 인식', exact: true }).click();
  const staleDialog = stale.getByRole('dialog');
  const draft = staleDialog.getByLabel('현재 페이지 텍스트');
  await draft.fill('삭제될 페이지에 쓴 텍스트');

  await first.bringToFront();
  await first.getByRole('button', { name: /^1페이지/ }).click();
  await first.getByRole('button', { name: '페이지 삭제' }).click();
  await first.getByRole('dialog').getByRole('button', { name: '삭제', exact: true }).click();
  await first.getByText('페이지를 삭제했어요.').waitFor();

  await stale.bringToFront();
  await staleDialog.getByRole('button', { name: '텍스트 저장' }).click();
  await staleDialog.locator('[data-conflict-panel]').getByText(/문서가 변경됐어요/).waitFor();
  await staleDialog.getByRole('button', { name: '최신 버전에 다시 적용' }).click();
  await staleDialog.getByText(/페이지가 삭제되어 적용할 수 없어요/).waitFor();
  assert.equal(await draft.inputValue(), '삭제될 페이지에 쓴 텍스트');
  assert.equal(await staleDialog.locator('.inline-message').textContent(), '페이지가 삭제되어 적용할 수 없어요. 수정 내용은 그대로 남아 있어요.');
  assert.equal(await staleDialog.getByRole('button', { name: '최신 버전에 다시 적용' }).isVisible(), false);
  assert.equal(await staleDialog.getByText('텍스트를 저장했어요.').count(), 0);

  await staleDialog.getByRole('button', { name: '텍스트 저장' }).click();
  await staleDialog.getByText('페이지가 삭제되어 적용할 수 없어요.', { exact: true }).waitFor();
  assert.equal(await draft.inputValue(), '삭제될 페이지에 쓴 텍스트');
  assert.equal(await staleDialog.locator('.inline-message').textContent(), '페이지가 삭제되어 적용할 수 없어요.');
  assert.equal(await staleDialog.getByRole('button', { name: '최신 버전에 다시 적용' }).isVisible(), false);
  assert.equal(await staleDialog.getByRole('button', { name: '새 문서로 따로 보관' }).isVisible(), true);
  assert.equal(await staleDialog.getByText('텍스트를 저장했어요.').count(), 0);

  await staleDialog.getByRole('button', { name: '계속 편집' }).click();
  await staleDialog.getByRole('button', { name: '텍스트 저장' }).click();
  await staleDialog.getByText('페이지가 삭제되어 적용할 수 없어요.', { exact: true }).waitFor();
  assert.equal(await draft.inputValue(), '삭제될 페이지에 쓴 텍스트');
  assert.equal(await staleDialog.locator('.inline-message').textContent(), '페이지가 삭제되어 적용할 수 없어요.');
  assert.equal(await staleDialog.getByText('텍스트를 저장했어요.').count(), 0);
});

test('editor reapply reports a page deleted in another tab instead of saving', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const [first, stale] = await Promise.all([context.newPage(), context.newPage()]);
  const photo = {
    name: 'shared.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };

  await first.goto(origin);
  await createTwoPageDocument(first, photo);
  await stale.goto(first.url());
  await stale.getByRole('heading', { name: 'shared' }).waitFor();

  await stale.bringToFront();
  await stale.getByRole('button', { name: '자르기 · 보정' }).click();
  const staleEditor = stale.getByRole('dialog', { name: '자르기 · 보정' });
  await staleEditor.getByRole('button', { name: '오른쪽으로 회전' }).click();

  await first.bringToFront();
  await first.getByRole('button', { name: /^1페이지/ }).click();
  await first.getByRole('button', { name: '페이지 삭제' }).click();
  await first.getByRole('dialog').getByRole('button', { name: '삭제', exact: true }).click();
  await first.getByText('페이지를 삭제했어요.').waitFor();

  await stale.bringToFront();
  await staleEditor.getByRole('button', { name: '보정 저장' }).click();
  await staleEditor.locator('[data-conflict-panel]').getByText(/문서가 변경됐어요/).waitFor();
  await staleEditor.getByRole('button', { name: '최신 버전에 다시 적용' }).click();
  await staleEditor.getByText(/페이지가 삭제되어 적용할 수 없어요/).waitFor();
  assert.equal(await staleEditor.getByRole('button', { name: '보정 저장' }).isVisible(), true);
  assert.equal(await stale.getByText('보정을 저장했어요.', { exact: true }).count(), 0);
});
