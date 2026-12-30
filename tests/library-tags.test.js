import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { unzipSync, zipSync } from 'fflate';
import { downloadBytes, launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { BACKUP_VERSION, createBackupBlob, parseBackupBlob } from '../src/backup.js';
import {
  LibraryConflictError,
  MAX_DOCUMENT_TAGS,
  MAX_TAG_LENGTH,
  mergeTagChanges,
  normalizeTag,
  normalizeTags,
  openLibrary,
} from '../src/store.js';
import { documentView, libraryResults, libraryTagBarMarkup, libraryView } from '../src/views.js';

const photo = await readFile(new URL('../public/scan-512.png', import.meta.url));

function makeBackupEntry(id, title, tags) {
  const blob = new Blob([photo], { type: 'image/png' });
  const sourceId = `src-${id}`;
  const doc = {
    id,
    title,
    createdAt: 1700000000000,
    updatedAt: 1700000001000,
    revision: 1,
    pages: [{
      id: `page-${id}`,
      sourceId,
      side: 0,
      width: 512,
      height: 512,
      image: blob,
      ocr: null,
      preservedOcr: null,
    }],
  };
  if (tags !== undefined) doc.tags = tags;
  return {
    doc,
    sources: [{
      id: sourceId,
      blob,
      settings: {
        mode: 'document',
        corners: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }],
        split: null,
        straighten: true,
        filter: 'auto',
        turns: 0,
        erasures: [],
      },
    }],
  };
}

test('normalizeTag and normalizeTags trim, deduplicate case-insensitively, and enforce length and count limits', () => {
  assert.equal(normalizeTag('  영수증  '), '영수증');
  assert.equal(normalizeTag('   '), '');
  assert.equal(normalizeTag(123), '');
  assert.equal(normalizeTag('가'.repeat(40)).length, MAX_TAG_LENGTH);
  assert.equal(normalizeTag(`${'a'.repeat(31)}😀`), 'a'.repeat(31));
  assert.equal(normalizeTag(`${'a'.repeat(30)}😀`), `${'a'.repeat(30)}😀`);
  assert.equal(normalizeTag(`${'a'.repeat(30)} 😀`), 'a'.repeat(30));

  const many = Array.from({ length: 25 }, (_, index) => `태그-${index + 1}`);
  const limited = normalizeTags(many);
  assert.equal(limited.length, MAX_DOCUMENT_TAGS);
  assert.equal(limited[0], '태그-1');
  assert.equal(limited[19], '태그-20');

  assert.deepEqual(
    normalizeTags(['  의료  ', 'Tax', 'tax', 'TAX', 'ＴＡＸ', '', '  ', '영수증']),
    ['의료', 'Tax', '영수증'],
  );
  assert.deepEqual(normalizeTags(null), []);
  assert.deepEqual(normalizeTags('not-an-array'), []);
  assert.deepEqual(normalizeTags(new Map([['의료', 1]])), []);
  assert.deepEqual(normalizeTags(new Set(['의료'])), []);

  assert.deepEqual(
    mergeTagChanges(['의료', '세금'], ['의료', '세금', '충돌테스트'], ['의료', '세금', '다른탭태그']),
    { tags: ['의료', '세금', '다른탭태그', '충돌테스트'], truncated: false },
  );
  assert.deepEqual(
    mergeTagChanges(['의료', '세금'], ['의료', '충돌테스트'], ['의료', '세금', '다른탭태그']),
    { tags: ['의료', '다른탭태그', '충돌테스트'], truncated: false },
  );
  assert.deepEqual(
    mergeTagChanges(['의료'], ['의료', 'tax'], ['의료', 'Tax']),
    { tags: ['의료', 'Tax'], truncated: false },
  );
  const nineteenTags = Array.from({ length: 19 }, (_, index) => `기존-${index + 1}`);
  const overflow = mergeTagChanges([], ['새태그-1', '새태그-2'], nineteenTags);
  assert.equal(overflow.truncated, true);
  assert.equal(overflow.tags.length, MAX_DOCUMENT_TAGS);
});

