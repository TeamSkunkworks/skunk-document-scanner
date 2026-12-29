import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { downloadBytes, launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-doc-org-'));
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

async function seedLibrary(page, docs, sources) {
  await page.evaluate(async ({ seedDocs, seedSources }) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('skunk-scan', 3);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const pngBytes = new Uint8Array([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0, 114, 182, 13, 36,
      0, 0, 0, 16, 73, 68, 65, 84, 120, 156, 99, 248, 207, 192, 240, 31, 1, 200, 0, 0, 7, 156, 1, 255, 42, 188, 129, 134,
      0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ]);
    const makeBlob = () => new Blob([pngBytes], { type: 'image/png' });
    const tx = db.transaction(['documents', 'summaries', 'sources'], 'readwrite');
    const docsStore = tx.objectStore('documents');
    const summariesStore = tx.objectStore('summaries');
    const sourcesStore = tx.objectStore('sources');
    for (const source of seedSources) {
      sourcesStore.put({
        id: source.id,
        blob: makeBlob(),
        settings: {
          mode: source.mode ?? 'document',
          corners: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }],
          split: source.mode === 'book' ? 0.5 : null,
          straighten: true,
          filter: 'color',
          turns: 0,
          erasures: [],
        },
      });
    }
    for (const doc of seedDocs) {
      const pages = doc.pages.map((item) => ({
        id: item.id,
        sourceId: item.sourceId,
        side: item.side ?? 0,
        width: 2,
        height: 2,
        image: makeBlob(),
        thumbnail: makeBlob(),
        ocr: item.ocrText ? { text: item.ocrText, edited: true } : null,
      }));
      const fullDoc = {
        id: doc.id,
        title: doc.title,
        createdAt: doc.updatedAt,
        updatedAt: doc.updatedAt,
        revision: doc.revision ?? 1,
        pages: doc.incremental ? [] : pages,
      };
      const ocrPages = [];
      pages.forEach((p, idx) => {
        if (p.ocr?.text) ocrPages.push({ id: p.id, number: idx + 1, text: p.ocr.text });
      });
      docsStore.put(fullDoc);
      if (doc.incremental) {
        const legacyCount = Math.min(doc.legacyPageCount ?? 0, pages.length);
        const legacyPages = pages.slice(0, legacyCount);
        const orderedPages = pages.slice(legacyCount);
        const tailRecord = {
          id: `${doc.id}\0tail`,
          count: orderedPages.length,
          updatedAt: fullDoc.updatedAt,
          revision: fullDoc.revision,
        };
        if (legacyPages.length) {
          tailRecord.pageIds = legacyPages.map((p) => p.id);
          for (const page of legacyPages) {
            docsStore.put({ id: `${doc.id}\0page\0${page.id}`, page });
          }
        }
        docsStore.put(tailRecord);
        orderedPages.forEach((page, seq) => {
          docsStore.put({ id: `${doc.id}\0ord\0${String(seq).padStart(8, '0')}`, page });
        });
      }
      summariesStore.put({
        id: fullDoc.id,
        title: fullDoc.title,
        updatedAt: fullDoc.updatedAt,
        pageCount: pages.length,
        ocrPages,
        revision: fullDoc.revision,
        coverThumbnail: pages[0]?.thumbnail ?? null,
      });
    }
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  }, { seedDocs: docs, seedSources: sources });
  await page.reload();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
}

async function readDbSnapshot(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('skunk-scan', 3);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['documents', 'summaries', 'sources']);
    const getAll = (store) => new Promise((resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const [documents, summaries, sources] = await Promise.all([
      getAll(tx.objectStore('documents')),
      getAll(tx.objectStore('summaries')),
      getAll(tx.objectStore('sources')),
    ]);
    db.close();
    return {
      documents: documents
        .filter((item) => !String(item.id).includes('\0'))
        .map((doc) => ({
          id: doc.id,
          title: doc.title,
          revision: doc.revision,
          pages: doc.pages.map((p) => ({ id: p.id, sourceId: p.sourceId, side: p.side, ocrText: p.ocr?.text ?? null, hasThumb: Boolean(p.thumbnail) })),
        })),
      summaries: summaries.map((s) => ({
        id: s.id,
        title: s.title,
        pageCount: s.pageCount,
        revision: s.revision,
        ocrPages: s.ocrPages ?? [],
      })),
      sourceIds: sources.map((s) => s.id).sort(),
      incrementalKeys: documents
        .filter((item) => String(item.id).includes('\0'))
        .map((item) => item.id)
        .sort(),
    };
  });
}

