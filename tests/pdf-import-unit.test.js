import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { MAX_PAGE_SIDE, MAX_PIXELS } from '../src/vision/decode.js';
import {
  classifyPdfError,
  DEFAULT_MAX_PDF_PAGES,
  isPdfFile,
  PDF_IMPORT_INVALID_MESSAGE,
  PDF_IMPORT_PASSWORD_MESSAGE,
  pdfRenderScale,
  pdfTooManyPagesMessage,
} from '../src/vision/pdf-import-helpers.js';
import {
  describePdfImportResourceStatus,
  PDF_IMPORT_RESOURCE_GROUPS,
} from '../src/actions/optional-resources.js';

const rootDir = process.cwd();

function injectedConstant(source, name) {
  const match = source.match(new RegExp(`^const ${name} = (.+);$`, 'm'));
  assert.ok(match, `expected ${name} in dist/sw.js`);
  return JSON.parse(match[1]);
}

test('isPdfFile recognizes PDF MIME types and .pdf extensions without matching images', () => {
  assert.equal(isPdfFile({ name: 'report.pdf', type: 'application/pdf' }), true);
  assert.equal(isPdfFile({ name: 'REPORT.PDF', type: '' }), true);
  assert.equal(isPdfFile({ name: 'scan.bin', type: 'application/pdf; charset=binary' }), true);
  assert.equal(isPdfFile({ name: 'scan.bin', type: 'application/x-pdf' }), true);
  assert.equal(isPdfFile({ name: 'photo.jpg', type: 'image/jpeg' }), false);
  assert.equal(isPdfFile({ name: 'notes.txt', type: 'text/plain' }), false);
  assert.equal(isPdfFile(null), false);
});

test('pdfRenderScale keeps rendered dimensions within MAX_PAGE_SIDE and MAX_PIXELS', () => {
  const a4 = pdfRenderScale(595, 842);
  assert.ok(a4.width > 1000 && a4.height > 1400);
  assert.ok(a4.width <= MAX_PAGE_SIDE && a4.height <= MAX_PAGE_SIDE);
  assert.ok(a4.width * a4.height <= MAX_PIXELS);

  const huge = pdfRenderScale(4000, 3000);
  assert.ok(huge.width <= MAX_PAGE_SIDE && huge.height <= MAX_PAGE_SIDE);
  assert.ok(huge.width * huge.height <= MAX_PIXELS);

  const wide = pdfRenderScale(10000, 100);
  assert.ok(wide.width <= MAX_PAGE_SIDE && wide.height <= MAX_PAGE_SIDE);
  assert.ok(wide.width * wide.height <= MAX_PIXELS);

  assert.throws(() => pdfRenderScale(0, 100), new RegExp(PDF_IMPORT_INVALID_MESSAGE));
  assert.throws(() => pdfRenderScale(NaN, 100), new RegExp(PDF_IMPORT_INVALID_MESSAGE));
});

test('classifyPdfError maps password, corrupt, and abort errors cleanly', () => {
  const pw = Object.assign(new Error('No password given'), { name: 'PasswordException' });
  assert.equal(classifyPdfError(pw).message, PDF_IMPORT_PASSWORD_MESSAGE);

  const invalid = Object.assign(new Error('Invalid PDF structure'), { name: 'InvalidPDFException' });
  assert.equal(classifyPdfError(invalid).message, PDF_IMPORT_INVALID_MESSAGE);

  const aborted = new DOMException('cancelled', 'AbortError');
  assert.equal(classifyPdfError(aborted), aborted);

  const canvasErr = new Error('Canvas context lost');
  assert.equal(classifyPdfError(canvasErr), canvasErr);

  assert.equal(DEFAULT_MAX_PDF_PAGES, 50);
  assert.match(pdfTooManyPagesMessage(51), /50페이지/);
  assert.match(pdfTooManyPagesMessage(51), /51페이지/);
});

test('describePdfImportResourceStatus and PDF_IMPORT_RESOURCE_GROUPS describe offline PDF import resources', () => {
  assert.deepEqual(PDF_IMPORT_RESOURCE_GROUPS, ['pdf-import']);
  assert.equal(
    describePdfImportResourceStatus('ready', true),
    'PDF 가져오기 엔진을 오프라인으로 사용할 수 있어요.',
  );
});

test('build populates pdf-import optional group in dist/sw.js and includes pdfjs-dist in third-party notices', (t) => {
  const swPath = join(rootDir, 'dist/sw.js');
  const noticesPath = join(rootDir, 'dist/licenses/third-party-notices.txt');
  if (!existsSync(swPath) || !existsSync(noticesPath)) {
    t.skip('dist build output is not present');
    return;
  }

  const sw = readFileSync(swPath, 'utf8');
  const files = injectedConstant(sw, 'FILES');
  const optionalFiles = injectedConstant(sw, 'OPTIONAL_FILES');
  const groups = injectedConstant(sw, 'OPTIONAL_GROUPS');
  const hashes = injectedConstant(sw, 'HASHES');

  assert.equal(files.some((file) => /pdf\.worker\.min|pdf-import-(?!helpers-)[^/]+\.js$/.test(file)), false);
  assert.ok(Array.isArray(groups['pdf-import']) && groups['pdf-import'].length >= 2);
  assert.ok(groups['pdf-import'].some((file) => /pdf\.worker\.min-/.test(file)));
  assert.ok(groups['pdf-import'].some((file) => /pdf-import-/.test(file)));
  for (const file of groups['pdf-import']) {
    assert.ok(optionalFiles.includes(file), `${file} should be in OPTIONAL_FILES`);
    assert.match(hashes[file] ?? '', /^[0-9a-f]{64}$/, `${file} should have a SHA-256 hash`);
  }

  const notices = readFileSync(noticesPath, 'utf8');
  assert.match(notices, /- pdfjs-dist@\d+\.\d+\.\d+ \(Apache-2\.0\)/);
  assert.match(notices, /Apache License/);
});