test('library and document views render tag filter chips, up to three card tags with overflow, and document tag controls', () => {
  const tagStats = [
    { tag: '영수증', count: 3 },
    { tag: '의료', count: 2 },
  ];
  const bar = libraryTagBarMarkup(tagStats, new Set(['영수증']), 4);
  assert.match(bar, /data-action="clear-tag-filters" aria-pressed="false">전체 \(4\)<\/button>/);
  assert.match(bar, /data-action="toggle-tag-filter" data-tag="영수증" aria-pressed="true">영수증 \(3\)<\/button>/);
  assert.match(bar, /data-action="toggle-tag-filter" data-tag="의료" aria-pressed="false">의료 \(2\)<\/button>/);

  const hiddenView = libraryView('', 'newest', undefined, '', true);
  assert.match(hiddenView, /data-tag-bar[^>]* hidden><\/div>/);

  const visibleView = libraryView('', 'newest', undefined, '', true, {}, {
    tagStats,
    selectedTags: new Set(),
    totalCount: 4,
  });
  assert.doesNotMatch(visibleView, /data-tag-bar[^>]* hidden>/);
  assert.match(visibleView, /전체 \(4\)/);

  const cards = libraryResults([
    { id: 'd1', title: '병원 영수증', updatedAt: 1000, pageCount: 2, tags: ['영수증', '의료', '세금', '보험'], ocrTexts: [], ocrPages: [] },
    { id: 'd2', title: '일반 문서', updatedAt: 1000, pageCount: 1, ocrTexts: [], ocrPages: [] },
  ], '', () => 'blob:cover');
  assert.match(cards, /<span class="card-tag">영수증<\/span><span class="card-tag">의료<\/span><span class="card-tag">세금<\/span><span class="card-tag card-tag-more">\+1<\/span>/);
  assert.doesNotMatch(cards, /<span class="card-tag">보험<\/span>/);

  const emptyFiltered = libraryResults([], '', () => '', new Set(), {}, true);
  assert.match(emptyFiltered, /조건에 맞는 문서가 없어요/);
  assert.match(emptyFiltered, /data-action="clear-filters"/);

  const docHtml = documentView({
    id: 'd1',
    title: '병원 영수증',
    updatedAt: 1000,
    tags: ['영수증', '의료'],
    pages: [{ id: 'p1', width: 100, height: 100, image: new Blob() }],
  }, null, () => 'blob:img');
  assert.match(docHtml, /<span class="doc-tag">영수증<\/span>/);
  assert.match(docHtml, /<span class="doc-tag">의료<\/span>/);
  assert.match(docHtml, /data-action="edit-tags"[^>]*>.*태그 편집<\/button>/);
});

