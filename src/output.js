import { safeName } from './filename.js';
import { ocrText } from './output/search-lines.js';
import { makePdf, yieldToPaint } from './output/pdf-export.js';

export { releaseOcrWorker, recognizePages } from './output/ocr-engine.js';
export { alignEditedLines, pdfSearchLinePlacement } from './output/search-lines.js';

const JPG_ENTRY_CHUNK_BYTES = 1024 * 1024;

export function formatTxtExport(pages) {
  if (!pages.length) return '';
  if (pages.length === 1) return ocrText(pages[0]);
  const sections = [];
  for (let i = 0; i < pages.length; i++) {
    const text = ocrText(pages[i]);
    if (!text) continue;
    sections.push(`[${i + 1}페이지]\n${text}`);
  }
  return sections.join('\n\n');
}

export async function exportDocument(doc, format, onProgress) {
  const basename = safeName(doc.title);
  if (format === 'txt') {
    const text = formatTxtExport(doc.pages);
    if (!text) throw new Error('내보낼 텍스트가 없습니다. 먼저 문자 인식을 실행하거나 텍스트를 입력해 주세요.');
    return {
      blob: new Blob([text], { type: 'text/plain;charset=utf-8' }),
      filename: `${basename}.txt`,
    };
  }
  if (!doc.pages.length) throw new Error('내보낼 페이지가 없습니다. 먼저 사진을 추가해 주세요.');
  if (format === 'pdf' || format === 'pdf-original') {
    const { blob, textReport } = await makePdf(doc, format === 'pdf', onProgress);
    return { blob, filename: `${basename}.pdf`, textReport };
  }
  if (format === 'jpg') {
    if (doc.pages.length === 1) {
      onProgress?.({ completed: 1, total: 1 });
      return { blob: doc.pages[0].image, filename: `${basename}.jpg` };
    }
    const { Zip, ZipPassThrough } = await import('fflate');
    const digits = Math.max(3, String(doc.pages.length).length);
    const chunks = [];
    let zipError;
    const archive = new Zip((error, data) => {
      if (error) {
        zipError = error;
        return;
      }
      if (data) chunks.push(new Blob([data]));
    });
    for (const [index, page] of doc.pages.entries()) {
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
      onProgress?.({ completed: index + 1, total: doc.pages.length });
      if (index + 1 < doc.pages.length) await yieldToPaint();
    }
    archive.end();
    if (zipError) throw zipError;
    return { blob: new Blob(chunks, { type: 'application/zip' }), filename: `${basename}.zip` };
  }
  throw new Error('지원하지 않는 내보내기 형식입니다.');
}
