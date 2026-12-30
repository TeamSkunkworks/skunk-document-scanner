import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import test from 'node:test';
import {
  formatPdfPresetMeta,
  formatPdfSizeEstimate,
} from '../src/actions/export.js';
import {
  estimatePdfExportSize,
  listPdfQualityPresets,
  PDF_COMPRESSED_PAGE_TOO_LARGE,
  PDF_COMPRESSED_TOTAL_TOO_LARGE,
  PDF_EXPORT_BYTE_LIMIT,
  PDF_PAGE_BYTE_LIMIT,
  PDF_PAGE_TOO_LARGE,
  PDF_TOTAL_TOO_LARGE,
  resolvePdfQualityPreset,
  selectPdfEstimatePreset,
} from '../src/output/pdf-presets.js';
import { resolve as resolveAsset } from './partial-export-asset-loader.js';

if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({ resolve: resolveAsset });
} else {
  nodeModule.register(new URL('./partial-export-asset-loader.js', import.meta.url));
}

const { exportDocument } = await import('../src/output.js');
const { makePdf } = await import('../src/output/pdf-export.js');

const JPEG_BASE64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGf/9k=';
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const jpeg = Uint8Array.from(Buffer.from(JPEG_BASE64, 'base64'));
const png = Uint8Array.from(Buffer.from(PNG_BASE64, 'base64'));

function jpegBlob() {
  return new Blob([jpeg], { type: 'image/jpeg' });
}

function pngBlob() {
  return new Blob([png], { type: 'image/png' });
}

test('resolvePdfQualityPreset defaults to original and exposes ordered presets', () => {
  const presets = listPdfQualityPresets();
  assert.deepEqual(presets.map((p) => p.id), ['original', 'standard', 'small']);
  assert.equal(resolvePdfQualityPreset().id, 'original');
  assert.equal(resolvePdfQualityPreset('unknown').id, 'original');
  assert.equal(resolvePdfQualityPreset('standard').maxSide, 1600);
  assert.equal(resolvePdfQualityPreset('standard').quality, 0.78);
  assert.equal(resolvePdfQualityPreset('small').maxSide, 1200);
  assert.equal(resolvePdfQualityPreset('small').quality, 0.62);
});