test('backup creation and parsing preserve document tags while remaining compatible with v1 backups without tags', async () => {
  const { blob } = await createBackupBlob([
    makeBackupEntry('doc-tagged', '병원 영수증', ['  영수증 ', '의료', '영수증']),
    makeBackupEntry('doc-untagged', '메모'),
  ], { exportedAt: 1700000002000 });

  const entries = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  const manifest = JSON.parse(new TextDecoder().decode(entries['manifest.json']));
  assert.equal(manifest.version, BACKUP_VERSION);
  assert.deepEqual(manifest.documents[0].tags, ['영수증', '의료']);
  assert.equal('tags' in manifest.documents[1], false);

  const parsed = await parseBackupBlob(blob);
  assert.deepEqual(parsed.documents[0].doc.tags, ['영수증', '의료']);
  assert.deepEqual(normalizeTags(parsed.documents[0].doc.tags), parsed.documents[0].doc.tags);
  assert.deepEqual(parsed.documents[1].doc.tags, []);

  const unnormalizedManifest = structuredClone(manifest);
  unnormalizedManifest.documents[0].tags = ['  의료 ', 'Tax', 'tax', '영수증'];
  const unnormalizedEntries = {
    ...entries,
    'manifest.json': new TextEncoder().encode(JSON.stringify(unnormalizedManifest)),
  };
  const unnormalizedBlob = new Blob([zipSync(unnormalizedEntries, { level: 0 })], { type: 'application/zip' });
  const parsedUnnormalized = await parseBackupBlob(unnormalizedBlob);
  assert.deepEqual(parsedUnnormalized.documents[0].doc.tags, ['의료', 'Tax', '영수증']);
  assert.deepEqual(normalizeTags(parsedUnnormalized.documents[0].doc.tags), ['의료', 'Tax', '영수증']);

  const legacyManifest = structuredClone(manifest);
  delete legacyManifest.documents[0].tags;
  const legacyEntries = {
    ...entries,
    'manifest.json': new TextEncoder().encode(JSON.stringify(legacyManifest)),
  };
  const legacyBlob = new Blob([zipSync(legacyEntries, { level: 0 })], { type: 'application/zip' });
  const parsedLegacy = await parseBackupBlob(legacyBlob);
  assert.deepEqual(parsedLegacy.documents[0].doc.tags, []);
  assert.deepEqual(parsedLegacy.documents[1].doc.tags, []);

  const corruptManifest = structuredClone(manifest);
  corruptManifest.documents[0].tags = [123];
  const corruptEntries = {
    ...entries,
    'manifest.json': new TextEncoder().encode(JSON.stringify(corruptManifest)),
  };
  const corruptBlob = new Blob([zipSync(corruptEntries, { level: 0 })], { type: 'application/zip' });
  await assert.rejects(() => parseBackupBlob(corruptBlob), /손상/);
});

function createIndexedDbMock() {
  const stores = new Map([
    ['documents', new Map()],
    ['summaries', new Map()],
    ['sources', new Map()],
  ]);
  const puts = [];

  function asyncRequest(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.();
      } catch (error) {
        req.error = error;
        req.onerror?.();
      }
    });
    return req;
  }

  const db = {
    version: 3,
    onversionchange: null,
    close() {},
    transaction(storeNames, mode = 'readonly') {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      const snapshot = mode === 'readwrite'
        ? new Map(names.map((name) => [name, new Map(stores.get(name))]))
        : null;
      let aborted = false;
      let pending = 0;
      let finalized = false;
      const tx = {
        error: null,
        oncomplete: null,
        onabort: null,
        abort() {
          if (aborted || finalized) return;
          aborted = true;
          if (snapshot) {
            for (const [name, copy] of snapshot) stores.set(name, copy);
          }
          queueMicrotask(() => tx.onabort?.());
        },
        objectStore(name) {
          const map = stores.get(name);
          const schedule = (fn) => {
            pending += 1;
            const req = { result: undefined, error: null, onsuccess: null, onerror: null };
            queueMicrotask(() => {
              if (aborted) return;
              try {
                req.result = fn();
                req.onsuccess?.();
              } catch (error) {
                req.error = error;
                req.onerror?.();
                tx.abort();
                return;
              }
              pending -= 1;
              if (pending === 0 && !aborted && !finalized) {
                finalized = true;
                tx.oncomplete?.();
              }
            });
            return req;
          };
          return {
            get: (key) => schedule(() => map.get(key)),
            getAll: () => schedule(() => Array.from(map.values())),
            put: (value) => schedule(() => {
              puts.push({ store: name, key: value.id });
              map.set(value.id, structuredClone(value));
              return value.id;
            }),
            delete: (key) => schedule(() => map.delete(key)),
          };
        },
      };
      return tx;
    },
  };

  return {
    fakeIndexedDb: {
      open() {
        const req = asyncRequest(() => db);
        req.onupgradeneeded = null;
        req.onblocked = null;
        return req;
      },
    },
    puts,
    stores,
  };
}

