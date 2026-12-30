import { FILTER_OPTIONS } from '../filters.js';
import { conflictPanelMarkup, contextualLabel, dialogHeader, icon } from '../ui.js';
import { normalizePageOrder, pageOrderLabel } from '../page-order.js';

export { normalizePageOrder, pageOrderLabel };

export const cornerNames = ['왼쪽 위', '오른쪽 위', '오른쪽 아래', '왼쪽 아래'];
export const DISCARD_WARNING = '저장하지 않은 보정 내용이 있어요. 변경을 버리고 닫을까요?';
export const fraction = (value) => Math.max(0, Math.min(1, value));

export const normalizeSide = (side) => (side === 1 ? 1 : 0);

export function normalizeToneValue(value) {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.max(-100, Math.min(100, Math.round(value)));
  return clamped === 0 ? 0 : clamped;
}

export function formatToneValue(value) {
  const normalized = normalizeToneValue(value);
  return normalized > 0 ? `+${normalized}` : String(normalized);
}

export function sourceCanvasLabel(book) {
  return book ? '자르기용 원본 사진 (책 펼친 면)' : '자르기용 원본 사진';
}

export function resultCanvasLabel({ book, side } = {}) {
  if (!book) return '보정 결과 미리보기';
  return `보정 결과 미리보기 (${normalizeSide(side) === 1 ? '오른쪽' : '왼쪽'} 페이지)`;
}