test('estimatePdfExportSize and formatPdfSizeEstimate reflect resolution, preset, and 64MB limit warnings', () => {
  const mib = 1024 * 1024;
  const pages = [
    { width: 2400, height: 3200, image: { size: 4 * mib } },
    { width: 2400, height: 3200, image: { size: 4 * mib } },
  ];
  const original = estimatePdfExportSize(pages, 'original');
  const standard = estimatePdfExportSize(pages, 'standard');
  const small = estimatePdfExportSize(pages, 'small');

  assert.equal(original.estimatedBytes, 8 * mib);
  assert.equal(original.savedPercent, 0);
  assert.equal(original.exceedsLimit, false);
  assert.ok(standard.estimatedBytes < original.estimatedBytes);
  assert.ok(small.estimatedBytes < standard.estimatedBytes);
  assert.ok(standard.savedPercent > 0);
  assert.ok(small.savedPercent > standard.savedPercent);
  assert.match(formatPdfSizeEstimate(original, 2), /원본 화질 유지/);
  assert.match(formatPdfSizeEstimate(standard, 2), /대비 약 \d+% 절감 예상/);
  assert.equal(formatPdfSizeEstimate(original, 0), '선택한 페이지 없음');
  assert.match(formatPdfPresetMeta(resolvePdfQualityPreset('standard'), standard.estimatedBytes, 2), /권장/);

  const switchedToSmall = selectPdfEstimatePreset(original, 'small');
  assert.equal(switchedToSmall.estimatedBytes, small.estimatedBytes);
  assert.equal(switchedToSmall.savedPercent, small.savedPercent);
  assert.equal(switchedToSmall.exceedsLimit, small.exceedsLimit);

  const hugePages = [
    { width: 3000, height: 4000, image: { size: 35 * mib } },
    { width: 3000, height: 4000, image: { size: 35 * mib } },
  ];
  const hugeOriginal = estimatePdfExportSize(hugePages, 'original');
  const hugeStandard = estimatePdfExportSize(hugePages, 'standard');
  assert.equal(hugeOriginal.exceedsTotalLimit, true);
  assert.equal(hugeOriginal.rawExceedsLimit, true);
  assert.match(formatPdfSizeEstimate(hugeOriginal, 2), /64MB 한도 초과/);
  assert.equal(hugeStandard.exceedsLimit, false);
  assert.equal(hugeStandard.rawExceedsLimit, true);

  const singleOverPageLimit = estimatePdfExportSize([{ width: 3000, height: 4000, image: { size: 45 * mib } }], 'original');
  assert.equal(singleOverPageLimit.exceedsPageLimit, true);
  assert.equal(singleOverPageLimit.exceedsTotalLimit, false);
  assert.match(formatPdfSizeEstimate(singleOverPageLimit, 1), /페이지당 40MB 한도 초과/);
  assert.doesNotMatch(formatPdfSizeEstimate(singleOverPageLimit, 1), /전체 64MB/);

  const bothOverLimits = estimatePdfExportSize([
    { width: 3000, height: 4000, image: { size: 45 * mib } },
    { width: 3000, height: 4000, image: { size: 45 * mib } },
  ], 'original');
  assert.equal(bothOverLimits.exceedsPageLimit, true);
  assert.equal(bothOverLimits.exceedsTotalLimit, true);
  assert.match(formatPdfSizeEstimate(bothOverLimits, 2), /페이지당 40MB·전체 64MB 한도 초과/);

  const compressedOverLimit = estimatePdfExportSize([
    { width: 1200, height: 1600, image: { size: 70 * mib } },
    { width: 1200, height: 1600, image: { size: 70 * mib } },
  ], 'standard');
  assert.equal(compressedOverLimit.exceedsLimit, true);
  assert.match(formatPdfSizeEstimate(compressedOverLimit, 2), /예상 크기가 한도를 넘을 수 있어요/);

  assert.equal(estimatePdfExportSize([{ width: 0, height: 0, image: { size: 1000 } }], 'standard').estimatedBytes, 620);
  assert.equal(estimatePdfExportSize([{ width: 0, height: 0, image: { size: 1000 } }], 'small').estimatedBytes, 450);
  assert.equal(estimatePdfExportSize([{ width: 2400, height: 3200, image: { size: 1000 } }], 'standard').estimatedBytes, 310);
  assert.equal(estimatePdfExportSize([{ width: 2400, height: 3200, image: { size: 1000 } }], 'small').estimatedBytes, 169);
});

test('makePdf skips compression on original and enforces post-compression byte limits on compressed presets', async () => {
  const mib = 1024 * 1024;
  const fakeLargeRaw = (size) => ({
    size,
    type: 'image/jpeg',
    arrayBuffer: async () => jpeg.slice().buffer,
  });

  let compressCalls = 0;
  const docOver64 = {
    title: '대용량',
    pages: [
      { id: 'p1', width: 2400, height: 3200, image: fakeLargeRaw(35 * mib) },
      { id: 'p2', width: 2400, height: 3200, image: fakeLargeRaw(35 * mib) },
    ],
  };

  await assert.rejects(
    () => makePdf(docOver64, true, undefined, [1, 2], {
      pdfQuality: 'original',
      compressImage: async () => {
        compressCalls += 1;
        return jpegBlob();
      },
    }),
    (error) => error instanceof Error && error.message === PDF_TOTAL_TOO_LARGE,
  );
  assert.equal(compressCalls, 0);

  const originalFirstImage = docOver64.pages[0].image;
  const seenPresets = [];
  const compressed = await makePdf(docOver64, true, undefined, [1, 2], {
    pdfQuality: 'standard',
    compressImage: async (blob, preset) => {
      seenPresets.push(preset.id);
      return jpegBlob();
    },
  });
  assert.deepEqual(seenPresets, ['standard', 'standard']);
  assert.equal(docOver64.pages[0].image, originalFirstImage);
  const header = Buffer.from(new Uint8Array(await compressed.blob.arrayBuffer()).subarray(0, 5)).toString('utf8');
  assert.equal(header, '%PDF-');

  await assert.rejects(
    () => makePdf(docOver64, true, undefined, [1, 2], {
      pdfQuality: 'standard',
      compressImage: async () => fakeLargeRaw(PDF_PAGE_BYTE_LIMIT + 1),
    }),
    (error) => error instanceof Error && error.message === PDF_COMPRESSED_PAGE_TOO_LARGE,
  );

  await assert.rejects(
    () => makePdf(docOver64, true, undefined, [1, 2], {
      pdfQuality: 'small',
      compressImage: async () => fakeLargeRaw(33 * mib),
    }),
    (error) => error instanceof Error && error.message === PDF_COMPRESSED_TOTAL_TOO_LARGE,
  );
  assert.equal(PDF_EXPORT_BYTE_LIMIT, 64 * mib);
  assert.equal(PDF_PAGE_TOO_LARGE.includes('JPG'), true);
  assert.equal(PDF_COMPRESSED_PAGE_TOO_LARGE.includes('원본 화질'), true);
  assert.equal(PDF_COMPRESSED_TOTAL_TOO_LARGE.includes('원본 화질'), true);
});

