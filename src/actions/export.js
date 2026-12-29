import { openDiagnostics, recordExportFailure } from '../diagnostics.js';
import { safeName } from '../filename.js';
import { formatStorageBytes } from '../storage.js';
import { dialogHeader, escape, handoffDialogFocus, icon, isBusy, message, openDialog, setBusy, setFieldError } from '../ui.js';
import {
  describePdfEngineResourceStatus,
  describePdfResourceStatus,
  PDF_ENGINE_RESOURCE_GROUPS,
  PDF_FONT_RESOURCE_GROUPS,
  prepareDialogOptionalResources,
  queryOptionalResources,
  watchOptionalResourceConnection,
} from './optional-resources.js';
import { prepareShareFile } from './dialogs.js';

export function summarizeExportOcr(pages, pageNumbers) {
  const total = pages.length;
  const recognizedPages = [];
  for (let i = 0; i < total; i++) {
    if (pages[i]?.ocr?.text?.trim()) recognizedPages.push(pageNumbers?.[i] ?? (i + 1));
  }
  return { total, recognized: recognizedPages.length, pageNumbers: recognizedPages };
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

export function updatePageSelectionOrder(selectedIndices, pageIndex, checked) {
  if (checked) {
    return selectedIndices.includes(pageIndex) ? [...selectedIndices] : [...selectedIndices, pageIndex];
  }
  return selectedIndices.filter((index) => index !== pageIndex);
}

export function parsePageSelectionInput(input, totalPages) {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) {
    return { indices: [], error: '내보낼 페이지를 1장 이상 선택해 주세요.' };
  }
  const normalized = trimmed.replace(/\s*([-~])\s*/g, '$1');
  const parts = normalized.split(/[,\s]+/).filter(Boolean);
  const indices = [];
  const seen = new Set();
  for (const part of parts) {
    const rangeMatch = part.match(/^(\d+)\s*[-~]\s*(\d+)$/);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (start < 1 || end < 1 || start > totalPages || end > totalPages || start > end) {
        return { indices: [], error: `1~${totalPages} 범위의 유효한 페이지 번호를 입력해 주세요. (예: 1, 3-5)` };
      }
      for (let page = start; page <= end; page++) {
        const index = page - 1;
        if (!seen.has(index)) {
          seen.add(index);
          indices.push(index);
        }
      }
      continue;
    }
    if (/^\d+$/.test(part)) {
      const page = Number(part);
      if (page < 1 || page > totalPages) {
        return { indices: [], error: `1~${totalPages} 범위의 유효한 페이지 번호를 입력해 주세요. (예: 1, 3-5)` };
      }
      const index = page - 1;
      if (!seen.has(index)) {
        seen.add(index);
        indices.push(index);
      }
      continue;
    }
    return { indices: [], error: `유효한 페이지 번호나 범위를 입력해 주세요. (예: 1, 3-5)` };
  }
  return { indices, error: '' };
}

function resolveSelectedIndices(doc, selectedIndices) {
  if (!Array.isArray(selectedIndices)) return doc.pages.map((_, index) => index);
  return selectedIndices.filter((index) => Number.isInteger(index) && index >= 0 && index < doc.pages.length);
}

export function summarizeExportSelection(doc, selectedIndices) {
  const indices = resolveSelectedIndices(doc, selectedIndices);
  const selectedPages = indices.map((index) => doc.pages[index]);
  const sourcePageNumbers = indices.map((index) => index + 1);
  const { total, recognized, pageNumbers } = summarizeExportOcr(selectedPages, sourcePageNumbers);
  const isAscending = sourcePageNumbers.every((num, pos) => pos === 0 || num > sourcePageNumbers[pos - 1]);
  const orderLabel = !indices.length
    ? '선택한 페이지 없음'
    : isAscending
      ? formatPageRanges(sourcePageNumbers)
      : sourcePageNumbers.map((num) => `${num}페이지`).join(' → ');
  const ocrCoverage = !total
    ? '선택한 페이지 없음'
    : !recognized
      ? '인식된 텍스트 없음'
      : recognized === total
        ? `선택한 ${total}장 모두 텍스트 있음`
        : `${total}장 중 ${recognized}장 텍스트 있음 (${formatPageRanges(pageNumbers)})`;
  const fileSummary = !total
    ? '내보낼 페이지를 선택해 주세요.'
    : `PDF ${total}장 · ${total === 1 ? 'JPG 1장' : `JPG ZIP ${total}장`} · TXT ${recognized ? `${recognized}장` : '없음'}`;
  return {
    indices,
    total,
    recognized,
    pageNumbers,
    orderLabel,
    ocrCoverage,
    fileSummary,
  };
}