test('merges selected documents in selection order, preserves OCR/thumbnails, and supports keeping or removing sources', { timeout: 180_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
  t.after(async () => { await context.close(); });
  const page = await context.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await seedLibrary(page, [
    { id: 'doc-a', title: '계약서 본문', updatedAt: 3000, pages: [{ id: 'pa1', sourceId: 'src-a1', ocrText: '본문 첫장' }] },
    { id: 'doc-b', title: '계약서 별첨', updatedAt: 2000, pages: [{ id: 'pb1', sourceId: 'src-b1', ocrText: '별첨 내용' }, { id: 'pb2', sourceId: 'src-b2', ocrText: '서명란' }] },
    { id: 'doc-c', title: '기타 메모', updatedAt: 1000, pages: [{ id: 'pc1', sourceId: 'src-c1' }] },
  ], [
    { id: 'src-a1' },
    { id: 'src-b1' },
    { id: 'src-b2' },
    { id: 'src-c1' },
  ]);

  await page.getByRole('button', { name: '문서 선택' }).click();
  const mergeBtn = page.getByRole('button', { name: '문서 합치기' });
  assert.equal(await mergeBtn.isDisabled(), true);

  await page.getByRole('checkbox', { name: '계약서 별첨 선택' }).check();
  assert.equal(await mergeBtn.isDisabled(), true);
  assert.equal(await page.locator('.document-card[data-doc-id="doc-b"] [data-selection-order]').textContent(), '1');

  await page.getByRole('checkbox', { name: '계약서 본문 선택' }).check();
  assert.equal(await mergeBtn.isDisabled(), false);
  assert.equal(await page.locator('.document-card[data-doc-id="doc-b"] [data-selection-order]').textContent(), '1');
  assert.equal(await page.locator('.document-card[data-doc-id="doc-a"] [data-selection-order]').textContent(), '2');

  await mergeBtn.click();
  const mergeDialog = page.getByRole('dialog', { name: '문서 합치기' });
  await mergeDialog.waitFor();
  assert.deepEqual(await mergeDialog.locator('.merge-doc-title').allTextContents(), ['계약서 별첨', '계약서 본문']);

  const titleInput = mergeDialog.getByRole('textbox', { name: '합친 문서 이름' });
  await titleInput.fill('임대차 계약서 통합본');
  await mergeDialog.getByRole('radio', { name: /원본 문서 유지/ }).check();
  await mergeDialog.getByRole('button', { name: '문서 합치기' }).click();
  await mergeDialog.waitFor({ state: 'hidden' });

  await page.getByRole('heading', { name: '임대차 계약서 통합본' }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 3);

  const afterKeep = await readDbSnapshot(page);
  assert.equal(afterKeep.documents.length, 4);
  const mergedKeep = afterKeep.documents.find((d) => d.title === '임대차 계약서 통합본');
  assert.ok(mergedKeep);
  assert.deepEqual(mergedKeep.pages.map((p) => p.ocrText), ['별첨 내용', '서명란', '본문 첫장']);
  assert.ok(mergedKeep.pages.every((p) => p.hasThumb));
  const mergedKeepSources = new Set(mergedKeep.pages.map((p) => p.sourceId));
  for (const origId of ['src-a1', 'src-b1', 'src-b2']) {
    assert.equal(mergedKeepSources.has(origId), false);
    assert.ok(afterKeep.sourceIds.includes(origId));
  }
  for (const clonedId of mergedKeepSources) {
    assert.ok(afterKeep.sourceIds.includes(clonedId));
  }

  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await page.getByRole('button', { name: '문서 선택' }).click();
  await page.getByRole('checkbox', { name: '계약서 본문 선택' }).check();
  await page.getByRole('checkbox', { name: '기타 메모 선택' }).check();
  await page.getByRole('button', { name: '문서 합치기' }).click();
  const removeMergeDialog = page.getByRole('dialog', { name: '문서 합치기' });
  await removeMergeDialog.waitFor();
  await removeMergeDialog.getByRole('textbox', { name: '합친 문서 이름' }).fill('본문과 메모');
  await removeMergeDialog.getByRole('button', { name: '문서 합치기' }).click();
  await removeMergeDialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: '본문과 메모' }).waitFor();

  const afterRemove = await readDbSnapshot(page);
  assert.equal(afterRemove.documents.some((d) => d.id === 'doc-a'), false);
  assert.equal(afterRemove.documents.some((d) => d.id === 'doc-c'), false);
  assert.equal(afterRemove.sourceIds.length, afterKeep.sourceIds.length);
  const mergedRemoved = afterRemove.documents.find((d) => d.title === '본문과 메모');
  assert.deepEqual(mergedRemoved.pages.map((p) => p.sourceId), ['src-a1', 'src-c1']);
  assert.ok(afterRemove.sourceIds.includes('src-a1'));
  assert.ok(afterRemove.sourceIds.includes('src-c1'));

  await page.getByRole('button', { name: '문서 삭제' }).click();
  const deleteMergedDialog = page.getByRole('dialog', { name: '문서를 삭제할까요?' });
  await deleteMergedDialog.getByRole('button', { name: '삭제', exact: true }).click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();

  const afterDeleteMerged = await readDbSnapshot(page);
  assert.equal(afterDeleteMerged.sourceIds.includes('src-a1'), false);
  assert.equal(afterDeleteMerged.sourceIds.includes('src-c1'), false);
  assert.deepEqual(errors, []);
});

