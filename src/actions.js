import { dialogHeader, escape, handoffDialogFocus, icon, message, openDialog, setBusy } from './ui.js';

export function isEditedOcr(ocr) {
  return ocr?.edited === true || (ocr?.edited === undefined && Boolean(ocr?.text?.trim()) && (!Array.isArray(ocr.lines) || ocr.lines.length === 0));
}

export function applyOcrPatch(item, update) {
  if (update && typeof update === 'object' && ('ocr' in update || 'preservedOcr' in update)) {
    const next = { ...item };
    if ('ocr' in update) next.ocr = update.ocr;
    if ('preservedOcr' in update) next.preservedOcr = update.preservedOcr;
    return next;
  }
  return { ...item, ocr: update };
}

export function preservedEditedOcr(ocr, reason, savedAt = Date.now()) {
  const preserved = { text: ocr?.text ?? '', reason, savedAt };
  if (Array.isArray(ocr?.lines) && ocr.lines.length > 0) preserved.lines = ocr.lines;
  return preserved;
}

export function savedTextStatus(placement, text, readyStatus) {
  if (!text.trim() || placement === 'full') return readyStatus;
  if (placement === 'partial') {
    return `${readyStatus} 일부 줄은 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.`;
  }
  return `${readyStatus} 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.`;
}

const OCR_RESOURCE_LABELS = { kor: '한국어', eng: '영어', 'kor+eng': '한국어 + 영어' };

export function ocrResourceGroups(language) {
  return ['kor', 'eng', 'kor+eng'].includes(language) ? language.split('+').map((code) => `ocr-${code}`) : [];
}

export function describeOcrResourceStatus(language, state, online = typeof navigator === 'undefined' || navigator.onLine) {
  const label = OCR_RESOURCE_LABELS[language] ?? '선택한 언어';
  if (state === 'ready') return `${label} 인식 모델을 오프라인으로 사용할 수 있어요.`;
  if (state === 'preparing') return `${label} 인식 모델을 내려받는 중이에요. 창을 닫지 마세요.`;
  if (state === 'unavailable') return `${label} 인식 모델의 오프라인 준비를 이 환경에서 사용할 수 없어요.`;
  if (state === 'error') return `${label} 인식 모델을 준비하지 못했어요. 네트워크 연결을 확인한 뒤 다시 시도해 주세요.`;
  if (!online) return `${label} 인식 모델이 아직 없어요. 네트워크에 연결한 뒤 오프라인으로 준비해 주세요.`;
  return `${label} 인식 모델을 아직 내려받지 않았어요.`;
}

export function describePdfResourceStatus(state, online = typeof navigator === 'undefined' || navigator.onLine, hasSearchableText = true) {
  let status;
  if (state === 'ready') status = '검색 가능한 PDF를 만들 글꼴을 오프라인으로 사용할 수 있어요.';
  else if (state === 'preparing') status = '검색 가능한 PDF 글꼴을 내려받는 중이에요. 창을 닫지 마세요.';
  else if (state === 'unavailable') status = '검색 가능한 PDF 글꼴의 오프라인 준비를 이 환경에서 사용할 수 없어요.';
  else if (state === 'error') status = '검색 가능한 PDF 글꼴을 준비하지 못했어요. 네트워크 연결을 확인한 뒤 다시 시도해 주세요.';
  else if (!online) status = '검색 가능한 PDF 글꼴이 아직 없어요. 네트워크에 연결한 뒤 오프라인으로 준비해 주세요.';
  else status = '검색 가능한 PDF 글꼴을 아직 내려받지 않았어요.';
  return hasSearchableText ? status : `${status} 이 문서에는 아직 인식된 텍스트가 없어요.`;
}

function expectedServiceWorkerScope() {
  if (typeof document === 'undefined' || typeof document.baseURI !== 'string' || !document.baseURI) return '';
  try {
    return new URL('./', new URL('./sw.js', document.baseURI)).href;
  } catch {
    return '';
  }
}

