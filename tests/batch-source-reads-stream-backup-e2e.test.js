import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'vite';
import { downloadBytes, launchChromium } from './launch-chromium.js';
import { parseBackupBlob } from '../src/backup.js';

function defaultSettings() {
  return {
    mode: 'document',
    corners: [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ],
    split: null,
    straighten: true,
    filter: 'auto',
    turns: 0,
    erasures: [],
  };
}

function makeDocSpec(docIndex, sourceCount) {
  const docId = `doc-${docIndex}`;
  const pages = [];
  const sources = [];
  for (let i = 0; i < sourceCount; i += 1) {
    const sourceId = `${docId}-src-${i}`;
    sources.push({ id: sourceId, settings: defaultSettings() });
    pages.push({
      id: `${docId}-page-${i}`,
      sourceId,
      side: 0,
      width: 200,
      height: 300,
      ocr: { text: `문서 ${docIndex} 페이지 ${i}`, lines: [], edited: true },
      preservedOcr: null,
    });
  }
  return {
    doc: {
      id: docId,
      title: `문서 ${docIndex}`,
      createdAt: 1700000000000 + docIndex * 1000,
      updatedAt: 1700000000500 + docIndex * 1000,
      revision: 1,
      pages,
    },
    sources,
  };
}

test('full library backup batches source reads per document and streams documents one at a time', { timeout: 60_000 }, async (t) => {
  const server = await createServer({ logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
  await server.listen();
  let browser;
  t.after(async () => {
    await browser?.close();
    await server.close();
  });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  t.after(async () => { await context.close(); });
  const page = await context.newPage();
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

  const specs = [makeDocSpec(0, 4), makeDocSpec(1, 4), makeDocSpec(2, 4)];
  await page.evaluate(async (specs) => {
    const { openLibrary } = await import('/src/store.js');
    const library = await openLibrary();
    const entries = specs.map((spec, docIndex) => ({
      doc: {
        ...spec.doc,
        pages: spec.doc.pages.map((p, pageIndex) => ({
          ...p,
          image: new Blob([new Uint8Array([docIndex + 10, pageIndex + 1, 3, 4])], { type: 'image/jpeg' }),
        })),
      },
      sources: spec.sources.map((s, sourceIndex) => ({
        ...s,
        blob: new Blob([new Uint8Array([docIndex + 1, sourceIndex + 1, 9, 8, 7])], { type: 'image/png' }),
      })),
    }));
    await library.restore(entries);
  }, specs);

  await page.reload();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();

  await page.evaluate(() => {
    const originalTx = IDBDatabase.prototype.transaction;
    const originalSlice = Blob.prototype.slice;
    window.__trace = [];
    window.__sourceTxCount = 0;
    window.__docTxCount = 0;
    window.__restoreTrace = () => {
      IDBDatabase.prototype.transaction = originalTx;
      Blob.prototype.slice = originalSlice;
    };
    IDBDatabase.prototype.transaction = function (storeNames, mode) {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      if (names.length === 1 && names[0] === 'sources' && (!mode || mode === 'readonly')) {
        window.__sourceTxCount += 1;
        window.__trace.push('tx:sources');
      }
      if (names.includes('documents') && (!mode || mode === 'readonly')) {
        window.__docTxCount += 1;
        window.__trace.push('tx:documents');
      }
      return originalTx.apply(this, arguments);
    };
    Blob.prototype.slice = function (...args) {
      const part = originalSlice.apply(this, args);
      if (this.size === 5) {
        const read = part.arrayBuffer.bind(part);
        part.arrayBuffer = async () => {
          window.__trace.push('read:source-blob');
          return read();
        };
      }
      return part;
    };
  });

  await page.getByRole('button', { name: '전체 백업 만들기', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '백업 파일 만들기' }).click();
  const saveLink = dialog.getByRole('link', { name: '파일 저장' });
  await saveLink.waitFor();

  const metrics = await page.evaluate(() => {
    const result = {
      sourceTxCount: window.__sourceTxCount,
      docTxCount: window.__docTxCount,
      trace: [...window.__trace],
    };
    window.__restoreTrace();
    return result;
  });

  assert.equal(metrics.docTxCount, 3);
  assert.equal(metrics.sourceTxCount, 3);

  const firstBlobRead = metrics.trace.indexOf('read:source-blob');
  const secondDocTx = metrics.trace.indexOf('tx:documents', metrics.trace.indexOf('tx:documents') + 1);
  assert.ok(firstBlobRead > -1 && secondDocTx > firstBlobRead);

  const [download] = await Promise.all([page.waitForEvent('download'), saveLink.click()]);
  const bytes = await downloadBytes(download);
  const parsed = await parseBackupBlob(new Blob([bytes], { type: 'application/zip' }));
  assert.equal(parsed.documents.length, 3);
  assert.deepEqual(parsed.documents.map((entry) => entry.sources.length), [4, 4, 4]);
});

test('document backup and saveAsNewDocument batch source reads into one transaction per document', { timeout: 60_000 }, async (t) => {
  const server = await createServer({ logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
  await server.listen();
  let browser;
  t.after(async () => {
    await browser?.close();
    await server.close();
  });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  t.after(async () => { await context.close(); });
  const page = await context.newPage();
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

  const spec = makeDocSpec(0, 5);
  await page.evaluate(async (spec) => {
    const { openLibrary } = await import('/src/store.js');
    const library = await openLibrary();
    await library.restore([{
      doc: {
        ...spec.doc,
        pages: spec.doc.pages.map((p, index) => ({
          ...p,
          image: new Blob([new Uint8Array([10, index + 1, 20])], { type: 'image/jpeg' }),
        })),
      },
      sources: spec.sources.map((s, index) => ({
        ...s,
        blob: new Blob([new Uint8Array([1, index + 1, 9, 8])], { type: 'image/png' }),
      })),
    }]);
  }, spec);

  await page.reload();
  await page.getByRole('button', { name: /문서 0/ }).first().click();
  await page.getByRole('heading', { name: '문서 0' }).waitFor();

  await page.evaluate(() => {
    const originalTx = IDBDatabase.prototype.transaction;
    window.__sourceTxCount = 0;
    window.__restoreTx = () => {
      IDBDatabase.prototype.transaction = originalTx;
    };
    IDBDatabase.prototype.transaction = function (storeNames, mode) {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      if (names.length === 1 && names[0] === 'sources' && (!mode || mode === 'readonly')) {
        window.__sourceTxCount += 1;
      }
      return originalTx.apply(this, arguments);
    };
  });

  await page.getByRole('button', { name: '백업', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '백업 파일 만들기' }).click();
  await dialog.getByRole('link', { name: '파일 저장' }).waitFor();
  assert.equal(await page.evaluate(() => window.__sourceTxCount), 1);
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '문서 이름 변경' }).click();
  const renameDialog = page.getByRole('dialog');
  await renameDialog.getByLabel('문서 이름').fill('사본으로 저장할 이름');

  await page.evaluate(async () => {
    window.__sourceTxCount = 0;
    const { openLibrary } = await import('/src/store.js');
    const library = await openLibrary();
    const doc = await library.get('doc-0');
    await library.renameDocument(doc, '다른 탭에서 변경됨');
  });

  await renameDialog.getByRole('button', { name: '이름 저장' }).click();
  await renameDialog.getByRole('button', { name: '새 문서로 따로 보관' }).click();
  await page.getByRole('heading', { name: '사본으로 저장할 이름' }).waitFor();

  const copySourceTxCount = await page.evaluate(() => {
    const count = window.__sourceTxCount;
    window.__restoreTx();
    return count;
  });
  assert.equal(copySourceTxCount, 1);
});