test('splits book-spread sibling with cloned sourceId, moves pages between docs, deletes emptied source, and round-trips backup/restore', { timeout: 180_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
  t.after(async () => { await context.close(); });
  const page = await context.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await seedLibrary(page, [
    {
      id: 'book-doc',
      title: '양면 책 스캔',
      updatedAt: 3000,
      pages: [
        { id: 'bp-left', sourceId: 'src-spread', side: 0, ocrText: '왼쪽 페이지' },
        { id: 'bp-right', sourceId: 'src-spread', side: 1, ocrText: '오른쪽 페이지' },
        { id: 'bp-extra', sourceId: 'src-extra', side: 0, ocrText: '부록 페이지' },
      ],
    },
    {
      id: 'report-doc',
      title: '월간 보고서',
      updatedAt: 2000,
      pages: [
        { id: 'rp-1', sourceId: 'src-report', side: 0, ocrText: '보고서 표지' },
      ],
    },
  ], [
    { id: 'src-spread', mode: 'book' },
    { id: 'src-extra' },
    { id: 'src-report' },
  ]);

  await page.locator('.document-card[data-doc-id="book-doc"] .document-card-open').click();
  await page.getByRole('heading', { name: '양면 책 스캔' }).waitFor();

  const pageSelectToggle = page.getByRole('button', { name: '페이지 선택' });
  await pageSelectToggle.click();
  assert.equal(await pageSelectToggle.getAttribute('aria-pressed'), 'true');

  const secondPageCheckbox = page.getByRole('checkbox', { name: '2페이지 선택' });
  await secondPageCheckbox.focus();
  await page.keyboard.press('Space');
  assert.equal(await secondPageCheckbox.isChecked(), true);
  assert.equal(await page.locator('[data-page-selection-count]').textContent(), '1장 선택됨');

  await page.getByRole('button', { name: '새 문서로 분리' }).click();
  const splitDialog = page.getByRole('dialog', { name: '새 문서로 분리' });
  await splitDialog.waitFor();
  await splitDialog.getByRole('textbox', { name: '새 문서 이름' }).fill('오른쪽 영수증');
  await splitDialog.getByRole('button', { name: '새 문서로 분리' }).click();
  await splitDialog.waitFor({ state: 'hidden' });

  await page.getByRole('heading', { name: '오른쪽 영수증' }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 1);

  const afterSplit = await readDbSnapshot(page);
  const remainingBook = afterSplit.documents.find((d) => d.id === 'book-doc');
  const splitDoc = afterSplit.documents.find((d) => d.title === '오른쪽 영수증');
  assert.equal(remainingBook.pages.length, 2);
  assert.equal(splitDoc.pages.length, 1);
  assert.equal(remainingBook.pages[0].sourceId, 'src-spread');
  assert.notEqual(splitDoc.pages[0].sourceId, 'src-spread');
  assert.ok(afterSplit.sourceIds.includes('src-spread'));
  assert.ok(afterSplit.sourceIds.includes(splitDoc.pages[0].sourceId));

  await page.getByRole('button', { name: '문서 삭제' }).click();
  const deleteDialog = page.getByRole('dialog', { name: '문서를 삭제할까요?' });
  await deleteDialog.getByRole('button', { name: '삭제', exact: true }).click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();

  const afterDeleteSplit = await readDbSnapshot(page);
  assert.ok(afterDeleteSplit.sourceIds.includes('src-spread'));
  assert.equal(afterDeleteSplit.sourceIds.includes(splitDoc.pages[0].sourceId), false);

  await page.locator('.document-card[data-doc-id="book-doc"] .document-card-open').click();
  await page.getByRole('heading', { name: '양면 책 스캔' }).waitFor();
  await page.getByRole('button', { name: '페이지 선택' }).click();
  await page.getByRole('checkbox', { name: '2페이지 선택' }).check();
  await page.getByRole('button', { name: '다른 문서로 이동' }).click();
  const moveDialog = page.getByRole('dialog', { name: '다른 문서로 이동' });
  await moveDialog.waitFor();
  await moveDialog.getByRole('combobox', { name: '이동할 문서' }).selectOption('report-doc');
  await moveDialog.getByRole('button', { name: '페이지 이동' }).click();
  await moveDialog.waitFor({ state: 'hidden' });
  await page.locator('.page-row').nth(1).waitFor({ state: 'hidden' });

  assert.equal(await page.locator('.page-row').count(), 1);
  const afterPartialMove = await readDbSnapshot(page);
  assert.equal(afterPartialMove.summaries.find((s) => s.id === 'book-doc').pageCount, 1);
  assert.equal(afterPartialMove.summaries.find((s) => s.id === 'report-doc').pageCount, 2);

  await page.getByRole('button', { name: '페이지 선택' }).click();
  await page.getByRole('checkbox', { name: '1페이지 선택' }).check();
  await page.getByRole('button', { name: '다른 문서로 이동' }).click();
  const emptyMoveDialog = page.getByRole('dialog', { name: '다른 문서로 이동' });
  await emptyMoveDialog.waitFor();
  assert.match(await emptyMoveDialog.textContent(), /비어 보관함에서 삭제돼요/);
  await emptyMoveDialog.getByRole('button', { name: '페이지 이동' }).click();
  await emptyMoveDialog.waitFor({ state: 'hidden' });

  await page.getByRole('heading', { name: '월간 보고서' }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 3);
  const afterEmptyMove = await readDbSnapshot(page);
  assert.equal(afterEmptyMove.documents.length, 1);
  assert.equal(afterEmptyMove.documents[0].id, 'report-doc');
  assert.deepEqual(afterEmptyMove.documents[0].pages.map((p) => p.ocrText), ['보고서 표지', '부록 페이지', '왼쪽 페이지']);

  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await page.getByRole('button', { name: '전체 백업 만들기' }).click();
  const backupDialog = page.getByRole('dialog', { name: '전체 백업' });
  await backupDialog.waitFor();
  await backupDialog.getByRole('button', { name: '백업 파일 만들기' }).click();
  const saveLink = backupDialog.getByRole('link', { name: '파일 저장' });
  await saveLink.waitFor();
  const [download] = await Promise.all([page.waitForEvent('download'), saveLink.click()]);
  const backupBytes = await downloadBytes(download);
  const manifest = JSON.parse(new TextDecoder().decode(unzipSync(new Uint8Array(backupBytes))['manifest.json']));
  assert.equal(manifest.documents.length, 1);
  assert.equal(manifest.documents[0].pages.length, 3);

  const restoreContext = await browser.newContext({ serviceWorkers: 'block' });
  t.after(async () => { await restoreContext.close(); });
  const restorePage = await restoreContext.newPage();
  restorePage.setDefaultTimeout(10_000);
  await restorePage.goto(origin);
  await restorePage.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await restorePage.getByRole('button', { name: '백업 복원하기' }).click();
  const restoreDialog = restorePage.getByRole('dialog', { name: '백업 복원' });
  await restoreDialog.waitFor();
  await restoreDialog.locator('[data-backup-file]').setInputFiles({
    name: 'backup.zip',
    mimeType: 'application/zip',
    buffer: backupBytes,
  });
  await restoreDialog.locator('[data-backup-summary]').filter({ hasText: '문서 1개' }).waitFor();
  await restoreDialog.getByRole('button', { name: '복원하기' }).click();
  await restoreDialog.waitFor({ state: 'hidden' });
  await restorePage.locator('.document-card', { hasText: '월간 보고서' }).waitFor();
  assert.deepEqual(errors, []);
});