function installIndexedDbMock(t) {
  const previousIndexedDb = globalThis.indexedDB;
  const mock = createIndexedDbMock();
  globalThis.indexedDB = mock.fakeIndexedDb;
  t.after(() => {
    globalThis.indexedDB = previousIndexedDb;
  });
  return mock;
}

function makeMockPage(index) {
  return {
    id: `page-${index}`,
    sourceId: `src-${index}`,
    side: 0,
    width: 800,
    height: 1000,
    image: { size: 1024, type: 'image/png', tag: `img-${index}` },
    ocr: null,
  };
}

test('updateDocumentTags checks revisions, handles deleted or missing main records, and appendPages preserves tags', async (t) => {
  const { puts, stores } = installIndexedDbMock(t);
  const library = await openLibrary();

  const created = await library.appendPages(
    { id: 'tag-doc', title: '진료비 영수증', tags: ['  의료 ', '세금', '의료'], createdAt: 100, updatedAt: 100, pages: [] },
    [makeMockPage(1)],
  );
  assert.deepEqual(created.doc.tags, ['의료', '세금']);
  assert.deepEqual(created.summary.tags, ['의료', '세금']);
  assert.deepEqual(stores.get('documents').get('tag-doc').tags, ['의료', '세금']);

  const loaded = await library.get('tag-doc');
  assert.deepEqual(loaded.tags, ['의료', '세금']);

  const appended = await library.appendPages(
    { ...loaded, tags: undefined, updatedAt: 200 },
    [makeMockPage(2)],
  );
  assert.deepEqual(appended.doc.tags, ['의료', '세금']);
  assert.deepEqual(appended.summary.tags, ['의료', '세금']);
  assert.deepEqual((await library.get('tag-doc')).tags, ['의료', '세금']);

  const currentDoc = await library.get('tag-doc');
  puts.length = 0;
  const updated = await library.updateDocumentTags(currentDoc, ['의료', '보험', '의료'], 300);
  assert.deepEqual(updated.doc.tags, ['의료', '보험']);
  assert.deepEqual(updated.summary.tags, ['의료', '보험']);
  assert.deepEqual(stores.get('documents').get('tag-doc').tags, ['의료', '보험']);
  assert.deepEqual(stores.get('summaries').get('tag-doc').tags, ['의료', '보험']);
  assert.equal(puts.some((entry) => entry.store === 'documents' && entry.key.includes('\0ord\0')), false);

  await assert.rejects(
    () => library.updateDocumentTags(currentDoc, ['오래된수정'], 400),
    (error) => error instanceof LibraryConflictError && error.code === 'changed' && error.docId === 'tag-doc',
  );
  assert.deepEqual((await library.get('tag-doc')).tags, ['의료', '보험']);

  stores.get('documents').delete('tag-doc');
  const summaryBeforeMissingMain = structuredClone(stores.get('summaries').get('tag-doc'));
  await assert.rejects(
    () => library.updateDocumentTags(updated.doc, ['누락테스트'], 500),
    /문서 형식을 확인할 수 없어요/,
  );
  assert.deepEqual(stores.get('summaries').get('tag-doc'), summaryBeforeMissingMain);
  await assert.rejects(
    () => library.renameDocument(updated.doc, '누락이름변경', 500),
    /문서 형식을 확인할 수 없어요/,
  );
  assert.deepEqual(stores.get('summaries').get('tag-doc'), summaryBeforeMissingMain);

  const deletedDoc = await library.appendPages(
    { id: 'deleted-doc', title: '삭제될 문서', tags: ['임시'], createdAt: 100, updatedAt: 100, pages: [] },
    [makeMockPage(3)],
  );
  const loadedDeleted = await library.get(deletedDoc.doc.id);
  await library.remove(loadedDeleted);
  await assert.rejects(
    () => library.updateDocumentTags(loadedDeleted, ['복구불가'], 600),
    (error) => error instanceof LibraryConflictError && error.code === 'deleted' && error.docId === 'deleted-doc',
  );
});

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-library-tags-'));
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
}

