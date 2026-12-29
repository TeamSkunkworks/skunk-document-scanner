import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { downloadBytes, launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { bulkDeleteResultMessage, orderedSelectedDocuments, pruneSelectedDocuments } from '../src/main/library-selection.js';
import { libraryResults, libraryView } from '../src/views.js';

const photo = await readFile(new URL('../public/scan-512.png', import.meta.url));

const selectionDocs = [
  { id: 'doc-a', title: '문서 "가"', updatedAt: 3, pageCount: 2, ocrTexts: [], ocrPages: [] },
  { id: 'doc-b', title: '다른 <문서>', updatedAt: 2, pageCount: 1, ocrTexts: [], ocrPages: [] },
];

test('library selection markup exposes labelled checkboxes only in selection mode', () => {
  const normal = libraryResults(selectionDocs, '', () => 'blob:cover');
  assert.doesNotMatch(normal, /data-select-doc/);
  const selected = libraryResults(selectionDocs, '', () => 'blob:cover', new Set(), {
    mode: true,
    selectedIds: new Set(['doc-b']),
  });
  assert.match(selected, /data-select-doc="doc-a" aria-label="문서 &quot;가&quot; 선택"><span>선택<\/span>/);
  assert.match(selected, /data-select-doc="doc-b" aria-label="다른 &lt;문서&gt; 선택" checked><span>선택<\/span>/);
  assert.equal(selected.split('document-card selected').length - 1, 1);
  assert.match(selected, /class="document-card selected" data-doc-id="doc-b"/);
});

test('library view renders the selection toggle and bulk action bar', () => {
  const idle = libraryView('', 'newest', undefined, '', true);
  assert.doesNotMatch(idle, />undefined<\/svg>/);
  assert.match(idle, /data-action="toggle-selection" aria-pressed="false">문서 선택<\/button>/);
  assert.match(idle, /data-selection-bar[^>]* hidden>/);
  assert.match(idle, /data-selection-count[^>]*>0개 선택됨<\/p>/);
  assert.match(idle, /data-action="select-all-visible"[^>]*>.*전체 선택<\/button>/);
  assert.match(idle, /data-action="clear-selection"[^>]*>.*전체 해제<\/button>/);
  assert.match(idle, /data-action="backup-selected"[^>]* disabled>.*선택 백업 만들기<\/button>/);
  assert.match(idle, /data-action="delete-selected"[^>]* disabled>.*선택 문서 삭제<\/button>/);
  const active = libraryView('', 'newest', undefined, '', true, { mode: true, selectedCount: 2 });
  assert.doesNotMatch(active, />undefined<\/svg>/);
  assert.match(active, /data-action="toggle-selection" aria-pressed="true">문서 선택<\/button>/);
  assert.doesNotMatch(active, /data-selection-bar[^>]* hidden>/);
  assert.match(active, /data-selection-count[^>]*>2개 선택됨<\/p>/);
  assert.match(active, /data-action="select-all-visible"[^>]*><svg[^>]*><path d="m5 12\.5 4\.5 4\.5L19 7\.5"\/><\/svg>전체 선택<\/button>/);
  assert.match(active, /data-action="backup-selected">.*선택 백업 만들기<\/button>/);
  assert.match(active, /data-action="delete-selected">.*선택 문서 삭제<\/button>/);
});

test('library selection helpers prune stale ids, keep library order, and summarize bulk deletion', () => {
  const selected = new Set(['doc-a', 'missing', 'doc-b']);
  pruneSelectedDocuments(selected, new Set(['doc-b', 'doc-a']));
  assert.deepEqual([...selected], ['doc-a', 'doc-b']);
  assert.deepEqual(orderedSelectedDocuments(new Set(['doc-b', 'doc-a']), ['doc-a', 'doc-b', 'doc-c']), ['doc-a', 'doc-b']);
  assert.equal(bulkDeleteResultMessage({ deleted: 2 }), '2개 문서를 삭제했어요.');
  assert.equal(
    bulkDeleteResultMessage({ deleted: 1, alreadyDeleted: 1, failed: 1 }),
    '1개 문서를 삭제했어요. 이미 삭제된 문서 1개는 건너뛰었어요. 삭제하지 못한 문서 1개는 그대로 있어요.',
  );
  assert.equal(bulkDeleteResultMessage({ alreadyDeleted: 2 }), '이미 삭제된 문서 2개는 건너뛰었어요.');
  assert.equal(bulkDeleteResultMessage({}), '삭제한 문서가 없어요.');
});

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-library-selection-'));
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
  return { browser, origin };
}

async function importDocument(page, filename) {
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type=file]').setInputFiles({ name: filename, mimeType: 'image/png', buffer: photo });
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await page.getByRole('heading', { name: filename.slice(0, -4) }).waitFor();
  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
}