test('makePdf supports PNG pages and falls back to original bytes with limit checks when compression fails on oversized pages', async () => {
  const mib = 1024 * 1024;
  const pngDoc = {
    title: 'PNG 및 거대 해상도',
    pages: [
      { id: 'p1', width: 20000, height: 100, image: pngBlob() },
    ],
  };

  let fallbackTriggered = false;
  const fallbackResult = await makePdf(pngDoc, true, undefined, [1], {
    pdfQuality: 'standard',
    compressImage: async () => {
      fallbackTriggered = true;
      throw new Error('이 사진은 너무 커서 안전하게 열 수 없어요.');
    },
  });
  assert.equal(fallbackTriggered, true);
  const fallbackHeader = Buffer.from(new Uint8Array(await fallbackResult.blob.arrayBuffer()).subarray(0, 5)).toString('utf8');
  assert.equal(fallbackHeader, '%PDF-');

  const oversizedOverLimitDoc = {
    title: '거대 해상도 한도 초과',
    pages: [
      {
        id: 'p1',
        width: 20000,
        height: 3000,
        image: {
          size: 45 * mib,
          type: 'image/png',
          arrayBuffer: async () => png.slice().buffer,
        },
      },
    ],
  };

  await assert.rejects(
    () => makePdf(oversizedOverLimitDoc, true, undefined, [1], {
      pdfQuality: 'standard',
      compressImage: async () => {
        throw new Error('이 사진은 너무 커서 안전하게 열 수 없어요.');
      },
    }),
    (error) => error instanceof Error && error.message === PDF_COMPRESSED_PAGE_TOO_LARGE,
  );
});

test('makePdf honors AbortSignal during compressed export and jpg/txt ignore pdfQuality', async () => {
  const controller = new AbortController();
  const imageOnlyDoc = {
    title: '중단',
    pages: [
      { id: 'p1', width: 1200, height: 1600, image: jpegBlob() },
      { id: 'p2', width: 1200, height: 1600, image: jpegBlob() },
    ],
  };

  let calls = 0;
  await assert.rejects(
    () => makePdf(imageOnlyDoc, true, undefined, [1, 2], {
      pdfQuality: 'small',
      signal: controller.signal,
      compressImage: async () => {
        calls += 1;
        if (calls === 2) controller.abort();
        return jpegBlob();
      },
    }),
    (error) => error?.name === 'AbortError',
  );
  assert.equal(calls, 2);

  const ocrDoc = {
    title: '텍스트',
    pages: [
      { id: 'p1', width: 1200, height: 1600, image: jpegBlob(), ocr: { text: '안녕하세요' } },
      { id: 'p2', width: 1200, height: 1600, image: jpegBlob(), ocr: { text: '두번째' } },
    ],
  };

  const singleJpgDoc = { title: '한장', pages: [ocrDoc.pages[0]] };
  const jpgExport = await exportDocument(singleJpgDoc, 'jpg', undefined, { pdfQuality: 'small' });
  assert.equal(jpgExport.blob, ocrDoc.pages[0].image);

  const txtExport = await exportDocument(ocrDoc, 'txt', undefined, { pdfQuality: 'small' });
  assert.match(await txtExport.blob.text(), /안녕하세요/);
});
