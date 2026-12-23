import { dialogHeader, icon, isBusy, message, openDialog, setBusy } from '../ui.js';
import { alignEditedLines } from '../output/search-lines.js';
import { applyOcrPatch, hasUnappliedOcrResults, isEditedOcr, mergePreservedOcr, pageSpatialFingerprint, preservedEditedOcr, resolvePreservedLines, savedTextStatus, unappliedOcrPages } from './ocr-state.js';
import {
  OCR_RESOURCE_LABELS,
  describeOcrResourceStatus,
  focusOptionalResourceStatus,
  ocrResourceGroups,
  prepareOptionalResources,
  queryOptionalResources,
  restoreOptionalResourceFocus,
  watchOptionalResourceConnection,
} from './optional-resources.js';
import { formatPageRanges } from './export.js';
import { openDiagnostics, recordOcrFailure } from '../diagnostics.js';
import { isLibraryConflict } from '../store.js';
import { clampZoom, clampedPan, createPinchController, formatZoom, maxZoom, nextZoom, normalizeWheelDelta } from '../zoom.js';

function normalizeCorrection(text) {
  return text.trimEnd().replace(/^\s*[\r\n]/, '');
}

export function openRecognition({ doc, page, save, onSaved, reload, saveAsNew }) {
  let updated = false;
  let currentPages = doc.pages;
  const pagesById = new Map(currentPages.map((item) => [item.id, item]));
  const docIndexById = new Map(currentPages.map((item, index) => [item.id, index + 1]));
  let livePage = pagesById.get(page.id);
  let activeController = null;
  let busyOperation = false;
  let pendingSession = null;
  const allPagesLabel = '모든 페이지 (다시 인식)';

  function warnBeforeUnload(event) {
    if (!dialog.open) return;
    event.preventDefault();
    event.returnValue = true;
  }

  const dialog = openDialog('action-dialog ocr-dialog', `
    ${dialogHeader('문자 인식', '사진의 글자를 기기에서 읽어 텍스트로 변환합니다.')}
    <form class="action-body" data-recognize>
      <div class="form-columns">
        <label class="field">언어<select name="language"><option value="kor+eng">한국어 + 영어</option><option value="kor">한국어</option><option value="eng">영어</option></select></label>
        <label class="field">범위<select name="scope"><option value="current">현재 페이지</option>${currentPages.length > 1 ? `<option value="all">${allPagesLabel}</option>` : ''}</select></label>
      </div>
      <section class="resource-panel" aria-label="인식 모델 오프라인 준비">
        <p aria-live="polite" tabindex="-1" data-ocr-resource-status>인식 모델의 오프라인 준비 상태를 확인하는 중이에요…</p>
        <button type="button" class="button secondary" data-prepare-ocr hidden>${icon('download')}선택한 언어 모델 오프라인으로 준비</button>
      </section>
      <div class="ocr-run-actions">
        <button type="submit" class="button primary">${icon('text')}문자 인식 시작</button>
        <button type="button" class="button secondary" data-ocr-cancel hidden>인식 중단</button>
      </div>
      <div class="ocr-guard" data-overwrite-confirm hidden>
        <p data-confirm-message></p>
        <div class="actions-row">
          <button type="button" class="button primary" data-ocr-skip-edited hidden>교정본 제외하고 인식</button>
          <button type="button" class="button secondary" data-ocr-replace-edited>교체하고 다시 인식</button>
          <button type="button" class="button quiet" data-ocr-cancel-confirm>취소</button>
        </div>
      </div>
      <div class="ocr-guard" data-ocr-recovery hidden>
        <p data-ocr-recovery-summary></p>
        <div class="actions-row">
          <button type="button" class="button primary" data-ocr-resume hidden>남은 페이지 이어서 인식</button>
          <button type="button" class="button secondary" data-ocr-apply-partial hidden>완료한 결과 적용</button>
        </div>
      </div>
      <div class="ocr-guard" data-ocr-discard-confirm hidden>
        <p data-ocr-discard-message></p>
        <div class="actions-row">
          <button type="button" class="button danger" data-ocr-discard-results>결과 버리기</button>
          <button type="button" class="button quiet" data-ocr-keep-results>결과 유지</button>
        </div>
      </div>
      <div class="ocr-guard" data-conflict-panel hidden>
        <p data-conflict-message></p>
        <div class="actions-row">
          <button type="button" class="button primary" data-conflict-reapply>최신 버전에 다시 적용</button>
          <button type="button" class="button secondary" data-conflict-preserve>새 문서로 따로 보관</button>
          <button type="button" class="button quiet" data-conflict-cancel>계속 편집</button>
        </div>
      </div>
      <progress max="1" value="0" aria-label="문자 인식 진행률" hidden></progress>
      <p class="inline-message" role="status" aria-busy="false"></p>
      <button type="button" class="button secondary" data-ocr-diagnostics hidden>로컬 진단 정보</button>
      <div class="actions-row ocr-photo-actions"><button type="button" class="button secondary" data-photo-toggle aria-expanded="false" aria-controls="ocr-photo-panel">${icon('images')}<span data-photo-toggle-label>현재 페이지 사진 보기</span></button></div>
      <div class="ocr-correction-layout" data-correction-layout>
        <section class="ocr-photo-panel" id="ocr-photo-panel" data-photo-panel hidden aria-labelledby="ocr-photo-title">
          <div class="ocr-photo-header">
            <strong id="ocr-photo-title">현재 페이지 사진</strong>
            <div class="zoom-tools" role="group" aria-label="현재 페이지 사진 확대">
              <button type="button" class="icon-button" data-photo-zoom-out aria-label="사진 축소" disabled>${icon('zoom-out')}</button>
              <span class="zoom-level" data-photo-zoom-level aria-live="polite">100%</span>
              <button type="button" class="icon-button" data-photo-zoom-in aria-label="사진 확대">${icon('zoom-in')}</button>
              <button type="button" class="button secondary zoom-fit-button" data-photo-zoom-fit aria-label="사진 화면 맞춤" disabled>${icon('fit')}화면 맞춤</button>
            </div>
            <div class="zoom-tools" role="group" aria-label="확대한 사진 이동" data-pan-tools hidden>
              <button type="button" class="icon-button" data-photo-pan="up" aria-label="사진 위로 이동" disabled>${icon('up')}</button>
              <button type="button" class="icon-button" data-photo-pan="down" aria-label="사진 아래로 이동" disabled>${icon('down')}</button>
              <button type="button" class="icon-button" data-photo-pan="left" aria-label="사진 왼쪽으로 이동" disabled>${icon('left')}</button>
              <button type="button" class="icon-button" data-photo-pan="right" aria-label="사진 오른쪽으로 이동" disabled>${icon('right')}</button>
            </div>
          </div>
          <div class="ocr-photo-viewport" tabindex="0" role="group" aria-label="현재 페이지 사진 확대 보기" aria-describedby="ocr-photo-hint" data-photo-viewport><img data-photo-image alt="현재 페이지 사진" draggable="false"></div>
          <p class="sr-only" id="ocr-photo-hint">사진 확대 버튼이나 더하기 키로 확대하고, 방향키나 끌기로 이동하며, 0 키나 화면 맞춤 버튼으로 원래 크기로 돌아가세요.</p>
        </section>
        <div class="ocr-correction-text">
          <label class="field">현재 페이지 텍스트<textarea rows="6" placeholder="문자 인식 결과가 여기에 표시됩니다."></textarea></label>
          <div class="actions-row"><button type="button" class="button secondary" data-copy>${icon('copy')}복사</button>
            <button type="button" class="button secondary" data-text-save>텍스트 저장</button>
            <button type="button" class="button quiet" data-text-discard hidden>수정 취소</button></div>
        </div>
      </div>
      <section class="preserved-ocr" data-preserved-panel hidden aria-labelledby="preserved-ocr-title">
        <div class="preserved-ocr-header">
          <strong id="preserved-ocr-title">보존된 교정 텍스트</strong>
          <p data-preserved-note></p>
        </div>
        <pre class="preserved-ocr-text" data-preserved-text></pre>
        <div class="actions-row">
          <button type="button" class="button secondary" data-restore-preserved>교정본 복구</button>
          <button type="button" class="button quiet" data-dismiss-preserved>보관본 삭제</button>
        </div>
      </section>
    </form>`, () => {
    window.removeEventListener('beforeunload', warnBeforeUnload);
    cleanupPhotoView();
    activeController?.abort();
    if (updated) onSaved();
  });

  const form = dialog.querySelector('form');
  const submitButton = form.querySelector('button[type="submit"]');
  const cancelOcrButton = dialog.querySelector('[data-ocr-cancel]');
  const confirmPanel = dialog.querySelector('[data-overwrite-confirm]');
  const confirmMessage = dialog.querySelector('[data-confirm-message]');
  const skipEditedButton = dialog.querySelector('[data-ocr-skip-edited]');
  const replaceEditedButton = dialog.querySelector('[data-ocr-replace-edited]');
  const cancelConfirmButton = dialog.querySelector('[data-ocr-cancel-confirm]');
  const recoveryPanel = dialog.querySelector('[data-ocr-recovery]');
  const recoverySummary = dialog.querySelector('[data-ocr-recovery-summary]');
  const resumeButton = dialog.querySelector('[data-ocr-resume]');
  const applyPartialButton = dialog.querySelector('[data-ocr-apply-partial]');
  const discardPanel = dialog.querySelector('[data-ocr-discard-confirm]');
  const discardMessage = dialog.querySelector('[data-ocr-discard-message]');
  const discardResultsButton = dialog.querySelector('[data-ocr-discard-results]');
  const keepResultsButton = dialog.querySelector('[data-ocr-keep-results]');
  let pendingDiscardAction = null;
  const progress = dialog.querySelector('progress');
  const status = dialog.querySelector('.inline-message');
  const ocrDiagnosticsButton = dialog.querySelector('[data-ocr-diagnostics]');
  ocrDiagnosticsButton.addEventListener('click', openDiagnostics);
  const textarea = dialog.querySelector('textarea');
  const saveButton = dialog.querySelector('[data-text-save]');
  const discard = dialog.querySelector('[data-text-discard]');
  const copy = dialog.querySelector('[data-copy]');
  const conflictPanel = dialog.querySelector('[data-conflict-panel]');
  const conflictMessage = dialog.querySelector('[data-conflict-message]');
  const conflictReapplyButton = dialog.querySelector('[data-conflict-reapply]');
  const conflictPreserveButton = dialog.querySelector('[data-conflict-preserve]');
  const conflictCancelButton = dialog.querySelector('[data-conflict-cancel]');
  const preservedPanel = dialog.querySelector('[data-preserved-panel]');
  const preservedNote = dialog.querySelector('[data-preserved-note]');
  const preservedText = dialog.querySelector('[data-preserved-text]');
  const restoreButton = dialog.querySelector('[data-restore-preserved]');
  const dismissButton = dialog.querySelector('[data-dismiss-preserved]');
  const photoToggle = dialog.querySelector('[data-photo-toggle]');
  const photoToggleLabel = dialog.querySelector('[data-photo-toggle-label]');
  const photoPanel = dialog.querySelector('[data-photo-panel]');
  const photoViewport = dialog.querySelector('[data-photo-viewport]');
  const photoImage = dialog.querySelector('[data-photo-image]');
  const photoZoomLevel = dialog.querySelector('[data-photo-zoom-level]');
  const photoZoomOutButton = dialog.querySelector('[data-photo-zoom-out]');
  const photoZoomInButton = dialog.querySelector('[data-photo-zoom-in]');
  const photoZoomFitButton = dialog.querySelector('[data-photo-zoom-fit]');
  const photoPanButtons = [...dialog.querySelectorAll('[data-photo-pan]')];
  const photoPanTools = dialog.querySelector('[data-pan-tools]');
  let savedText = loadSavedText();
  const hasDraft = () => normalizeCorrection(textarea.value) !== savedText;
  const ocrResourceStatus = dialog.querySelector('[data-ocr-resource-status]');
  const prepareOcrButton = dialog.querySelector('[data-prepare-ocr]');
  let ocrResourceState = 'checking';
  let ocrResourceRequest = 0;
  let photoOpen = false;
  let photoSource = undefined;
  let photoBlob = null;
  let photoUrl = '';
  let photoZoom = { scale: 1, x: 0, y: 0 };
  let photoPanDrag = null;
  let lastTextareaSelection = null;
  let textareaWasLastFocusedControl = false;
  let photoReturnFocus = false;
  let photoReturnSelection = null;
  const photoPanStep = 56;
  const photoPinch = createPinchController({
    getState: () => photoZoom,
    getCenter: () => {
      const rect = photoViewport?.getBoundingClientRect();
      return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : undefined;
    },
    apply: ({ scale, x, y }) => {
      photoZoom.scale = scale;
      photoZoom.x = x;
      photoZoom.y = y;
      applyPhotoZoom();
    },
  });

  function captureTextareaSelection() {
    if (typeof textarea.selectionStart !== 'number' || typeof textarea.selectionEnd !== 'number') return lastTextareaSelection;
    return { start: textarea.selectionStart, end: textarea.selectionEnd, direction: textarea.selectionDirection || undefined, value: textarea.value };
  }

  function rememberTextareaSelection() {
    const captured = captureTextareaSelection();
    if (!captured) return;
    lastTextareaSelection = captured;
    if (photoOpen) {
      photoReturnFocus = true;
      photoReturnSelection = captured;
    }
  }

  function handleTextareaSelectionChange() {
    if (document.activeElement === textarea) rememberTextareaSelection();
  }

  function applyPhotoZoom() {
    if (!photoImage || !photoViewport) return;
    photoZoom.scale = clampZoom(photoZoom.scale);
    if (photoZoom.scale <= 1) {
      photoZoom.scale = 1;
      photoZoom.x = 0;
      photoZoom.y = 0;
    } else if (photoOpen && photoImage.offsetWidth && photoImage.offsetHeight && photoViewport.clientWidth && photoViewport.clientHeight) {
      const style = getComputedStyle(photoViewport);
      const pan = clampedPan(photoZoom, {
        contentWidth: photoImage.offsetWidth,
        contentHeight: photoImage.offsetHeight,
        viewportWidth: photoViewport.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        viewportHeight: photoViewport.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
        scale: photoZoom.scale,
      });
      photoZoom.x = pan.x;
      photoZoom.y = pan.y;
    }
    photoImage.style.transform = photoZoom.scale === 1 ? '' : `translate(${photoZoom.x}px, ${photoZoom.y}px) scale(${photoZoom.scale})`;
    photoViewport.classList.toggle('zoomed', photoZoom.scale > 1);
    photoZoomLevel.textContent = formatZoom(photoZoom.scale);
    const busy = operationBusy();
    const activeElement = document.activeElement;
    const shouldRelocateFocus = !busy && photoZoom.scale <= 1 && activeElement
      && (photoPanTools?.contains(activeElement) || activeElement === photoZoomOutButton || activeElement === photoZoomFitButton);
    if (photoPanTools && !photoPinch.active()) photoPanTools.hidden = photoZoom.scale <= 1;
    photoToggle.disabled = busy || !photoBlob;
    photoZoomOutButton.disabled = busy || photoZoom.scale <= 1;
    photoZoomInButton.disabled = busy || photoZoom.scale >= maxZoom;
    photoZoomFitButton.disabled = busy || photoZoom.scale <= 1;
    for (const button of photoPanButtons) button.disabled = busy || photoZoom.scale <= 1;
    if (shouldRelocateFocus) {
      const target = !photoZoomInButton.disabled ? photoZoomInButton : photoViewport;
      target.focus?.({ preventScroll: true });
    }
  }

  function syncPhotoImage() {
    const sourcePage = livePage ?? page;
    const source = sourcePage?.image ?? null;
    if (source !== photoSource) {
      photoSource = source;
      if (photoUrl) URL.revokeObjectURL(photoUrl);
      photoBlob = source instanceof Blob ? source : null;
      photoUrl = photoBlob ? URL.createObjectURL(photoBlob) : '';
      photoZoom = { scale: 1, x: 0, y: 0 };
      photoPinch.reset();
      photoPanDrag = null;
      photoViewport.classList.remove('dragging');
    }
    if (photoUrl) photoImage.src = photoUrl;
    else photoImage.removeAttribute('src');
    const width = Number(sourcePage?.width);
    const height = Number(sourcePage?.height);
    if (Number.isFinite(width) && width > 0) photoImage.width = width;
    else photoImage.removeAttribute('width');
    if (Number.isFinite(height) && height > 0) photoImage.height = height;
    else photoImage.removeAttribute('height');
    const number = docIndexById.get(page.id);
    photoImage.alt = number ? `${number}페이지 사진` : '현재 페이지 사진';
    applyPhotoZoom();
  }

  function cleanupPhotoView() {
    window.removeEventListener('resize', handlePhotoResize);
    document.removeEventListener('selectionchange', handleTextareaSelectionChange);
    photoPinch.reset();
    photoPanDrag = null;
    if (photoUrl) URL.revokeObjectURL(photoUrl);
    photoUrl = '';
    photoBlob = null;
    photoSource = undefined;
  }

  function openPhotoPanel() {
    if (photoOpen) return;
    syncPhotoImage();
    if (!photoBlob) return;
    const wasFocused = textareaWasLastFocusedControl || document.activeElement === textarea;
    if (wasFocused) {
      photoReturnFocus = true;
      photoReturnSelection = captureTextareaSelection() ?? lastTextareaSelection;
    } else {
      photoReturnFocus = false;
      photoReturnSelection = null;
    }
    photoOpen = true;
    photoPanel.hidden = false;
    dialog.classList.add('ocr-photo-open');
    photoToggle.setAttribute('aria-expanded', 'true');
    photoToggleLabel.textContent = '현재 페이지 사진 숨기기';
    applyPhotoZoom();
  }

  function closePhotoPanel() {
    if (!photoOpen) return;
    const liveSelection = captureTextareaSelection();
    const targetSelection = photoReturnSelection?.value === textarea.value ? photoReturnSelection : liveSelection;
    const restoreFocus = photoReturnFocus;
    const focusInsidePhotoPanel = photoPanel.contains(document.activeElement);
    photoOpen = false;
    photoPanel.hidden = true;
    dialog.classList.remove('ocr-photo-open');
    photoToggle.setAttribute('aria-expanded', 'false');
    photoToggleLabel.textContent = '현재 페이지 사진 보기';
    photoPinch.reset();
    photoPanDrag = null;
    photoViewport.classList.remove('dragging');
    photoReturnFocus = false;
    photoReturnSelection = null;
    if (restoreFocus && dialog.open) {
      textarea.focus();
      if (targetSelection) {
        try {
          textarea.setSelectionRange(targetSelection.start, targetSelection.end, targetSelection.direction || 'none');
        } catch {
        }
        lastTextareaSelection = {
          start: textarea.selectionStart,
          end: textarea.selectionEnd,
          direction: textarea.selectionDirection || undefined,
          value: textarea.value,
        };
      }
    } else if (focusInsidePhotoPanel && dialog.open && !photoToggle.disabled) {
      photoToggle.focus();
    }
  }

  function setPhotoZoom(scale) {
    photoZoom.scale = clampZoom(scale);
    applyPhotoZoom();
  }

  function panPhotoZoom(dx, dy) {
    if (photoZoom.scale <= 1) return;
    photoZoom.x += dx;
    photoZoom.y += dy;
    applyPhotoZoom();
  }

  function handlePhotoResize() {
    if (photoOpen) applyPhotoZoom();
  }

  function handlePhotoKeydown(event) {
    if (event.target !== event.currentTarget || operationBusy()) return;
    const directions = { ArrowUp: [0, -photoPanStep], ArrowDown: [0, photoPanStep], ArrowLeft: [-photoPanStep, 0], ArrowRight: [photoPanStep, 0] };
    const direction = directions[event.key];
    if (direction) {
      event.preventDefault();
      panPhotoZoom(direction[0], direction[1]);
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      setPhotoZoom(nextZoom(photoZoom.scale, 1));
    } else if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      setPhotoZoom(nextZoom(photoZoom.scale, -1));
    } else if (event.key === '0') {
      event.preventDefault();
      setPhotoZoom(1);
    }
  }

  function startPhotoPan(event) {
    if (operationBusy() || event.target.closest?.('button')) return;
    if (photoPinch.down(event)) {
      photoPanDrag = null;
      photoViewport.classList.remove('dragging');
      return;
    }
    if (photoPinch.active() || photoZoom.scale <= 1 || event.button !== 0) return;
    photoPanDrag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, originX: photoZoom.x, originY: photoZoom.y };
    photoViewport.setPointerCapture?.(event.pointerId);
    photoViewport.classList.add('dragging');
  }

  function movePhotoPan(event) {
    if (photoPinch.move(event)) return;
    if (!photoPanDrag || event.pointerId !== photoPanDrag.pointerId) return;
    photoZoom.x = photoPanDrag.originX + event.clientX - photoPanDrag.startX;
    photoZoom.y = photoPanDrag.originY + event.clientY - photoPanDrag.startY;
    applyPhotoZoom();
  }

  function endPhotoPan(event) {
    photoPinch.up(event);
    if (!photoPinch.pointerCount()) applyPhotoZoom();
    if (!photoPanDrag || event.pointerId !== photoPanDrag.pointerId) return;
    photoViewport.classList.remove('dragging');
    photoPanDrag = null;
  }

  photoToggle.addEventListener('click', () => {
    if (photoOpen) closePhotoPanel();
    else openPhotoPanel();
  });
  photoZoomInButton.addEventListener('click', () => setPhotoZoom(nextZoom(photoZoom.scale, 1)));
  photoZoomOutButton.addEventListener('click', () => setPhotoZoom(nextZoom(photoZoom.scale, -1)));
  photoZoomFitButton.addEventListener('click', () => setPhotoZoom(1));
  for (const button of photoPanButtons) {
    button.addEventListener('click', () => {
      const directions = { up: [0, -photoPanStep], down: [0, photoPanStep], left: [-photoPanStep, 0], right: [photoPanStep, 0] };
      const direction = directions[button.dataset.photoPan];
      if (direction) panPhotoZoom(direction[0], direction[1]);
    });
  }
  photoViewport.addEventListener('keydown', handlePhotoKeydown);
  photoViewport.addEventListener('pointerdown', startPhotoPan);
  photoViewport.addEventListener('pointermove', movePhotoPan);
  photoViewport.addEventListener('pointerup', endPhotoPan);
  photoViewport.addEventListener('pointercancel', endPhotoPan);
  photoViewport.addEventListener('wheel', (event) => {
    if (operationBusy() || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    const deltaY = normalizeWheelDelta(event.deltaY, event.deltaMode, window.innerHeight || 400);
    setPhotoZoom(photoZoom.scale * Math.exp(-deltaY * 0.0015));
  }, { passive: false });
  photoImage.addEventListener('load', () => {
    if (photoOpen) applyPhotoZoom();
  });
  textarea.addEventListener('focus', () => {
    textareaWasLastFocusedControl = true;
    rememberTextareaSelection();
  });
  textarea.addEventListener('select', rememberTextareaSelection);
  textarea.addEventListener('click', rememberTextareaSelection);
  textarea.addEventListener('keyup', rememberTextareaSelection);
  textarea.addEventListener('input', rememberTextareaSelection);
  document.addEventListener('selectionchange', handleTextareaSelectionChange);
  dialog.addEventListener('focusin', (event) => {
    if (event.target !== textarea && event.target !== photoToggle && !photoPanel.contains(event.target)) textareaWasLastFocusedControl = false;
  });
  window.addEventListener('resize', handlePhotoResize);

  function loadSavedText() {
    textarea.value = livePage?.ocr?.text ?? '';
    return normalizeCorrection(textarea.value);
  }

  function operationBusy() {
    return busyOperation || Boolean(activeController);
  }

  function syncBeforeUnload() {
    const shouldWarnUnload = hasDraft() || Boolean(activeController) || hasUnappliedOcrResults(pendingSession);
    if (dialog.open && shouldWarnUnload) window.addEventListener('beforeunload', warnBeforeUnload);
    else window.removeEventListener('beforeunload', warnBeforeUnload);
  }

  function sync() {
    const busy = operationBusy();
    setBusy(dialog, busy);
    for (const control of form.elements) control.disabled = busy;
    const running = Boolean(activeController);
    cancelOcrButton.hidden = !running;
    cancelOcrButton.disabled = !running || activeController.signal.aborted;
    const dirty = hasDraft();
    syncBeforeUnload();
    saveButton.disabled = busy || !dirty;
    discard.hidden = !dirty;
    copy.disabled = busy || !textarea.value.trim();
    restoreButton.disabled = busy || dirty;
    applyPartialButton.disabled = busy || dirty;
    resumeButton.disabled = busy || dirty;
    applyOcrResourceState();
    applyPhotoZoom();
  }

  function showDiagnosticsButton(error) {
    if (!isLibraryConflict(error)) ocrDiagnosticsButton.hidden = false;
  }

  function beginBusyOperation() {
    busyOperation = true;
    ocrDiagnosticsButton.hidden = true;
    sync();
  }

  function finishBusyOperation() {
    busyOperation = false;
    sync();
  }

  let conflictAction = null;

  function clearConflict() {
    conflictAction = null;
    conflictPanel.hidden = true;
    conflictMessage.textContent = '';
  }

  function showConflict(error, action) {
    conflictAction = action;
    conflictMessage.textContent = message(error, '다른 탭에서 문서가 변경됐어요.');
    conflictPanel.hidden = false;
    conflictReapplyButton.hidden = error.code !== 'changed' || typeof reload !== 'function';
    conflictPreserveButton.hidden = typeof saveAsNew !== 'function';
    (conflictReapplyButton.hidden ? conflictPreserveButton : conflictReapplyButton).focus({ preventScroll: true });
  }

  function noteSavedUpdates(updates) {
    updated = true;
    for (const [id, patch] of updates) {
      const existing = pagesById.get(id);
      if (existing) pagesById.set(id, applyOcrPatch(existing, patch));
    }
    livePage = pagesById.get(page.id) ?? livePage;
  }

  async function saveUpdates(updates) {
    await save(updates);
    noteSavedUpdates(updates);
  }

  function syncScopeOptions() {
    const scopeSelect = form.elements.scope;
    const allOption = scopeSelect.querySelector('option[value="all"]');
    const multiPage = currentPages.length > 1;
    if (multiPage && !allOption) {
      const option = document.createElement('option');
      option.value = 'all';
      option.textContent = allPagesLabel;
      scopeSelect.append(option);
    } else if (!multiPage && allOption) {
      if (scopeSelect.value === 'all') {
        scopeSelect.value = 'current';
        clearConfirm();
      }
      allOption.remove();
    }
  }

  function reloadSnapshot(latest) {
    const clean = !hasDraft();
    currentPages = latest.pages;
    pagesById.clear();
    docIndexById.clear();
    currentPages.forEach((item, index) => {
      pagesById.set(item.id, item);
      docIndexById.set(item.id, index + 1);
    });
    livePage = pagesById.get(page.id) ?? livePage;
    savedText = normalizeCorrection(livePage?.ocr?.text ?? '');
    if (clean) textarea.value = livePage?.ocr?.text ?? '';
    syncScopeOptions();
    syncPreservedPanel();
    syncPhotoImage();
  }

  function applyOcrResourceState(progressData) {
    if (!ocrResourceStatus || !prepareOcrButton) return;
    const language = form.elements.language.value;
    if (ocrResourceState === 'preparing') {
      const progressText = progressData && progressData.total ? ` ${progressData.completed}/${progressData.total}` : '';
      ocrResourceStatus.textContent = `${OCR_RESOURCE_LABELS[language] ?? '선택한 언어'} 인식 모델을 내려받는 중이에요.${progressText ? ` (${progressText.trim()})` : ''} 창을 닫지 마세요.`;
    } else if (ocrResourceState === 'checking') {
      ocrResourceStatus.textContent = '인식 모델의 오프라인 준비 상태를 확인하는 중이에요…';
    } else {
      ocrResourceStatus.textContent = describeOcrResourceStatus(language, ocrResourceState, navigator.onLine);
    }
    const showButton = ocrResourceState === 'missing' || ocrResourceState === 'error';
    prepareOcrButton.hidden = !showButton;
    prepareOcrButton.disabled = isBusy(dialog) || !showButton || !navigator.onLine;
  }

  async function refreshOcrResourceStatus() {
    const request = ++ocrResourceRequest;
    const groups = ocrResourceGroups(form.elements.language.value);
    ocrResourceState = 'checking';
    applyOcrResourceState();
    const result = await queryOptionalResources(groups).catch(() => ({ state: 'unavailable' }));
    if (request !== ocrResourceRequest || !dialog.isConnected) return;
    ocrResourceState = result?.state === 'ready' ? 'ready' : result?.state === 'unavailable' ? 'unavailable' : 'missing';
    applyOcrResourceState();
  }

  prepareOcrButton.addEventListener('click', async () => {
    if (isBusy(dialog) || ocrResourceState === 'preparing') return;
    ocrDiagnosticsButton.hidden = true;
    const request = ++ocrResourceRequest;
    const groups = ocrResourceGroups(form.elements.language.value);
    const ownedFocus = focusOptionalResourceStatus(ocrResourceStatus, prepareOcrButton);
    ocrResourceState = 'preparing';
    applyOcrResourceState();
    const result = await prepareOptionalResources(groups, (progressData) => {
      if (request === ocrResourceRequest) applyOcrResourceState(progressData);
    }).catch(() => ({ state: 'error' }));
    if (request !== ocrResourceRequest || !dialog.isConnected) return;
    ocrResourceState = result?.state === 'ready' ? 'ready' : result?.state === 'unavailable' ? 'unavailable' : 'error';
    if (ocrResourceState === 'error') ocrDiagnosticsButton.hidden = false;
    sync();
    if (!operationBusy() && ocrResourceState === 'ready') restoreOptionalResourceFocus(ownedFocus, ocrResourceStatus, submitButton);
    else if (!operationBusy() && ocrResourceState === 'error') restoreOptionalResourceFocus(ownedFocus, ocrResourceStatus, prepareOcrButton);
  });

  function clearConfirm() {
    confirmPanel.hidden = true;
    confirmMessage.textContent = '';
  }

  function syncRecoveryPanel() {
    if (!pendingSession || pendingSession.resultsByPageId.size === 0) {
      recoveryPanel.hidden = true;
      recoverySummary.textContent = '';
      resumeButton.hidden = true;
      applyPartialButton.hidden = true;
      return;
    }
    const completedPages = pendingSession.pages.filter((item) => pendingSession.resultsByPageId.has(item.id));
    const unappliedPages = completedPages.filter((item) => !pendingSession.appliedIds.has(item.id));
    const remainingPages = pendingSession.pages.filter((item) => !pendingSession.resultsByPageId.has(item.id));
    if (!remainingPages.length && !unappliedPages.length) {
      recoveryPanel.hidden = true;
      recoverySummary.textContent = '';
      resumeButton.hidden = true;
      applyPartialButton.hidden = true;
      return;
    }
    const completedRange = formatPageRanges(completedPages.map((item) => docIndexById.get(item.id)).filter(Boolean));
    const failedNumber = pendingSession.failedPageId ? docIndexById.get(pendingSession.failedPageId) : null;
    if (pendingSession.outcome === 'applied') {
      recoverySummary.textContent = `${completedRange} 결과를 적용했어요. 남은 ${remainingPages.length}장을 이어서 인식할 수 있어요.`;
    } else if (pendingSession.outcome === 'save-error') {
      recoverySummary.textContent = remainingPages.length === 0
        ? `총 ${pendingSession.pages.length}장 중 ${completedRange} 인식 완료, 저장 실패`
        : `총 ${pendingSession.pages.length}장 중 ${completedRange} 완료, 결과 저장 실패`;
    } else if (pendingSession.outcome === 'aborted') {
      recoverySummary.textContent = `총 ${pendingSession.pages.length}장 중 ${completedRange} 완료, ${failedNumber ? `${failedNumber}페이지에서 ` : ''}중단됨`;
    } else {
      recoverySummary.textContent = `총 ${pendingSession.pages.length}장 중 ${completedRange} 완료, ${failedNumber ? `${failedNumber}페이지에서 ` : ''}실패함`;
    }
    resumeButton.hidden = remainingPages.length === 0;
    resumeButton.textContent = `남은 ${remainingPages.length}장 이어서 인식`;
    applyPartialButton.hidden = unappliedPages.length === 0;
    applyPartialButton.textContent = `완료한 ${unappliedPages.length}장 적용`;
    recoveryPanel.hidden = false;
  }

  function clearRecovery() {
    pendingSession = null;
    syncRecoveryPanel();
    syncBeforeUnload();
  }

  function clearDiscardConfirm() {
    pendingDiscardAction = null;
    discardPanel.hidden = true;
    discardMessage.textContent = '';
  }

  function keepResultsStatus() {
    if (!pendingSession) return '인식 결과를 유지했어요.';
    const remainingCount = pendingSession.pages.filter((item) => !pendingSession.resultsByPageId.has(item.id)).length;
    return remainingCount > 0
      ? '인식 결과를 유지했어요. 완료한 결과를 적용하거나 남은 페이지를 이어서 인식할 수 있어요.'
      : '인식 결과를 유지했어요. 완료한 결과를 적용할 수 있어요.';
  }

  function focusRecoveryAction() {
    if (!applyPartialButton.hidden && !applyPartialButton.disabled) {
      applyPartialButton.focus({ preventScroll: true });
      return;
    }
    if (!resumeButton.hidden && !resumeButton.disabled) {
      resumeButton.focus({ preventScroll: true });
      return;
    }
    submitButton.focus({ preventScroll: true });
  }

  function showDiscardConfirm(action) {
    const count = unappliedOcrPages(pendingSession).length;
    if (count === 0) return false;
    pendingDiscardAction = action;
    clearConfirm();
    discardMessage.textContent = `아직 적용하지 않은 인식 결과가 ${count}장 있어요. 적용하거나 이어서 인식하려면 결과 유지를 눌러 주세요. 버리면 이 결과는 사라져요.`;
    discardResultsButton.textContent = action.discardLabel;
    discardPanel.hidden = false;
    keepResultsButton.focus({ preventScroll: true });
    return true;
  }

  function syncPreservedPanel() {
    const preserved = livePage?.preservedOcr;
    preservedPanel.hidden = !preserved;
    if (!preserved) {
      preservedNote.textContent = '';
      preservedText.textContent = '';
      return;
    }
    if (preserved.reason === 'mixed') {
      preservedNote.textContent = '이전 작업에서 보관해 둔 교정본들을 합친 내용입니다. 따로 보관되며 검색과 PDF 내보내기에는 자동 포함되지 않습니다.';
    } else {
      const action = preserved.reason === 'edit' ? '이미지를 보정하기'
        : preserved.reason === 'restore' ? '다른 교정본을 복구하기' : '다시 인식하기';
      preservedNote.textContent = `${action} 전에 저장한 교정본입니다. 따로 보관되며 검색과 PDF 내보내기에는 자동 포함되지 않습니다.`;
    }
    preservedText.textContent = preserved.text || '텍스트를 비운 교정본입니다.';
  }

  function targetPages() {
    const list = form.elements.scope.value === 'all' ? currentPages : [page];
    return list.map((item) => pagesById.get(item.id)).filter(Boolean);
  }

  function showConfirm(scope, editedCount, uneditedCount) {
    const hasMixedTargets = scope === 'all' && uneditedCount > 0;
    skipEditedButton.hidden = !hasMixedTargets;
    replaceEditedButton.textContent = hasMixedTargets ? '교정본도 교체' : '교체하고 다시 인식';
    replaceEditedButton.className = hasMixedTargets ? 'button secondary' : 'button primary';
    confirmMessage.textContent = hasMixedTargets
      ? `저장한 교정본이 있는 페이지가 ${editedCount}장 있어요. 교정본을 유지한 채 나머지 ${uneditedCount}장만 인식할까요?`
      : scope === 'all'
        ? `선택한 ${editedCount}장에 모두 저장한 교정본이 있어요. 다시 인식하면 새 결과로 바뀌며 이전 교정본은 따로 보관됩니다.`
        : '현재 페이지에 저장한 교정본이 있어요. 다시 인식하면 새 결과로 바뀌며 이전 교정본은 아래에 따로 보관됩니다.';
    confirmPanel.hidden = false;
    (hasMixedTargets ? skipEditedButton : replaceEditedButton).focus();
  }

  async function applySave(updates, kind, targetIds) {
    try {
      await saveUpdates(updates);
    } catch (error) {
      if (isLibraryConflict(error)) showConflict(error, { updates, kind, targetIds });
      throw error;
    }
  }

  async function commitOcrResults(targetList, resultsMap) {
    const updates = new Map();
    const targetIds = [];
    let keptEmptyCount = 0;
    let replacedEditedCount = 0;
    let anyRecognized = false;
    for (const item of targetList) {
      const prev = pagesById.get(item.id);
      const result = resultsMap.get(item.id);
      if (!prev || !result) continue;
      targetIds.push(prev.id);
      const hasText = Boolean(result.text.trim());
      if (hasText) anyRecognized = true;
      if (isEditedOcr(prev.ocr)) {
        if (!hasText) {
          keptEmptyCount += 1;
          continue;
        }
        replacedEditedCount += 1;
        updates.set(prev.id, {
          ocr: { ...result, edited: false },
          preservedOcr: mergePreservedOcr(prev.preservedOcr, preservedEditedOcr(prev.ocr, 'recognize', undefined, pageSpatialFingerprint(prev))),
        });
      } else {
        updates.set(prev.id, { ocr: { ...result, edited: false } });
      }
    }
    if (updates.size > 0) await applySave(updates, 'session', targetIds);
    savedText = loadSavedText();
    syncPreservedPanel();
    return { keptEmptyCount, replacedEditedCount, anyRecognized };
  }

  function completionMessage(session, summary) {
    const keptEmptyCount = (session.keptEmptyCount ?? 0) + summary.keptEmptyCount;
    const replacedEditedCount = (session.replacedEditedCount ?? 0) + summary.replacedEditedCount;
    const anyRecognized = session.pages.some((item) => Boolean(session.resultsByPageId.get(item.id)?.text?.trim()));
    if (keptEmptyCount > 0) {
      return anyRecognized
        ? '문자 인식을 완료했어요. 글자가 없는 페이지의 교정 텍스트는 유지했어요.'
        : '읽을 수 있는 글자가 없어 저장한 교정 텍스트를 유지했어요.';
    }
    if (session.skippedCount > 0) {
      return anyRecognized
        ? `교정본 ${session.skippedCount}장을 제외하고 문자 인식을 완료했어요.`
        : `교정본 ${session.skippedCount}장을 유지했어요. 나머지 페이지에서 읽을 수 있는 글자가 없어요.`;
    }
    if (replacedEditedCount > 0) {
      return '문자 인식을 완료했어요. 교체된 교정본은 해당 페이지의 문자 인식 창에서 복구할 수 있어요.';
    }
    return anyRecognized
      ? '문자 인식을 완료했어요.'
      : '읽을 수 있는 글자가 없어요. 더 선명한 사진으로 다시 스캔해 주세요.';
  }

  function failureMessageWithCompleted(session, failedTarget, aborted, error) {
    const completedNumbers = session.pages
      .filter((item) => session.resultsByPageId.has(item.id))
      .map((item) => docIndexById.get(item.id))
      .filter(Boolean);
    const completedRange = formatPageRanges(completedNumbers);
    const failedNumber = failedTarget ? docIndexById.get(failedTarget.id) : null;
    const remainingCount = session.pages.filter((item) => !session.resultsByPageId.has(item.id)).length;
    const failedLabel = failedNumber ? `${failedNumber}페이지에서` : '중간에';
    if (aborted) {
      return `총 ${session.pages.length}장 중 ${completedRange} 인식을 완료했고, ${failedLabel} 중단됐어요. 완료한 결과를 적용하거나 남은 ${remainingCount}장을 이어서 인식할 수 있어요.`;
    }
    const detail = message(error, '문자 인식을 완료하지 못했어요.');
    return `총 ${session.pages.length}장 중 ${completedRange} 인식을 완료했고, ${failedLabel} 실패했어요. (${detail})`;
  }

  function failureMessageWithoutCompleted(session, failedTarget, aborted, error) {
    const failedNumber = failedTarget ? docIndexById.get(failedTarget.id) : null;
    if (aborted) {
      return session.pages.length > 1 && failedNumber
        ? `총 ${session.pages.length}장 중 ${failedNumber}페이지에서 문자 인식을 중단했어요.`
        : '문자 인식을 중단했어요.';
    }
    const detail = message(error, '문자 인식을 완료하지 못했어요. 잠시 후 다시 시도해 주세요.');
    if (session.pages.length > 1 && failedNumber) {
      return `총 ${session.pages.length}장 중 ${failedNumber}페이지에서 실패했어요. (${detail})`;
    }
    return detail;
  }

  function abortActiveRecognition() {
    if (!activeController || activeController.signal.aborted) return;
    activeController.abort();
    cancelOcrButton.disabled = true;
    status.textContent = '문자 인식을 중단하는 중…';
  }

  async function executeRecognitionSession() {
    const session = pendingSession;
    if (!session) return;
    const remainingPages = session.pages.filter((item) => !session.resultsByPageId.has(item.id));
    if (!remainingPages.length) return;
    const completedBefore = session.resultsByPageId.size;
    const totalSessionPages = session.pages.length;
    const controller = new AbortController();
    activeController = controller;
    clearConfirm();
    clearDiscardConfirm();
    recoveryPanel.hidden = true;
    beginBusyOperation();
    cancelOcrButton.focus({ preventScroll: true });
    progress.hidden = false;
    progress.value = completedBefore / totalSessionPages;
    status.textContent = completedBefore > 0 ? '남은 페이지 문자를 인식하는 중…' : '문자 인식기를 여는 중…';
    let completedInRun = 0;
    let lastProgressBucket = -1;
    let recognitionCompleted = false;
    try {
      const { recognizePages } = await import('../output.js');
      if (controller.signal.aborted) throw new DOMException('문자 인식을 중단했어요.', 'AbortError');
      await recognizePages(
        remainingPages.map((item) => item.image),
        session.language,
        (value) => {
          const overall = (completedBefore + value * remainingPages.length) / totalSessionPages;
          progress.value = overall;
          const percent = Math.round(overall * 100);
          const bucket = Math.floor(percent / 25);
          if (bucket >= 1 && bucket > lastProgressBucket) {
            lastProgressBucket = bucket;
            status.textContent = `글자를 읽는 중… ${percent}%`;
          }
        },
        (index, pageResult) => {
          const target = remainingPages[index];
          if (target) {
            session.resultsByPageId.set(target.id, pageResult);
            completedInRun = index + 1;
          }
        },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) throw new DOMException('문자 인식을 중단했어요.', 'AbortError');
      if (!dialog.open) return;
      recognitionCompleted = true;
      activeController = null;
      sync();
      status.textContent = '인식 결과를 저장하는 중…';
      const unappliedPages = session.pages.filter((item) => !session.appliedIds.has(item.id));
      const summary = await commitOcrResults(unappliedPages, session.resultsByPageId);
      pendingSession = null;
      status.textContent = completionMessage(session, summary);
    } catch (error) {
      if (!dialog.open) return;
      if (recognitionCompleted) {
        session.failedPageId = null;
        session.outcome = 'save-error';
        showDiagnosticsButton(error);
        status.textContent = '인식은 완료했지만 저장하지 못했어요. 완료한 결과를 적용하거나 다시 저장해 주세요.';
      } else {
        const aborted = error?.name === 'AbortError' || controller.signal.aborted;
        if (!aborted) {
          recordOcrFailure(error);
          ocrDiagnosticsButton.hidden = false;
        }
        const failedTarget = remainingPages[completedInRun] ?? remainingPages[0];
        session.failedPageId = failedTarget?.id ?? null;
        session.outcome = aborted ? 'aborted' : 'error';
        if (session.resultsByPageId.size === 0) {
          pendingSession = null;
          status.textContent = failureMessageWithoutCompleted(session, failedTarget, aborted, error);
        } else {
          status.textContent = failureMessageWithCompleted(session, failedTarget, aborted, error);
        }
      }
    } finally {
      const focusCancel = document.activeElement === cancelOcrButton || document.activeElement === document.body;
      activeController = null;
      progress.hidden = true;
      syncRecoveryPanel();
      finishBusyOperation();
      if (dialog.open && focusCancel) {
        const nextFocus = !conflictPanel.hidden
          ? (conflictReapplyButton.hidden ? conflictPreserveButton : conflictReapplyButton)
          : !resumeButton.hidden && !resumeButton.disabled
            ? resumeButton
            : !applyPartialButton.hidden && !applyPartialButton.disabled
              ? applyPartialButton
              : submitButton;
        nextFocus.focus({ preventScroll: true });
      }
    }
  }

  async function runRecognition(skipEdited) {
    if (isBusy(dialog)) return;
    if (hasUnappliedOcrResults(pendingSession)) {
      clearConfirm();
      showDiscardConfirm({
        discardLabel: '버리고 새로 인식',
        proceed: async () => {
          clearRecovery();
          await startRecognition(skipEdited);
        },
        cancel: () => {
          status.textContent = keepResultsStatus();
          focusRecoveryAction();
        },
      });
      return;
    }
    await startRecognition(skipEdited);
  }

  async function startRecognition(skipEdited) {
    if (isBusy(dialog)) return;
    if (hasDraft()) { status.textContent = '수정한 텍스트를 먼저 저장해 주세요.'; clearConfirm(); return; }
    clearConfirm();
    const language = form.elements.language.value;
    const scope = form.elements.scope.value;
    const targets = targetPages();
    const pages = skipEdited ? targets.filter((item) => !isEditedOcr(item.ocr)) : targets;
    if (!pages.length) {
      status.textContent = '인식할 페이지가 없어요. 문서를 다시 열어 페이지를 선택해 주세요.';
      return;
    }
    pendingSession = {
      language,
      scope,
      skipEdited,
      skippedCount: targets.length - pages.length,
      pages,
      resultsByPageId: new Map(),
      appliedIds: new Set(),
      keptEmptyCount: 0,
      replacedEditedCount: 0,
      failedPageId: null,
      outcome: null,
    };
    await executeRecognitionSession();
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (isBusy(dialog)) return;
    if (hasDraft()) { status.textContent = '수정한 텍스트를 먼저 저장해 주세요.'; clearConfirm(); return; }
    const scope = form.elements.scope.value;
    const targets = targetPages();
    if (!targets.length) {
      clearConfirm();
      status.textContent = '인식할 페이지가 없어요. 문서를 다시 열어 페이지를 선택해 주세요.';
      return;
    }
    const editedTargets = targets.filter((item) => isEditedOcr(item.ocr));
    if (editedTargets.length > 0) {
      showConfirm(scope, editedTargets.length, targets.length - editedTargets.length);
      return;
    }
    await runRecognition(false);
  });

  cancelOcrButton.addEventListener('click', abortActiveRecognition);
  resumeButton.addEventListener('click', async () => {
    if (isBusy(dialog) || !pendingSession || hasDraft()) return;
    await executeRecognitionSession();
  });
  async function applyPartialResults() {
    if (isBusy(dialog) || !pendingSession || hasDraft()) return;
    const session = pendingSession;
    const unappliedPages = session.pages.filter((item) => session.resultsByPageId.has(item.id) && !session.appliedIds.has(item.id));
    if (!unappliedPages.length) return;
    clearDiscardConfirm();
    beginBusyOperation();
    try {
      const summary = await commitOcrResults(unappliedPages, session.resultsByPageId);
      for (const item of unappliedPages) session.appliedIds.add(item.id);
      session.keptEmptyCount += summary.keptEmptyCount;
      session.replacedEditedCount += summary.replacedEditedCount;
      const remainingCount = session.pages.filter((item) => !session.resultsByPageId.has(item.id)).length;
      if (remainingCount === 0) {
        pendingSession = null;
        status.textContent = completionMessage(session, summary);
      } else {
        session.outcome = 'applied';
        const appliedRange = formatPageRanges(unappliedPages.map((item) => docIndexById.get(item.id)).filter(Boolean));
        status.textContent = summary.keptEmptyCount > 0
          ? `완료한 ${appliedRange} 결과를 적용했어요. 글자가 없는 페이지의 교정 텍스트는 유지했고, 남은 ${remainingCount}장을 이어서 인식할 수 있어요.`
          : `완료한 ${appliedRange} 결과를 적용했어요. 남은 ${remainingCount}장을 이어서 인식할 수 있어요.`;
      }
    } catch (error) {
      session.failedPageId = null;
      session.outcome = 'save-error';
      showDiagnosticsButton(error);
      status.textContent = message(error, '완료한 결과를 저장하지 못했어요.');
    } finally {
      syncRecoveryPanel();
      finishBusyOperation();
      if (dialog.open && !conflictPanel.hidden) {
        (conflictReapplyButton.hidden ? conflictPreserveButton : conflictReapplyButton).focus({ preventScroll: true });
      } else if (dialog.open && !resumeButton.hidden && !resumeButton.disabled) {
        resumeButton.focus({ preventScroll: true });
      }
    }
  }
  applyPartialButton.addEventListener('click', () => { void applyPartialResults(); });
  skipEditedButton.addEventListener('click', () => runRecognition(true));
  replaceEditedButton.addEventListener('click', () => runRecognition(false));
  cancelConfirmButton.addEventListener('click', () => {
    clearConfirm();
    status.textContent = '문자 인식을 취소했어요.';
    submitButton.focus();
  });
  discardResultsButton.addEventListener('click', () => {
    const action = pendingDiscardAction;
    clearDiscardConfirm();
    void action?.proceed();
  });
  keepResultsButton.addEventListener('click', () => {
    const action = pendingDiscardAction;
    clearDiscardConfirm();
    if (action?.cancel) action.cancel();
    else {
      status.textContent = keepResultsStatus();
      focusRecoveryAction();
    }
  });
  function handleSettingsChange(select) {
    clearConfirm();
    const isLanguage = select === form.elements.language;
    if (!hasUnappliedOcrResults(pendingSession)) {
      clearRecovery();
      if (isLanguage) void refreshOcrResourceStatus();
      return;
    }
    const session = pendingSession;
    const newValue = select.value;
    select.value = isLanguage ? session.language : session.scope;
    showDiscardConfirm({
      discardLabel: '버리고 설정 변경',
      proceed: () => {
        select.value = newValue;
        clearRecovery();
        status.textContent = '인식 결과를 버리고 설정을 변경했어요.';
        if (isLanguage) void refreshOcrResourceStatus();
        select.focus({ preventScroll: true });
      },
      cancel: () => {
        status.textContent = keepResultsStatus();
        if (isLanguage) void refreshOcrResourceStatus();
        focusRecoveryAction();
      },
    });
  }
  form.elements.scope.addEventListener('change', (event) => handleSettingsChange(event.target));
  form.elements.language.addEventListener('change', (event) => handleSettingsChange(event.target));
  textarea.addEventListener('input', () => {
    clearConfirm();
    clearDiscardConfirm();
    sync();
  });
  dialog.addEventListener('cancel', (event) => {
    if (activeController) {
      event.preventDefault();
      abortActiveRecognition();
      return;
    }
    if (event.defaultPrevented) return;
    if (!discardPanel.hidden) {
      event.preventDefault();
      keepResultsButton.click();
      return;
    }
    if (photoOpen) {
      event.preventDefault();
      closePhotoPanel();
      return;
    }
    if (hasDraft()) {
      event.preventDefault();
      status.textContent = '닫으려면 수정한 텍스트를 저장하거나 수정을 취소해 주세요.';
      textarea.focus();
      return;
    }
    if (!hasUnappliedOcrResults(pendingSession)) return;
    event.preventDefault();
    showDiscardConfirm({
      discardLabel: '버리고 닫기',
      proceed: () => {
        clearRecovery();
        dialog.close();
      },
      cancel: () => {
        status.textContent = keepResultsStatus();
        focusRecoveryAction();
      },
    });
  });
  discard.addEventListener('click', () => {
    clearConfirm();
    clearDiscardConfirm();
    textarea.value = savedText;
    status.textContent = '저장된 텍스트로 되돌렸어요.';
    sync();
  });
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(textarea.value);
      status.textContent = '텍스트를 복사했어요.';
    } catch {
      textarea.focus();
      textarea.select();
      status.textContent = '클립보드에 접근하지 못했어요. 선택한 텍스트를 복사해 주세요.';
    }
  });
  async function saveTextDraft() {
    const next = normalizeCorrection(textarea.value);
    beginBusyOperation();
    try {
      const aligned = alignEditedLines(livePage.ocr?.lines, next);
      await applySave(new Map([[page.id, { ocr: { text: next, lines: aligned.lines, edited: true } }]]), 'text');
      savedText = loadSavedText();
      clearConfirm();
      syncPreservedPanel();
      status.textContent = savedTextStatus(aligned.placement, next, '텍스트를 저장했어요.');
    } catch (error) {
      showDiagnosticsButton(error);
      status.textContent = message(error, '텍스트를 저장하지 못했어요.');
    } finally {
      finishBusyOperation();
    }
  }
  saveButton.addEventListener('click', () => { void saveTextDraft(); });
  async function restorePreservedText() {
    const preserved = livePage.preservedOcr;
    if (!preserved || hasDraft() || isBusy(dialog)) return;
    beginBusyOperation();
    try {
      const current = livePage.ocr;
      const restored = preserved.text ?? '';
      const aligned = alignEditedLines(resolvePreservedLines(preserved, livePage), restored);
      await applySave(new Map([[page.id, {
        ocr: { text: restored, lines: aligned.lines, edited: true },
        preservedOcr: isEditedOcr(current) ? preservedEditedOcr(current, 'restore', undefined, pageSpatialFingerprint(livePage)) : null,
      }]]), 'restore');
      savedText = loadSavedText();
      clearConfirm();
      syncPreservedPanel();
      status.textContent = savedTextStatus(aligned.placement, restored, '보존된 교정 텍스트를 복구했어요.');
    } catch (error) {
      showDiagnosticsButton(error);
      status.textContent = message(error, '보존된 교정 텍스트를 복구하지 못했어요.');
    } finally {
      finishBusyOperation();
    }
  }
  restoreButton.addEventListener('click', () => { void restorePreservedText(); });
  async function dismissPreserved() {
    if (!livePage.preservedOcr || isBusy(dialog)) return;
    beginBusyOperation();
    try {
      await applySave(new Map([[page.id, { preservedOcr: null }]]), 'dismiss');
      syncPreservedPanel();
      status.textContent = '보관된 교정 텍스트를 삭제했어요.';
    } catch (error) {
      showDiagnosticsButton(error);
      status.textContent = message(error, '보관된 교정 텍스트를 삭제하지 못했어요.');
    } finally {
      finishBusyOperation();
    }
  }
  dismissButton.addEventListener('click', () => { void dismissPreserved(); });
  conflictCancelButton.addEventListener('click', () => {
    clearConflict();
    status.textContent = '수정 내용은 그대로 남아 있어요. 다른 탭의 최신 내용은 편집을 마친 뒤 불러옵니다.';
    sync();
  });
  conflictReapplyButton.addEventListener('click', async () => {
    if (!conflictAction || typeof reload !== 'function') return;
    const action = conflictAction;
    beginBusyOperation();
    let latest;
    try {
      latest = await reload();
    } catch (error) {
      if (isLibraryConflict(error)) showConflict(error, action);
      status.textContent = message(error, '최신 버전을 불러오지 못했어요.');
      finishBusyOperation();
      return;
    }
    const latestPageIds = new Set(latest.pages.map((item) => item.id));
    if ([...action.updates.keys()].some((pageId) => !latestPageIds.has(pageId))) {
      conflictReapplyButton.hidden = true;
      status.textContent = '페이지가 삭제되어 적용할 수 없어요. 수정 내용은 그대로 남아 있어요.';
      finishBusyOperation();
      conflictPreserveButton.focus({ preventScroll: true });
      return;
    }
    reloadSnapshot(latest);
    clearConflict();
    finishBusyOperation();
    if (action.kind === 'session') await applyPartialResults();
    else if (action.kind === 'text') await saveTextDraft();
    else if (action.kind === 'restore') await restorePreservedText();
    else if (action.kind === 'dismiss') await dismissPreserved();
  });
  conflictPreserveButton.addEventListener('click', async () => {
    if (!conflictAction || typeof saveAsNew !== 'function') return;
    const action = conflictAction;
    beginBusyOperation();
    try {
      await saveAsNew(action.updates);
      noteSavedUpdates(action.updates);
      clearConflict();
      let sessionRemainingCount = null;
      if (action.kind === 'session' && pendingSession) {
        const appliedTargetIds = action.targetIds ?? action.updates.keys();
        for (const pageId of appliedTargetIds) pendingSession.appliedIds.add(pageId);
        sessionRemainingCount = pendingSession.pages.filter((item) => !pendingSession.resultsByPageId.has(item.id)).length;
        if (sessionRemainingCount === 0) pendingSession = null;
        else pendingSession.outcome = 'applied';
        syncRecoveryPanel();
      }
      if (action.kind === 'text') {
        savedText = loadSavedText();
        clearConfirm();
      }
      syncPreservedPanel();
      status.textContent = action.kind === 'session'
        ? sessionRemainingCount === 0
          ? '완료한 결과를 새 문서로 따로 보관했어요.'
          : '완료한 결과를 새 문서로 따로 보관했어요. 남은 페이지 인식은 새 문서에서 이어갈 수 있어요.'
        : '수정 내용을 새 문서로 따로 보관했어요.';
    } catch (error) {
      if (isLibraryConflict(error)) showConflict(error, action);
      status.textContent = message(error, '새 문서로 따로 보관하지 못했어요.');
    } finally {
      finishBusyOperation();
    }
  });
  syncPreservedPanel();
  syncPhotoImage();
  sync();
  watchOptionalResourceConnection(dialog, () => {
    if (ocrResourceState !== 'preparing') applyOcrResourceState();
  });
  void refreshOcrResourceStatus();
}