async function openCard(page, title) {
  await page.locator('.document-card', { hasText: title }).locator('.document-card-open').click();
  await page.getByRole('heading', { name: title }).waitFor();
}

test('library selection supports keyboard selection, visible-only select all, selected backup, and restore', { timeout: 180_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const mainContext = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
  t.after(async () => {
    await mainContext.close();
  });
  const page = await mainContext.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

  await importDocument(page, 'alpha300.png');
  await importDocument(page, 'beta300.png');
  await importDocument(page, 'gamma300.png');

  assert.equal(await page.locator('[data-select-doc]').count(), 0);
  const toggle = page.getByRole('button', { name: '문서 선택' });
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');

  await openCard(page, 'beta300');
  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();

  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('[data-select-doc]').count(), 3);
  const selectionCount = page.locator('[data-selection-count]');
  assert.equal(await selectionCount.getAttribute('role'), 'status');
  assert.equal(await selectionCount.getAttribute('aria-live'), 'polite');
  assert.equal(await selectionCount.textContent(), '0개 선택됨');
  assert.equal(await page.getByRole('button', { name: '선택 백업 만들기' }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: '선택 문서 삭제' }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: '전체 선택' }).isDisabled(), false);
  assert.equal(await page.getByRole('button', { name: '전체 해제' }).isDisabled(), true);

  const alphaBox = page.getByRole('checkbox', { name: 'alpha300 선택' });
  await alphaBox.focus();
  await page.keyboard.press('Space');
  assert.equal(await alphaBox.isChecked(), true);
  assert.equal(await selectionCount.textContent(), '1개 선택됨');
  assert.equal(await page.getByRole('button', { name: '선택 백업 만들기' }).isDisabled(), false);

  await page.getByRole('checkbox', { name: 'beta300 선택' }).check();
  assert.equal(await selectionCount.textContent(), '2개 선택됨');

  await page.getByRole('searchbox').fill('beta300');
  await page.waitForFunction(() => document.querySelectorAll('.document-card').length === 1);
  assert.equal(await page.locator('.document-card').count(), 1);
  assert.equal(await page.locator('[data-select-doc]').count(), 1);
  assert.equal(await selectionCount.textContent(), '2개 선택됨');
  assert.equal(await page.getByRole('button', { name: '전체 선택' }).isDisabled(), true);
  await page.getByRole('searchbox').fill('');
  assert.equal(await page.locator('.document-card').count(), 3);
  assert.equal(await alphaBox.isChecked(), true);
  assert.equal(await page.getByRole('checkbox', { name: 'gamma300 선택' }).isChecked(), false);

  await page.getByRole('button', { name: '전체 선택' }).click();
  assert.equal(await selectionCount.textContent(), '3개 선택됨');
  assert.equal(await page.getByRole('checkbox', { name: 'gamma300 선택' }).isChecked(), true);
  assert.equal(await page.getByRole('button', { name: '전체 선택' }).isDisabled(), true);

  await page.getByRole('button', { name: '전체 해제' }).click();
  assert.equal(await selectionCount.textContent(), '0개 선택됨');
  assert.equal(await alphaBox.isChecked(), false);
  assert.equal(await page.getByRole('button', { name: '선택 백업 만들기' }).isDisabled(), true);

  await alphaBox.check();
  await page.getByRole('checkbox', { name: 'beta300 선택' }).check();
  assert.equal(await selectionCount.textContent(), '2개 선택됨');

  let releaseBackupChunk;
  const backupChunkHeld = new Promise((resolve) => {
    releaseBackupChunk = resolve;
  });
  let backupChunkIntercepted;
  const backupChunkRequested = new Promise((resolve) => {
    backupChunkIntercepted = resolve;
  });
  const routePattern = '**/assets/backup*.js';
  await page.route(routePattern, async (route) => {
    backupChunkIntercepted();
    await backupChunkHeld;
    await route.continue();
  });
  await page.getByRole('button', { name: '선택 백업 만들기' }).click();
  await backupChunkRequested;
  await alphaBox.uncheck();
  assert.equal(await selectionCount.textContent(), '1개 선택됨');
  releaseBackupChunk();
  const staleCheckDialog = page.getByRole('dialog', { name: '선택 백업' });
  await staleCheckDialog.waitFor();
  assert.match(await staleCheckDialog.textContent(), /선택한 문서 1개를/);
  await staleCheckDialog.getByRole('button', { name: '닫기' }).click();
  await staleCheckDialog.waitFor({ state: 'hidden' });
  await page.unroute(routePattern);
  await alphaBox.check();
  assert.equal(await selectionCount.textContent(), '2개 선택됨');

  await page.getByRole('button', { name: '선택 백업 만들기' }).click();
  const backupDialog = page.getByRole('dialog', { name: '선택 백업' });
  assert.match(await backupDialog.textContent(), /선택한 문서 2개를/);
  await backupDialog.getByRole('button', { name: '백업 파일 만들기' }).click();
  const backupLink = backupDialog.getByRole('link', { name: '파일 저장' });
  await backupLink.waitFor();
  const [download] = await Promise.all([page.waitForEvent('download'), backupLink.click()]);
  assert.equal(download.suggestedFilename(), '스컹크 스캔 선택 백업.zip');
  const backupBytes = await downloadBytes(download);
  const manifest = JSON.parse(new TextDecoder().decode(unzipSync(new Uint8Array(backupBytes))['manifest.json']));
  assert.equal(manifest.documents.length, 2);
  assert.deepEqual(manifest.documents.map((doc) => doc.title).sort(), ['alpha300', 'beta300']);
  await backupDialog.getByRole('button', { name: '닫기' }).click();
  await backupDialog.waitFor({ state: 'hidden' });
  assert.equal(await selectionCount.textContent(), '2개 선택됨');
  assert.equal(await alphaBox.isChecked(), true);

  const restoreContext = await browser.newContext({ acceptDownloads: true });
  t.after(async () => {
    await restoreContext.close();
  });
  const restorePage = await restoreContext.newPage();
  restorePage.setDefaultTimeout(10_000);
  const restoreErrors = [];
  restorePage.on('pageerror', (error) => restoreErrors.push(error.message));
  await restorePage.goto(origin);
  await restorePage.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await restorePage.getByRole('button', { name: '백업 복원하기' }).click();
  const restoreDialog = restorePage.getByRole('dialog', { name: '백업 복원' });
  await restoreDialog.locator('[data-backup-file]').setInputFiles({
    name: '스컹크 스캔 선택 백업.zip',
    mimeType: 'application/zip',
    buffer: backupBytes,
  });
  await restoreDialog.locator('[data-backup-summary]').filter({ hasText: '문서 2개' }).waitFor();
  await restoreDialog.getByRole('button', { name: '복원하기' }).click();
  await restorePage.getByText('백업을 복원했어요. 2개 문서를 보관함에 추가했어요.', { exact: true }).waitFor();
  await restoreDialog.waitFor({ state: 'hidden' });
  assert.equal(await restorePage.locator('.document-card').count(), 2);
  assert.equal(await restorePage.locator('#library-results').getByText('alpha300').count(), 1);
  assert.equal(await restorePage.locator('#library-results').getByText('beta300').count(), 1);
  assert.equal(await restorePage.locator('#library-results').getByText('gamma300').count(), 0);
  assert.deepEqual(restoreErrors, []);

  await page.bringToFront();
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(await page.locator('[data-select-doc]').count(), 0);
  assert.equal(await page.locator('[data-selection-bar]').isHidden(), true);

  await page.getByRole('searchbox').fill('alpha300');
  await page.waitForFunction(() => document.querySelectorAll('.document-card').length === 1);
  assert.equal(await page.locator('.document-card').count(), 1);
  await page.getByRole('searchbox').fill('');
  assert.equal(await page.locator('.document-card').count(), 3);
  await page.locator('#document-sort').selectOption('title');
  assert.deepEqual(await page.locator('.card-name').allTextContents(), ['alpha300', 'beta300', 'gamma300']);
  await openCard(page, 'gamma300');
  assert.deepEqual(errors, []);
});