export function describeExportFormats(doc, selectedIndices, options = {}) {
  const indices = resolveSelectedIndices(doc, selectedIndices);
  const selectedPages = indices.map((index) => doc.pages[index]);
  const sourcePageNumbers = indices.map((index) => index + 1);
  const { total, recognized, pageNumbers } = summarizeExportOcr(selectedPages, sourcePageNumbers);
  const partial = recognized > 0 && recognized < total;
  const rangeText = partial ? formatPageRanges(pageNumbers) : '';
  const pdfSuffix = options?.imageOnly === true && recognized
    ? ' · 이미지 전용이라 텍스트 검색 불가'
    : !recognized
    ? ''
    : partial
      ? ` · ${total}장 중 ${recognized}장 텍스트 검색 가능 (${rangeText})`
      : total === 1
        ? ' · 텍스트 검색 가능'
        : ` · 전체 ${total}장 텍스트 검색 가능`;
  const pdfPasswordSuffix = options?.passwordProtected === true ? ' · 비밀번호 보호' : '';
  const txtDescription = !recognized
    ? '먼저 문자 인식을 실행해 주세요'
    : total === 1
      ? '문자 인식 결과 1장'
      : partial
        ? `${total}장 중 ${recognized}장 (${rangeText})`
        : `전체 ${total}장 (페이지 번호 포함)`;
  const allSelected = indices.length === doc.pages.length && indices.every((index, pos) => index === pos);
  return {
    total,
    recognized,
    pageNumbers,
    pdfA4: !total ? '내보낼 페이지를 선택해 주세요' : `${allSelected ? '모든' : '선택한'} 페이지를 A4 세로 크기로${pdfSuffix}${pdfPasswordSuffix}`,
    pdfOriginal: !total ? '내보낼 페이지를 선택해 주세요' : `페이지마다 이미지 크기 사용${pdfSuffix}${pdfPasswordSuffix}`,
    jpg: !total ? '내보낼 페이지를 선택해 주세요' : total === 1 ? '한 장의 이미지' : allSelected ? '페이지 순서대로 담은 ZIP' : '선택한 순서대로 담은 ZIP',
    txt: txtDescription,
  };
}

