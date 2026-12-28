import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { pageImageExtension, prepareJpgZip } from '../src/output/zip-limits.js';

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
  const dir = await mkdtemp(join(tmpdir(), 'issue-380-'));
  const file = join(dir, 'hooks.mjs');
  await writeFile(file, `export function resolve(specifier, context, nextResolve) {\n  const query = specifier.indexOf('?');\n  if (query === -1) return nextResolve(specifier, context);\n  const resolved = nextResolve(specifier.slice(0, query), context);\n  return { shortCircuit: true, format: 'module', url: 'data:text/javascript,' + encodeURIComponent('export default ' + JSON.stringify(resolved.url)) };\n}\n`);
  await nodeModule.register(pathToFileURL(file));
}

const { exportDocument } = await import('../src/output.js');

const JPEG_BASE64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGf/9k=';
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const jpegBytes = Uint8Array.from(Buffer.from(JPEG_BASE64, 'base64'));
const pngBytes = Uint8Array.from(Buffer.from(PNG_BASE64, 'base64'));
const webpHeader = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);

function makePage(bytes, type, width = 1, height = 1) {
  return { image: new Blob([bytes], type ? { type } : undefined), width, height };
}

test('pageImageExtension maps supported MIME types and defaults to .jpg', () => {
  assert.equal(pageImageExtension({ type: 'image/jpeg' }), '.jpg');
  assert.equal(pageImageExtension({ type: 'image/png' }), '.png');
  assert.equal(pageImageExtension({ type: 'image/webp' }), '.webp');
  assert.equal(pageImageExtension({ type: 'image/gif' }), '.gif');
  assert.equal(pageImageExtension({ type: 'image/avif' }), '.avif');
  assert.equal(pageImageExtension({ type: 'image/heic' }), '.heic');
  assert.equal(pageImageExtension({ type: 'image/heif' }), '.heif');
  assert.equal(pageImageExtension({ type: 'IMAGE/PNG; charset=binary' }), '.png');
  assert.equal(pageImageExtension({ type: '' }), '.jpg');
  assert.equal(pageImageExtension({}), '.jpg');
});

test('exportDocument exports PNG and mixed PNG+JPEG pages to valid PDF', async () => {
  for (const format of ['pdf', 'pdf-original']) {
    const pngOnly = await exportDocument({ title: 'PNG문서', pages: [makePage(pngBytes, 'image/png')] }, format);
    assert.equal(pngOnly.filename, 'PNG문서.pdf');
    const loadedPng = await PDFDocument.load(await pngOnly.blob.arrayBuffer());
    assert.equal(loadedPng.getPageCount(), 1);
  }

  const mixed = await exportDocument({
    title: '혼합문서',
    pages: [makePage(pngBytes, 'image/png'), makePage(jpegBytes, 'image/jpeg')],
  }, 'pdf');
  assert.equal(mixed.filename, '혼합문서.pdf');
  const loadedMixed = await PDFDocument.load(await mixed.blob.arrayBuffer());
  assert.equal(loadedMixed.getPageCount(), 2);

  const untypedPng = await exportDocument({
    title: '무타입PNG',
    pages: [makePage(pngBytes)],
  }, 'pdf-original');
  const loadedUntyped = await PDFDocument.load(await untypedPng.blob.arrayBuffer());
  assert.equal(loadedUntyped.getPageCount(), 1);
});

test('exportDocument rejects unsupported non-JPEG/PNG images in PDF export with a clear Korean error', async () => {
  await assert.rejects(
    () => exportDocument({ title: 'WEBP문서', pages: [makePage(webpHeader, 'image/webp')] }, 'pdf'),
    (error) => error instanceof Error && error.message.includes('지원하지 않는 페이지 이미지 형식') && error.message.includes('JPG 또는 PNG'),
  );
});

test('exportDocument saves single image with matching extension and normalizes customFilename', async () => {
  const pngExport = await exportDocument(
    { title: '복원문서', pages: [makePage(pngBytes, 'image/png')] },
    'jpg',
    undefined,
    { customFilename: 'scan.png' },
  );
  assert.equal(pngExport.filename, 'scan.png');
  assert.equal(pngExport.blob.type, 'image/png');
  assert.deepEqual(new Uint8Array(await pngExport.blob.arrayBuffer()), pngBytes);

  const jpgExport = await exportDocument(
    { title: '기존문서', pages: [makePage(jpegBytes, 'image/jpeg')] },
    'jpg',
    undefined,
    { customFilename: 'scan.jpg' },
  );
  assert.equal(jpgExport.filename, 'scan.jpg');
  assert.equal(jpgExport.blob.type, 'image/jpeg');
  assert.deepEqual(new Uint8Array(await jpgExport.blob.arrayBuffer()), jpegBytes);
});

test('exportDocument ZIP uses per-page extensions and prepareJpgZip accounts for extension byte length', async () => {
  const doc = {
    title: '혼합이미지',
    pages: [
      makePage(pngBytes, 'image/png'),
      makePage(jpegBytes, 'image/jpeg'),
      makePage(webpHeader, 'image/webp'),
    ],
  };
  const { blob, filename } = await exportDocument(doc, 'jpg');
  assert.equal(filename, '혼합이미지.zip');
  const archive = new Uint8Array(await blob.arrayBuffer());
  assert.deepEqual(Object.entries(unzipSync(archive)), [
    ['혼합이미지-001.png', pngBytes],
    ['혼합이미지-002.jpg', jpegBytes],
    ['혼합이미지-003.webp', webpHeader],
  ]);

  const directoryOffset = new DataView(archive.buffer).getUint32(archive.length - 22 + 16, true);
  const maxFirstSize = 0xffffffff - directoryOffset + pngBytes.length;
  const entryName = prepareJpgZip([
    { image: { size: maxFirstSize, type: 'image/png' }, width: 1, height: 1 },
    doc.pages[1],
    doc.pages[2],
  ], '혼합이미지');
  assert.equal(entryName(0), '혼합이미지-001.png');
  assert.equal(entryName(2), '혼합이미지-003.webp');

  assert.throws(() => prepareJpgZip([
    { image: { size: maxFirstSize + 1, type: 'image/png' }, width: 1, height: 1 },
    doc.pages[1],
    doc.pages[2],
  ], '혼합이미지'), /페이지를 나누어/);
});
