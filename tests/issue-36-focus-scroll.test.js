import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-36-'));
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

async function openPage(browser, origin, t, { viewport = { width: 1280, height: 800 }, hasTouch = false } = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport, hasTouch });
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
  const colors = ['#c0392b', '#2471a3', '#1e8449', '#7d3c98', '#b7950b', '#935116', '#117864', '#922b21'];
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

async function importDocuments(page, count) {
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  const fixtures = [];
  for (let index = 0; index < count; index += 1) fixtures.push(await makeFixture(page, index));
  await dialog.locator('input[type=file]').setInputFiles(fixtures);
  await dialog.getByRole('button', { name: `완료 · ${count}장` }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-view img').waitFor();
}

async function waitFocused(locator) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      if (await locator.evaluate((element) => element === document.activeElement)) return;
    } catch {
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  let detail = '상태를 읽지 못했어요';
  try {
    detail = await locator.evaluate((element) => {
      const describe = (node) => {
        if (!node || node === document.body) return 'body';
        const action = node.getAttribute?.('data-action') || '';
        const id = node.getAttribute?.('data-id') || '';
        const current = node.getAttribute?.('aria-current') || '';
        const name = (node.getAttribute?.('aria-label') || node.textContent || '').trim().slice(0, 40);
        return `${node.tagName} action=${action} id=${id} current=${current} name=${name}`;
      };
      const active = document.activeElement;
      return `active=${describe(active)} expected=${describe(element)} connected=${element.isConnected}`;
    });
  } catch (error) {
    detail = error instanceof Error ? error.message : String(error);
  }
  assert.fail(`기대한 요소에 포커스가 이동하지 않았어요 (${detail})`);
}

async function activate(_page, locator) {
  // One locator action retries when a re-render detaches the row between focus and Enter.
  await locator.press('Enter');
}

function pageRows(page) {
  return page.locator('[data-action="page"]');
}

async function rowIds(page) {
  return page.locator('[data-action="page"]').evaluateAll((rows) => rows.map((row) => row.dataset.id));
}

function currentRow(page) {
  return page.locator('[data-action="page"][aria-current="true"]');
}

async function currentRowState(page) {
  return currentRow(page).evaluate((row) => {
    const list = row.closest('.page-list');
    const rowRect = row.getBoundingClientRect();
    const listRect = list.getBoundingClientRect();
    return {
      id: row.dataset.id,
      focused: document.activeElement === row,
      leftInside: rowRect.left >= listRect.left - 1,
      rightInside: rowRect.right <= listRect.right + 1,
      topInside: rowRect.top >= listRect.top - 1,
      bottomInside: rowRect.bottom <= listRect.bottom + 1,
      scrollLeft: list.scrollLeft,
      scrollTop: list.scrollTop,
    };
  });
}

