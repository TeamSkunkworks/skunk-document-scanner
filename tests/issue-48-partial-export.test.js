import test from 'node:test';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import {
  describeExportFormats,
  parsePageSelectionInput,
  summarizeExportSelection,
  updatePageSelectionOrder,
} from '../src/actions.js';

const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input?.url ?? '';
  if (url.startsWith('file:')) {
    const bytes = await readFile(fileURLToPath(url));
    return new Response(bytes, { status: 200 });
  }
  return nativeFetch(input, init);
};

const assetResolve = (specifier, context, nextResolve) => {
  const query = specifier.indexOf('?');
  if (query === -1) return nextResolve(specifier, context);
  const resolved = nextResolve(specifier.slice(0, query), context);
  return {
    shortCircuit: true,
    format: 'module',
    url: `data:text/javascript,${encodeURIComponent(`export default ${JSON.stringify(resolved.url)}`)}`,
  };
};
if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({ resolve: assetResolve });
}

const { exportDocument } = await import('../src/output.js');

const TINY_JPEG_1 = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43, 0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08,
  0x07, 0x07, 0x07, 0x09, 0x09, 0x08, 0x0a, 0x0c, 0x14, 0x0d, 0x0c, 0x0b, 0x0b, 0x0c, 0x19, 0x12,
  0x13, 0x0f, 0x14, 0x1d, 0x1a, 0x1f, 0x1e, 0x1d, 0x1a, 0x1c, 0x1c, 0x20, 0x24, 0x2e, 0x27, 0x20,
  0x22, 0x2c, 0x23, 0x1c, 0x1c, 0x28, 0x37, 0x29, 0x2c, 0x30, 0x31, 0x34, 0x34, 0x34, 0x1f, 0x27,
  0x39, 0x3d, 0x38, 0x32, 0x3c, 0x2e, 0x33, 0x34, 0x32, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01,
  0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x1f, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01,
  0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04,
  0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f,
  0x00, 0x7f, 0xff, 0xd9,
]);

function makeSampleDoc() {
  return {
    id: 'doc-48',
    title: '부분 내보내기 테스트',
    pages: [
      {
        id: 'p1',
        width: 100,
        height: 100,
        image: new Blob([TINY_JPEG_1, new Uint8Array([1])], { type: 'image/jpeg' }),
        ocr: { text: 'FIRST_PAGE_ALPHA' },
      },
      {
        id: 'p2',
        width: 100,
        height: 100,
        image: new Blob([TINY_JPEG_1, new Uint8Array([2, 2])], { type: 'image/jpeg' }),
        ocr: { text: 'SECOND_PAGE_SECRET' },
      },
      {
        id: 'p3',
        width: 100,
        height: 100,
        image: new Blob([TINY_JPEG_1, new Uint8Array([3, 3, 3])], { type: 'image/jpeg' }),
        ocr: { text: 'THIRD_PAGE_OMEGA' },
      },
    ],
  };
}

test('parsePageSelectionInput parses ranges, deduplicates, and validates bounds', () => {
  assert.deepEqual(parsePageSelectionInput('1, 3-5, 3', 5), {
    indices: [0, 2, 3, 4],
    error: '',
  });
  assert.deepEqual(parsePageSelectionInput('3, 1', 4), {
    indices: [2, 0],
    error: '',
  });
  assert.equal(parsePageSelectionInput('', 3).indices.length, 0);
  assert.ok(parsePageSelectionInput('', 3).error);
  assert.ok(parsePageSelectionInput('0, 2', 3).error);
  assert.ok(parsePageSelectionInput('4-2', 5).error);
  assert.ok(parsePageSelectionInput('abc', 3).error);
});

test('summarizeExportSelection and describeExportFormats reflect partial selection without mutating doc', () => {
  const doc = makeSampleDoc();
  const selection = summarizeExportSelection(doc, [0, 2]);
  assert.equal(selection.total, 2);
  assert.equal(selection.recognized, 2);
  assert.equal(selection.orderLabel, '1, 3페이지');
  assert.equal(selection.ocrCoverage, '선택한 2장 모두 텍스트 있음');
  assert.equal(selection.fileSummary, 'PDF 2장 · JPG ZIP 2장 · TXT 2장');

  const formats = describeExportFormats(doc, [0, 2]);
  assert.equal(formats.total, 2);
  assert.match(formats.pdfA4, /전체 2장 텍스트 검색 가능/);
  assert.match(formats.jpg, /선택한 순서대로 담은 ZIP/);
  assert.equal(doc.pages.length, 3);
});

