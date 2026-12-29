import { MAX_PAGE_SIDE, MAX_PIXELS } from './decode.js';

export const DEFAULT_MAX_PDF_PAGES = 50;
export const DEFAULT_PDF_RENDER_SCALE = 2.5;
export const PDF_IMPORT_PASSWORD_MESSAGE = '비밀번호로 보호된 PDF는 가져올 수 없어요. 비밀번호를 해제한 뒤 다시 시도해 주세요.';
export const PDF_IMPORT_INVALID_MESSAGE = '손상되었거나 지원하지 않는 PDF 파일이에요. 다른 PDF로 다시 시도해 주세요.';
export const PDF_IMPORT_EMPTY_MESSAGE = '가져올 페이지가 없는 PDF 파일이에요.';
export const PDF_IMPORT_OFFLINE_MESSAGE = '오프라인 상태에서는 PDF 가져오기 엔진을 불러올 수 없어요. 네트워크에 연결한 뒤 다시 시도해 주세요.';

export function pdfTooManyPagesMessage(pageCount, maxPages = DEFAULT_MAX_PDF_PAGES) {
  return `PDF는 한 파일당 최대 ${maxPages}페이지까지 가져올 수 있어요. (현재 ${pageCount}페이지)`;
}

export function isPdfFile(file) {
  if (!file) return false;
  const mime = typeof file.type === 'string' ? file.type.split(';')[0].trim().toLowerCase() : '';
  if (mime === 'application/pdf' || mime === 'application/x-pdf') return true;
  return /\.pdf$/i.test(file.name ?? '');
}

export function pdfRenderScale(baseWidth, baseHeight, {
  targetScale = DEFAULT_PDF_RENDER_SCALE,
  maxSide = MAX_PAGE_SIDE,
  maxPixels = MAX_PIXELS,
} = {}) {
  if (!(baseWidth > 0 && baseHeight > 0) || !Number.isFinite(baseWidth) || !Number.isFinite(baseHeight)) {
    throw new Error(PDF_IMPORT_INVALID_MESSAGE);
  }
  const safeTarget = Number.isFinite(targetScale) && targetScale > 0 ? targetScale : DEFAULT_PDF_RENDER_SCALE;
  const sideScale = maxSide / Math.max(baseWidth, baseHeight);
  const pixelScale = Math.sqrt(maxPixels / (baseWidth * baseHeight));
  const scale = Math.min(safeTarget, sideScale, pixelScale);
  let width = Math.max(1, Math.floor(baseWidth * scale));
  let height = Math.max(1, Math.floor(baseHeight * scale));
  if (width > maxSide) width = maxSide;
  if (height > maxSide) height = maxSide;
  while (width * height > maxPixels) {
    if (width === 1 && height === 1) break;
    if (width >= height && width > 1) width -= 1;
    else height -= 1;
  }
  return { scale: Math.min(width / baseWidth, height / baseHeight), width, height };
}

export function loadPdfImporter() {
  return import('./pdf-import.js');
}

export function classifyPdfError(error) {
  if (error?.name === 'AbortError') return error;
  const name = String(error?.name ?? '');
  const msg = String(error?.message ?? '');
  if (name === 'PasswordException' || /password/i.test(msg)) {
    return new Error(PDF_IMPORT_PASSWORD_MESSAGE, { cause: error });
  }
  if (
    name === 'InvalidPDFException'
    || name === 'FormatError'
    || name === 'MissingPDFException'
    || name === 'UnexpectedResponseException'
    || /invalid pdf|corrupt|stream must have data|no pdf header/i.test(msg)
  ) {
    return new Error(PDF_IMPORT_INVALID_MESSAGE, { cause: error });
  }
  if (
    msg === PDF_IMPORT_PASSWORD_MESSAGE
    || msg === PDF_IMPORT_INVALID_MESSAGE
    || msg === PDF_IMPORT_EMPTY_MESSAGE
    || msg.startsWith('PDF는 한 파일당 최대 ')
  ) {
    return error;
  }
  return new Error(PDF_IMPORT_INVALID_MESSAGE, { cause: error });
}
