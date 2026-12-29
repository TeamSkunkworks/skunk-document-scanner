import { formatStorageBytes } from '../storage.js';

export const PDF_EXPORT_BYTE_LIMIT = 64 * 1024 * 1024;
export const PDF_PAGE_BYTE_LIMIT = 40 * 1024 * 1024;
export const PDF_PAGE_TOO_LARGE = '한 번에 PDF로 내보내기에는 문서가 너무 커요. JPG로 저장해 주세요.';
export const PDF_TOTAL_TOO_LARGE = '한 번에 PDF로 내보내기에는 문서가 너무 커요. 페이지를 나누어 내보내거나 JPG로 저장해 주세요.';

const PDF_QUALITY_PRESETS = Object.freeze({
  original: Object.freeze({
    id: 'original',
    label: '원본',
    maxSide: null,
    quality: null,
    qualityFactor: 1,
    recommended: false,
  }),
  standard: Object.freeze({
    id: 'standard',
    label: '표준',
    maxSide: 1600,
    quality: 0.78,
    qualityFactor: 0.62,
    recommended: true,
  }),
  small: Object.freeze({
    id: 'small',
    label: '작은 용량',
    maxSide: 1200,
    quality: 0.62,
    qualityFactor: 0.45,
    recommended: false,
  }),
});

const PDF_QUALITY_ORDER = Object.freeze(['original', 'standard', 'small']);

export function listPdfQualityPresets() {
  return PDF_QUALITY_ORDER.map((id) => PDF_QUALITY_PRESETS[id]);
}

export function resolvePdfQualityPreset(presetId) {
  if (typeof presetId === 'string' && Object.prototype.hasOwnProperty.call(PDF_QUALITY_PRESETS, presetId)) {
    return PDF_QUALITY_PRESETS[presetId];
  }
  return PDF_QUALITY_PRESETS.original;
}

function estimatePageBytesWithLongSide(rawBytes, longSide, preset) {
  if (!rawBytes || preset.id === 'original') return rawBytes;
  const scale = longSide > 0 && preset.maxSide > 0 ? Math.min(1, preset.maxSide / longSide) : 1;
  return Math.max(1, Math.round(rawBytes * scale * preset.qualityFactor));
}

export function estimatePdfPageBytes(page, presetId = 'original') {
  const preset = resolvePdfQualityPreset(presetId);
  const rawBytes = Number.isFinite(page?.image?.size) && page.image.size > 0 ? page.image.size : 0;
  if (!rawBytes || preset.id === 'original') return rawBytes;
  const width = Number(page?.width);
  const height = Number(page?.height);
  const longSide = Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
    ? Math.max(width, height)
    : 0;
  return estimatePageBytesWithLongSide(rawBytes, longSide, preset);
}

function buildPdfExportEstimate(byPreset, exceedsPageLimitByPreset, presetId) {
  const preset = resolvePdfQualityPreset(presetId);
  const originalBytes = byPreset.original;
  const estimatedBytes = byPreset[preset.id];
  const rawExceedsPageLimit = Boolean(exceedsPageLimitByPreset.original);
  const rawExceedsTotalLimit = originalBytes > PDF_EXPORT_BYTE_LIMIT;
  const rawExceedsLimit = rawExceedsPageLimit || rawExceedsTotalLimit;
  const exceedsPageLimit = Boolean(exceedsPageLimitByPreset[preset.id]);
  const exceedsTotalLimit = estimatedBytes > PDF_EXPORT_BYTE_LIMIT;
  const exceedsLimit = exceedsPageLimit || exceedsTotalLimit;
  const savedPercent = preset.id !== 'original' && originalBytes > 0 && estimatedBytes < originalBytes
    ? Math.max(1, Math.min(99, Math.round((1 - estimatedBytes / originalBytes) * 100)))
    : 0;
  return {
    preset,
    originalBytes,
    estimatedBytes,
    savedPercent,
    exceedsPageLimit,
    exceedsTotalLimit,
    exceedsLimit,
    rawExceedsPageLimit,
    rawExceedsTotalLimit,
    rawExceedsLimit,
    byPreset,
    exceedsPageLimitByPreset,
  };
}

export function estimatePdfExportSize(pages, presetId = 'original') {
  const list = Array.isArray(pages) ? pages : [];
  const byPreset = { original: 0, standard: 0, small: 0 };
  const exceedsPageLimitByPreset = { original: false, standard: false, small: false };
  const standardPreset = PDF_QUALITY_PRESETS.standard;
  const smallPreset = PDF_QUALITY_PRESETS.small;
  for (const page of list) {
    const rawBytes = Number.isFinite(page?.image?.size) && page.image.size > 0 ? page.image.size : 0;
    const width = Number(page?.width);
    const height = Number(page?.height);
    const longSide = Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
      ? Math.max(width, height)
      : 0;
    const standardBytes = estimatePageBytesWithLongSide(rawBytes, longSide, standardPreset);
    const smallBytes = estimatePageBytesWithLongSide(rawBytes, longSide, smallPreset);
    byPreset.original += rawBytes;
    byPreset.standard += standardBytes;
    byPreset.small += smallBytes;
    if (rawBytes > PDF_PAGE_BYTE_LIMIT) exceedsPageLimitByPreset.original = true;
    if (standardBytes > PDF_PAGE_BYTE_LIMIT) exceedsPageLimitByPreset.standard = true;
    if (smallBytes > PDF_PAGE_BYTE_LIMIT) exceedsPageLimitByPreset.small = true;
  }
  return buildPdfExportEstimate(byPreset, exceedsPageLimitByPreset, presetId);
}

export function selectPdfEstimatePreset(estimate, presetId = 'original') {
  return buildPdfExportEstimate(estimate.byPreset, estimate.exceedsPageLimitByPreset, presetId);
}

export function formatPdfSizeEstimate(estimate, pageCount) {
  if (!pageCount) return '선택한 페이지 없음';
  const sizeLabel = `약 ${formatStorageBytes(estimate.estimatedBytes)}`;
  if (estimate.preset.id === 'original') {
    if (estimate.exceedsTotalLimit) {
      return `${sizeLabel} (64MB 한도 초과 · 표준 또는 작은 용량 권장)`;
    }
    if (estimate.exceedsPageLimit) {
      return `${sizeLabel} (페이지당 40MB 한도 초과 · 표준 또는 작은 용량 권장)`;
    }
    return `${sizeLabel} (원본 화질 유지)`;
  }
  if (estimate.exceedsLimit) {
    return `${sizeLabel} (예상 크기가 한도를 넘을 수 있어요)`;
  }
  if (estimate.savedPercent > 0) {
    return `${sizeLabel} (원본 ${formatStorageBytes(estimate.originalBytes)} 대비 약 ${estimate.savedPercent}% 절감 예상)`;
  }
  return sizeLabel;
}

export function formatPdfPresetMeta(preset, bytes, pageCount) {
  if (!pageCount) return preset.recommended ? '권장' : '페이지 없음';
  const sizeLabel = `약 ${formatStorageBytes(bytes)}`;
  return preset.recommended ? `${sizeLabel} · 권장` : sizeLabel;
}