test('focus survives re-rendering and the mobile page list keeps the selected row visible', { timeout: 120_000 }, async (t) => {
  const { browser, origin } = await startApp(t);

  await t.test('opening focuses the document title and returning focuses the previous card', async (t) => {
    const { page, errors, externalRequests } = await openPage(browser, origin, t);
    await importDocuments(page, 1);
    await waitFocused(page.locator('[data-document-title]'));

    await activate(page, page.locator('.back-link'));
    await page.locator('.document-card-open').waitFor();
    const docId = await page.locator('.document-card').getAttribute('data-doc-id');
    await waitFocused(page.locator(`.document-card-open[data-id="${docId}"]`));

    await page.keyboard.press('Enter');
    await waitFocused(page.locator('[data-document-title]'));
    assert.deepEqual(errors, []);
    assert.deepEqual(externalRequests, []);
  });

  await t.test('same-screen move, delete, rename, sort and document delete restore a logical focus target', async (t) => {
    const { page, errors, externalRequests } = await openPage(browser, origin, t);
    await importDocuments(page, 3);
    const initialIds = await rowIds(page);
    assert.equal(initialIds.length, 3);

    await activate(page, pageRows(page).nth(0));
    await waitFocused(currentRow(page));
    await activate(page, page.locator('[data-action="move-after"]'));
    await page.getByText('페이지 순서를 바꿨어요.', { exact: true }).waitFor();
    await waitFocused(currentRow(page));
    assert.equal((await currentRowState(page)).id, initialIds[0]);
    assert.deepEqual(await rowIds(page), [initialIds[1], initialIds[0], initialIds[2]]);

    await activate(page, page.locator('[data-action="delete-page"]'));
    const confirmDialog = page.getByRole('dialog');
    await activate(page, confirmDialog.getByRole('button', { name: '삭제', exact: true }));
    await page.getByText('페이지를 삭제했어요.', { exact: true }).waitFor();
    await waitFocused(currentRow(page));
    assert.equal((await currentRowState(page)).id, initialIds[2]);
    assert.deepEqual(await rowIds(page), [initialIds[1], initialIds[2]]);

    await activate(page, page.locator('[data-action="rename"]'));
    const renameDialog = page.getByRole('dialog');
    const titleInput = renameDialog.locator('input[name="title"]');
    await titleInput.waitFor();
    await page.keyboard.type('새 문서 이름');
    await page.keyboard.press('Enter');
    await renameDialog.waitFor({ state: 'hidden' });
    await page.getByText('문서 이름을 바꿨어요.', { exact: true }).waitFor();
    await waitFocused(page.locator('[data-action="rename"]'));
    assert.equal(await page.locator('[data-document-title]').textContent(), '새 문서 이름');

    await activate(page, page.locator('.back-link'));
    await page.locator('.document-card-open').waitFor();
    const docId = await page.locator('.document-card').getAttribute('data-doc-id');
    await waitFocused(page.locator(`.document-card-open[data-id="${docId}"]`));

    const sortSelect = page.locator('#document-sort');
    await sortSelect.focus();
    await sortSelect.selectOption('title');
    await waitFocused(sortSelect);

    const searchInput = page.locator('#document-search');
    await searchInput.focus();
    await page.keyboard.type('새 문서');
    await waitFocused(searchInput);
    assert.equal(await page.locator('.document-card-open').count(), 1);

    await activate(page, page.locator(`.document-card-open[data-id="${docId}"]`));
    await waitFocused(page.locator('[data-document-title]'));
    await activate(page, page.locator('[data-action="delete-doc"]'));
    const deleteDialog = page.getByRole('dialog');
    await activate(page, deleteDialog.getByRole('button', { name: '삭제', exact: true }));
    await page.getByText('문서를 삭제했어요.', { exact: true }).waitFor();
    await waitFocused(page.locator('[data-library-title]'));
    assert.equal(await page.locator('.document-card-open').count(), 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(externalRequests, []);
  });

  await t.test('keyboard-only journey through edit and OCR to the next page and back keeps focus', async (t) => {
    const { page, errors, externalRequests } = await openPage(browser, origin, t);
    await importDocuments(page, 2);

    await activate(page, page.locator('.back-link'));
    await page.locator('.document-card-open').waitFor();
    const docId = await page.locator('.document-card').getAttribute('data-doc-id');
    await waitFocused(page.locator(`.document-card-open[data-id="${docId}"]`));
    await page.keyboard.press('Enter');
    await waitFocused(page.locator('[data-document-title]'));

    const editButton = page.locator('[data-action="edit"]');
    await activate(page, editButton);
    const editor = page.getByRole('dialog');
    await editor.getByRole('button', { name: '오른쪽으로 회전' }).waitFor();
    await activate(page, editor.getByRole('button', { name: '오른쪽으로 회전' }));
    await activate(page, editor.getByRole('button', { name: '보정 저장' }));
    await editor.waitFor({ state: 'hidden' });
    await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();
    await waitFocused(editButton);

    const ocrButton = page.locator('[data-action="ocr"]');
    await activate(page, ocrButton);
    const recognition = page.getByRole('dialog');
    const textarea = recognition.getByLabel('현재 페이지 텍스트');
    await textarea.waitFor();
    await textarea.focus();
    await page.keyboard.type('키보드 여정 텍스트');
    await activate(page, recognition.getByRole('button', { name: '텍스트 저장' }));
    await recognition.getByText('텍스트를 저장했어요.').waitFor();
    await activate(page, recognition.getByRole('button', { name: '닫기' }));
    await recognition.waitFor({ state: 'hidden' });
    await waitFocused(ocrButton);

    await activate(page, pageRows(page).nth(1));
    await waitFocused(currentRow(page));
    const rowState = await currentRowState(page);
    assert.equal(rowState.focused, true);
    assert.equal(await pageRows(page).evaluateAll((rows) => rows.findIndex((row) => row.hasAttribute('aria-current'))), 1);

    await activate(page, page.locator('.back-link'));
    await page.locator('.document-card-open').waitFor();
    await waitFocused(page.locator(`.document-card-open[data-id="${docId}"]`));
    assert.deepEqual(errors, []);
    assert.deepEqual(externalRequests, []);
  });

  await t.test('mobile horizontal page list keeps the selected row inside after select, reorder and tap', async (t) => {
    const { page, errors, externalRequests } = await openPage(browser, origin, t, {
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    await importDocuments(page, 6);
    const listOverflow = await page.locator('.page-list').evaluate((list) => ({
      scrollWidth: list.scrollWidth,
      clientWidth: list.clientWidth,
    }));
    assert.ok(listOverflow.scrollWidth > listOverflow.clientWidth);

    const lastRow = pageRows(page).last();
    await lastRow.evaluate((row) => row.focus({ preventScroll: true }));
    await page.keyboard.press('Enter');
    await waitFocused(currentRow(page));
    let state = await currentRowState(page);
    assert.equal(state.focused, true);
    assert.equal(state.leftInside, true);
    assert.equal(state.rightInside, true);
    assert.ok(state.scrollLeft > 0);

    const idsBeforeMove = await rowIds(page);
    await pageRows(page).nth(4).evaluate((row) => row.focus({ preventScroll: true }));
    await page.keyboard.press('Enter');
    await waitFocused(currentRow(page));
    assert.equal((await currentRowState(page)).id, idsBeforeMove[4]);

    await activate(page, page.locator('[data-action="move-after"]'));
    await page.getByText('페이지 순서를 바꿨어요.', { exact: true }).waitFor();
    await waitFocused(currentRow(page));
    state = await currentRowState(page);
    assert.equal(state.id, idsBeforeMove[4]);
    assert.equal(state.leftInside, true);
    assert.equal(state.rightInside, true);
    assert.ok(state.scrollLeft > 0);

    await pageRows(page).last().tap();
    await waitFocused(currentRow(page));
    state = await currentRowState(page);
    assert.equal(state.focused, true);
    assert.equal(state.leftInside, true);
    assert.equal(state.rightInside, true);
    assert.ok(state.scrollLeft > 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(externalRequests, []);
  });

  await t.test('deleting the only page focuses the document title when no page row remains', async (t) => {
    const { page, errors, externalRequests } = await openPage(browser, origin, t);
    await importDocuments(page, 1);
    assert.equal((await rowIds(page)).length, 1);

    await activate(page, pageRows(page).nth(0));
    await waitFocused(currentRow(page));
    await activate(page, page.locator('[data-action="delete-page"]'));
    const confirmDialog = page.getByRole('dialog');
    await activate(page, confirmDialog.getByRole('button', { name: '삭제', exact: true }));
    await page.getByText('페이지를 삭제했어요.', { exact: true }).waitFor();
    assert.equal(await pageRows(page).count(), 0);
    await waitFocused(page.locator('[data-document-title]'));
    assert.deepEqual(errors, []);
    assert.deepEqual(externalRequests, []);
  });

  await t.test('returning while the search term filters out the document focuses the library title', async (t) => {
    const { page, errors, externalRequests } = await openPage(browser, origin, t);
    await importDocuments(page, 1);
    await waitFocused(page.locator('[data-document-title]'));

    await activate(page, page.locator('.back-link'));
    await page.locator('.document-card-open').waitFor();
    const docId = await page.locator('.document-card').getAttribute('data-doc-id');
    await waitFocused(page.locator(`.document-card-open[data-id="${docId}"]`));

    const searchInput = page.locator('#document-search');
    await searchInput.focus();
    await page.keyboard.type('page');
    await waitFocused(searchInput);
    assert.equal(await page.locator('.document-card-open').count(), 1);

    await activate(page, page.locator(`.document-card-open[data-id="${docId}"]`));
    await waitFocused(page.locator('[data-document-title]'));

    await activate(page, page.locator('[data-action="rename"]'));
    const renameDialog = page.getByRole('dialog');
    const titleInput = renameDialog.locator('input[name="title"]');
    await titleInput.waitFor();
    await page.keyboard.type('새 문서 이름');
    await page.keyboard.press('Enter');
    await renameDialog.waitFor({ state: 'hidden' });
    await page.getByText('문서 이름을 바꿨어요.', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-document-title]').textContent(), '새 문서 이름');

    await activate(page, page.locator('.back-link'));
    await page.locator('#document-search').waitFor();
    assert.equal(await page.locator('#document-search').inputValue(), 'page');
    assert.equal(await page.locator('.document-card-open').count(), 0);
    await waitFocused(page.locator('[data-library-title]'));
    assert.equal(await page.locator('[data-library-title]').textContent(), '내 보관함');
    assert.deepEqual(errors, []);
    assert.deepEqual(externalRequests, []);
  });

  await t.test('move-before swaps the selected page with the previous page and keeps focus on its row', async (t) => {
    const { page, errors, externalRequests } = await openPage(browser, origin, t);
    await importDocuments(page, 3);
    const initialIds = await rowIds(page);
    assert.equal(initialIds.length, 3);

    await activate(page, pageRows(page).nth(1));
    await waitFocused(currentRow(page));
    assert.equal((await currentRowState(page)).id, initialIds[1]);
    await activate(page, page.locator('[data-action="move-before"]'));
    await page.getByText('페이지 순서를 바꿨어요.', { exact: true }).waitFor();
    await waitFocused(currentRow(page));
    assert.equal((await currentRowState(page)).id, initialIds[1]);
    assert.deepEqual(await rowIds(page), [initialIds[1], initialIds[0], initialIds[2]]);
    assert.deepEqual(errors, []);
    assert.deepEqual(externalRequests, []);
  });
});
