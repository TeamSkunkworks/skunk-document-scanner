import workerUrl from 'tesseract.js/dist/worker.min.js?url';
import coreUrl from 'tesseract.js-core/tesseract-core-lstm.wasm.js?url';
import koreanUrl from '@tesseract.js-data/kor/4.0.0_best_int/kor.traineddata.gz?url';
import englishUrl from '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz?url';
import fontUrl from '@expo-google-fonts/gowun-dodum/400Regular/GowunDodum_400Regular.ttf?url';

const modelUrls = { kor: koreanUrl, eng: englishUrl };
const startupProgress = {
  'loading tesseract core': [0, 0.04],
  'initializing tesseract': [0.04, 0.04],
  'loading language traineddata': [0.08, 0.08],
  'initializing api': [0.16, 0.04],
};

function ocrAbortError() {
  return new DOMException('문자 인식을 중단했어요.', 'AbortError');
}

function isAbortError(error) {
  return error?.name === 'AbortError';
}

async function readAsset(url, label, signal) {
  if (signal?.aborted) throw ocrAbortError();
  let response;
  try {
    response = await fetch(url, signal ? { signal } : undefined);
    if (signal?.aborted) throw ocrAbortError();
    if (response.ok) {
      const buffer = await response.arrayBuffer();
      if (signal?.aborted) throw ocrAbortError();
      return buffer;
    }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw ocrAbortError();
    throw new Error(`${label} 파일을 불러올 수 없습니다. 네트워크 연결을 확인한 뒤 다시 시도해 주세요. 미리 준비한 기능은 오프라인에서도 사용할 수 있어요.`, { cause: error });
  }
  throw new Error(`${label} 파일을 불러올 수 없습니다 (HTTP ${response.status}). 네트워크 연결을 확인한 뒤 다시 시도해 주세요. 미리 준비한 기능은 오프라인에서도 사용할 수 있어요.`);
}

// Tesseract.js 7.0.0's public wrapper passes the same argument to both model
// loading and initialization, but with local bytes those jobs need distinct
// payloads. Using the pinned browser worker directly also lets us terminate it
// when startup fails, before the public wrapper would return a handle.
function createOcrWorker() {
  const worker = new Worker(workerUrl);
  let jobId = 0;

  function run(action, payload, onProgress, transfers = [], timeout = 0, signal = undefined) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(ocrAbortError());
        return;
      }
      const id = ++jobId;
      let settled = false;
      const timer = timeout ? setTimeout(() => {
        const timeoutMessage = action === 'recognize'
          ? '문자 인식 시간이 초과되었습니다. 다시 시도해 주세요.'
          : '문자 인식 엔진 초기화 시간이 초과되었습니다. 다시 시도해 주세요.';
        finish(reject, new Error(timeoutMessage));
      }, timeout) : undefined;
      function onAbort() {
        finish(reject, ocrAbortError());
      }
      function finish(settle, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
        settle(value);
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.onerror = (event) => {
        event.preventDefault();
        finish(reject, new Error(event.message || '문자 인식 엔진이 중단되었습니다.'));
      };
      worker.onmessageerror = () => finish(reject, new Error('문자 인식 엔진의 응답을 읽을 수 없습니다.'));
      worker.onmessage = ({ data }) => {
        if (data.jobId !== id) return;
        if (data.status === 'resolve') finish(resolve, data.data);
        if (data.status === 'reject') finish(reject, new Error(data.data));
        if (data.status === 'progress') {
          try {
            onProgress(data.data);
          } catch (error) {
            finish(reject, error);
          }
        }
      };
      try {
        worker.postMessage({ workerId: 'scanner', jobId: id, action, payload }, transfers);
      } catch (error) {
        finish(reject, error);
      }
    });
  }
  return { run, terminate: () => worker.terminate() };
}

const OCR_IDLE_MS = 30_000;
const OCR_PAGE_TIMEOUT_MS = 60_000;
let cachedOcrEngine = null;

export function releaseOcrWorker() {
  if (!cachedOcrEngine) return;
  clearTimeout(cachedOcrEngine.timer);
  cachedOcrEngine.worker.terminate();
  cachedOcrEngine = null;
}

if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('pagehide', releaseOcrWorker);
}

