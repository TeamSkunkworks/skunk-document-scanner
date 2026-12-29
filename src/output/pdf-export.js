import fontUrl from '@expo-google-fonts/gowun-dodum/400Regular/GowunDodum_400Regular.ttf?url';
import { canvasBlob, decodeImage, imageCanvas } from '../vision/decode.js';
import { readAsset } from './ocr-engine.js';
import {
  PDF_COMPRESSED_PAGE_TOO_LARGE,
  PDF_COMPRESSED_TOTAL_TOO_LARGE,
  PDF_EXPORT_BYTE_LIMIT,
  PDF_PAGE_BYTE_LIMIT,
  PDF_PAGE_TOO_LARGE,
  PDF_TOTAL_TOO_LARGE,
  resolvePdfQualityPreset,
} from './pdf-presets.js';
import { savePdfToBlob } from './pdf-stream-writer.js';
import { pdfSearchLinePlacement, searchLines } from './search-lines.js';

function createFontSupport(font) {
  const fkFont = font.embedder?.font;
  if (typeof fkFont?.hasGlyphForCodePoint === 'function') {
    return (codePoint) => fkFont.hasGlyphForCodePoint(codePoint);
  }
  const set = new Set(font.getCharacterSet());
  return (codePoint) => set.has(codePoint);
}

function segmentLine(line, supportsPrimary, supportsSymbol) {
  const runs = [];
  for (const ch of line) {
    const codePoint = ch.codePointAt(0);
    const type = supportsPrimary(codePoint)
      ? 'primary'
      : supportsSymbol(codePoint)
        ? 'symbol'
        : 'unsupported';
    const last = runs[runs.length - 1];
    if (last && last.type === type) {
      last.text += ch;
    } else {
      runs.push({ type, text: ch });
    }
  }
  return runs;
}

function isLayoutSpace(ch) {
  return /^\s$/u.test(ch);
}

function hasNonSpaceCharacter(text) {
  for (const ch of text) {
    if (!isLayoutSpace(ch)) return true;
  }
  return false;
}

function assertPdfExportSize(pages) {
  let total = 0;
  let totalExceeded = false;
  for (const page of pages) {
    const size = page.image.size;
    if (size > PDF_PAGE_BYTE_LIMIT) {
      throw new Error(PDF_PAGE_TOO_LARGE);
    }
    total += size;
    if (total > PDF_EXPORT_BYTE_LIMIT) {
      totalExceeded = true;
    }
  }
  if (totalExceeded) {
    throw new Error(PDF_TOTAL_TOO_LARGE);
  }
}

async function compressPageImage(imageBlob, preset, signal) {
  throwIfAborted(signal);
  let decoded = null;
  let canvas = null;
  try {
    decoded = await decodeImage(imageBlob, { allowOversizedResize: true });
    throwIfAborted(signal);
    canvas = imageCanvas(decoded, preset.maxSide);
    throwIfAborted(signal);
    const compressed = await canvasBlob(canvas, preset.quality);
    throwIfAborted(signal);
    return compressed;
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    decoded?.close?.();
  }
}

export function yieldToPaint() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw new DOMException('파일 만들기를 중단했어요.', 'AbortError');
}

function isPngBytes(bytes) {
  return bytes.length >= 8
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a;
}

function isJpegBytes(bytes) {
  return bytes.length >= 3
    && bytes[0] === 0xff
    && bytes[1] === 0xd8
    && bytes[2] === 0xff;
}

async function embedPageImage(pdf, imageBlob) {
  const buffer = await imageBlob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const mime = typeof imageBlob?.type === 'string' ? imageBlob.type.split(';')[0].trim().toLowerCase() : '';
  if (isJpegBytes(bytes)) {
    return pdf.embedJpg(buffer);
  }
  if (isPngBytes(bytes)) {
    return pdf.embedPng(buffer);
  }
  if (mime === 'image/jpeg') {
    return pdf.embedJpg(buffer);
  }
  if (mime === 'image/png') {
    return pdf.embedPng(buffer);
  }
  throw new Error('지원하지 않는 페이지 이미지 형식이에요. JPG 또는 PNG 형식만 PDF로 내보낼 수 있어요.');
}

