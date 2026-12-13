import { dialogHeader, handoffDialogFocus, icon, message, openDialog, setBusy } from '../ui.js';
import {
  describePdfResourceStatus,
  focusOptionalResourceStatus,
  prepareOptionalResources,
  queryOptionalResources,
  restoreOptionalResourceFocus,
} from './optional-resources.js';
import { prepareShareFile } from './dialogs.js';

export function summarizeExportOcr(pages) {
  const total = pages.length;
  const pageNumbers = [];
  for (let i = 0; i < total; i++) {
    if (pages[i]?.ocr?.text?.trim()) pageNumbers.push(i + 1);
  }
  return { total, recognized: pageNumbers.length, pageNumbers };
}

export function formatPageRanges(pageNumbers) {
  if (!pageNumbers.length) return '';
  const ranges = [];
  let start = pageNumbers[0];
  let end = pageNumbers[0];
  for (let i = 1; i < pageNumbers.length; i++) {
    const current = pageNumbers[i];
    if (current === end + 1) {
      end = current;
    } else {
      ranges.push(start === end ? `${start}` : `${start}~${end}`);
      start = current;
      end = current;
    }
  }
  ranges.push(start === end ? `${start}` : `${start}~${end}`);
  if (ranges.length > 6) {
    return `${ranges.slice(0, 5).join(', ')} 등 ${pageNumbers.length}페이지`;
  }
  return `${ranges.join(', ')}페이지`;
}

export function describeExportFormats(doc) {
  const { total, recognized, pageNumbers } = summarizeExportOcr(doc.pages);
  const partial = recognized > 0 && recognized < total;
  const rangeText = partial ? formatPageRanges(pageNumbers) : '';
  const pdfSuffix = !recognized
    ? ''
    : partial
      ? ` · ${total}장 중 ${recognized}장 텍스트 검색 가능 (${rangeText})`
      : total === 1
        ? ' · 텍스트 검색 가능'
        : ` · 전체 ${total}장 텍스트 검색 가능`;
  const txtDescription = !recognized
    ? '먼저 문자 인식을 실행해 주세요'
    : total === 1
      ? '문자 인식 결과 1장'
      : partial
        ? `${total}장 중 ${recognized}장 (${rangeText})`
        : `전체 ${total}장 (페이지 번호 포함)`;
  return {
    total,
    recognized,
    pageNumbers,
    pdfA4: `모든 페이지를 A4 세로 크기로${pdfSuffix}`,
    pdfOriginal: `페이지마다 이미지 크기 사용${pdfSuffix}`,
    jpg: total === 1 ? '한 장의 이미지' : '페이지 순서대로 담은 ZIP',
    txt: txtDescription,
  };
}

export function formatPdfFontWarning(textReport, totalPages = 1) {
  const unsupportedChars = textReport?.unsupportedChars ?? [];
  if (!unsupportedChars.length) return '';
  const preview = unsupportedChars.slice(0, 5).map((ch) => `「${ch}」`).join(', ');
  const extra = unsupportedChars.length > 5 ? ` 등 ${unsupportedChars.length}종` : '';
  const unsupportedPages = textReport.unsupportedPages ?? [];
  const pageInfo = totalPages > 1 && unsupportedPages.length
    ? ` (${formatPageRanges(unsupportedPages)})`
    : '';
  const scope = textReport.hasSearchableText
    ? '지원되는 한글·영문·기본 기호만 PDF에서 검색할 수 있어요.'
    : 'PDF 검색 레이어에 넣을 수 있는 지원 문자가 없어요.';
  return `PDF 글꼴이 지원하지 않는 문자(${preview}${extra})${pageInfo}는 검색 레이어에서 제외했어요. ${scope} 원문 전체가 필요하면 텍스트 파일(TXT)로 내보내 주세요.`;
}