test('bulk delete confirms the count, skips documents deleted in another tab, clears reading cache, and keeps selection sync', { timeout: 180_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ acceptDownloads: true });
  t.after(async () => {
    await context.close();
  });
  context.setDefaultTimeout(10_000);
  const page = await context.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

  await importDocument(page, 'delta400.png');
  await importDocument(page, 'epsilon400.png');
  await importDocument(page, 'zeta400.png');

  const idsByTitle = await page.evaluate(() => Object.fromEntries(
    [...document.querySelectorAll('.document-card')].map((card) => [
      card.querySelector('.card-name').textContent,
      card.dataset.docId,
    ]),
  ));
  assert.deepEqual(Object.keys(idsByTitle).sort(), ['delta400', 'epsilon400', 'zeta400']);

  await openCard(page, 'epsilon400');
  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await openCard(page, 'zeta400');
  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  const readingKey = (title) => `skunk.reading-page:${idsByTitle[title]}`;
  assert.ok(await page.evaluate((key) => localStorage.getItem(key), readingKey('epsilon400')));
  assert.ok(await page.evaluate((key) => localStorage.getItem(key), readingKey('zeta400')));

  const secondPage = await context.newPage({ viewport: { width: 1280, height: 800 } });
  const secondErrors = [];
  secondPage.on('pageerror', (error) => secondErrors.push(error.message));
  await secondPage.goto(origin);
  assert.equal(await secondPage.locator('.document-card').count(), 3);

  const toggle = page.getByRole('button', { name: '문서 선택' });
  await toggle.click();
  await page.getByRole('checkbox', { name: 'epsilon400 선택' }).check();
  await page.getByRole('checkbox', { name: 'zeta400 선택' }).check();
  assert.equal(await page.locator('[data-selection-count]').textContent(), '2개 선택됨');

  await page.getByRole('button', { name: '선택 문서 삭제' }).click();
  const confirmDialog = page.getByRole('dialog', { name: '선택한 문서를 삭제할까요?' });
  assert.match(await confirmDialog.textContent(), /선택한 문서 2개와/);
  const confirmButton = confirmDialog.getByRole('button', { name: '선택 문서 2개 삭제' });
  await confirmDialog.getByRole('button', { name: '취소' }).click();
  await confirmDialog.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.document-card').count(), 3);
  assert.equal(await page.locator('[data-selection-count]').textContent(), '2개 선택됨');

  await page.getByRole('button', { name: '선택 문서 삭제' }).click();
  const reopenedDialog = page.getByRole('dialog', { name: '선택한 문서를 삭제할까요?' });
  const reopenedConfirm = reopenedDialog.getByRole('button', { name: '선택 문서 2개 삭제' });

  await secondPage.bringToFront();
  await openCard(secondPage, 'epsilon400');
  await secondPage.getByRole('button', { name: '문서 삭제' }).click();
  const secondDialog = secondPage.getByRole('dialog', { name: '문서를 삭제할까요?' });
  await secondDialog.getByRole('button', { name: '삭제', exact: true }).click();
  await secondPage.getByRole('heading', { name: '내 보관함' }).waitFor();
  assert.equal(await secondPage.locator('#library-results').getByText('epsilon400').count(), 0);
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), readingKey('epsilon400')), null);
  assert.ok(await page.evaluate((key) => localStorage.getItem(key), readingKey('zeta400')));

  await page.bringToFront();
  await reopenedConfirm.click();
  await page.getByText('1개 문서를 삭제했어요. 이미 삭제된 문서 1개는 건너뛰었어요.', { exact: true }).waitFor();
  await reopenedDialog.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.document-card').count(), 1);
  assert.equal(await page.locator('#library-results').getByText('delta400').count(), 1);
  assert.equal(await page.locator('#library-results').getByText('epsilon400').count(), 0);
  assert.equal(await page.locator('#library-results').getByText('zeta400').count(), 0);
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), readingKey('epsilon400')), null);
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), readingKey('zeta400')), null);
  assert.equal(await page.locator('[data-selection-count]').textContent(), '0개 선택됨');
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.getByRole('checkbox', { name: 'delta400 선택' }).isChecked(), false);
  assert.equal(await page.locator('[data-storage-panel]').getByText('예상 사용량').count(), 1);
  assert.equal(await page.getByRole('button', { name: '전체 백업 만들기' }).isDisabled(), false);

  await secondPage.bringToFront();
  await importDocument(secondPage, 'eta400.png');
  await page.bringToFront();
  await page.locator('.document-card', { hasText: 'eta400' }).waitFor();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('[data-selection-count]').textContent(), '0개 선택됨');
  assert.equal(await page.getByRole('checkbox', { name: 'eta400 선택' }).isChecked(), false);
  assert.equal(await page.locator('.document-card').count(), 2);

  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(await page.locator('[data-select-doc]').count(), 0);
  await toggle.click();
  await page.getByRole('button', { name: '전체 선택' }).click();
  assert.equal(await page.locator('[data-selection-count]').textContent(), '2개 선택됨');
  await page.getByRole('button', { name: '선택 문서 삭제' }).click();
  const finalDeleteDialog = page.getByRole('dialog', { name: '선택한 문서를 삭제할까요?' });
  await finalDeleteDialog.getByRole('button', { name: '선택 문서 2개 삭제' }).click();
  await page.getByText('2개 문서를 삭제했어요.', { exact: true }).waitFor();
  await finalDeleteDialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  assert.equal(await page.locator('.document-card').count(), 0);
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(await toggle.isDisabled(), true);
  assert.equal(await page.locator('[data-selection-bar]').isHidden(), true);
  const heroBeforeLibrary = await page.evaluate(() => {
    const hero = document.querySelector('.hero');
    const library = document.querySelector('.library-section');
    return Boolean(hero && library && (hero.compareDocumentPosition(library) & Node.DOCUMENT_POSITION_FOLLOWING));
  });
  assert.equal(heroBeforeLibrary, true);
  assert.deepEqual(errors, []);
  assert.deepEqual(secondErrors, []);
});