export function editorMarkup({ book, settings, side, canSwapOrder = true, canApplyFilterToAll = false }) {
  const normalizedSide = normalizeSide(side);
  const brightness = normalizeToneValue(settings.brightness);
  const contrast = normalizeToneValue(settings.contrast);
  return `
    ${dialogHeader('자르기 · 보정', book ? '같은 사진에서 만든 두 페이지의 테두리와 보정을 함께 바꿉니다.' : '원본 사진을 그대로 보관하고, 스캔 결과만 바꿉니다.')}
    <div class="editor-body">
      <div class="editor-display">
        <div class="segmented edit-tabs" role="group" aria-label="편집 화면">
          <button type="button" data-tab="crop" aria-pressed="true">테두리</button>
          <button type="button" data-tab="result" aria-pressed="false">미리보기</button>
        </div>
        <div class="zoom-tools editor-zoom-tools" role="group" aria-label="편집 화면 확대">
          <button type="button" class="icon-button" data-zoom-out aria-label="축소" disabled>${icon('zoom-out')}</button>
          <span class="zoom-level" data-zoom-level aria-live="polite">100%</span>
          <button type="button" class="icon-button" data-zoom-in aria-label="확대">${icon('zoom-in')}</button>
          <button type="button" class="button secondary zoom-fit-button" data-zoom-fit disabled>${icon('fit')}화면 맞춤</button>
          <span class="zoom-tools" role="group" aria-label="확대한 화면 이동" data-pan-tools hidden>
            <button type="button" class="icon-button" data-pan="0,-1" aria-label="위로 이동" disabled>${icon('up')}</button>
            <button type="button" class="icon-button" data-pan="0,1" aria-label="아래로 이동" disabled>${icon('down')}</button>
            <button type="button" class="icon-button" data-pan="-1,0" aria-label="왼쪽으로 이동" disabled>${icon('left')}</button>
            <button type="button" class="icon-button" data-pan="1,0" aria-label="오른쪽으로 이동" disabled>${icon('right')}</button>
          </span>
        </div>
        <div class="crop-stage" tabindex="0" role="group" aria-label="원본 사진 확대 보기" aria-describedby="editor-zoom-hint"><div class="source-sheet">
          <svg class="crop-outline" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true"><polygon class="outline-backing"/><polygon class="outline-stroke"/></svg>
          ${cornerNames.map((name, index) => `<button type="button" class="corner-handle" aria-label="${name} 모서리" aria-pressed="${index === 0}" data-corner="${index}"></button>`).join('')}
        </div><div class="crop-magnifier" data-crop-magnifier aria-hidden="true" hidden><canvas width="112" height="112"></canvas></div></div>
        <div class="result-stage" tabindex="0" role="group" aria-label="보정 결과" aria-describedby="editor-zoom-hint" hidden><div class="result-sheet"><button type="button" class="erase-target" data-erase-target aria-label="지울 위치, 방향키로 이동하고 Enter로 지우기" aria-description="가로 50%, 세로 50%" hidden></button></div></div>
        <p class="editor-hint" data-crop-hint>모서리를 끌거나, 모서리를 선택해 방향키·이동 버튼으로 테두리에 맞춰 주세요.</p>
        <p class="editor-hint" data-result-hint hidden>저장 전 스캔 결과를 확인하세요.</p>
        <p class="sr-only" id="editor-zoom-hint">확대 버튼이나 더하기 키로 확대하고, 방향키나 끌기로 이동하며, 0 키나 화면 맞춤 버튼으로 돌아가세요. 확대해도 모서리, 지울 위치, 저장 좌표는 달라지지 않습니다.</p>
        <p class="sr-only" data-editor-status aria-live="polite" aria-atomic="true"></p>
      </div>
      <div class="edit-controls">
        <fieldset class="segmented scan-mode-controls" aria-label="스캔 유형">
          <label><input type="radio" name="edit-mode" value="document"${book ? '' : ' checked'}><span>${icon('file')}문서 · 한 장</span></label>
          <label><input type="radio" name="edit-mode" value="book"${book ? ' checked' : ''}><span>${icon('book')}책 · 두 장</span></label>
        </fieldset>
        <p class="mode-change-note" data-mode-note hidden></p>
        <div class="field"><label for="scan-filter">색상</label><select id="scan-filter">${FILTER_OPTIONS.map(({ value, label }) => `<option value="${value}"${value === settings.filter ? ' selected' : ''}>${label}</option>`).join('')}</select>${canApplyFilterToAll ? '<label class="switch filter-apply-all"><input type="checkbox" data-apply-filter-all>모든 페이지에 적용</label>' : ''}</div>
        <div class="tone-controls" data-tone-controls>
          <div class="field tone-field">
            <div class="tone-header">
              <label for="scan-brightness">밝기</label>
              <span class="tone-value" data-brightness-value>${formatToneValue(brightness)}</span>
            </div>
            <input id="scan-brightness" type="range" min="-100" max="100" step="1" value="${brightness}">
          </div>
          <div class="field tone-field">
            <div class="tone-header">
              <label for="scan-contrast">대비</label>
              <span class="tone-value" data-contrast-value>${formatToneValue(contrast)}</span>
            </div>
            <input id="scan-contrast" type="range" min="-100" max="100" step="1" value="${contrast}">
          </div>
          <button type="button" class="button quiet tone-reset" data-tone-reset${brightness === 0 && contrast === 0 ? ' disabled' : ''}>밝기·대비 초기화</button>
        </div>
        <div class="edit-pair">
          <button type="button" class="button secondary" data-rotate-left>${icon('rotate-left')}왼쪽으로 회전</button>
          <button type="button" class="button secondary" data-rotate>${icon('rotate')}오른쪽으로 회전</button>
        </div>
        <div class="edit-pair">
          <button type="button" class="button secondary" data-detect>${icon('scan')}자동 테두리</button>
          <button type="button" class="button quiet" data-full>전체 사진</button>
        </div>
        <button type="button" class="button quiet" data-reset disabled>원래대로 되돌리기</button>
        <div class="crop-controls" data-crop-controls>
          <div class="corner-picker" role="group" aria-label="조절할 모서리 선택">
            ${cornerNames.map((name, index) => `<button type="button" class="button quiet" data-select-corner="${index}" aria-pressed="${index === 0}">${name}</button>`).join('')}
          </div>
          <div class="nudge-pad" role="group" aria-label="선택한 모서리 위치 이동">
            <button type="button" class="button quiet nudge-up" data-nudge="0,-1" aria-label="${contextualLabel('위', '선택한 모서리 이동')}">위</button>
            <button type="button" class="button quiet nudge-left" data-nudge="-1,0" aria-label="${contextualLabel('왼쪽', '선택한 모서리 이동')}">왼쪽</button>
            <button type="button" class="button quiet nudge-right" data-nudge="1,0" aria-label="${contextualLabel('오른쪽', '선택한 모서리 이동')}">오른쪽</button>
            <button type="button" class="button quiet nudge-down" data-nudge="0,1" aria-label="${contextualLabel('아래', '선택한 모서리 이동')}">아래</button>
          </div>
        </div>
        <div class="book-controls" data-book-controls${book ? '' : ' hidden'}>
          <label class="field">미리 볼 페이지<select data-side><option value="0"${normalizedSide === 0 ? ' selected' : ''}>왼쪽</option><option value="1"${normalizedSide === 1 ? ' selected' : ''}>오른쪽</option></select></label>
          <p class="field-hint" data-order-label>페이지 순서: ${pageOrderLabel(settings.pageOrder)}</p>
          <button type="button" class="button quiet" data-swap-order${canSwapOrder ? '' : ' disabled'}>좌우 순서 바꾸기</button>
          <label class="field">책등 위치 <input aria-label="책등 위치" data-split type="range" min="25" max="75" step="any" value="${(settings.split ?? 0.5) * 100}"></label>
          <button type="button" class="button quiet" data-auto-split>자동으로 나누기</button>
          <button type="button" class="button quiet" data-spread-rotate>펼친 면 회전</button>
          <label class="switch"><input type="checkbox" data-straighten ${settings.straighten ? 'checked' : ''}>책 곡면 펴기</label>
        </div>
        <div class="erase-controls">
          <button type="button" class="button secondary" data-erase aria-pressed="false">${icon('erase')}가림 지우기</button>
          <div data-erase-tools hidden>
            <label class="field">지우개 크기 <input data-radius type="range" min="2" max="15" value="6"></label>
            <div class="erase-coords">
              <label class="field">가로 위치 (%) <input type="number" min="0" max="100" step="1" value="50" data-erase-x aria-describedby="erase-coords-hint" disabled></label>
              <label class="field">세로 위치 (%) <input type="number" min="0" max="100" step="1" value="50" data-erase-y aria-describedby="erase-coords-hint" disabled></label>
            </div>
            <p id="erase-coords-hint" class="field-hint">가로·세로 위치는 0부터 100까지의 숫자로 입력하세요.</p>
            <p id="erase-coords-error" class="field-error" data-erase-error role="alert"></p>
            <button type="button" class="button secondary" data-apply-erase disabled>선택 위치 지우기</button>
            <button type="button" class="button quiet" data-undo>이 페이지에서 한 번 되돌리기</button>
          </div>
          <small>지정한 영역을 주변 종이 색으로 채웁니다. 가려진 글자는 복구되지 않습니다.</small>
        </div>
      </div>
    </div>
    <div class="mode-change-confirm" data-mode-confirm role="region" aria-labelledby="mode-confirm-text" hidden>
      <p id="mode-confirm-text" data-mode-confirm-text></p>
      <div class="actions-row">
        <button type="button" class="button secondary" data-mode-cancel aria-describedby="mode-confirm-text">계속 편집</button>
        <button type="button" class="button primary" data-mode-apply aria-describedby="mode-confirm-text">변경하고 저장</button>
      </div>
    </div>
    ${conflictPanelMarkup({
      className: 'mode-change-confirm',
      messageAttr: 'data-conflict-text',
      messageId: 'conflict-text',
      role: 'region',
      labelledBy: 'conflict-text',
      reapplyClass: 'button secondary',
      preserveClass: 'button primary',
      cancelClass: 'button secondary',
    })}
    <footer class="dialog-footer"><p class="inline-message" role="status" aria-busy="false"></p><div class="actions-row" data-discard-confirm hidden><button type="button" class="button secondary" data-keep-editing>계속 편집</button><button type="button" class="button danger" data-discard-changes>변경 버리기</button></div><button type="button" class="button secondary" data-cancel-save hidden>적용 중단</button><button type="button" class="button primary" data-save>보정 저장</button></footer>`;
}