function registrationMatchesScope(registration, expectedScope) {
  if (!expectedScope) return true;
  if (typeof registration?.scope !== 'string' || !registration.scope) return false;
  try {
    return new URL(registration.scope).href === expectedScope;
  } catch {
    return false;
  }
}

async function optionalResourceWorker() {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  if (navigator.serviceWorker.controller) return navigator.serviceWorker.controller;
  const workerFrom = (registration) => registration?.active ?? null;
  const expectedScope = expectedServiceWorkerScope();
  if (typeof navigator.serviceWorker.getRegistrations === 'function') {
    for (const registration of await navigator.serviceWorker.getRegistrations()) {
      if (!registrationMatchesScope(registration, expectedScope)) continue;
      const worker = workerFrom(registration);
      if (worker) return worker;
    }
  }
  if (typeof navigator.serviceWorker.getRegistration === 'function') {
    return workerFrom(await navigator.serviceWorker.getRegistration(expectedScope || undefined));
  }
  return null;
}

function focusOptionalResourceStatus(status, source) {
  if (!status || typeof document === 'undefined' || document.activeElement !== source) return false;
  status.focus({ preventScroll: true });
  return true;
}

function restoreOptionalResourceFocus(owned, status, target) {
  if (!owned || !target || typeof document === 'undefined') return;
  if (document.activeElement !== status && document.activeElement !== document.body) return;
  target.focus({ preventScroll: true });
}

function requestOptionalResources(type, groups, onProgress) {
  return (async () => {
    const worker = await optionalResourceWorker().catch(() => null);
    if (!worker || typeof MessageChannel === 'undefined') return { state: 'unavailable' };
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      let settled = false;
      let timer;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        channel.port1.onmessage = null;
        try {
          channel.port1.close();
        } catch {}
        resolve(value);
      };
      const armTimer = (milliseconds) => {
        clearTimeout(timer);
        timer = setTimeout(() => finish({ state: 'error' }), milliseconds);
      };
      armTimer(type === 'skunk:prepare-optional-resources' ? 30_000 : 5_000);
      channel.port1.onmessage = ({ data }) => {
        if (!data || typeof data !== 'object') return;
        if (data.type === 'skunk:optional-resources-progress') {
          onProgress?.(data);
          armTimer(120_000);
          return;
        }
        if (data.type === 'skunk:optional-resources-status') finish(data);
      };
      try {
        worker.postMessage({ type, groups }, [channel.port2]);
      } catch {
        finish({ state: 'unavailable' });
      }
    });
  })();
}

export function queryOptionalResources(groups) {
  return requestOptionalResources('skunk:optional-resources-status', groups);
}

export function prepareOptionalResources(groups, onProgress) {
  return requestOptionalResources('skunk:prepare-optional-resources', groups, onProgress);
}