test('exportDocument exports only non-contiguous selected pages for TXT, JPG (ZIP), and PDF without mutating doc', async () => {
  const doc = makeSampleDoc();
  const originalPageIds = doc.pages.map((p) => p.id);
  const originalTexts = doc.pages.map((p) => p.ocr.text);

  const txtResult = await exportDocument(doc, 'txt', undefined, { pageIndices: [0, 2] });
  const txtContent = await txtResult.blob.text();
  assert.match(txtContent, /FIRST_PAGE_ALPHA/);
  assert.match(txtContent, /THIRD_PAGE_OMEGA/);
  assert.doesNotMatch(txtContent, /SECOND_PAGE_SECRET/);

  const zipResult = await exportDocument(doc, 'jpg', undefined, { pageIndices: [0, 2] });
  assert.match(zipResult.filename, /\.zip$/);
  const zipEntries = unzipSync(new Uint8Array(await zipResult.blob.arrayBuffer()));
  const entryNames = Object.keys(zipEntries).sort();
  assert.equal(entryNames.length, 2);
  assert.equal(zipEntries[entryNames[0]].length, doc.pages[0].image.size);
  assert.equal(zipEntries[entryNames[1]].length, doc.pages[2].image.size);

  const singleJpgResult = await exportDocument(doc, 'jpg', undefined, { pageIndices: [1] });
  assert.match(singleJpgResult.filename, /\.jpg$/);
  assert.equal(singleJpgResult.blob.size, doc.pages[1].image.size);

  const pdfResult = await exportDocument(doc, 'pdf', undefined, { pageIndices: [0, 2] });
  const pdfDoc = await PDFDocument.load(await pdfResult.blob.arrayBuffer());
  assert.equal(pdfDoc.getPageCount(), 2);

  assert.deepEqual(doc.pages.map((p) => p.id), originalPageIds);
  assert.deepEqual(doc.pages.map((p) => p.ocr.text), originalTexts);
});

test('parsePageSelectionInput accepts spaces around range separators', () => {
  assert.deepEqual(parsePageSelectionInput('1 - 3, 5 ~ 6', 6), { indices: [0, 1, 2, 4, 5], error: '' });
});

test('partial selection uses original document page numbers in summaries, TXT headers, and PDF font warnings', async () => {
  const doc = makeSampleDoc();
  doc.pages[0].ocr = { text: '' };
  doc.pages[1].ocr = { text: '' };
  doc.pages[2].ocr = { text: '한글 페이지 3 😀' };

  const selection = summarizeExportSelection(doc, [0, 2]);
  assert.deepEqual(selection.pageNumbers, [3]);
  assert.match(selection.ocrCoverage, /3페이지/);

  const formats = describeExportFormats(doc, [0, 2]);
  assert.deepEqual(formats.pageNumbers, [3]);
  assert.match(formats.pdfA4, /3페이지/);
  assert.match(formats.txt, /3페이지/);

  const reorderedFormats = describeExportFormats(doc, [2, 0, 1]);
  assert.match(reorderedFormats.jpg, /선택한 순서대로 담은 ZIP/);

  const txtResult = await exportDocument(doc, 'txt', undefined, { pageIndices: [0, 2] });
  const txtContent = await txtResult.blob.text();
  assert.match(txtContent, /\[3페이지\]/);
  assert.doesNotMatch(txtContent, /\[2페이지\]/);

  const pdfResult = await exportDocument(doc, 'pdf', undefined, { pageIndices: [0, 2] });
  assert.deepEqual(pdfResult.textReport.unsupportedPages, [3]);
});

test('updatePageSelectionOrder preserves custom order when toggling pages', () => {
  assert.deepEqual(updatePageSelectionOrder([2, 0], 1, true), [2, 0, 1]);
  assert.deepEqual(updatePageSelectionOrder([2, 0, 1], 0, false), [2, 1]);
  assert.deepEqual(updatePageSelectionOrder([2, 0], 2, true), [2, 0]);
});