test('aborts concurrent cross-tab merge and split with LibraryConflictError and leaves IndexedDB unchanged', { timeout: 180_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ serviceWorkers: 'block' });
  t.after(async () => { await context.close(); });
  const tab1 = await context.newPage({ viewport: { width: 1280, height: 800 } });
  const tab2 = await context.newPage({ viewport: { width: 1280, height: 800 } });
  tab1.setDefaultTimeout(10_000);
  tab2.setDefaultTimeout(10_000);

  await tab1.goto(origin);
  await tab1.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await seedLibrary(tab1, [
    { id: 'c-doc-1', title: '문서 하나', updatedAt: 3000, pages: [{ id: 'cp1', sourceId: 'csrc1' }, { id: 'cp2', sourceId: 'csrc2' }] },
    { id: 'c-doc-2', title: '문서 둘', updatedAt: 2000, pages: [{ id: 'cp3', sourceId: 'csrc3' }] },
  ], [
    { id: 'csrc1' },
    { id: 'csrc2' },
    { id: 'csrc3' },
  ]);
  await tab2.goto(origin);
  await tab2.locator('.document-card').nth(1).waitFor();

  await tab1.getByRole('button', { name: '문서 선택' }).click();
  await tab1.getByRole('checkbox', { name: '문서 하나 선택' }).check();
  await tab1.getByRole('checkbox', { name: '문서 둘 선택' }).check();
  await tab1.getByRole('button', { name: '문서 합치기' }).click();
  const mergeDialog = tab1.getByRole('dialog', { name: '문서 합치기' });
  await mergeDialog.waitFor();

  await tab2.bringToFront();
  await tab2.locator('.document-card[data-doc-id="c-doc-2"] .document-card-open').click();
  await tab2.getByRole('button', { name: '문서 이름 변경' }).click();
  const renameDialog = tab2.getByRole('dialog', { name: '문서 이름 변경' });
  await renameDialog.getByRole('textbox', { name: '문서 이름' }).fill('문서 둘 수정됨');
  await renameDialog.getByRole('button', { name: '이름 저장' }).click();
  await renameDialog.waitFor({ state: 'hidden' });

  await tab1.bringToFront();
  await mergeDialog.getByRole('button', { name: '문서 합치기' }).click();
  await mergeDialog.locator('[data-org-conflict]').waitFor({ state: 'visible' });
  assert.match(await mergeDialog.locator('[data-org-conflict-message]').textContent(), /다른 탭에서 문서가 변경됐어요/);

  const afterConflict = await readDbSnapshot(tab1);
  assert.equal(afterConflict.documents.length, 2);
  assert.equal(afterConflict.documents.find((d) => d.id === 'c-doc-2').title, '문서 둘 수정됨');

  await mergeDialog.getByRole('button', { name: '최신 목록 불러오기' }).click();
  await mergeDialog.waitFor({ state: 'hidden' });
  await tab1.locator('.document-card', { hasText: '문서 둘 수정됨' }).waitFor();

  await tab1.locator('.document-card[data-doc-id="c-doc-1"] .document-card-open').click();
  await tab1.getByRole('button', { name: '페이지 선택' }).click();
  await tab1.getByRole('checkbox', { name: '2페이지 선택' }).check();
  await tab1.getByRole('button', { name: '새 문서로 분리' }).click();
  const splitDialog = tab1.getByRole('dialog', { name: '새 문서로 분리' });
  await splitDialog.waitFor();

  await tab2.bringToFront();
  await tab2.locator('.back-link').click();
  await tab2.locator('.document-card[data-doc-id="c-doc-1"] .document-card-open').click();
  await tab2.getByRole('button', { name: '문서 이름 변경' }).click();
  const renameDialog2 = tab2.getByRole('dialog', { name: '문서 이름 변경' });
  await renameDialog2.getByRole('textbox', { name: '문서 이름' }).fill('문서 하나 수정됨');
  await renameDialog2.getByRole('button', { name: '이름 저장' }).click();
  await renameDialog2.waitFor({ state: 'hidden' });

  await tab1.bringToFront();
  await splitDialog.getByRole('button', { name: '새 문서로 분리' }).click();
  await splitDialog.locator('[data-org-conflict]').waitFor({ state: 'visible' });
  const afterSplitConflict = await readDbSnapshot(tab1);
  assert.equal(afterSplitConflict.documents.length, 2);
  assert.equal(afterSplitConflict.documents.find((d) => d.id === 'c-doc-1').pages.length, 2);

  await splitDialog.getByRole('button', { name: '최신 목록 불러오기' }).click();
  await splitDialog.waitFor({ state: 'hidden' });
  await tab1.getByRole('button', { name: '페이지 선택' }).click();
  await tab1.getByRole('checkbox', { name: '2페이지 선택' }).check();
  await tab1.getByRole('button', { name: '다른 문서로 이동' }).click();
  const moveDialog = tab1.getByRole('dialog', { name: '다른 문서로 이동' });
  await moveDialog.waitFor();
  await moveDialog.getByRole('combobox', { name: '이동할 문서' }).selectOption('c-doc-2');

  await tab2.bringToFront();
  await tab2.locator('.back-link').click();
  await tab2.locator('.document-card[data-doc-id="c-doc-2"] .document-card-open').click();
  await tab2.getByRole('button', { name: '문서 이름 변경' }).click();
  const renameDialog3 = tab2.getByRole('dialog', { name: '문서 이름 변경' });
  await renameDialog3.getByRole('textbox', { name: '문서 이름' }).fill('문서 둘 또 수정됨');
  await renameDialog3.getByRole('button', { name: '이름 저장' }).click();
  await renameDialog3.waitFor({ state: 'hidden' });

  await tab1.bringToFront();
  await moveDialog.getByRole('button', { name: '페이지 이동' }).click();
  await moveDialog.locator('[data-org-conflict]').waitFor({ state: 'visible' });
  assert.match(await moveDialog.locator('[data-org-conflict-message]').textContent(), /다른 탭에서 문서가 변경됐어요/);
  const afterMoveConflict = await readDbSnapshot(tab1);
  assert.equal(afterMoveConflict.documents.find((d) => d.id === 'c-doc-1').pages.length, 2);
  assert.equal(afterMoveConflict.documents.find((d) => d.id === 'c-doc-2').pages.length, 1);
});