export function openRecognition({ doc, page, save, onSaved }) {
  let updated = false;
  const pagesById = new Map(doc.pages.map((item) => [item.id, item]));
  const docIndexById = new Map(doc.pages.map((item, index) => [item.id, index + 1]));
  let livePage = pagesById.get(page.id);
  let activeController = null;
  let pendingSession = null;
  const dialog = openDialog('action-dialog ocr-dialog', `
    ${dialogHeader('문자 인식', '사진의 글자를 기기에서 읽어 텍스트로 변환합니다.')}
    <form class="action-body" data-recognize>
      <div class="form-columns">
        <label class="field">언어<select name="language"><option value="kor+eng">한국어 + 영어</option><option value="kor">한국어</option><option value="eng">영어</option></select></label>
        <label class="field">범위<select name="scope"><option value="current">현재 페이지</option>${doc.pages.length > 1 ? '<option value="all">모든 페이지 (다시 인식)</option>' : ''}</select></label>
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
      <progress max="1" value="0" aria-label="문자 인식 진행률" hidden></progress>
      <p class="inline-message" role="status"></p>
      <label class="field">현재 페이지 텍스트<textarea rows="6" placeholder="문자 인식 결과가 여기에 표시됩니다."></textarea></label>
      <div class="actions-row"><button type="button" class="button secondary" data-copy>${icon('copy')}복사</button>
        <button type="button" class="button secondary" data-text-save>텍스트 저장</button>
        <button type="button" class="button quiet" data-text-discard hidden>수정 취소</button></div>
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
  const progress = dialog.querySelector('progress');
  const status = dialog.querySelector('.inline-message');
  const textarea = dialog.querySelector('textarea');
  const saveButton = dialog.querySelector('[data-text-save]');
  const discard = dialog.querySelector('[data-text-discard]');
  const copy = dialog.querySelector('[data-copy]');
  const preservedPanel = dialog.querySelector('[data-preserved-panel]');
  const preservedNote = dialog.querySelector('[data-preserved-note]');
  const preservedText = dialog.querySelector('[data-preserved-text]');
  const restoreButton = dialog.querySelector('[data-restore-preserved]');
  const dismissButton = dialog.querySelector('[data-dismiss-preserved]');
  textarea.value = livePage.ocr?.text ?? '';
  let text = textarea.value.trim();
  const hasDraft = () => textarea.value.trim() !== text;
  const ocrResourceStatus = dialog.querySelector('[data-ocr-resource-status]');
  const prepareOcrButton = dialog.querySelector('[data-prepare-ocr]');
  let ocrResourceState = 'checking';
  let ocrResourceRequest = 0;

  function sync(busy = false) {
    setBusy(dialog, busy);
    for (const control of form.elements) control.disabled = busy;
    const running = Boolean(activeController);
    cancelOcrButton.hidden = !running;
    cancelOcrButton.disabled = !running || activeController.signal.aborted;
    const dirty = hasDraft();
    saveButton.disabled = busy || !dirty;
    discard.hidden = !dirty;
    copy.disabled = busy || !textarea.value.trim();
    restoreButton.disabled = busy || dirty;
    applyPartialButton.disabled = busy || dirty;
    resumeButton.disabled = busy || dirty;
    applyOcrResourceState();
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
    prepareOcrButton.disabled = dialog.hasAttribute('aria-busy') || !showButton || !navigator.onLine;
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
    if (dialog.hasAttribute('aria-busy') || ocrResourceState === 'preparing') return;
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
    sync();
    if (ocrResourceState === 'ready') restoreOptionalResourceFocus(ownedFocus, ocrResourceStatus, submitButton);
    else if (ocrResourceState === 'error') restoreOptionalResourceFocus(ownedFocus, ocrResourceStatus, prepareOcrButton);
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
  }

  function syncPreservedPanel() {
    const preserved = livePage.preservedOcr;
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
    const list = form.elements.scope.value === 'all' ? doc.pages : [page];
    return list.map((item) => pagesById.get(item.id));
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

  async function applySave(updates) {
    await save(updates);
    updated = true;
    for (const [id, patch] of updates) {
      const existing = pagesById.get(id);
      if (existing) pagesById.set(id, applyOcrPatch(existing, patch));
    }
    livePage = pagesById.get(page.id);
  }

  async function commitOcrResults(targetList, resultsMap) {
    const updates = new Map();
    let keptEmptyCount = 0;
    let replacedEditedCount = 0;
    let anyRecognized = false;
    for (const item of targetList) {
      const prev = pagesById.get(item.id);
      const result = resultsMap.get(item.id);
      if (!prev || !result) continue;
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
          preservedOcr: preservedEditedOcr(prev.ocr, 'recognize'),
        });
      } else {
        updates.set(prev.id, { ocr: { ...result, edited: false } });
      }
    }
    if (updates.size > 0) await applySave(updates);
    textarea.value = livePage.ocr?.text ?? '';
    text = textarea.value.trim();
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
    recoveryPanel.hidden = true;
    sync(true);
    cancelOcrButton.focus({ preventScroll: true });
    progress.hidden = false;
    progress.value = completedBefore / totalSessionPages;
    status.textContent = completedBefore > 0 ? '남은 페이지 문자를 인식하는 중…' : '문자 인식기를 여는 중…';
    let completedInRun = 0;
    let recognitionCompleted = false;
    try {
      const { recognizePages } = await import('./output.js');
      if (controller.signal.aborted) throw new DOMException('문자 인식을 중단했어요.', 'AbortError');
      await recognizePages(
        remainingPages.map((item) => item.image),
        session.language,
        (value) => {
          const overall = (completedBefore + value * remainingPages.length) / totalSessionPages;
          progress.value = overall;
          status.textContent = `글자를 읽는 중… ${Math.round(overall * 100)}%`;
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
      sync(true);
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
        status.textContent = '인식은 완료했지만 저장하지 못했어요. 완료한 결과를 적용하거나 다시 저장해 주세요.';
      } else {
        const aborted = error?.name === 'AbortError' || controller.signal.aborted;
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
      sync();
      if (dialog.open && focusCancel) {
        const nextFocus = !resumeButton.hidden && !resumeButton.disabled
          ? resumeButton
          : !applyPartialButton.hidden && !applyPartialButton.disabled
            ? applyPartialButton
            : submitButton;
        nextFocus.focus({ preventScroll: true });
      }
    }
  }

  async function runRecognition(skipEdited) {
    if (dialog.hasAttribute('aria-busy')) return;
    if (hasDraft()) { status.textContent = '수정한 텍스트를 먼저 저장해 주세요.'; clearConfirm(); return; }
    clearConfirm();
    const language = form.elements.language.value;
    const scope = form.elements.scope.value;
    const targets = targetPages();
    const pages = skipEdited ? targets.filter((item) => !isEditedOcr(item.ocr)) : targets;
    if (!pages.length) return;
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
    if (dialog.hasAttribute('aria-busy')) return;
    if (hasDraft()) { status.textContent = '수정한 텍스트를 먼저 저장해 주세요.'; clearConfirm(); return; }
    const scope = form.elements.scope.value;
    const targets = targetPages();
    const editedTargets = targets.filter((item) => isEditedOcr(item.ocr));
    if (editedTargets.length > 0) {
      showConfirm(scope, editedTargets.length, targets.length - editedTargets.length);
      return;
    }
    await runRecognition(false);
  });

  cancelOcrButton.addEventListener('click', abortActiveRecognition);
  resumeButton.addEventListener('click', async () => {
    if (dialog.hasAttribute('aria-busy') || !pendingSession || hasDraft()) return;
    await executeRecognitionSession();
  });
  applyPartialButton.addEventListener('click', async () => {
    if (dialog.hasAttribute('aria-busy') || !pendingSession || hasDraft()) return;
    const session = pendingSession;
    const unappliedPages = session.pages.filter((item) => session.resultsByPageId.has(item.id) && !session.appliedIds.has(item.id));
    if (!unappliedPages.length) return;
    sync(true);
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
      status.textContent = message(error, '완료한 결과를 저장하지 못했어요.');
    } finally {
      syncRecoveryPanel();
      sync();
      if (dialog.open && !resumeButton.hidden && !resumeButton.disabled) {
        resumeButton.focus({ preventScroll: true });
      }
    }
  });
  skipEditedButton.addEventListener('click', () => runRecognition(true));
  replaceEditedButton.addEventListener('click', () => runRecognition(false));
  cancelConfirmButton.addEventListener('click', () => {
    clearConfirm();
    status.textContent = '문자 인식을 취소했어요.';
    submitButton.focus();
  });
  form.elements.scope.addEventListener('change', () => {
    clearConfirm();
    clearRecovery();
  });
  form.elements.language.addEventListener('change', () => {
    clearConfirm();
    clearRecovery();
    void refreshOcrResourceStatus();
  });
  textarea.addEventListener('input', () => {
    clearConfirm();
    sync();
  });
  dialog.addEventListener('cancel', (event) => {
    if (activeController) {
      event.preventDefault();
      abortActiveRecognition();
      return;
    }
    if (event.defaultPrevented || !hasDraft()) return;
    event.preventDefault();
    status.textContent = '닫으려면 수정한 텍스트를 저장하거나 수정을 취소해 주세요.';
    textarea.focus();
  });
  discard.addEventListener('click', () => {
    clearConfirm();
    textarea.value = text;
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
  saveButton.addEventListener('click', async () => {
    const next = textarea.value.trim();
    sync(true);
    try {
      const { alignEditedLines } = await import('./output.js');
      const aligned = alignEditedLines(livePage.ocr?.lines, next);
      await applySave(new Map([[page.id, { ocr: { text: next, lines: aligned.lines, edited: true } }]]));
      text = next;
      textarea.value = text;
      clearConfirm();
      syncPreservedPanel();
      status.textContent = savedTextStatus(aligned.placement, next, '텍스트를 저장했어요.');
    } catch (error) {
      status.textContent = message(error, '텍스트를 저장하지 못했어요.');
    } finally {
      sync();
    }
  });
  restoreButton.addEventListener('click', async () => {
    const preserved = livePage.preservedOcr;
    if (!preserved || hasDraft() || dialog.hasAttribute('aria-busy')) return;
    sync(true);
    try {
      const current = livePage.ocr;
      const restored = preserved.text ?? '';
      const { alignEditedLines } = await import('./output.js');
      const aligned = alignEditedLines(preserved.lines, restored);
      await applySave(new Map([[page.id, {
        ocr: { text: restored, lines: aligned.lines, edited: true },
        preservedOcr: isEditedOcr(current) ? preservedEditedOcr(current, 'restore') : null,
      }]]));
      textarea.value = preserved.text;
      text = textarea.value.trim();
      clearConfirm();
      syncPreservedPanel();
      status.textContent = savedTextStatus(aligned.placement, restored, '보존된 교정 텍스트를 복구했어요.');
    } catch (error) {
      status.textContent = message(error, '보존된 교정 텍스트를 복구하지 못했어요.');
    } finally {
      sync();
    }
  });
  dismissButton.addEventListener('click', async () => {
    if (!livePage.preservedOcr || dialog.hasAttribute('aria-busy')) return;
    sync(true);
    try {
      await applySave(new Map([[page.id, { preservedOcr: null }]]));
      syncPreservedPanel();
      status.textContent = '보관된 교정 텍스트를 삭제했어요.';
    } catch (error) {
      status.textContent = message(error, '보관된 교정 텍스트를 삭제하지 못했어요.');
    } finally {
      sync();
    }
  });
  syncPreservedPanel();
  sync();
  void refreshOcrResourceStatus();
}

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

export function describeExportFormats(doc, selectedIndices) {
  const indices = resolveSelectedIndices(doc, selectedIndices);
  const selectedPages = indices.map((index) => doc.pages[index]);
  const sourcePageNumbers = indices.map((index) => index + 1);
  const { total, recognized, pageNumbers } = summarizeExportOcr(selectedPages, sourcePageNumbers);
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
  const allSelected = indices.length === doc.pages.length && indices.every((index, pos) => index === pos);
  return {
    total,
    recognized,
    pageNumbers,
    pdfA4: !total ? '내보낼 페이지를 선택해 주세요' : `${allSelected ? '모든' : '선택한'} 페이지를 A4 세로 크기로${pdfSuffix}`,
    pdfOriginal: !total ? '내보낼 페이지를 선택해 주세요' : `페이지마다 이미지 크기 사용${pdfSuffix}`,
    jpg: !total ? '내보낼 페이지를 선택해 주세요' : total === 1 ? '한 장의 이미지' : allSelected ? '페이지 순서대로 담은 ZIP' : '선택한 순서대로 담은 ZIP',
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

export function openExport(doc, currentPage = null) {
  const totalPages = doc.pages.length;
  const rawCurrentIndex = currentPage ? doc.pages.findIndex((item) => item.id === currentPage.id) : 0;
  const currentIndex = rawCurrentIndex >= 0 ? rawCurrentIndex : 0;
  let selectedIndices = doc.pages.map((_, index) => index);
  const summary = describeExportFormats(doc, selectedIndices);
  const selectionSummary = summarizeExportSelection(doc, selectedIndices);
  const pageCheckboxes = doc.pages.map((_, index) => `
    <label class="export-page-chip">
      <input type="checkbox" data-export-page="${index}" checked>
      <span>${index + 1}페이지</span>
    </label>`).join('');
  let url;
  let file;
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
          <label class="export-range-field">
            <span>페이지 번호 또는 범위</span>
            <input type="text" data-export-range value="${totalPages ? `1-${totalPages}` : ''}" placeholder="예: 1, 3-5" aria-label="내보낼 페이지 번호 또는 범위">
          </label>
          <p class="export-range-error" role="alert" hidden></p>
          <div class="export-page-list" role="group" aria-label="페이지별 선택">${pageCheckboxes}</div>
        </div>
        <div class="export-selection-summary" aria-live="polite">
          <p data-summary-order><strong>선택 순서</strong><span>${escape(selectionSummary.orderLabel)}</span></p>
          <p data-summary-ocr><strong>문자 인식</strong><span>${escape(selectionSummary.ocrCoverage)}</span></p>
          <p data-summary-files><strong>내보내기 요약</strong><span>${escape(selectionSummary.fileSummary)}</span></p>
        </div>
      </section>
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
  const formats = [...dialog.querySelectorAll('[data-format]')];
  const scopeRadios = [...dialog.querySelectorAll('input[name="export-scope"]')];
  const customPanel = dialog.querySelector('.export-custom-panel');
  const rangeInput = dialog.querySelector('[data-export-range]');
  const rangeError = dialog.querySelector('.export-range-error');
  const pageInputs = [...dialog.querySelectorAll('[data-export-page]')];
  const summaryOrder = dialog.querySelector('[data-summary-order] span');
  const summaryOcr = dialog.querySelector('[data-summary-ocr] span');
  const summaryFiles = dialog.querySelector('[data-summary-files] span');
  const pdfResourceStatus = dialog.querySelector('[data-pdf-resource-status]');
  const preparePdfButton = dialog.querySelector('[data-prepare-pdf]');
  let hasSearchableText = summary.recognized > 0;
  let pdfResourceState = 'checking';
  let pdfResourceRequest = 0;

  function clearReady() {
    if (url) {
      URL.revokeObjectURL(url);
      url = undefined;
    }
    file = undefined;
    ready.hidden = true;
    anchor.removeAttribute('href');
    anchor.removeAttribute('download');
    share.hidden = true;
    status.textContent = '';
  }

  function syncSelectionUi(errorMessage = '') {
    const nextFormats = describeExportFormats(doc, selectedIndices);
    const nextSummary = summarizeExportSelection(doc, selectedIndices);
    hasSearchableText = nextFormats.recognized > 0;
    summaryOrder.textContent = nextSummary.orderLabel;
    summaryOcr.textContent = nextSummary.ocrCoverage;
    summaryFiles.textContent = nextSummary.fileSummary;
    if (rangeError) {
      rangeError.textContent = errorMessage;
      rangeError.hidden = !errorMessage;
    }
    const descriptions = {
      pdf: nextFormats.pdfA4,
      'pdf-original': nextFormats.pdfOriginal,
      jpg: nextFormats.jpg,
      txt: nextFormats.txt,
    };
    const busy = dialog.hasAttribute('aria-busy');
    for (const radio of scopeRadios) radio.disabled = busy;
    if (rangeInput) rangeInput.disabled = busy;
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
    syncSelectionUi();
    status.textContent = '이 기기에서 파일을 만드는 중…';
    progress.textContent = '';
    try {
      const { exportDocument } = await import('./output.js');
      if (!dialog.open) return;
      const { blob, filename, textReport } = await exportDocument(doc, button.dataset.format, ({ completed, total }) => {
        if (dialog.open) progress.textContent = `${completed}/${total}장`;
      }, { pageIndices: selectedIndices });
      if (!dialog.open) return;
      url = URL.createObjectURL(blob);
      file = prepareShareFile(blob, filename);
      const canShare = Boolean(file && navigator.canShare?.({ files: [file] }));
      anchor.href = url;
      anchor.download = filename;
      ready.querySelector('.filename').textContent = filename;
      share.hidden = !canShare;
      ready.hidden = false;
      const fontWarning = formatPdfFontWarning(textReport, selectedIndices.length);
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
      setBusy(dialog, false);
      syncSelectionUi();
      finishFocus?.(focusTarget);
    }
  });
  share.addEventListener('click', async () => {
    try { await navigator.share({ files: [file] }); }
    catch (error) { if (error.name !== 'AbortError') status.textContent = '공유할 수 없어요. 파일 저장을 사용해 주세요.'; }
  });
}

const SHAREABLE_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'text/plain']);

export function prepareShareFile(blob, filename) {
  const type = (blob.type || '').split(';')[0].trim().toLowerCase();
  if (!SHAREABLE_TYPES.has(type)) return null;
  return new File([blob], filename, { type });
}

export function openConfirm({ title, description, confirm, onSaved }) {
  let removed = false;
  const dialog = openDialog('action-dialog', `
    ${dialogHeader(title)}
    <div class="action-body"><p class="confirmation">${escape(description)}</p><p class="inline-message" role="status"></p></div>
    <footer class="dialog-footer"><button type="button" class="button secondary" data-cancel>취소</button>
      <button type="button" class="button danger" data-confirm>삭제</button></footer>`, () => { if (removed) onSaved(); });
  const remove = dialog.querySelector('[data-confirm]');
  const cancel = dialog.querySelector('[data-cancel]');
  cancel.addEventListener('click', () => dialog.close());
  remove.addEventListener('click', async () => {
    setBusy(dialog, true);
    remove.disabled = cancel.disabled = true;
    try {
      await confirm();
      removed = true;
      dialog.close();
    } catch (error) {
      dialog.querySelector('.inline-message').textContent = message(error, '삭제하지 못했어요.');
    } finally {
      remove.disabled = cancel.disabled = false;
      setBusy(dialog, false);
    }
  });
}

export function openRename(doc, save, onSaved) {
  let renamed = false;
  const dialog = openDialog('action-dialog', `
    ${dialogHeader('문서 이름 변경')}
    <form class="action-body rename-form"><label class="field">문서 이름<input name="title" required maxlength="120" value="${escape(doc.title)}" autofocus></label>
      <p class="inline-message" role="status"></p><button class="button primary" type="submit">이름 저장</button></form>`, () => { if (renamed) onSaved(); });
  const form = dialog.querySelector('form');
  form.elements.title.select();
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const title = form.elements.title.value.trim();
    const status = dialog.querySelector('.inline-message');
    if (!title) { status.textContent = '문서 이름을 입력해 주세요.'; return; }
    if (title === doc.title) { dialog.close(); return; }
    setBusy(dialog, true);
    for (const control of form.elements) control.disabled = true;
    try {
      await save(title);
      renamed = true;
      dialog.close();
    } catch (error) {
      status.textContent = message(error, '이름을 저장하지 못했어요.');
    } finally {
      for (const control of form.elements) control.disabled = false;
      setBusy(dialog, false);
    }
  });
}
