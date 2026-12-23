import { resolveExportBasename, safeName } from './filename.js';
import { makePdf, throwIfAborted, yieldToPaint } from './output/pdf-export.js';
import { normalizeOcrText } from './output/search-lines.js';
import { prepareJpgZip } from './output/zip-limits.js';

export { releaseOcrWorker, recognizePages } from './output/ocr-engine.js';
export { alignEditedLines, pdfSearchLinePlacement } from './output/search-lines.js';

const JPG_ENTRY_CHUNK_BYTES = 1024 * 1024;

function txtPageText(page) {
  return normalizeOcrText(page.ocr?.text);
}

export function formatTxtExport(pages, pageNumbers) {
  if (!pages.length) return '';
  if (pages.length === 1) return txtPageText(pages[0]);
  const sections = [];
  for (let i = 0; i < pages.length; i++) {
    const text = txtPageText(pages[i]);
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
  const signal = options.signal;
  throwIfAborted(signal);
  const { pages, pageNumbers } = selectExportPages(doc, options);
  const targetDoc = pages === doc.pages ? doc : { ...doc, pages };
  const extension = format === 'txt' ? '.txt' : format === 'pdf' || format === 'pdf-original' ? '.pdf' : format === 'jpg' ? (targetDoc.pages.length === 1 ? '.jpg' : '.zip') : '';
  const basename = resolveExportBasename(options.customFilename, extension) || safeName(targetDoc.title);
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
    const { blob, textReport } = await makePdf(targetDoc, format === 'pdf', onProgress, pageNumbers, { signal, imageOnly: options.imageOnly === true });
    throwIfAborted(signal);
    return { blob, filename: `${basename}.pdf`, textReport };
  }
  if (format === 'jpg') {
    if (targetDoc.pages.length === 1) {
      throwIfAborted(signal);
      onProgress?.({ completed: 1, total: 1 });
      throwIfAborted(signal);
      return { blob: targetDoc.pages[0].image, filename: `${basename}.jpg` };
    }
    const entryName = prepareJpgZip(targetDoc.pages, basename);
    throwIfAborted(signal);
    const { Zip, ZipPassThrough } = await import('fflate');
    throwIfAborted(signal);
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
      throwIfAborted(signal);
      const entry = new ZipPassThrough(entryName(index));
      archive.add(entry);
      if (page.image.size === 0) {
        entry.push(new Uint8Array(0), true);
      } else {
        for (let offset = 0; offset < page.image.size; offset += JPG_ENTRY_CHUNK_BYTES) {
          const end = Math.min(page.image.size, offset + JPG_ENTRY_CHUNK_BYTES);
          const chunk = new Uint8Array(await page.image.slice(offset, end).arrayBuffer());
          throwIfAborted(signal);
          entry.push(chunk, end >= page.image.size);
          if (zipError) throw zipError;
        }
      }
      if (zipError) throw zipError;
      throwIfAborted(signal);
      onProgress?.({ completed: index + 1, total: targetDoc.pages.length });
      throwIfAborted(signal);
      if (index + 1 < targetDoc.pages.length) await yieldToPaint();
    }
    throwIfAborted(signal);
    archive.end();
    if (zipError) throw zipError;
    throwIfAborted(signal);
    return { blob: new Blob(chunks, { type: 'application/zip' }), filename: `${basename}.zip` };
  }
  throw new Error('지원하지 않는 내보내기 형식입니다.');
}