export async function makePdf(doc, fitA4, onProgress, pageNumbers, options = {}) {
  const signal = options?.signal;
  throwIfAborted(signal);
  const preset = resolvePdfQualityPreset(options?.pdfQuality);
  const shouldCompress = preset.id !== 'original';
  const compressImage = typeof options?.compressImage === 'function' ? options.compressImage : compressPageImage;
  if (!shouldCompress) {
    assertPdfExportSize(doc.pages);
  }
  const imageOnly = options?.imageOnly === true;
  let pdfLib;
  try {
    pdfLib = await import('pdf-lib');
  } catch (error) {
    const engineError = new Error('PDF 엔진을 불러오지 못했어요. 네트워크에 연결하거나 이미지 PDF 엔진을 오프라인으로 준비한 뒤 다시 시도해 주세요.', { cause: error });
    engineError.code = 'pdf-engine-unavailable';
    throw engineError;
  }
  const {
    PDFDocument, PageSizes, StandardFonts, TextRenderingMode, beginText, endText,
    popGraphicsState, pushGraphicsState, setTextRenderingMode,
  } = pdfLib;
  throwIfAborted(signal);
  const pdf = await PDFDocument.create();
  pdf.setTitle(doc.title);
  let font;
  let supportsPrimary;
  let symbolFont;
  let supportsSymbol;
  const unsupportedChars = new Set();
  const unsupportedPages = new Set();
  const fallbackChars = new Set();
  let hasSearchableText = false;
  let omittedSearchText = false;
  let totalEmbeddedBytes = 0;
  const total = doc.pages.length;

  for (const [pageIndex, source] of doc.pages.entries()) {
    throwIfAborted(signal);
    let pageBlob = source.image;
    if (shouldCompress) {
      try {
        pageBlob = await compressImage(source.image, preset, signal);
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') {
          throwIfAborted(signal);
          throw error;
        }
        pageBlob = source.image;
      }
    }
    throwIfAborted(signal);
    if (shouldCompress) {
      const embeddedSize = Number(pageBlob?.size) || 0;
      if (embeddedSize > PDF_PAGE_BYTE_LIMIT) {
        throw new Error(PDF_COMPRESSED_PAGE_TOO_LARGE);
      }
      totalEmbeddedBytes += embeddedSize;
      if (totalEmbeddedBytes > PDF_EXPORT_BYTE_LIMIT) {
        throw new Error(PDF_COMPRESSED_TOTAL_TOO_LARGE);
      }
    }
    const image = await embedPageImage(pdf, pageBlob);
    throwIfAborted(signal);
    const { width, height } = fitA4
      ? image.scaleToFit(...PageSizes.A4)
      : image.scale(Math.min(1, 14400 / Math.max(image.width, image.height)));
    const page = pdf.addPage(fitA4 ? PageSizes.A4 : [width, height]);
    const imageX = (page.getWidth() - width) / 2;
    const imageY = (page.getHeight() - height) / 2;
    page.drawImage(image, { x: imageX, y: imageY, width, height });
    const sourceLines = searchLines(source);
    if (imageOnly && sourceLines.length) omittedSearchText = true;
    const lines = imageOnly ? [] : sourceLines;
    if (lines.length) {
      if (!font) {
        throwIfAborted(signal);
        try {
          const [{ default: fontkit }, fontBytes] = await Promise.all([
            import('@pdf-lib/fontkit'), readAsset(fontUrl, 'PDF 글꼴', signal),
          ]);
          throwIfAborted(signal);
          pdf.registerFontkit(fontkit);
          font = await pdf.embedFont(fontBytes, { subset: true });
          throwIfAborted(signal);
          supportsPrimary = createFontSupport(font);
        } catch (error) {
          if (signal?.aborted || error?.name === 'AbortError') {
            throwIfAborted(signal);
            throw error;
          }
          const fontError = new Error('검색 가능한 PDF 글꼴을 불러오지 못했어요. 네트워크에 연결하거나 검색 가능한 PDF를 오프라인으로 준비한 뒤 다시 시도해 주세요. 글꼴 없이 만들려면 이미지 전용 PDF로 만들기를 선택해 주세요.', { cause: error });
          fontError.code = 'pdf-font-unavailable';
          throw fontError;
        }
      }
      const ensureSymbolSupport = async () => {
        if (!symbolFont) {
          throwIfAborted(signal);
          symbolFont = await pdf.embedFont(StandardFonts.Symbol);
          throwIfAborted(signal);
          supportsSymbol = createFontSupport(symbolFont);
        }
        return supportsSymbol;
      };
      const preparedLines = [];
      let pageHasSupportedRuns = false;
      for (const [index, { text, box }] of lines.entries()) {
        throwIfAborted(signal);
        const line = text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
        if (!line) continue;
        let needsSymbol = false;
        for (const ch of line) {
          if (!supportsPrimary(ch.codePointAt(0))) {
            needsSymbol = true;
            break;
          }
        }
        const runs = needsSymbol
          ? segmentLine(line, supportsPrimary, await ensureSymbolSupport())
          : [{ type: 'primary', text: line }];
        let lineHasSupported = false;
        for (const run of runs) {
          if (run.type === 'primary' || run.type === 'symbol') {
            if (hasNonSpaceCharacter(run.text)) lineHasSupported = true;
            if (run.type === 'symbol') {
              for (const ch of run.text) {
                if (!isLayoutSpace(ch)) fallbackChars.add(ch);
              }
            }
          } else {
            let recordedUnsupported = false;
            for (const ch of run.text) {
              if (isLayoutSpace(ch)) continue;
              unsupportedChars.add(ch);
              recordedUnsupported = true;
            }
            if (recordedUnsupported) unsupportedPages.add(pageNumbers?.[pageIndex] ?? (pageIndex + 1));
          }
        }
        if (!lineHasSupported) continue;
        pageHasSupportedRuns = true;
        preparedLines.push({ index, box, runs });
      }
      if (pageHasSupportedRuns) {
        page.pushOperators(pushGraphicsState(), beginText(), setTextRenderingMode(TextRenderingMode.Invisible), endText());
        for (const { index, box, runs } of preparedLines) {
          const { x, y, boxWidth, boxHeight } = pdfSearchLinePlacement({
            imageX, imageY, width, height,
            sourceWidth: source.width,
            sourceHeight: source.height,
            index,
            lineCount: lines.length,
            box,
          });
          let lineWidth = 0;
          const runWidths = new Array(runs.length);
          for (let runIndex = 0; runIndex < runs.length; runIndex++) {
            const run = runs[runIndex];
            const unitWidth = run.type === 'primary'
              ? font.widthOfTextAtSize(run.text, 1)
              : run.type === 'symbol'
                ? symbolFont.widthOfTextAtSize(run.text, 1)
                : [...run.text].length * 0.6;
            runWidths[runIndex] = unitWidth;
            lineWidth += unitWidth;
          }
          const size = Math.max(0.1, Math.min(boxHeight, lineWidth > 0 ? boxWidth / lineWidth : boxHeight));
          let cursorX = x;
          for (let runIndex = 0; runIndex < runs.length; runIndex++) {
            const run = runs[runIndex];
            if (run.type === 'primary') {
              page.drawText(run.text, { x: cursorX, y, size, font });
            } else if (run.type === 'symbol') {
              page.drawText(run.text, { x: cursorX, y, size, font: symbolFont });
            }
            cursorX += runWidths[runIndex] * size;
            if ((run.type === 'primary' || run.type === 'symbol') && hasNonSpaceCharacter(run.text)) {
              hasSearchableText = true;
            }
          }
        }
        page.pushOperators(popGraphicsState());
      }
    }
    throwIfAborted(signal);
    onProgress?.({ completed: pageIndex + 1, total });
    throwIfAborted(signal);
    if (pageIndex + 1 < total) await yieldToPaint();
  }
  throwIfAborted(signal);
  const blob = await savePdfToBlob(pdf, pdfLib, {
    signal,
    onAbortCheck: () => throwIfAborted(signal),
    yieldStep: yieldToPaint,
  });
  throwIfAborted(signal);
  return {
    blob,
    textReport: {
      unsupportedChars: [...unsupportedChars],
      unsupportedPages: [...unsupportedPages],
      fallbackChars: [...fallbackChars],
      hasSearchableText,
      imageOnly,
      omittedSearchText,
    },
  };
}