async function goHome(page) {
  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
}

async function openCard(page, title) {
  await page.locator('.document-card', { hasText: title }).locator('.document-card-open').click();
  await page.getByRole('heading', { name: title }).waitFor();
}

test('multi-tag assignment, AND filtering, auto-tagging, backup restore, and cross-tab sync work end to end', { timeout: 180_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
  const cleanContext = await browser.newContext({ serviceWorkers: 'block' });
  t.after(async () => {
    await context.close();
    await cleanContext.close();
  });

  const page = await context.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

  await importDocument(page, '병원영수증.png');
  await page.locator('[data-action="edit-tags"]').click();
  let dialog = page.getByRole('dialog');
  await dialog.locator('#tag-editor-input').fill('조합중');
  await dialog.locator('#tag-editor-input').evaluate((input) => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
  });
  assert.equal(await dialog.locator('#tag-editor-input').inputValue(), '조합중');
  assert.equal(await dialog.locator('.tag-draft-chip').count(), 0);
  await dialog.locator('#tag-editor-input').fill('의료');
  await dialog.locator('[data-add-tag]').click();
  await dialog.locator('#tag-editor-input').fill('세금');
  await dialog.locator('[data-add-tag]').click();
  await dialog.getByRole('button', { name: '태그 저장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('문서 태그를 저장했어요.').waitFor();

  assert.deepEqual(await page.locator('[data-document-tags] .doc-tag').allTextContents(), ['의료', '세금']);
  await goHome(page);

  await importDocument(page, '약국영수증.png');
  await page.locator('[data-action="edit-tags"]').click();
  dialog = page.getByRole('dialog');
  await dialog.locator('[data-suggest-tag="의료"]').click();
  await dialog.locator('#tag-editor-input').fill('영수증');
  await dialog.locator('[data-add-tag]').click();
  await dialog.getByRole('button', { name: '태그 저장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('[data-document-tags] .doc-tag', { hasText: '영수증' }).waitFor();
  await goHome(page);

  await importDocument(page, '임대차계약서.png');
  await page.locator('[data-action="edit-tags"]').click();
  dialog = page.getByRole('dialog');
  await dialog.locator('#tag-editor-input').fill('계약서');
  await dialog.locator('[data-add-tag]').click();
  await dialog.getByRole('button', { name: '태그 저장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('[data-document-tags] .doc-tag', { hasText: '계약서' }).waitFor();
  await goHome(page);

  assert.equal(await page.locator('#doc-count').textContent(), '3개');
  assert.equal(await page.locator('[data-tag-bar]').isVisible(), true);
  assert.equal(await page.locator('[data-action="clear-tag-filters"]').textContent(), '전체 (3)');
  assert.equal(await page.locator('[data-action="toggle-tag-filter"][data-tag="의료"]').textContent(), '의료 (2)');

  await page.locator('[data-action="toggle-tag-filter"][data-tag="의료"]').click();
  assert.equal(await page.locator('#doc-count').textContent(), '2개');
  assert.equal(await page.locator('.document-card').count(), 2);

  await page.locator('[data-action="toggle-tag-filter"][data-tag="세금"]').click();
  assert.equal(await page.locator('#doc-count').textContent(), '1개');
  assert.equal(await page.locator('.document-card', { hasText: '병원영수증' }).count(), 1);

  await page.locator('#document-search').fill('없는검색어');
  await page.getByRole('heading', { name: '조건에 맞는 문서가 없어요' }).waitFor();
  assert.equal(await page.locator('#doc-count').textContent(), '0개');
  await page.locator('[data-action="clear-filters"]').click();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'document-search');
  assert.equal(await page.locator('#doc-count').textContent(), '3개');
  assert.equal(await page.locator('.document-card').count(), 3);

  await page.locator('[data-action="toggle-tag-filter"][data-tag="세금"]').click();
  assert.equal(await page.locator('#doc-count').textContent(), '1개');
  await importDocument(page, '연말정산.png');
  assert.deepEqual(await page.locator('[data-document-tags] .doc-tag').allTextContents(), ['세금']);
  await goHome(page);
  assert.equal(await page.locator('#doc-count').textContent(), '2개');
  assert.equal(await page.locator('.document-card', { hasText: '연말정산' }).count(), 1);
  await page.locator('[data-action="clear-tag-filters"]').click();
  assert.equal(await page.locator('#doc-count').textContent(), '4개');

  await page.locator('[data-action="backup-library"]').click();
  const backupDialog = page.getByRole('dialog');
  await backupDialog.getByRole('button', { name: '백업 파일 만들기' }).click();
  const backupLink = backupDialog.getByRole('link', { name: '파일 저장' });
  await backupLink.waitFor();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    backupLink.click(),
  ]);
  const backupBytes = await downloadBytes(download);
  await backupDialog.locator('[data-close]').click();
  await backupDialog.waitFor({ state: 'hidden' });

  const cleanPage = await cleanContext.newPage({ viewport: { width: 1280, height: 800 } });
  cleanPage.setDefaultTimeout(10_000);
  await cleanPage.goto(origin);
  await cleanPage.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await cleanPage.locator('[data-action="restore-backup"]').click();
  const restoreDialog = cleanPage.getByRole('dialog');
  await restoreDialog.locator('[data-backup-file]').setInputFiles({
    name: 'library-backup.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from(backupBytes),
  });
  await restoreDialog.getByRole('button', { name: '복원하기' }).click();
  await cleanPage.getByText('백업을 복원했어요. 4개 문서를 보관함에 추가했어요.', { exact: true }).waitFor();
  await restoreDialog.waitFor({ state: 'hidden' });
  assert.equal(await cleanPage.locator('#doc-count').textContent(), '4개');
  assert.equal(await cleanPage.locator('[data-action="toggle-tag-filter"][data-tag="세금"]').textContent(), '세금 (2)');
  await cleanPage.close();

  const secondTab = await context.newPage({ viewport: { width: 1280, height: 800 } });
  secondTab.setDefaultTimeout(10_000);
  await secondTab.goto(origin);
  await secondTab.locator('.document-card', { hasText: '병원영수증' }).waitFor();

  await openCard(page, '병원영수증');
  await openCard(secondTab, '병원영수증');

  await page.locator('[data-action="edit-tags"]').click();
  dialog = page.getByRole('dialog');
  await dialog.locator('[data-remove-tag="세금"]').click();
  await dialog.locator('#tag-editor-input').fill('충돌테스트');
  await dialog.locator('[data-add-tag]').click();

  await secondTab.locator('[data-action="edit-tags"]').click();
  const secondDialog = secondTab.getByRole('dialog');
  await secondDialog.locator('#tag-editor-input').fill('다른탭태그');
  await secondDialog.locator('[data-add-tag]').click();
  await secondDialog.getByRole('button', { name: '태그 저장' }).click();
  await secondDialog.waitFor({ state: 'hidden' });
  await secondTab.getByText('문서 태그를 저장했어요.').waitFor();

  await dialog.getByRole('button', { name: '태그 저장' }).click();
  await dialog.locator('[data-conflict-panel]').waitFor({ state: 'visible' });
  await dialog.locator('[data-conflict-reapply]').click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('문서 태그를 저장했어요.').waitFor();

  assert.deepEqual(await page.locator('[data-document-tags] .doc-tag').allTextContents(), ['의료', '다른탭태그', '충돌테스트']);
  await secondTab.waitForFunction(() => {
    const tags = [...document.querySelectorAll('[data-document-tags] .doc-tag')].map((el) => el.textContent);
    return tags.length === 3 && tags[0] === '의료' && tags[1] === '다른탭태그' && tags[2] === '충돌테스트';
  });
  await secondTab.close();

  assert.deepEqual(errors, []);
});
