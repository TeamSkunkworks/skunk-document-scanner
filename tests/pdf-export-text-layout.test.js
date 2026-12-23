import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as nodeModule from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PDFDocument, PDFFont, PDFPage } from 'pdf-lib';
import { extractText, getDocumentProxy } from 'unpdf';
import { resolve as resolveAsset } from './partial-export-asset-loader.js';

const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input?.url ?? '';
  if (url.startsWith('file:')) {
    const bytes = await readFile(fileURLToPath(url));
    return new Response(bytes, { status: 200 });
  }
  return nativeFetch(input, init);
};

if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({ resolve: resolveAsset });
} else {
  nodeModule.register(new URL('./partial-export-asset-loader.js', import.meta.url));
}

const { makePdf } = await import('../src/output/pdf-export.js');

const JPEG_BASE64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGf/9k=';
const BASE_JPEG = Uint8Array.from(Buffer.from(JPEG_BASE64, 'base64'));

function makePage(id, lines) {
  return {
    id,
    width: 1000,
    height: 1400,
    image: new Blob([BASE_JPEG], { type: 'image/jpeg' }),
    ocr: {
      text: lines.map((line) => line.text).join('\n'),
      lines,
    },
  };
}

test('makePdf measures each run once at size 1 and preserves extracted text and textReport across primary, symbol, and unsupported lines', async (t) => {
  const widthCalls = [];
  const drawCalls = [];
  const originalWidthOfTextAtSize = PDFFont.prototype.widthOfTextAtSize;
  const originalDrawText = PDFPage.prototype.drawText;
  PDFFont.prototype.widthOfTextAtSize = function wrappedWidthOfTextAtSize(text, size) {
    widthCalls.push({ font: this, text, size });
    return originalWidthOfTextAtSize.call(this, text, size);
  };
  PDFPage.prototype.drawText = function wrappedDrawText(text, options) {
    drawCalls.push({ font: options?.font, text });
    return originalDrawText.call(this, text, options);
  };
  t.after(() => {
    PDFFont.prototype.widthOfTextAtSize = originalWidthOfTextAtSize;
    PDFPage.prototype.drawText = originalDrawText;
  });

  const primaryLine = '한글 English 2026';
  const symbolLine = 'α+β=∞';
  const mixedLine = '시작 α 漢 😀 끝';
  const doc = {
    title: '레이아웃 회귀 테스트',
    pages: [
      makePage('p1', [
        { text: primaryLine, box: { x0: 40, y0: 40, x1: 600, y1: 80 } },
        { text: '   ', box: { x0: 40, y0: 90, x1: 600, y1: 120 } },
        { text: symbolLine, box: { x0: 40, y0: 140, x1: 600, y1: 180 } },
        { text: mixedLine, box: { x0: 40, y0: 200, x1: 600, y1: 240 } },
        { text: '漢 あ', box: { x0: 40, y0: 260, x1: 600, y1: 300 } },
      ]),
    ],
  };

  const { blob, textReport } = await makePdf(doc, true);

  assert.ok(widthCalls.length > 0);
  assert.ok(widthCalls.every((call) => call.size === 1));
  assert.deepEqual(
    widthCalls.map(({ font, text }) => ({ font, text })),
    drawCalls,
  );
  assert.equal(widthCalls.filter((call) => call.text === primaryLine).length, 1);
  assert.equal(new Set(widthCalls.map((call) => call.font)).size, 2);

  assert.equal(textReport.hasSearchableText, true);
  assert.equal(textReport.imageOnly, false);
  assert.equal(textReport.omittedSearchText, false);
  assert.deepEqual(textReport.unsupportedPages, [1]);
  assert.deepEqual(textReport.unsupportedChars, ['漢', '😀', 'あ']);
  assert.deepEqual(textReport.fallbackChars, ['α', 'β']);

  const bytes = new Uint8Array(await blob.arrayBuffer());
  const proxy = await getDocumentProxy(bytes);
  t.after(() => proxy.loadingTask.destroy());
  const extracted = await extractText(proxy, { mergePages: false });
  const pageText = Array.isArray(extracted.text) ? extracted.text[0] : extracted.text;
  assert.match(pageText, /한글 English 2026/);
  assert.match(pageText, /α\+β=∞/);
  assert.match(pageText, /시작/);
  assert.match(pageText, /끝/);
  assert.ok(!pageText.includes('\u0000'));
});

test('makePdf skips symbol font embedding and measures each primary-only line once', async (t) => {
  const widthCalls = [];
  let embedFontCalls = 0;
  const originalWidthOfTextAtSize = PDFFont.prototype.widthOfTextAtSize;
  const originalEmbedFont = PDFDocument.prototype.embedFont;
  PDFFont.prototype.widthOfTextAtSize = function wrappedWidthOfTextAtSize(text, size) {
    widthCalls.push({ text, size });
    return originalWidthOfTextAtSize.call(this, text, size);
  };
  PDFDocument.prototype.embedFont = function wrappedEmbedFont(...args) {
    embedFontCalls += 1;
    return originalEmbedFont.apply(this, args);
  };
  t.after(() => {
    PDFFont.prototype.widthOfTextAtSize = originalWidthOfTextAtSize;
    PDFDocument.prototype.embedFont = originalEmbedFont;
  });

  const lineA = '문서 첫 번째 줄 First line';
  const lineB = '문서 두 번째 줄 Second line';
  const doc = {
    title: '기본 글꼴 전용 테스트',
    pages: [
      makePage('p1', [
        { text: lineA, box: { x0: 50, y0: 60, x1: 700, y1: 100 } },
        { text: lineB, box: { x0: 50, y0: 120, x1: 700, y1: 160 } },
      ]),
    ],
  };

  const { blob, textReport } = await makePdf(doc, true);

  assert.equal(embedFontCalls, 1);
  assert.deepEqual(widthCalls, [
    { text: lineA, size: 1 },
    { text: lineB, size: 1 },
  ]);
  assert.equal(textReport.hasSearchableText, true);
  assert.deepEqual(textReport.fallbackChars, []);
  assert.deepEqual(textReport.unsupportedChars, []);
  assert.deepEqual(textReport.unsupportedPages, []);

  const bytes = new Uint8Array(await blob.arrayBuffer());
  const proxy = await getDocumentProxy(bytes);
  t.after(() => proxy.loadingTask.destroy());
  const extracted = await extractText(proxy, { mergePages: false });
  const pageText = Array.isArray(extracted.text) ? extracted.text[0] : extracted.text;
  assert.match(pageText, /문서 첫 번째 줄 First line/);
  assert.match(pageText, /문서 두 번째 줄 Second line/);
});