export function validateExportPassword(enabled, password, confirm) {
  if (!enabled) return { valid: true, password: '', field: null, error: '' };
  const rawPassword = String(password ?? '');
  const rawConfirm = String(confirm ?? '');
  if (!rawPassword) {
    return { valid: false, password: '', field: 'password', error: 'PDF 비밀번호를 입력해 주세요.' };
  }
  if (!rawConfirm) {
    return { valid: false, password: '', field: 'confirm', error: '비밀번호를 한 번 더 입력해 주세요.' };
  }
  if (rawPassword !== rawConfirm) {
    return { valid: false, password: '', field: 'confirm', error: '비밀번호가 일치하지 않아요. 다시 확인해 주세요.' };
  }
  return { valid: true, password: rawPassword, field: null, error: '' };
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

export function formatPdfImageOnlyNotice(textReport) {
  if (textReport?.imageOnly !== true) return '';
  if (textReport?.omittedSearchText) return '이미지 전용 PDF로 만들었어요. 인식된 텍스트가 있어도 검색 가능한 텍스트는 들어가지 않았어요.';
  return '이미지 전용 PDF로 만들었어요.';
}

export function openExport(doc, currentPage = null) {
  const totalPages = doc.pages.length;
  const rawCurrentIndex = currentPage ? doc.pages.findIndex((item) => item.id === currentPage.id) : 0;
  const currentIndex = rawCurrentIndex >= 0 ? rawCurrentIndex : 0;
  let selectedIndices = doc.pages.map((_, index) => index);
  const ocrIndices = doc.pages.reduce((list, page, index) => {
    if (page?.ocr?.text?.trim()) list.push(index);
    return list;
  }, []);
  const hasPartialOcr = ocrIndices.length > 0 && ocrIndices.length < totalPages;
  const summary = describeExportFormats(doc, selectedIndices);
  const selectionSummary = summarizeExportSelection(doc, selectedIndices);
  const defaultBaseName = safeName(doc.title);
  const pageCheckboxes = doc.pages.map((_, index) => `
    <label class="export-page-chip">
      <input type="checkbox" data-export-page="${index}" checked>
      <span>${index + 1}페이지</span>
    </label>`).join('');
  let url;
  let file;
  let activeExportController = null;
  const dialog = openDialog('action-dialog', `
    ${dialogHeader('내보내기', `${totalPages}장 · ${doc.title}`)}
    <div class="action-body">
      <section class="export-scope" aria-label="내보낼 페이지 선택">
        <div class="export-mode-group" role="radiogroup" aria-label="내보내기 범위">
          <label class="export-mode-option">
            <input type="radio" name="export-scope" value="all" checked>
            <span>전체 페이지 (${totalPages}장)</span>
          </label>
          <label class="export-mode-option">
            <input type="radio" name="export-scope" value="current" ${totalPages === 0 ? 'disabled' : ''}>
            <span>현재 페이지 (${totalPages ? `${currentIndex + 1}페이지` : '없음'})</span>
          </label>
          <label class="export-mode-option">
            <input type="radio" name="export-scope" value="custom" ${totalPages === 0 ? 'disabled' : ''}>
            <span>직접 선택</span>
          </label>
        </div>
        <div class="export-custom-panel" hidden>
          <div class="actions-row" role="group" aria-label="빠른 페이지 선택">
            <button type="button" class="button secondary" data-export-select="all">전체 선택</button>
            <button type="button" class="button secondary" data-export-select="none">선택 해제</button>
            ${hasPartialOcr ? '<button type="button" class="button secondary" data-export-select="ocr">텍스트 있는 페이지만</button>' : ''}
          </div>
          <label class="export-range-field">
            <span>페이지 번호 또는 범위</span>
            <input type="text" data-export-range value="${totalPages ? `1-${totalPages}` : ''}" placeholder="예: 1, 3-5" aria-label="내보낼 페이지 번호 또는 범위">
          </label>
          <p id="export-range-error" class="export-range-error field-error" role="alert"></p>
          <div class="export-page-list" role="group" aria-label="페이지별 선택">${pageCheckboxes}</div>
        </div>
        <div class="export-selection-summary" aria-live="polite">
          <p data-summary-order><strong>선택 순서</strong><span>${escape(selectionSummary.orderLabel)}</span></p>
          <p data-summary-ocr><strong>문자 인식</strong><span>${escape(selectionSummary.ocrCoverage)}</span></p>
          <p data-summary-files><strong>내보내기 요약</strong><span>${escape(selectionSummary.fileSummary)}</span></p>
        </div>
      </section>
      <label class="field">파일명 (선택 사항, 확장자 제외)
        <input type="text" data-export-filename value="" placeholder="${escape(defaultBaseName)}" aria-describedby="export-filename-hint" autocomplete="off">
      </label>
      <p id="export-filename-hint" class="confirmation">비워 두면 문서 제목 기반 기본 파일명으로 저장해요. 금지 문자와 길이 제한은 자동으로 정리해요. 파일명을 바꾼 뒤에는 내보낼 형식을 다시 선택해 주세요.</p>
      <section class="export-password-panel" aria-label="PDF 비밀번호 보호">
        <label class="export-password-toggle">
          <input type="checkbox" data-pdf-password-toggle>
          ${icon('lock')}
          <span>PDF에 비밀번호 설정</span>
        </label>
        <div class="export-password-fields" data-pdf-password-fields hidden>
          <div class="export-password-input-wrap">
            <input type="password" data-pdf-password aria-label="비밀번호" placeholder="비밀번호" autocomplete="new-password" spellcheck="false">
            <button type="button" class="export-password-visibility" data-toggle-password aria-label="비밀번호 표시" aria-pressed="false">${icon('eye-off')}</button>
          </div>
          <div class="export-password-input-wrap">
            <input type="password" data-pdf-password-confirm aria-label="비밀번호 확인" placeholder="비밀번호 확인" autocomplete="new-password" spellcheck="false">
            <button type="button" class="export-password-visibility" data-toggle-password-confirm aria-label="비밀번호 확인 표시" aria-pressed="false">${icon('eye-off')}</button>
          </div>
          <p id="export-password-error" class="field-error" role="alert"></p>
          <p class="export-password-hint">PDF 형식에만 적용되며, 비밀번호는 이 기기에 저장되지 않아요. 비밀번호는 UTF-8 기준 앞 127바이트까지만 적용돼요.</p>
        </div>
      </section>
      <div class="export-formats">
        <button type="button" class="format-row" data-format="pdf"><span class="format-icon pdf">PDF</span><span><strong>PDF 문서 · A4 맞춤</strong><small>${summary.pdfA4}</small></span>${icon('chevron')}</button>
        <button type="button" class="format-row" data-format="pdf-original"><span class="format-icon pdf">PDF</span><span><strong>PDF 문서 · 원본 크기</strong><small>${summary.pdfOriginal}</small></span>${icon('chevron')}</button>
        <button type="button" class="format-row" data-format="jpg"><span class="format-icon jpg">JPG</span><span><strong>JPG 이미지</strong><small>${summary.jpg}</small></span>${icon('chevron')}</button>
        <button type="button" class="format-row" data-format="txt" ${summary.recognized ? '' : 'disabled'}><span class="format-icon txt">TXT</span><span><strong>텍스트 파일</strong><small>${summary.txt}</small></span>${icon('chevron')}</button>
      </div>
      <section class="resource-panel" aria-label="PDF 오프라인 준비">
        <p aria-live="polite" tabindex="-1" data-pdf-engine-resource-status>이미지 PDF 엔진의 오프라인 준비 상태를 확인하는 중이에요…</p>
        <button type="button" class="button secondary" data-prepare-pdf-engine hidden>${icon('download')}이미지 PDF 엔진 오프라인으로 준비</button>
        <p aria-live="polite" tabindex="-1" data-pdf-resource-status>검색 가능한 PDF 글꼴의 오프라인 준비 상태를 확인하는 중이에요…</p>
        <button type="button" class="button secondary" data-prepare-pdf hidden>${icon('download')}검색 가능한 PDF 오프라인으로 준비</button>
        <label data-pdf-image-only-row hidden><input type="checkbox" data-pdf-image-only> 글꼴 없이 이미지 전용 PDF로 만들기 (검색 가능한 텍스트 없음)</label>
      </section>
      <p class="inline-message" role="status" aria-busy="false"></p>
      <button type="button" class="button secondary" data-export-diagnostics hidden>로컬 진단 정보</button>
      <p class="export-progress" aria-live="off"></p>
      <button type="button" class="button secondary export-cancel" data-export-cancel hidden>파일 만들기 중단</button>
      <div class="export-ready" hidden><p class="filename"></p><p class="confirmation" data-file-size></p><div class="actions-row"><a class="button primary" download>${icon('download')}파일 저장</a>
        <button type="button" class="button secondary" data-share hidden>${icon('share')}공유</button></div></div>
      <p class="share-status" role="status" aria-busy="false"></p>
    </div>`, () => {
    clearPasswordInputs({ uncheck: true });
    if (activeExportController && !activeExportController.signal.aborted) {
      activeExportController.abort();
    }
    if (url) URL.revokeObjectURL(url);
  });
  const ready = dialog.querySelector('.export-ready');
  const fileSize = ready.querySelector('[data-file-size]');
  const anchor = ready.querySelector('a');
  const share = ready.querySelector('[data-share]');
  const filenameInput = dialog.querySelector('[data-export-filename]');
  const passwordToggleInput = dialog.querySelector('[data-pdf-password-toggle]');
  const passwordFields = dialog.querySelector('[data-pdf-password-fields]');
  const passwordInput = dialog.querySelector('[data-pdf-password]');
  const passwordConfirmInput = dialog.querySelector('[data-pdf-password-confirm]');
  const togglePasswordButton = dialog.querySelector('[data-toggle-password]');
  const togglePasswordConfirmButton = dialog.querySelector('[data-toggle-password-confirm]');
  const passwordError = dialog.querySelector('#export-password-error');
  const status = dialog.querySelector('.inline-message');
  const diagnosticsButton = dialog.querySelector('[data-export-diagnostics]');
  diagnosticsButton.addEventListener('click', openDiagnostics);
  const shareStatus = dialog.querySelector('.share-status');
  const progress = dialog.querySelector('.export-progress');
  const formats = [...dialog.querySelectorAll('[data-format]')];
  const scopeRadios = [...dialog.querySelectorAll('input[name="export-scope"]')];
  const customPanel = dialog.querySelector('.export-custom-panel');
  const rangeInput = dialog.querySelector('[data-export-range]');
  const rangeError = dialog.querySelector('.export-range-error');
  const quickSelectButtons = [...dialog.querySelectorAll('[data-export-select]')];
  const pageInputs = [...dialog.querySelectorAll('[data-export-page]')];
  const summaryOrder = dialog.querySelector('[data-summary-order] span');
  const summaryOcr = dialog.querySelector('[data-summary-ocr] span');
  const summaryFiles = dialog.querySelector('[data-summary-files] span');
  const pdfResourceStatus = dialog.querySelector('[data-pdf-resource-status]');
  const preparePdfButton = dialog.querySelector('[data-prepare-pdf]');
  const cancelExportButton = dialog.querySelector('[data-export-cancel]');
  const pdfEngineResourceStatus = dialog.querySelector('[data-pdf-engine-resource-status]');
  const preparePdfEngineButton = dialog.querySelector('[data-prepare-pdf-engine]');
  const pdfImageOnlyRow = dialog.querySelector('[data-pdf-image-only-row]');
  const pdfImageOnlyInput = dialog.querySelector('[data-pdf-image-only]');
  let hasSearchableText = summary.recognized > 0;
  let pdfResourceState = 'checking';
  let pdfEngineState = 'checking';
  let pdfResourceRequest = 0;
  let lastExportFormat = '';

  function setPasswordVisibility(input, toggleButton, visible, labelBase) {
    input.type = visible ? 'text' : 'password';
    toggleButton.setAttribute('aria-pressed', String(visible));
    toggleButton.setAttribute('aria-label', visible ? `${labelBase} 숨기기` : `${labelBase} 표시`);
    toggleButton.innerHTML = icon(visible ? 'eye' : 'eye-off');
  }

  function clearPasswordErrors() {
    setFieldError(passwordInput, passwordError, '');
    setFieldError(passwordConfirmInput, passwordError, '');
  }

  function clearPasswordInputs({ uncheck = false } = {}) {
    if (passwordInput) passwordInput.value = '';
    if (passwordConfirmInput) passwordConfirmInput.value = '';
    if (passwordInput && togglePasswordButton) setPasswordVisibility(passwordInput, togglePasswordButton, false, '비밀번호');
    if (passwordConfirmInput && togglePasswordConfirmButton) setPasswordVisibility(passwordConfirmInput, togglePasswordConfirmButton, false, '비밀번호 확인');
    clearPasswordErrors();
    if (uncheck && passwordToggleInput) {
      passwordToggleInput.checked = false;
      if (passwordFields) passwordFields.hidden = true;
    }
  }

  function syncExportCancelButton() {
    const running = Boolean(activeExportController);
    cancelExportButton.hidden = !running;
    cancelExportButton.disabled = !running || activeExportController.signal.aborted;
  }

  function abortActiveExport() {
    if (!activeExportController || activeExportController.signal.aborted) return;
    activeExportController.abort();
    cancelExportButton.disabled = true;
    status.textContent = '파일 만들기를 중단하는 중…';
  }

  cancelExportButton.addEventListener('click', abortActiveExport);
  dialog.addEventListener('cancel', (event) => {
    if (!activeExportController) return;
    event.preventDefault();
    abortActiveExport();
  });

  function clearReady() {
    if (url) {
      URL.revokeObjectURL(url);
      url = undefined;
    }
    file = undefined;
    ready.hidden = true;
    fileSize.textContent = '';
    anchor.removeAttribute('href');
    anchor.removeAttribute('download');
    share.hidden = true;
    share.disabled = false;
    status.textContent = '';
    diagnosticsButton.hidden = true;
    shareStatus.textContent = '';
  }

  function syncSelectionUi(errorMessage = '') {
    const nextFormats = describeExportFormats(doc, selectedIndices, {
      imageOnly: Boolean(pdfImageOnlyInput?.checked),
      passwordProtected: Boolean(passwordToggleInput?.checked),
    });
    const nextSummary = summarizeExportSelection(doc, selectedIndices);
    hasSearchableText = nextFormats.recognized > 0;
    summaryOrder.textContent = nextSummary.orderLabel;
    summaryOcr.textContent = nextSummary.ocrCoverage;
    summaryFiles.textContent = nextSummary.fileSummary;
    setFieldError(rangeInput, rangeError, errorMessage);
    const descriptions = {
      pdf: nextFormats.pdfA4,
      'pdf-original': nextFormats.pdfOriginal,
      jpg: nextFormats.jpg,
      txt: nextFormats.txt,
    };
    const busy = isBusy(dialog);
    for (const radio of scopeRadios) {
      radio.disabled = busy || (totalPages === 0 && radio.value !== 'all');
    }
    if (rangeInput) rangeInput.disabled = busy;
    filenameInput.disabled = busy;
    if (passwordToggleInput) passwordToggleInput.disabled = busy;
    if (passwordInput) passwordInput.disabled = busy;
    if (passwordConfirmInput) passwordConfirmInput.disabled = busy;
    if (togglePasswordButton) togglePasswordButton.disabled = busy;
    if (togglePasswordConfirmButton) togglePasswordConfirmButton.disabled = busy;
    for (const button of quickSelectButtons) button.disabled = busy;
    for (const input of pageInputs) input.disabled = busy;
    for (const button of formats) {
      const format = button.dataset.format;
      const small = button.querySelector('small');
      if (small && format in descriptions) small.textContent = descriptions[format];
      const unavailable = selectedIndices.length === 0 || (format === 'txt' && nextFormats.recognized === 0);
      button.disabled = busy || unavailable;
    }
    applyPdfResourceState();
  }

  function syncCheckboxesFromIndices() {
    const selectedSet = new Set(selectedIndices);
    for (const input of pageInputs) {
      input.checked = selectedSet.has(Number(input.dataset.exportPage));
    }
  }

  for (const radio of scopeRadios) {
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      clearReady();
      customPanel.hidden = radio.value !== 'custom';
      if (radio.value === 'all') {
        selectedIndices = doc.pages.map((_, index) => index);
        if (rangeInput) rangeInput.value = totalPages ? `1-${totalPages}` : '';
        syncCheckboxesFromIndices();
        syncSelectionUi();
      } else if (radio.value === 'current') {
        selectedIndices = totalPages ? [currentIndex] : [];
        if (rangeInput) rangeInput.value = totalPages ? String(currentIndex + 1) : '';
        syncCheckboxesFromIndices();
        syncSelectionUi();
      } else {
        const parsed = parsePageSelectionInput(rangeInput?.value ?? '', totalPages);
        selectedIndices = parsed.indices;
        syncCheckboxesFromIndices();
        syncSelectionUi(parsed.error);
      }
    });
  }

  rangeInput?.addEventListener('input', () => {
    clearReady();
    const parsed = parsePageSelectionInput(rangeInput.value, totalPages);
    selectedIndices = parsed.indices;
    syncCheckboxesFromIndices();
    syncSelectionUi(parsed.error);
  });

  filenameInput.addEventListener('input', () => {
    if (ready.hidden) return;
    clearReady();
    status.textContent = '파일명이 바뀌었어요. 내보낼 형식을 다시 선택해 주세요.';
  });

  for (const button of quickSelectButtons) {
    button.addEventListener('click', () => {
      clearReady();
      const action = button.dataset.exportSelect;
      let nextError = '';
      if (action === 'all') {
        selectedIndices = doc.pages.map((_, index) => index);
        if (rangeInput) rangeInput.value = totalPages ? `1-${totalPages}` : '';
        if (!selectedIndices.length) nextError = '내보낼 페이지를 1장 이상 선택해 주세요.';
      } else if (action === 'none') {
        selectedIndices = [];
        if (rangeInput) rangeInput.value = '';
        nextError = '내보낼 페이지를 1장 이상 선택해 주세요.';
      } else if (action === 'ocr') {
        selectedIndices = [...ocrIndices];
        if (rangeInput) rangeInput.value = selectedIndices.map((index) => index + 1).join(', ');
        if (!selectedIndices.length) nextError = '내보낼 페이지를 1장 이상 선택해 주세요.';
      }
      syncCheckboxesFromIndices();
      syncSelectionUi(nextError);
    });
  }

  for (const input of pageInputs) {
    input.addEventListener('change', () => {
      clearReady();
      const pageIndex = Number(input.dataset.exportPage);
      selectedIndices = updatePageSelectionOrder(selectedIndices, pageIndex, input.checked);
      if (rangeInput) {
        rangeInput.value = selectedIndices.map((index) => index + 1).join(', ');
      }
      syncSelectionUi(selectedIndices.length ? '' : '내보낼 페이지를 1장 이상 선택해 주세요.');
    });
  }

  pdfImageOnlyInput?.addEventListener('change', () => {
    clearReady();
    syncSelectionUi();
  });

  passwordToggleInput?.addEventListener('change', () => {
    clearReady();
    const enabled = passwordToggleInput.checked;
    passwordFields.hidden = !enabled;
    if (!enabled) clearPasswordInputs();
    syncSelectionUi();
    if (enabled) passwordInput.focus({ preventScroll: true });
  });

  passwordInput?.addEventListener('input', () => {
    clearPasswordErrors();
    if (!ready.hidden) clearReady();
  });

  passwordConfirmInput?.addEventListener('input', () => {
    clearPasswordErrors();
    if (!ready.hidden) clearReady();
  });

  togglePasswordButton?.addEventListener('click', () => {
    setPasswordVisibility(passwordInput, togglePasswordButton, passwordInput.type === 'password', '비밀번호');
  });

  togglePasswordConfirmButton?.addEventListener('click', () => {
    setPasswordVisibility(passwordConfirmInput, togglePasswordConfirmButton, passwordConfirmInput.type === 'password', '비밀번호 확인');
  });

  function applyPdfResourceState(progressData) {
    if (!pdfResourceStatus || !preparePdfButton) return;
    const progress = progressData && progressData.total ? ` (${progressData.completed}/${progressData.total})` : '';
    if (pdfResourceState === 'preparing') {
      pdfResourceStatus.textContent = pdfEngineState === 'preparing'
        ? `검색 가능한 PDF를 만들 엔진과 글꼴을 내려받는 중이에요.${progress} 창을 닫지 마세요.`
        : `검색 가능한 PDF 글꼴을 내려받는 중이에요.${progress} 창을 닫지 마세요.`;
    } else if (pdfResourceState === 'checking') {
      pdfResourceStatus.textContent = '검색 가능한 PDF 글꼴의 오프라인 준비 상태를 확인하는 중이에요…';
    } else {
      pdfResourceStatus.textContent = describePdfResourceStatus(pdfResourceState, navigator.onLine, hasSearchableText);
    }
    if (pdfEngineResourceStatus) {
      if (pdfEngineState === 'preparing') {
        pdfEngineResourceStatus.textContent = `이미지 PDF 엔진을 내려받는 중이에요.${progress} 창을 닫지 마세요.`;
      } else if (pdfEngineState === 'checking') {
        pdfEngineResourceStatus.textContent = '이미지 PDF 엔진의 오프라인 준비 상태를 확인하는 중이에요…';
      } else {
        pdfEngineResourceStatus.textContent = describePdfEngineResourceStatus(pdfEngineState, navigator.onLine);
      }
    }
    const busy = isBusy(dialog);
    const preparing = pdfResourceState === 'preparing' || pdfEngineState === 'preparing';
    const showButton = pdfResourceState === 'missing' || pdfResourceState === 'error';
    preparePdfButton.hidden = !showButton;
    preparePdfButton.disabled = busy || !showButton || !navigator.onLine || preparing;
    if (preparePdfEngineButton) {
      const showEngineButton = pdfEngineState === 'missing' || pdfEngineState === 'error';
      preparePdfEngineButton.hidden = !showEngineButton;
      preparePdfEngineButton.disabled = busy || !showEngineButton || !navigator.onLine || preparing;
    }
    if (pdfImageOnlyRow && pdfImageOnlyInput) {
      if (!hasSearchableText) pdfImageOnlyInput.checked = false;
      const showImageOnly = hasSearchableText
        && pdfEngineState === 'ready'
        && pdfResourceState !== 'checking'
        && !preparing;
      pdfImageOnlyRow.hidden = !showImageOnly;
      pdfImageOnlyInput.disabled = busy || !showImageOnly;
    }
  }

  async function refreshPdfResourceStatus() {
    const request = ++pdfResourceRequest;
    pdfResourceState = 'checking';
    pdfEngineState = 'checking';
    applyPdfResourceState();
    const [engineResult, fontResult] = await Promise.all([
      queryOptionalResources(PDF_ENGINE_RESOURCE_GROUPS).catch(() => ({ state: 'unavailable' })),
      queryOptionalResources(PDF_FONT_RESOURCE_GROUPS).catch(() => ({ state: 'unavailable' })),
    ]);
    if (request !== pdfResourceRequest || !dialog.isConnected) return;
    pdfEngineState = engineResult?.state === 'ready' ? 'ready' : engineResult?.state === 'unavailable' ? 'unavailable' : 'missing';
    pdfResourceState = fontResult?.state === 'ready' ? 'ready' : fontResult?.state === 'unavailable' ? 'unavailable' : 'missing';
    applyPdfResourceState();
  }

  preparePdfEngineButton?.addEventListener('click', () => {
    void prepareDialogOptionalResources({
      dialog,
      status: pdfEngineResourceStatus,
      trigger: preparePdfEngineButton,
      diagnosticsButton,
      isPreparing: () => pdfResourceState === 'preparing' || pdfEngineState === 'preparing',
      nextRequest: () => ++pdfResourceRequest,
      isCurrentRequest: (request) => request === pdfResourceRequest,
      steps: [{ groups: PDF_ENGINE_RESOURCE_GROUPS }],
      onStart: () => {
        pdfEngineState = 'preparing';
        applyPdfResourceState();
      },
      onProgress: applyPdfResourceState,
      onComplete: (state) => {
        pdfEngineState = state;
        applyPdfResourceState();
      },
      focusTarget: (state) => (state === 'error' ? preparePdfEngineButton : formats[0]),
    });
  });

  preparePdfButton.addEventListener('click', () => {
    const preparingEngine = pdfEngineState !== 'ready';
    void prepareDialogOptionalResources({
      dialog,
      status: pdfResourceStatus,
      trigger: preparePdfButton,
      diagnosticsButton,
      isPreparing: () => pdfResourceState === 'preparing' || pdfEngineState === 'preparing',
      nextRequest: () => ++pdfResourceRequest,
      isCurrentRequest: (request) => request === pdfResourceRequest,
      steps: preparingEngine
        ? [
          {
            groups: PDF_ENGINE_RESOURCE_GROUPS,
            onStep: (state) => {
              pdfEngineState = state;
              if (state === 'ready') applyPdfResourceState();
            },
          },
          { groups: PDF_FONT_RESOURCE_GROUPS },
        ]
        : [{ groups: PDF_FONT_RESOURCE_GROUPS }],
      onStart: () => {
        pdfResourceState = 'preparing';
        if (preparingEngine) pdfEngineState = 'preparing';
        applyPdfResourceState();
      },
      onProgress: applyPdfResourceState,
      onComplete: (state) => {
        pdfResourceState = state;
        applyPdfResourceState();
      },
      focusTarget: (state) => (state === 'error' ? preparePdfButton : formats[0]),
    });
  });

  watchOptionalResourceConnection(dialog, () => {
    if (pdfResourceState !== 'preparing' && pdfEngineState !== 'preparing') applyPdfResourceState();
  });
  void refreshPdfResourceStatus();
  for (const button of formats) button.addEventListener('click', async () => {
    const format = button.dataset.format;
    const isPdfFormat = format.startsWith('pdf');
    const passwordEnabled = Boolean(passwordToggleInput?.checked);
    const formatChanged = Boolean(lastExportFormat && lastExportFormat !== format);
    let exportPassword = '';
    if (isPdfFormat && passwordEnabled) {
      const validation = validateExportPassword(true, passwordInput.value, passwordConfirmInput.value);
      if (!validation.valid) {
        clearPasswordErrors();
        const invalidInput = validation.field === 'password' ? passwordInput : passwordConfirmInput;
        setFieldError(invalidInput, passwordError, validation.error);
        invalidInput.focus({ preventScroll: true });
        return;
      }
      clearPasswordErrors();
      exportPassword = validation.password;
    } else {
      clearPasswordErrors();
    }
    if (formatChanged || (!isPdfFormat && passwordEnabled)) {
      clearPasswordInputs({ uncheck: true });
    }
    lastExportFormat = format;
    const finishFocus = handoffDialogFocus(dialog, button);
    let focusTarget = button;
    let lastProgressBucket = -1;
    const controller = new AbortController();
    activeExportController = controller;
    let cancelButtonFocused = false;
    const handleCancelFocusIn = (event) => {
      if (event.target !== cancelExportButton) cancelButtonFocused = false;
    };
    dialog.addEventListener('focusin', handleCancelFocusIn);
    clearReady();
    setBusy(dialog, true);
    syncSelectionUi();
    syncExportCancelButton();
    cancelExportButton.focus({ preventScroll: true });
    cancelButtonFocused = document.activeElement === cancelExportButton;
    status.textContent = '이 기기에서 파일을 만드는 중…';
    progress.textContent = '';
    const imageOnlyPdf = isPdfFormat && Boolean(pdfImageOnlyInput?.checked);
    try {
      const { exportDocument } = await import('../output.js');
      if (!dialog.open) return;
      if (controller.signal.aborted) throw new DOMException('파일 만들기를 중단했어요.', 'AbortError');
      const { blob, filename, textReport } = await exportDocument(doc, format, ({ completed, total }) => {
        if (!dialog.open) return;
        progress.textContent = `${completed}/${total}장`;
        const bucket = total ? Math.floor(((completed / total) * 100) / 25) : 4;
        if (bucket >= 1 && bucket > lastProgressBucket) {
          lastProgressBucket = bucket;
          status.textContent = `파일을 만드는 중… ${completed}/${total}장`;
        }
      }, {
        pageIndices: selectedIndices,
        signal: controller.signal,
        imageOnly: imageOnlyPdf,
        customFilename: filenameInput.value,
        password: exportPassword,
      });
      if (!dialog.open) return;
      if (controller.signal.aborted) throw new DOMException('파일 만들기를 중단했어요.', 'AbortError');
      url = URL.createObjectURL(blob);
      file = prepareShareFile(blob, filename);
      const canShare = Boolean(file && navigator.canShare?.({ files: [file] }));
      anchor.href = url;
      anchor.download = filename;
      ready.querySelector('.filename').textContent = filename;
      fileSize.textContent = `파일 크기: ${formatStorageBytes(blob.size)}`;
      share.hidden = !canShare;
      ready.hidden = false;
      const fontWarning = formatPdfFontWarning(textReport, selectedIndices.length);
      const imageOnlyNotice = formatPdfImageOnlyNotice(textReport);
      const passwordNotice = !isPdfFormat && passwordEnabled
        ? '비밀번호 보호는 PDF 형식에만 적용돼요.'
        : '';
      const successDetail = [imageOnlyNotice, fontWarning, passwordNotice].filter(Boolean).join(' ');
      const readyPrefix = textReport?.passwordProtected
        ? '비밀번호로 보호된 PDF 파일을 준비했어요.'
        : '파일을 준비했어요.';
      status.textContent = successDetail
        ? `${readyPrefix} ${successDetail}`
        : canShare
          ? readyPrefix
          : `${readyPrefix} 이 형식이나 환경에서는 공유할 수 없어 파일 저장을 사용해 주세요.`;
      focusTarget = anchor;
    } catch (error) {
      if (!dialog.open) return;
      if (error?.name === 'AbortError' || controller.signal.aborted) {
        status.textContent = '파일 만들기를 중단했어요. 같은 페이지 범위와 순서로 다시 시도할 수 있어요.';
      } else {
        const code = recordExportFailure(error);
        if (code === 'unavailable') {
          if (error.code === 'pdf-font-unavailable') {
            pdfResourceState = 'error';
            status.textContent = '검색 가능한 PDF 글꼴을 불러오지 못했어요. 네트워크에 연결하거나 검색 가능한 PDF를 오프라인으로 준비한 뒤 다시 시도해 주세요. 글꼴 없이 만들려면 이미지 전용 PDF로 만들기를 선택해 주세요.';
          } else {
            pdfEngineState = 'error';
            status.textContent = 'PDF 엔진을 불러오지 못했어요. 네트워크에 연결하거나 이미지 PDF 엔진을 오프라인으로 준비한 뒤 다시 시도해 주세요.';
          }
          applyPdfResourceState();
        } else if (code === 'connection') {
          status.textContent = '연결 문제로 파일을 만들지 못했어요. 네트워크 연결을 확인한 뒤 다시 시도해 주세요.';
        } else {
          status.textContent = message(error, '파일을 만들지 못했어요.');
        }
        diagnosticsButton.hidden = false;
      }
    } finally {
      exportPassword = '';
      dialog.removeEventListener('focusin', handleCancelFocusIn);
      const focusWasCancelButton = cancelButtonFocused
        && (document.activeElement === cancelExportButton || document.activeElement === document.body);
      activeExportController = null;
      syncExportCancelButton();
      progress.textContent = '';
      setBusy(dialog, false);
      syncSelectionUi();
      if (dialog.open && focusWasCancelButton) {
        const nextFocus = focusTarget === anchor && !ready.hidden ? anchor : button;
        if (nextFocus.disabled) finishFocus?.(focusTarget);
        else nextFocus.focus({ preventScroll: true });
      } else {
        finishFocus?.(focusTarget);
      }
    }
  });
  share.addEventListener('click', async () => {
    const sharedFile = file;
    share.disabled = true;
    shareStatus.textContent = '';
    try {
      await navigator.share({ files: [sharedFile] });
    } catch (error) {
      if (dialog.open && file === sharedFile && error.name !== 'AbortError') {
        shareStatus.textContent = '공유할 수 없어요. 파일 저장을 사용해 주세요.';
      }
    } finally {
      if (file === sharedFile) share.disabled = false;
    }
  });
}