export function planForMode(modeChangePlan, settings) {
  return modeChangePlan && modeChangePlan.toMode === settings.mode ? modeChangePlan : null;
}

export function hideModeConfirm(modeConfirm, saveButton, restoreSave = true) {
  modeConfirm.hidden = true;
  if (restoreSave) saveButton.hidden = false;
}

export function showModeConfirm({ modeConfirm, modeConfirmText, saveButton, modeCancelButton, plan }) {
  modeConfirmText.textContent = plan
    ? plan.confirmText
    : '스캔 유형을 바꾸면 이 사진의 페이지 수와 순서가 바뀌어요. 계속 편집하면 기존 페이지는 그대로 남아요.';
  modeConfirm.hidden = false;
  saveButton.hidden = true;
  modeCancelButton.focus();
}

export function syncModeUi({ dialog, settings, originalMode, modeChangePlan, bookControls, modeNote, modeConfirm, saveButton, canSwapOrder = true }) {
  const isBook = settings.mode === 'book';
  bookControls.hidden = !isBook;
  const orderLabel = bookControls.querySelector('[data-order-label]');
  if (orderLabel) orderLabel.textContent = `페이지 순서: ${pageOrderLabel(settings.pageOrder)}`;
  const swapOrderButton = bookControls.querySelector('[data-swap-order]');
  if (swapOrderButton) swapOrderButton.disabled = !canSwapOrder;
  const plan = planForMode(modeChangePlan, settings);
  modeNote.hidden = !plan;
  if (plan) modeNote.textContent = plan.summaryText;
  const subtitle = dialog.querySelector('.dialog-header p');
  if (subtitle) {
    subtitle.textContent = isBook
      ? '같은 사진에서 만든 두 페이지의 테두리와 보정을 함께 바꿉니다.'
      : '원본 사진을 그대로 보관하고, 스캔 결과만 바꿉니다.';
  }
  if (settings.mode === originalMode) hideModeConfirm(modeConfirm, saveButton);
}
