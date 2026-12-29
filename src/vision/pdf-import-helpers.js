import { fit, MAX_PAGE_SIDE, MAX_PIXELS } from './decode.js';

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
  const [width, height] = fit(baseWidth * safeTarget, baseHeight * safeTarget, maxSide, maxPixels);
  return { scale: Math.min(width / baseWidth, height / baseHeight), width, height };
}

export function loadPdfImporter() {
  return import('./pdf-import.js');
}

export async function importPdfPages(blob, {
  mode,
  pageOrder,
  fileKey,
  signal,
  onProgress,
  onPageSaved,
  decodeImage,
  renderPages,
  canvasBlob,
  fullCorners,
  createId,
  getReceiving,
  persistPages,
  settleAll,
  thumbnailOrNull,
}) {
  let pdfImport;
  try {
    pdfImport = await loadPdfImporter();
  } catch (error) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new Error(PDF_IMPORT_OFFLINE_MESSAGE, { cause: error });
    }
    throw error;
  }
  let savedPageCount = 0;
  await pdfImport.rasterizePdf(blob, {
    signal,
    onProgress,
    async onPage({ blob: pageBlob, thumbnail, width, height }) {
      if (signal?.aborted) throw new DOMException('PDF 가져오기를 중단했어요.', 'AbortError');
      const source = {
        id: createId(),
        blob: pageBlob,
        settings: {
          mode,
          ...(mode === 'book' ? { pageOrder } : {}),
          corners: fullCorners(),
          split: null,
          straighten: false,
          filter: 'color',
          brightness: 0,
          contrast: 0,
          turns: 0,
          erasures: [],
        },
      };
      let pages;
      if (mode === 'book') {
        const raw = await decodeImage(pageBlob);
        try {
          const rendered = renderPages(raw, source.settings).map((canvas, side) => ({ canvas, side }));
          const ordered = pageOrder === 'rtl' && rendered.length === 2
            ? [rendered[1], rendered[0]]
            : rendered;
          pages = await settleAll(ordered.map(async ({ canvas, side }) => {
            try {
              const sideThumbnail = await thumbnailOrNull(canvas);
              return {
                id: createId(),
                sourceId: source.id,
                side,
                width: canvas.width,
                height: canvas.height,
                image: await canvasBlob(canvas),
                ocr: null,
                ...(sideThumbnail ? { thumbnail: sideThumbnail } : {}),
                ...(fileKey ? { importedFileKey: fileKey } : {}),
              };
            } finally {
              if (canvas) {
                canvas.width = 0;
                canvas.height = 0;
              }
            }
          }));
        } finally {
          raw.close?.();
        }
      } else {
        pages = [{
          id: createId(),
          sourceId: source.id,
          side: 0,
          width,
          height,
          image: pageBlob,
          ocr: null,
          ...(thumbnail ? { thumbnail } : {}),
          ...(fileKey ? { importedFileKey: fileKey } : {}),
        }];
      }
      await persistPages(getReceiving(), pages, source);
      savedPageCount += pages.length;
      onPageSaved?.({
        count: pages.length,
        sourceId: source.id,
        pageIds: pages.map((page) => page.id),
        thumbnail: pages[0]?.thumbnail ?? pages[0]?.image ?? null,
        filter: source.settings.filter,
        turns: source.settings.turns,
      });
    },
  });
  return savedPageCount;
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
  if (error instanceof Error) return error;
  return new Error('PDF 파일을 열지 못했어요. 다른 PDF로 다시 시도해 주세요.', { cause: error });
}
