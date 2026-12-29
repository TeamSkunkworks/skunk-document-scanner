import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/build/pdf.mjs';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { canvasBlob, makeCanvas, MAX_PAGE_SIDE, MAX_PIXELS, thumbnailBlob, WHITE } from './decode.js';
import {
  classifyPdfError,
  DEFAULT_MAX_PDF_PAGES,
  DEFAULT_PDF_RENDER_SCALE,
  PDF_IMPORT_EMPTY_MESSAGE,
  pdfRenderScale,
  pdfTooManyPagesMessage,
} from './pdf-import-helpers.js';

export {
  classifyPdfError,
  DEFAULT_MAX_PDF_PAGES,
  DEFAULT_PDF_RENDER_SCALE,
  isPdfFile,
  PDF_IMPORT_EMPTY_MESSAGE,
  PDF_IMPORT_INVALID_MESSAGE,
  PDF_IMPORT_OFFLINE_MESSAGE,
  PDF_IMPORT_PASSWORD_MESSAGE,
  pdfRenderScale,
  pdfTooManyPagesMessage,
} from './pdf-import-helpers.js';

let workerConfigured = false;

function ensurePdfWorker() {
  if (workerConfigured) return;
  GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
  workerConfigured = true;
}

function pdfAbortError() {
  return new DOMException('PDF 가져오기를 중단했어요.', 'AbortError');
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw pdfAbortError();
}

async function thumbnailOrNull(canvas) {
  try {
    return await thumbnailBlob(canvas);
  } catch {
    return null;
  }
}

export async function rasterizePdf(file, {
  maxPages = DEFAULT_MAX_PDF_PAGES,
  targetScale = DEFAULT_PDF_RENDER_SCALE,
  signal,
  onProgress,
  onPage,
} = {}) {
  throwIfAborted(signal);
  ensurePdfWorker();
  const buffer = await file.arrayBuffer();
  throwIfAborted(signal);
  const loadingTask = getDocument({
    data: new Uint8Array(buffer),
    isEvalSupported: false,
    useSystemFonts: true,
  });
  const onAbortLoad = () => {
    try {
      void loadingTask.destroy();
    } catch {}
  };
  signal?.addEventListener('abort', onAbortLoad, { once: true });
  let pdfDoc;
  try {
    pdfDoc = await loadingTask.promise;
  } catch (error) {
    if (signal?.aborted) throw pdfAbortError();
    throw classifyPdfError(error);
  } finally {
    signal?.removeEventListener('abort', onAbortLoad);
  }

  let renderedPages = 0;
  try {
    throwIfAborted(signal);
    const totalPages = pdfDoc.numPages;
    if (!Number.isInteger(totalPages) || totalPages < 1) {
      throw new Error(PDF_IMPORT_EMPTY_MESSAGE);
    }
    if (totalPages > maxPages) {
      throw new Error(pdfTooManyPagesMessage(totalPages, maxPages));
    }

    for (let pageNumber = 1; pageNumber <= totalPages; pageNumber += 1) {
      throwIfAborted(signal);
      onProgress?.({ pageNumber, totalPages });
      let page;
      let canvas;
      let renderTask;
      const onAbortRender = () => {
        try {
          renderTask?.cancel();
        } catch {}
      };
      try {
        page = await pdfDoc.getPage(pageNumber);
        throwIfAborted(signal);
        const baseViewport = page.getViewport({ scale: 1 });
        const { scale, width, height } = pdfRenderScale(baseViewport.width, baseViewport.height, {
          targetScale,
          maxSide: MAX_PAGE_SIDE,
          maxPixels: MAX_PIXELS,
        });
        const viewport = page.getViewport({ scale });
        canvas = makeCanvas(width, height);
        const ctx = canvas.getContext('2d', { alpha: false });
        if (!ctx) throw new Error('캔버스를 초기화하지 못했어요.');
        ctx.fillStyle = WHITE;
        ctx.fillRect(0, 0, width, height);
        renderTask = page.render({ canvasContext: ctx, viewport });
        signal?.addEventListener('abort', onAbortRender, { once: true });
        await renderTask.promise;
        throwIfAborted(signal);
        const [blob, thumbnail] = await Promise.all([
          canvasBlob(canvas),
          thumbnailOrNull(canvas),
        ]);
        throwIfAborted(signal);
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
          canvas = null;
        }
        if (onPage) {
          await onPage({ blob, thumbnail, width, height, pageNumber, totalPages });
        }
        renderedPages += 1;
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError' || error?.name === 'RenderingCancelledException') {
          throw pdfAbortError();
        }
        throw error;
      } finally {
        signal?.removeEventListener('abort', onAbortRender);
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
        try {
          page?.cleanup();
        } catch {}
      }
    }
    return { totalPages, renderedPages };
  } finally {
    try {
      await pdfDoc.destroy();
    } catch {}
  }
}