test('cleans up incremental tail, order, and legacy page records after merge, split, and move', { timeout: 180_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ serviceWorkers: 'block' });
  t.after(async () => { await context.close(); });
  const page = await context.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await seedLibrary(page, [
    {
      id: 'inc-a',
      title: '증분 문서 A',
      updatedAt: 4000,
      incremental: true,
      legacyPageCount: 1,
      pages: [
        { id: 'ia-1', sourceId: 'isrc-a1', ocrText: 'A 레거시' },
        { id: 'ia-2', sourceId: 'isrc-a2', ocrText: 'A 순차' },
      ],
    },
    {
      id: 'inc-b',
      title: '증분 문서 B',
      updatedAt: 3000,
      incremental: true,
      pages: [
        { id: 'ib-1', sourceId: 'isrc-b1', ocrText: 'B 첫장' },
      ],
    },
    {
      id: 'inc-c',
      title: '증분 문서 C',
      updatedAt: 2000,
      incremental: true,
      legacyPageCount: 1,
      pages: [
        { id: 'ic-1', sourceId: 'isrc-c1', ocrText: 'C 첫장' },
        { id: 'ic-2', sourceId: 'isrc-c2', ocrText: 'C 둘째' },
      ],
    },
    {
      id: 'inc-d',
      title: '증분 문서 D',
      updatedAt: 1000,
      incremental: true,
      pages: [
        { id: 'id-1', sourceId: 'isrc-d1', ocrText: 'D 첫장' },
      ],
    },
  ], [
    { id: 'isrc-a1' },
    { id: 'isrc-a2' },
    { id: 'isrc-b1' },
    { id: 'isrc-c1' },
    { id: 'isrc-c2' },
    { id: 'isrc-d1' },
  ]);

  const initial = await readDbSnapshot(page);
  assert.ok(initial.incrementalKeys.some((key) => key.startsWith('inc-a\0')));
  assert.ok(initial.incrementalKeys.some((key) => key.startsWith('inc-b\0')));
  assert.ok(initial.incrementalKeys.some((key) => key.startsWith('inc-c\0')));
  assert.ok(initial.incrementalKeys.some((key) => key.startsWith('inc-d\0')));

  await page.getByRole('button', { name: '문서 선택' }).click();
  await page.getByRole('checkbox', { name: '증분 문서 A 선택' }).check();
  await page.getByRole('checkbox', { name: '증분 문서 B 선택' }).check();
  await page.getByRole('button', { name: '문서 합치기' }).click();
  const mergeDialog = page.getByRole('dialog', { name: '문서 합치기' });
  await mergeDialog.waitFor();
  await mergeDialog.getByRole('textbox', { name: '합친 문서 이름' }).fill('증분 합본');
  await mergeDialog.getByRole('button', { name: '문서 합치기' }).click();
  await mergeDialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: '증분 합본' }).waitFor();

  const afterMerge = await readDbSnapshot(page);
  assert.equal(afterMerge.incrementalKeys.some((key) => key.startsWith('inc-a\0') || key.startsWith('inc-b\0')), false);
  const mergedDoc = afterMerge.documents.find((d) => d.title === '증분 합본');
  assert.deepEqual(mergedDoc.pages.map((p) => p.ocrText), ['A 레거시', 'A 순차', 'B 첫장']);

  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await page.locator('.document-card[data-doc-id="inc-c"] .document-card-open').click();
  await page.getByRole('heading', { name: '증분 문서 C' }).waitFor();
  await page.getByRole('button', { name: '페이지 선택' }).click();
  await page.getByRole('checkbox', { name: '1페이지 선택' }).check();
  await page.getByRole('button', { name: '새 문서로 분리' }).click();
  const splitDialog = page.getByRole('dialog', { name: '새 문서로 분리' });
  await splitDialog.waitFor();
  await splitDialog.getByRole('textbox', { name: '새 문서 이름' }).fill('증분 분리본');
  await splitDialog.getByRole('button', { name: '새 문서로 분리' }).click();
  await splitDialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: '증분 분리본' }).waitFor();

  const afterSplit = await readDbSnapshot(page);
  assert.equal(afterSplit.incrementalKeys.some((key) => key.startsWith('inc-c\0')), false);
  assert.deepEqual(afterSplit.documents.find((d) => d.id === 'inc-c').pages.map((p) => p.ocrText), ['C 둘째']);

  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await page.locator('.document-card[data-doc-id="inc-c"] .document-card-open').click();
  await page.getByRole('button', { name: '페이지 선택' }).click();
  await page.getByRole('checkbox', { name: '1페이지 선택' }).check();
  await page.getByRole('button', { name: '다른 문서로 이동' }).click();
  const moveDialog = page.getByRole('dialog', { name: '다른 문서로 이동' });
  await moveDialog.waitFor();
  await moveDialog.getByRole('combobox', { name: '이동할 문서' }).selectOption('inc-d');
  await moveDialog.getByRole('button', { name: '페이지 이동' }).click();
  await moveDialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: '증분 문서 D' }).waitFor();

  const afterMove = await readDbSnapshot(page);
  assert.deepEqual(afterMove.incrementalKeys, []);
  assert.equal(afterMove.documents.some((d) => d.id === 'inc-c'), false);
  assert.deepEqual(afterMove.documents.find((d) => d.id === 'inc-d').pages.map((p) => p.ocrText), ['D 첫장', 'C 둘째']);
  assert.deepEqual(errors, []);
});
