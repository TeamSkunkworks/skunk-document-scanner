import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as nodeModule from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as pdfLib from 'pdf-lib';
import { extractText, getDocumentProxy } from 'unpdf';
import { savePdfToBlob } from '../src/output/pdf-stream-writer.js';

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
} else {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const dir = await mkdtemp(join(tmpdir(), 'issue-209-'));
  const file = join(dir, 'hooks.mjs');
  await writeFile(file, `export function resolve(specifier, context, nextResolve) {\n  const query = specifier.indexOf('?');\n  if (query === -1) return nextResolve(specifier, context);\n  const resolved = nextResolve(specifier.slice(0, query), context);\n  return { shortCircuit: true, format: 'module', url: 'data:text/javascript,' + encodeURIComponent('export default ' + JSON.stringify(resolved.url)) };\n}\n`);
  await nodeModule.register(pathToFileURL(file));
}

const { exportDocument } = await import('../src/output.js');

const JPEG_BASE64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGf/9k=';
const BASE_JPEG = Uint8Array.from(Buffer.from(JPEG_BASE64, 'base64'));

function makePaddedJpeg(paddingBytes) {
  const result = new Uint8Array(BASE_JPEG.length + paddingBytes);
  result.set(BASE_JPEG, 0);
  for (let i = BASE_JPEG.length; i < result.length; i += 1) {
    result[i] = i & 0xff;
  }
  return result;
}

test('savePdfToBlob matches pdf.save() byte-for-byte', async () => {
  const { PDFDocument, PageSizes, StandardFonts } = pdfLib;
  const makeDoc = async () => {
    const pdf = await PDFDocument.create();
    pdf.setTitle('스트리밍 테스트');
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const img = await pdf.embedJpg(BASE_JPEG);
    for (let i = 0; i < 3; i += 1) {
      const page = pdf.addPage(PageSizes.A4);
      page.drawImage(img, { x: 20, y: 20, width: 100, height: 100 });
      page.drawText(`PAGE-${i + 1}`, { x: 40, y: 700, size: 12, font });
    }
    return pdf;
  };

  const docA = await makeDoc();
  const docB = await makeDoc();
  const creationDate = new Date('2026-01-01T00:00:00.000Z');
  docA.setCreationDate(creationDate);
  docA.setModificationDate(creationDate);
  docB.setCreationDate(creationDate);
  docB.setModificationDate(creationDate);

  const expected = await docA.save();
  const streamedBlob = await savePdfToBlob(docB, pdfLib);
  assert.equal(streamedBlob.type, 'application/pdf');
  const actual = new Uint8Array(await streamedBlob.arrayBuffer());
  assert.deepEqual(actual, expected);
});

test('savePdfToBlob avoids full-document contiguous Uint8Array allocation and yields on large streams', async () => {
  const { PDFDocument, PageSizes } = pdfLib;
  const pdf = await PDFDocument.create();
  const padded = makePaddedJpeg(600 * 1024);
  for (let i = 0; i < 4; i += 1) {
    const img = await pdf.embedJpg(padded);
    const page = pdf.addPage(PageSizes.A4);
    page.drawImage(img, { x: 0, y: 0, width: 100, height: 100 });
  }

  const OriginalUint8Array = globalThis.Uint8Array;
  let maxAllocated = 0;
  let yieldCount = 0;
  globalThis.Uint8Array = new Proxy(OriginalUint8Array, {
    construct(target, args, newTarget) {
      if (typeof args[0] === 'number' && args[0] > maxAllocated) {
        maxAllocated = args[0];
      }
      return Reflect.construct(target, args, newTarget);
    },
  });

  let blob;
  try {
    blob = await savePdfToBlob(pdf, pdfLib, {
      yieldStep: async () => {
        yieldCount += 1;
      },
    });
  } finally {
    globalThis.Uint8Array = OriginalUint8Array;
  }

  assert.ok(blob.size > 4 * 600 * 1024, `expected pdf > 2.4MB, got ${blob.size}`);
  assert.ok(maxAllocated < 64 * 1024, `expected max contiguous allocation < 64KiB, got ${maxAllocated}`);
  assert.ok(yieldCount >= 4, `expected yields for large streams, got ${yieldCount}`);

  const loaded = await PDFDocument.load(await blob.arrayBuffer());
  assert.equal(loaded.getPageCount(), 4);
});

test('savePdfToBlob aborts promptly when signal is aborted', async () => {
  const { PDFDocument, PageSizes } = pdfLib;
  const pdf = await PDFDocument.create();
  const padded = makePaddedJpeg(600 * 1024);
  for (let i = 0; i < 3; i += 1) {
    const img = await pdf.embedJpg(padded);
    const page = pdf.addPage(PageSizes.A4);
    page.drawImage(img, { x: 0, y: 0, width: 100, height: 100 });
  }

  const controller = new AbortController();
  await assert.rejects(
    savePdfToBlob(pdf, pdfLib, {
      signal: controller.signal,
      yieldStep: async () => {
        controller.abort();
      },
    }),
    (error) => error?.name === 'AbortError',
  );
});

test('exportDocument preserves page order, A4 layout, and searchable text via streaming writer', async (t) => {
  const doc = {
    title: '스트리밍문서',
    pages: [1, 2, 3].map((n) => ({
      image: new Blob([BASE_JPEG], { type: 'image/jpeg' }),
      width: 1000,
      height: 1400,
      ocr: {
        text: `STREAMTOKEN${n}`,
        lines: [{ text: `STREAMTOKEN${n}`, box: { x: 50, y: 100, width: 300, height: 40 } }],
      },
    })),
  };

  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('file://')) {
      const data = await readFile(fileURLToPath(url));
      return new Response(data, { status: 200 });
    }
    return previousFetch(input, init);
  };

  let exported;
  try {
    exported = await exportDocument(doc, 'pdf');
  } finally {
    globalThis.fetch = previousFetch;
  }
  const { blob, filename, textReport } = exported;
  assert.equal(filename, '스트리밍문서.pdf');
  assert.equal(textReport.hasSearchableText, true);

  const bytes = new Uint8Array(await blob.arrayBuffer());
  const loaded = await pdfLib.PDFDocument.load(bytes);
  assert.equal(loaded.getPageCount(), 3);
  for (const page of loaded.getPages()) {
    const { width, height } = page.getSize();
    assert.ok(Math.abs(width - 595.28) < 0.01 && Math.abs(height - 841.89) < 0.01);
  }

  const proxy = await getDocumentProxy(bytes);
  t.after(() => proxy.loadingTask.destroy());
  const extracted = await extractText(proxy, { mergePages: false });
  const pageTexts = Array.isArray(extracted.text) ? extracted.text : [extracted.text];
  assert.equal(pageTexts.length, 3);
  for (let i = 0; i < 3; i += 1) {
    assert.match(pageTexts[i], new RegExp(`STREAMTOKEN${i + 1}`));
  }
});