export async function recognizePages(images, language, onProgress, onPageOrOptions, ...rest) {
  if (!['kor+eng', 'kor', 'eng'].includes(language)) throw new Error('지원하지 않는 인식 언어입니다.');
  const options = typeof onPageOrOptions === 'function' ? (rest[0] ?? {}) : (onPageOrOptions ?? {});
  const onPage = typeof onPageOrOptions === 'function' ? onPageOrOptions : options.onPage;
  const signal = options.signal;
  const pageTimeoutMs = options.pageTimeoutMs ?? OCR_PAGE_TIMEOUT_MS;
  const startupTimeoutMs = options.startupTimeoutMs ?? OCR_PAGE_TIMEOUT_MS;
  if (signal?.aborted) throw ocrAbortError();
  if (images.length === 0) {
    onProgress?.(1);
    return [];
  }
  let progress = 0;
  function report(value) {
    value = Math.min(1, value);
    if (value > progress) {
      progress = value;
      onProgress?.(value);
    }
  }
  onProgress?.(0);

  let worker;
  let reused = false;
  if (cachedOcrEngine && cachedOcrEngine.language === language) {
    clearTimeout(cachedOcrEngine.timer);
    worker = cachedOcrEngine.worker;
    cachedOcrEngine = null;
    reused = true;
  } else {
    releaseOcrWorker();
    const assetController = new AbortController();
    const onAbort = () => assetController.abort();
    if (signal) {
      if (signal.aborted) assetController.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    let langs;
    try {
      langs = await Promise.all(language.split('+').map(async (code) => ({
        code,
        data: new Uint8Array(await readAsset(modelUrls[code], code === 'kor' ? '한국어 인식 모델' : '영어 인식 모델', assetController.signal)),
      })));
    } catch (error) {
      assetController.abort();
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    if (signal?.aborted) throw ocrAbortError();
    worker = createOcrWorker();
    try {
      function reportStartup({ status, progress }) {
        const range = startupProgress[status];
        if (range) report(range[0] + range[1] * progress);
      }
      // The worker treats URLs not ending in "js" as directories.
      const corePath = coreUrl.endsWith('js') ? coreUrl : `${coreUrl}#core.js`;
      await worker.run('load', { options: { lstmOnly: true, corePath } }, reportStartup, [], startupTimeoutMs, signal);
      await worker.run('loadLanguage', { langs, options: { cacheMethod: 'none' } }, reportStartup,
        langs.map(({ data }) => data.buffer), startupTimeoutMs, signal);
      await worker.run('initialize', { langs: language, oem: 1 }, reportStartup, [], startupTimeoutMs, signal);
    } catch (error) {
      worker.terminate();
      throw error;
    }
  }

  let succeeded = false;
  const results = [];
  try {
    if (reused) report(0.2);
    for (let i = 0; i < images.length; i++) {
      if (signal?.aborted) throw ocrAbortError();
      const buffer = await images[i].arrayBuffer();
      if (signal?.aborted) throw ocrAbortError();
      const result = await worker.run('recognize', {
        image: new Uint8Array(buffer),
        options: { tessedit_pageseg_mode: '3' },
        output: { text: true, blocks: true },
      }, ({ status, progress }) => {
        if (status === 'recognizing text') report(0.2 + 0.8 * (i + 0.95 * progress) / images.length);
      }, [buffer], pageTimeoutMs, signal);
      const lines = [];
      for (const block of result.blocks ?? []) {
        for (const paragraph of block.paragraphs ?? []) {
          for (const { text, bbox } of paragraph.lines ?? []) {
            if (text.trim()) lines.push({ text: text.trim(), box: bbox });
          }
        }
      }
      const page = { text: result.text.trim(), lines };
      results.push(page);
      await onPage?.(i, page);
      report(0.2 + 0.8 * (i + 1) / images.length);
    }
    if (signal?.aborted) throw ocrAbortError();
    succeeded = true;
    const timer = setTimeout(releaseOcrWorker, OCR_IDLE_MS);
    timer.unref?.();
    cachedOcrEngine = { worker, language, timer };
    return results;
  } catch (error) {
    try {
      error.partialResults = results;
    } catch {}
    throw error;
  } finally {
    if (!succeeded) worker.terminate();
  }
}

import { safeName } from './filename.js';

function ocrText(page) {
  return page.ocr?.text?.trim() ?? '';
}

function editedLineKey(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function lineBox(line) {
  const box = line?.box;
  if (!box) return undefined;
  const { x0, y0, x1, y1 } = box;
  if (![x0, y0, x1, y1].every((value) => Number.isFinite(value))) return undefined;
  return box;
}

function splitEditedText(nextText) {
  const text = String(nextText ?? '').trim();
  if (!text) return [];
  return text.split(/\r\n?|\n/);
}

function matchEditedLines(previous, next) {
  const rows = previous.length;
  const cols = next.length;
  const previousKeys = previous.map((line) => editedLineKey(line.text));
  const nextKeys = next.map(editedLineKey);
  const scores = Array.from({ length: rows + 1 }, () => new Uint16Array(cols + 1));
  for (let i = rows - 1; i >= 0; i--) {
    const key = previousKeys[i];
    for (let j = cols - 1; j >= 0; j--) {
      if (key && key === nextKeys[j]) scores[i][j] = scores[i + 1][j + 1] + 1;
      else scores[i][j] = Math.max(scores[i + 1][j], scores[i][j + 1]);
    }
  }
  const maxMatches = scores[0][0];
  if (!maxMatches) return [];
  const candidates = Array.from({ length: maxMatches + 1 }, () => null);
  const candidateCounts = new Uint8Array(maxMatches + 1);
  let before = new Uint16Array(cols + 1);
  let after = new Uint16Array(cols + 1);
  for (let i = 0; i < rows; i++) {
    const key = previousKeys[i];
    for (let j = 0; j < cols; j++) {
      if (key && key === nextKeys[j]) {
        after[j + 1] = before[j] + 1;
        const rank = before[j] + 1;
        if (rank + scores[i + 1][j + 1] === maxMatches) {
          if (candidateCounts[rank] === 0) {
            candidates[rank] = [i, j];
            candidateCounts[rank] = 1;
          } else {
            candidateCounts[rank] = 2;
          }
        }
      } else {
        after[j + 1] = Math.max(before[j + 1], after[j]);
      }
    }
    [before, after] = [after, before];
  }
  const matches = [];
  for (let rank = 1; rank <= maxMatches; rank++) {
    if (candidateCounts[rank] === 1) matches.push(candidates[rank]);
  }
  return matches;
}


function searchableLineText(text) {
  return String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
}

function linePlacement(lines) {
  let searchable = 0;
  let placed = 0;
  for (const line of lines) {
    if (!searchableLineText(line.text)) continue;
    searchable += 1;
    if (line.box) placed += 1;
  }
  if (searchable === 0 || placed === 0) return 'none';
  if (placed === searchable) return 'full';
  return 'partial';
}

function alignmentResult(lines) {
  const placement = linePlacement(lines);
  return { lines, positioned: placement === 'full', placement };
}

export function alignEditedLines(previousLines, nextText) {
  const next = splitEditedText(nextText);
  if (!next.length) return { lines: [], positioned: false, placement: 'none' };
  const previous = (Array.isArray(previousLines) ? previousLines : []).map((line) => ({
    text: line?.text ?? '',
    box: lineBox(line),
  }));
  if (!previous.some((line) => line.box)) {
    return alignmentResult(next.map((text) => ({ text })));
  }
  const matches = matchEditedLines(previous, next);
  const lines = next.map((text) => ({ text }));
  const anchors = [[-1, -1], ...matches, [previous.length, next.length]];
  let unchanged = 0;
  let rewritten = 0;
  for (let anchor = 0; anchor < anchors.length - 1; anchor++) {
    const [startPrev, startNext] = anchors[anchor];
    const [endPrev, endNext] = anchors[anchor + 1];
    const prevGap = endPrev - startPrev - 1;
    const nextGap = endNext - startNext - 1;
    if (prevGap === 1 && nextGap === 1) {
      const previousIndex = startPrev + 1;
      const nextIndex = startNext + 1;
      if (editedLineKey(previous[previousIndex].text) !== editedLineKey(next[nextIndex])) {
        const box = previous[previousIndex].box;
        if (box) lines[nextIndex].box = box;
      }
    } else if (prevGap > 0 && nextGap > 0) {
      rewritten += nextGap;
    }
    if (endPrev < previous.length && endNext < next.length) {
      const box = previous[endPrev].box;
      if (box) lines[endNext].box = box;
      unchanged += 1;
    }
  }
  if (unchanged === 0 || rewritten > unchanged) {
    return alignmentResult(next.map((text) => ({ text })));
  }
  return alignmentResult(lines);
}

export function pdfSearchLinePlacement({
  imageX, imageY, width, height, sourceWidth, sourceHeight, index, lineCount, box,
}) {
  const xScale = width / sourceWidth;
  const yScale = height / sourceHeight;
  const spacing = Math.min(18, height / (lineCount + 1));
  const x = imageX + (box ? box.x0 * xScale : width * 0.05);
  const y = imageY + height - (box ? box.y1 * yScale : spacing * (index + 1));
  const boxWidth = box ? (box.x1 - box.x0) * xScale : width * 0.9;
  const boxHeight = box ? (box.y1 - box.y0) * yScale : spacing * 0.8;
  return { x, y, boxWidth, boxHeight, spacing };
}

function searchLines(page) {
  const text = ocrText(page);
  if (!text) return [];
  const lines = Array.isArray(page.ocr?.lines) ? page.ocr.lines : [];
  const normalize = (value) => value.replace(/\s+/g, ' ').trim();
  if (lines.length && normalize(lines.map((line) => line.text ?? '').join(' ')) === normalize(text)) {
    return lines.map((line) => {
      const box = lineBox(line);
      return box ? { text: line.text, box } : { text: line.text };
    });
  }
  return text.split(/\r\n?|\n/).map((line) => ({ text: line }));
}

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

const PDF_EXPORT_BYTE_LIMIT = 96 * 1024 * 1024;
const PDF_PAGE_BYTE_LIMIT = 40 * 1024 * 1024;
const JPG_ENTRY_CHUNK_BYTES = 1024 * 1024;
const PDF_TOO_LARGE = '한 번에 PDF로 내보내기에는 문서가 너무 커요. JPG로 저장해 주세요.';

function assertPdfExportSize(pages) {
  let total = 0;
  for (const page of pages) {
    const size = page.image.size;
    if (size > PDF_PAGE_BYTE_LIMIT || total + size > PDF_EXPORT_BYTE_LIMIT) {
      throw new Error(PDF_TOO_LARGE);
    }
    total += size;
  }
}

function yieldToPaint() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function makePdf(doc, fitA4, onProgress, pageNumbers) {
  assertPdfExportSize(doc.pages);
  const {
    PDFDocument, PageSizes, StandardFonts, TextRenderingMode, beginText, endText,
    popGraphicsState, pushGraphicsState, setTextRenderingMode,
  } = await import('pdf-lib');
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
  const total = doc.pages.length;

  for (const [pageIndex, source] of doc.pages.entries()) {
    const image = await pdf.embedJpg(await source.image.arrayBuffer());
    const { width, height } = fitA4
      ? image.scaleToFit(...PageSizes.A4)
      : image.scale(Math.min(1, 14400 / Math.max(image.width, image.height)));
    const page = pdf.addPage(fitA4 ? PageSizes.A4 : [width, height]);
    const imageX = (page.getWidth() - width) / 2;
    const imageY = (page.getHeight() - height) / 2;
    page.drawImage(image, { x: imageX, y: imageY, width, height });
    const lines = searchLines(source);
    if (lines.length) {
      if (!font) {
        const [{ default: fontkit }, fontBytes] = await Promise.all([
          import('@pdf-lib/fontkit'), readAsset(fontUrl, 'PDF 글꼴'),
        ]);
        pdf.registerFontkit(fontkit);
        font = await pdf.embedFont(fontBytes, { subset: true });
        supportsPrimary = createFontSupport(font);
      }
      const ensureSymbolSupport = async () => {
        if (!symbolFont) {
          symbolFont = await pdf.embedFont(StandardFonts.Symbol);
          supportsSymbol = createFontSupport(symbolFont);
        }
        return supportsSymbol;
      };
      const preparedLines = [];
      let pageHasSupportedRuns = false;
      for (const [index, { text, box }] of lines.entries()) {
        const line = text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
        if (!line) continue;
        let needsSymbol = false;
        for (const ch of line) {
          if (!supportsPrimary(ch.codePointAt(0))) {
            needsSymbol = true;
            break;
          }
        }
        const checkSymbol = needsSymbol ? await ensureSymbolSupport() : () => false;
        const runs = segmentLine(line, supportsPrimary, checkSymbol);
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
          for (const run of runs) {
            if (run.type === 'primary') lineWidth += font.widthOfTextAtSize(run.text, 1);
            else if (run.type === 'symbol') lineWidth += symbolFont.widthOfTextAtSize(run.text, 1);
            else lineWidth += [...run.text].length * 0.6;
          }
          const size = Math.max(0.1, Math.min(boxHeight, lineWidth > 0 ? boxWidth / lineWidth : boxHeight));
          let cursorX = x;
          for (const run of runs) {
            if (run.type === 'primary') {
              page.drawText(run.text, { x: cursorX, y, size, font });
              cursorX += font.widthOfTextAtSize(run.text, size);
            } else if (run.type === 'symbol') {
              page.drawText(run.text, { x: cursorX, y, size, font: symbolFont });
              cursorX += symbolFont.widthOfTextAtSize(run.text, size);
            } else {
              cursorX += [...run.text].length * size * 0.6;
            }
            if ((run.type === 'primary' || run.type === 'symbol') && hasNonSpaceCharacter(run.text)) {
              hasSearchableText = true;
            }
          }
        }
        page.pushOperators(popGraphicsState());
      }
    }
    onProgress?.({ completed: pageIndex + 1, total });
    if (pageIndex + 1 < total) await yieldToPaint();
  }
  return {
    blob: new Blob([await pdf.save()], { type: 'application/pdf' }),
    textReport: {
      unsupportedChars: [...unsupportedChars],
      unsupportedPages: [...unsupportedPages],
      fallbackChars: [...fallbackChars],
      hasSearchableText,
    },
  };
}

export function formatTxtExport(pages, pageNumbers) {
  if (!pages.length) return '';
  if (pages.length === 1) return ocrText(pages[0]);
  const sections = [];
  for (let i = 0; i < pages.length; i++) {
    const text = ocrText(pages[i]);
    if (!text) continue;
    sections.push(`[${pageNumbers?.[i] ?? (i + 1)}페이지]\n${text}`);
  }
  return sections.join('\n\n');
}

function selectExportPages(doc, options = {}) {
  if (Array.isArray(options.pageIndices)) {
    const pages = [];
    const pageNumbers = [];
    for (const index of options.pageIndices) {
      const page = doc.pages[index];
      if (!page) continue;
      pages.push(page);
      pageNumbers.push(index + 1);
    }
    return { pages, pageNumbers };
  }
  return {
    pages: doc.pages,
    pageNumbers: doc.pages.map((_, index) => index + 1),
  };
}

export async function exportDocument(doc, format, onProgress, options = {}) {
  const { pages, pageNumbers } = selectExportPages(doc, options);
  const targetDoc = pages === doc.pages ? doc : { ...doc, pages };
  const basename = safeName(targetDoc.title);
  if (format === 'txt') {
    const text = formatTxtExport(targetDoc.pages, pageNumbers);
    if (!text) throw new Error('내보낼 텍스트가 없습니다. 먼저 문자 인식을 실행하거나 텍스트를 입력해 주세요.');
    return {
      blob: new Blob([text], { type: 'text/plain;charset=utf-8' }),
      filename: `${basename}.txt`,
    };
  }
  if (!targetDoc.pages.length) throw new Error('내보낼 페이지가 없습니다. 먼저 사진을 추가해 주세요.');
  if (format === 'pdf' || format === 'pdf-original') {
    const { blob, textReport } = await makePdf(targetDoc, format === 'pdf', onProgress, pageNumbers);
    return { blob, filename: `${basename}.pdf`, textReport };
  }
  if (format === 'jpg') {
    if (targetDoc.pages.length === 1) {
      onProgress?.({ completed: 1, total: 1 });
      return { blob: targetDoc.pages[0].image, filename: `${basename}.jpg` };
    }
    const { Zip, ZipPassThrough } = await import('fflate');
    const digits = Math.max(3, String(targetDoc.pages.length).length);
    const chunks = [];
    let zipError;
    const archive = new Zip((error, data) => {
      if (error) {
        zipError = error;
        return;
      }
      if (data) chunks.push(new Blob([data]));
    });
    for (const [index, page] of targetDoc.pages.entries()) {
      const number = String(index + 1).padStart(digits, '0');
      const entry = new ZipPassThrough(`${basename}-${number}.jpg`);
      archive.add(entry);
      if (page.image.size === 0) {
        entry.push(new Uint8Array(0), true);
      } else {
        for (let offset = 0; offset < page.image.size; offset += JPG_ENTRY_CHUNK_BYTES) {
          const end = Math.min(page.image.size, offset + JPG_ENTRY_CHUNK_BYTES);
          entry.push(new Uint8Array(await page.image.slice(offset, end).arrayBuffer()), end >= page.image.size);
          if (zipError) throw zipError;
        }
      }
      if (zipError) throw zipError;
      onProgress?.({ completed: index + 1, total: targetDoc.pages.length });
      if (index + 1 < targetDoc.pages.length) await yieldToPaint();
    }
    archive.end();
    if (zipError) throw zipError;
    return { blob: new Blob(chunks, { type: 'application/zip' }), filename: `${basename}.zip` };
  }
  throw new Error('지원하지 않는 내보내기 형식입니다.');
}