export function openExport(doc) {
  const summary = describeExportFormats(doc);
  let url;
  let file;
  const dialog = openDialog('action-dialog', `
    ${dialogHeader('내보내기', `${summary.total}장 · ${doc.title}`)}
    <div class="action-body">
      <div class="export-formats">
        <button type="button" class="format-row" data-format="pdf"><span class="format-icon pdf">PDF</span><span><strong>PDF 문서 · A4 맞춤</strong><small>${summary.pdfA4}</small></span>${icon('chevron')}</button>
        <button type="button" class="format-row" data-format="pdf-original"><span class="format-icon pdf">PDF</span><span><strong>PDF 문서 · 원본 크기</strong><small>${summary.pdfOriginal}</small></span>${icon('chevron')}</button>
        <button type="button" class="format-row" data-format="jpg"><span class="format-icon jpg">JPG</span><span><strong>JPG 이미지</strong><small>${summary.jpg}</small></span>${icon('chevron')}</button>
        <button type="button" class="format-row" data-format="txt" ${summary.recognized ? '' : 'disabled'}><span class="format-icon txt">TXT</span><span><strong>텍스트 파일</strong><small>${summary.txt}</small></span>${icon('chevron')}</button>
      </div>
      <section class="resource-panel" aria-label="검색 가능한 PDF 오프라인 준비">
        <p aria-live="polite" tabindex="-1" data-pdf-resource-status>검색 가능한 PDF 글꼴의 오프라인 준비 상태를 확인하는 중이에요…</p>
        <button type="button" class="button secondary" data-prepare-pdf hidden>${icon('download')}검색 가능한 PDF 오프라인으로 준비</button>
      </section>
      <p class="inline-message" role="status"></p>
      <p class="export-progress" aria-live="off"></p>
      <div class="export-ready" hidden><p class="filename"></p><div class="actions-row"><a class="button primary" download>${icon('download')}파일 저장</a>
        <button type="button" class="button secondary" data-share hidden>${icon('share')}공유</button></div></div>
    </div>`, () => { if (url) URL.revokeObjectURL(url); });
  const ready = dialog.querySelector('.export-ready');
  const anchor = ready.querySelector('a');
  const share = ready.querySelector('[data-share]');
  const status = dialog.querySelector('.inline-message');
  const progress = dialog.querySelector('.export-progress');
  const formats = [...dialog.querySelectorAll('[data-format]:not(:disabled)')];
  const pdfResourceStatus = dialog.querySelector('[data-pdf-resource-status]');
  const preparePdfButton = dialog.querySelector('[data-prepare-pdf]');
  const hasSearchableText = summary.recognized > 0;
  let pdfResourceState = 'checking';
  let pdfResourceRequest = 0;

  function applyPdfResourceState(progressData) {
    if (!pdfResourceStatus || !preparePdfButton) return;
    if (pdfResourceState === 'preparing') {
      const progress = progressData && progressData.total ? ` (${progressData.completed}/${progressData.total})` : '';
      pdfResourceStatus.textContent = `검색 가능한 PDF 글꼴을 내려받는 중이에요.${progress} 창을 닫지 마세요.`;
    } else if (pdfResourceState === 'checking') {
      pdfResourceStatus.textContent = '검색 가능한 PDF 글꼴의 오프라인 준비 상태를 확인하는 중이에요…';
    } else {
      pdfResourceStatus.textContent = describePdfResourceStatus(pdfResourceState, navigator.onLine, hasSearchableText);
    }
    const showButton = pdfResourceState === 'missing' || pdfResourceState === 'error';
    preparePdfButton.hidden = !showButton;
    preparePdfButton.disabled = dialog.hasAttribute('aria-busy') || !showButton || !navigator.onLine;
  }

  async function refreshPdfResourceStatus() {
    const request = ++pdfResourceRequest;
    pdfResourceState = 'checking';
    applyPdfResourceState();
    const result = await queryOptionalResources(['pdf-searchable']).catch(() => ({ state: 'unavailable' }));
    if (request !== pdfResourceRequest || !dialog.isConnected) return;
    pdfResourceState = result?.state === 'ready' ? 'ready' : result?.state === 'unavailable' ? 'unavailable' : 'missing';
    applyPdfResourceState();
  }

  preparePdfButton.addEventListener('click', async () => {
    if (dialog.hasAttribute('aria-busy') || pdfResourceState === 'preparing') return;
    const request = ++pdfResourceRequest;
    const ownedFocus = focusOptionalResourceStatus(pdfResourceStatus, preparePdfButton);
    pdfResourceState = 'preparing';
    applyPdfResourceState();
    const result = await prepareOptionalResources(['pdf-searchable'], (progressData) => {
      if (request === pdfResourceRequest) applyPdfResourceState(progressData);
    }).catch(() => ({ state: 'error' }));
    if (request !== pdfResourceRequest || !dialog.isConnected) return;
    pdfResourceState = result?.state === 'ready' ? 'ready' : result?.state === 'unavailable' ? 'unavailable' : 'error';
    applyPdfResourceState();
    if (pdfResourceState === 'ready') restoreOptionalResourceFocus(ownedFocus, pdfResourceStatus, formats[0]);
    else if (pdfResourceState === 'error') restoreOptionalResourceFocus(ownedFocus, pdfResourceStatus, preparePdfButton);
  });

  void refreshPdfResourceStatus();
  for (const button of formats) button.addEventListener('click', async () => {
    const finishFocus = handoffDialogFocus(dialog, button);
    let focusTarget = button;
    ready.hidden = true;
    if (url) { URL.revokeObjectURL(url); url = undefined; }
    setBusy(dialog, true);
    formats.forEach((item) => { item.disabled = true; });
    applyPdfResourceState();
    status.textContent = '이 기기에서 파일을 만드는 중…';
    progress.textContent = '';
    try {
      const { exportDocument } = await import('../output.js');
      if (!dialog.open) return;
      const { blob, filename, textReport } = await exportDocument(doc, button.dataset.format, ({ completed, total }) => {
        if (dialog.open) progress.textContent = `${completed}/${total}장`;
      });
      if (!dialog.open) return;
      url = URL.createObjectURL(blob);
      file = prepareShareFile(blob, filename);
      const canShare = Boolean(file && navigator.canShare?.({ files: [file] }));
      anchor.href = url;
      anchor.download = filename;
      ready.querySelector('.filename').textContent = filename;
      share.hidden = !canShare;
      ready.hidden = false;
      const fontWarning = formatPdfFontWarning(textReport, doc.pages.length);
      status.textContent = fontWarning
        ? `파일을 준비했어요. ${fontWarning}`
        : canShare
          ? '파일을 준비했어요.'
          : '파일을 준비했어요. 이 형식이나 환경에서는 공유할 수 없어 파일 저장을 사용해 주세요.';
      focusTarget = anchor;
    } catch (error) {
      if (!dialog.open) return;
      console.error('Scan export failed:', error);
      status.textContent = message(error, '파일을 만들지 못했어요.');
    } finally {
      progress.textContent = '';
      formats.forEach((item) => { item.disabled = false; });
      setBusy(dialog, false);
      applyPdfResourceState();
      finishFocus?.(focusTarget);
    }
  });
  share.addEventListener('click', async () => {
    try { await navigator.share({ files: [file] }); }
    catch (error) { if (error.name !== 'AbortError') status.textContent = '공유할 수 없어요. 파일 저장을 사용해 주세요.'; }
  });
}
