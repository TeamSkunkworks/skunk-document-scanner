import { createRenderCache, decodeImage, detectDocument, detectGutter, detectSpreadGutter, erasureToSource, fullCorners, imageCanvas, rebindSpreadErasures, renderPages } from './vision.js';
import { dialogHeader, icon, message, openDialog, setBusy } from './ui.js';
import { clampZoom, clampedPan, createPinchController, formatZoom, maxZoom, nextZoom, normalizeWheelDelta } from './zoom.js';

const filters = { auto: '자동 보정', color: '원본 색상', gray: '회색조', bw: '흑백' };
const cornerNames = ['왼쪽 위', '오른쪽 위', '오른쪽 아래', '왼쪽 아래'];
const fraction = (value) => Math.max(0, Math.min(1, value));
const DISCARD_WARNING = '저장하지 않은 보정 내용이 있어요. 변경을 버리고 닫을까요?';
const zoomPanStep = 56;

export async function openEditor({ source, side, isCurrent, save, onSaved, modeChangePlan }) {
  const pixels = await decodeImage(source.blob, { allowOversizedResize: true });
  if (!isCurrent()) {
    pixels.close?.();
    return;
  }
  const settings = structuredClone(source.settings);
  settings.mode = settings.mode === 'book' ? 'book' : 'document';
  settings.erasures ??= [];
  const initialSettings = structuredClone(settings);
  const initial = JSON.stringify(initialSettings);
  const hasChanges = () => JSON.stringify(settings) !== initial;
  const book = settings.mode === 'book';
  const originalMode = settings.mode;
  const isBook = () => settings.mode === 'book';
  const modeChanged = () => settings.mode !== originalMode;
  let activeSide = side;
  let tab = 'crop';
  let erase = false;
  let selectedCorner = 0;
  let eraserPos = { x: 0.5, y: 0.5 };
  let previewReady = false;
  let frame;
  let changed = false;
  let working = false;
  let confirmingDiscard = false;
  let focusBeforeDiscard = null;
  let warningBeforeDiscard = '';
  let autoSplit;
  const renderCache = createRenderCache();
  let previewGeneration = 0;
  let editorPanDrag = null;
  let handleDrag = null;
  const zooms = { crop: { scale: 1, x: 0, y: 0 }, result: { scale: 1, x: 0, y: 0 } };
  const createStagePinch = (name) => createPinchController({
    getState: () => zooms[name],
    getCenter: () => {
      const rect = stageForZoom(name)?.getBoundingClientRect();
      return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : undefined;
    },
    apply: ({ scale, x, y }) => {
      zooms[name].scale = scale;
      zooms[name].x = x;
      zooms[name].y = y;
      applyEditorZoom(name);
    },
  });
  const pinches = { crop: createStagePinch('crop'), result: createStagePinch('result') };

  const dialog = openDialog('editor-dialog', `
    ${dialogHeader('자르기 · 보정', book ? '같은 사진에서 만든 두 페이지의 테두리와 보정을 함께 바꿉니다.' : '원본 사진을 그대로 보관하고, 스캔 결과만 바꿉니다.')}
    <div class="editor-body">
      <div class="editor-display">
        <div class="segmented edit-tabs" aria-label="편집 화면">
          <button type="button" data-tab="crop" aria-pressed="true">테두리</button>
          <button type="button" data-tab="result" aria-pressed="false">미리보기</button>
        </div>
        <div class="zoom-tools editor-zoom-tools" role="group" aria-label="편집 화면 확대">
          <button type="button" class="icon-button" data-zoom-out aria-label="축소" disabled>${icon('zoom-out')}</button>
          <span class="zoom-level" data-zoom-level aria-live="polite">100%</span>
          <button type="button" class="icon-button" data-zoom-in aria-label="확대">${icon('zoom-in')}</button>
          <button type="button" class="button secondary zoom-fit-button" data-zoom-fit disabled>${icon('fit')}화면 맞춤</button>
          <span class="zoom-tools" role="group" aria-label="확대한 화면 이동">
            <button type="button" class="icon-button" data-pan="0,-1" aria-label="위로 이동" disabled>${icon('up')}</button>
            <button type="button" class="icon-button" data-pan="0,1" aria-label="아래로 이동" disabled>${icon('down')}</button>
            <button type="button" class="icon-button" data-pan="-1,0" aria-label="왼쪽으로 이동" disabled>${icon('left')}</button>
            <button type="button" class="icon-button" data-pan="1,0" aria-label="오른쪽으로 이동" disabled>${icon('right')}</button>
          </span>
        </div>
        <div class="crop-stage" tabindex="0" role="group" aria-label="원본 사진 확대 보기" aria-describedby="editor-zoom-hint"><div class="source-sheet">
          <svg class="crop-outline" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true"><polygon/></svg>
          ${cornerNames.map((name, index) => `<button type="button" class="corner-handle" aria-label="${name} 모서리" aria-pressed="${index === 0}" data-corner="${index}"></button>`).join('')}
        </div></div>
        <div class="result-stage" tabindex="0" role="group" aria-label="보정 결과" aria-describedby="editor-zoom-hint" hidden><div class="result-sheet"><button type="button" class="erase-target" data-erase-target aria-label="지울 위치, 방향키로 이동하고 Enter로 지우기" aria-description="가로 50%, 세로 50%" hidden></button></div></div>
        <p class="editor-hint" data-crop-hint>모서리를 끌거나, 모서리를 선택해 방향키·이동 버튼으로 테두리에 맞춰 주세요.</p>
        <p class="editor-hint" data-result-hint hidden>저장 전 스캔 결과를 확인하세요.</p>
        <p class="sr-only" id="editor-zoom-hint">확대 버튼이나 더하기 키로 확대하고, 방향키나 끌기로 이동하며, 0 키나 화면 맞춤 버튼으로 돌아가세요. 확대해도 모서리, 지울 위치, 저장 좌표는 달라지지 않습니다.</p>
        <p class="sr-only" data-editor-status aria-live="polite" aria-atomic="true"></p>
      </div>
      <div class="edit-controls">
        <fieldset class="segmented" aria-label="스캔 유형">
          <label><input type="radio" name="edit-mode" value="document"${book ? '' : ' checked'}><span>${icon('file')}문서 · 한 장</span></label>
          <label><input type="radio" name="edit-mode" value="book"${book ? ' checked' : ''}><span>${icon('book')}책 · 두 장</span></label>
        </fieldset>
        <p class="mode-change-note" data-mode-note hidden></p>
        <div class="field"><label for="scan-filter">색상</label><select id="scan-filter">${Object.entries(filters).map(([value, name]) => `<option value="${value}"${value === settings.filter ? ' selected' : ''}>${name}</option>`).join('')}</select></div>
        <button type="button" class="button secondary" data-rotate>${icon('rotate')}오른쪽으로 회전</button>
        <div class="edit-pair">
          <button type="button" class="button secondary" data-detect>${icon('scan')}자동 테두리</button>
          <button type="button" class="button quiet" data-full>전체 사진</button>
        </div>
        <div class="crop-controls" data-crop-controls>
          <div class="corner-picker" role="group" aria-label="조절할 모서리 선택">
            ${cornerNames.map((name, index) => `<button type="button" class="button quiet" data-select-corner="${index}" aria-pressed="${index === 0}">${name}</button>`).join('')}
          </div>
          <div class="nudge-pad" role="group" aria-label="선택한 모서리 위치 이동">
            <button type="button" class="button quiet nudge-up" data-nudge="0,-1" aria-label="선택한 모서리 위로 이동">위</button>
            <button type="button" class="button quiet nudge-left" data-nudge="-1,0" aria-label="선택한 모서리 왼쪽으로 이동">왼쪽</button>
            <button type="button" class="button quiet nudge-right" data-nudge="1,0" aria-label="선택한 모서리 오른쪽으로 이동">오른쪽</button>
            <button type="button" class="button quiet nudge-down" data-nudge="0,1" aria-label="선택한 모서리 아래로 이동">아래</button>
          </div>
        </div>
        <div class="book-controls" data-book-controls${book ? '' : ' hidden'}>
          <label class="field">미리 볼 페이지<select data-side><option value="0"${side === 0 ? ' selected' : ''}>왼쪽</option><option value="1"${side === 1 ? ' selected' : ''}>오른쪽</option></select></label>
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
              <label class="field">가로 위치 (%) <input type="number" min="0" max="100" step="1" value="50" data-erase-x disabled></label>
              <label class="field">세로 위치 (%) <input type="number" min="0" max="100" step="1" value="50" data-erase-y disabled></label>
            </div>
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
    <footer class="dialog-footer"><p class="inline-message" role="status"></p><div class="actions-row" data-discard-confirm hidden><button type="button" class="button secondary" data-keep-editing>계속 편집</button><button type="button" class="button danger" data-discard-changes>변경 버리기</button></div><button type="button" class="button primary" data-save>보정 저장</button></footer>`, () => {
    cancelAnimationFrame(frame);
    pixels.close?.();
    if (changed) onSaved();
  });

  const sourceSheet = dialog.querySelector('.source-sheet');
  sourceSheet.prepend(imageCanvas(pixels, 900));
  const polygon = sourceSheet.querySelector('polygon');
  const handles = [...sourceSheet.querySelectorAll('[data-corner]')];
  const cornerButtons = [...dialog.querySelectorAll('[data-select-corner]')];
  const cropControls = dialog.querySelector('[data-crop-controls]');
  const controls = dialog.querySelector('.edit-controls');
  const result = dialog.querySelector('.result-stage');
  const resultSheet = dialog.querySelector('.result-sheet');
  const eraseTarget = dialog.querySelector('[data-erase-target]');
  const eraseXInput = dialog.querySelector('[data-erase-x]');
  const eraseYInput = dialog.querySelector('[data-erase-y]');
  const applyEraseButton = dialog.querySelector('[data-apply-erase]');
  const editorStatus = dialog.querySelector('[data-editor-status]');
  const crop = dialog.querySelector('.crop-stage');
  const warning = dialog.querySelector('.inline-message');
  const discardConfirm = dialog.querySelector('[data-discard-confirm]');
  const keepEditingButton = dialog.querySelector('[data-keep-editing]');
  const discardChangesButton = dialog.querySelector('[data-discard-changes]');
  const saveButton = dialog.querySelector('[data-save]');
  const undo = dialog.querySelector('[data-undo]');
  const radius = dialog.querySelector('[data-radius]');
  const splitInput = dialog.querySelector('[data-split]');
  const bookControls = dialog.querySelector('[data-book-controls]');
  const modeNote = dialog.querySelector('[data-mode-note]');
  const modeConfirm = dialog.querySelector('[data-mode-confirm]');
  const modeConfirmText = dialog.querySelector('[data-mode-confirm-text]');
  const modeCancelButton = dialog.querySelector('[data-mode-cancel]');
  const modeApplyButton = dialog.querySelector('[data-mode-apply]');
  const zoomLevel = dialog.querySelector('[data-zoom-level]');
  const zoomOutButton = dialog.querySelector('[data-zoom-out]');
  const zoomInButton = dialog.querySelector('[data-zoom-in]');
  const zoomFitButton = dialog.querySelector('[data-zoom-fit]');
  const panButtons = [...dialog.querySelectorAll('[data-pan]')];

  function stageForZoom(name) {
    return name === 'crop' ? crop : result;
  }

  function sheetForZoom(name) {
    return name === 'crop' ? sourceSheet : resultSheet;
  }

  function updateZoomToolbar() {
    const state = zooms[tab];
    zoomLevel.textContent = formatZoom(state.scale);
    zoomOutButton.disabled = state.scale <= 1;
    zoomInButton.disabled = state.scale >= maxZoom;
    zoomFitButton.disabled = state.scale <= 1;
    for (const button of panButtons) button.disabled = state.scale <= 1;
  }

  function applyEditorZoom(name) {
    const state = zooms[name];
    const stage = stageForZoom(name);
    const sheet = sheetForZoom(name);
    state.scale = clampZoom(state.scale);
    if (state.scale <= 1) {
      state.scale = 1;
      state.x = 0;
      state.y = 0;
    } else if (sheet.offsetWidth && sheet.offsetHeight && stage.clientWidth && stage.clientHeight) {
      const style = getComputedStyle(stage);
      const pan = clampedPan(state, {
        contentWidth: sheet.offsetWidth,
        contentHeight: sheet.offsetHeight,
        viewportWidth: stage.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        viewportHeight: stage.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
        scale: state.scale,
      });
      state.x = pan.x;
      state.y = pan.y;
    }
    sheet.style.transform = state.scale === 1 ? '' : `translate(${state.x}px, ${state.y}px) scale(${state.scale})`;
    sheet.style.setProperty('--zoom-inverse', String(1 / state.scale));
    stage.classList.toggle('zoomed', state.scale > 1);
    if (name === tab) updateZoomToolbar();
  }

  function applyEditorZooms() {
    applyEditorZoom('crop');
    applyEditorZoom('result');
  }

  function setEditorZoom(name, scale) {
    zooms[name].scale = clampZoom(scale);
    applyEditorZoom(name);
  }

  function stepEditorZoom(name, direction) {
    setEditorZoom(name, nextZoom(zooms[name].scale, direction));
  }

  function panEditorZoom(name, dx, dy) {
    const state = zooms[name];
    if (state.scale <= 1) return;
    state.x += dx;
    state.y += dy;
    applyEditorZoom(name);
  }

  function fitEditorZoom(name) {
    zooms[name] = { scale: 1, x: 0, y: 0 };
    applyEditorZoom(name);
  }

  function handleStageZoomKey(event, name) {
    if (event.target !== event.currentTarget) return;
    const directions = { ArrowUp: [0, -zoomPanStep], ArrowDown: [0, zoomPanStep], ArrowLeft: [-zoomPanStep, 0], ArrowRight: [zoomPanStep, 0] };
    const direction = directions[event.key];
    if (direction) {
      event.preventDefault();
      panEditorZoom(name, direction[0], direction[1]);
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      stepEditorZoom(name, 1);
    } else if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      stepEditorZoom(name, -1);
    } else if (event.key === '0') {
      event.preventDefault();
      fitEditorZoom(name);
    }
  }

  function startStagePan(event, name) {
    if (working) return;
    if (!event.target.closest?.('button:not(.corner-handle)') && pinches[name].down(event)) {
      if (editorPanDrag) {
        editorPanDrag.stage.classList.remove('dragging');
        editorPanDrag = null;
      }
      if (name === 'crop' && handleDrag) {
        if (handleDrag.handle.hasPointerCapture?.(handleDrag.pointerId)) {
          handleDrag.handle.releasePointerCapture(handleDrag.pointerId);
        }
        if (handleDrag.moved) {
          settings.corners[handleDrag.index] = handleDrag.origin;
          autoSplit = handleDrag.autoSplit;
          refresh();
        }
        handleDrag = null;
      }
      return;
    }
    if (pinches[name].active() || zooms[name].scale <= 1 || event.button !== 0) return;
    if (event.target.closest?.('button')) return;
    if (name === 'result' && erase) return;
    editorPanDrag = { name, pointerId: event.pointerId, stage: stageForZoom(name), startX: event.clientX, startY: event.clientY, originX: zooms[name].x, originY: zooms[name].y };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.currentTarget.classList.add('dragging');
  }

  function moveStagePan(event) {
    if (pinches.crop.move(event) || pinches.result.move(event)) return;
    if (!editorPanDrag || event.pointerId !== editorPanDrag.pointerId) return;
    const state = zooms[editorPanDrag.name];
    state.x = editorPanDrag.originX + event.clientX - editorPanDrag.startX;
    state.y = editorPanDrag.originY + event.clientY - editorPanDrag.startY;
    applyEditorZoom(editorPanDrag.name);
  }

  function endStagePan(event) {
    pinches.crop.up(event);
    pinches.result.up(event);
    if (!editorPanDrag || event.pointerId !== editorPanDrag.pointerId) return;
    editorPanDrag.stage.classList.remove('dragging');
    editorPanDrag = null;
  }
  const automaticSplit = () => autoSplit ??= detectSpreadGutter(pixels, settings.corners, settings.spreadTurns ?? 0);
  const effectiveSettings = () => (isBook() && settings.split == null ? { ...settings, split: automaticSplit() } : settings);
  const renderEditedPages = (maxSide, onlySide) => renderPages(pixels, effectiveSettings(), maxSide, { onlySide, cache: renderCache });
  let legacyChecked = false;
  function upgradeLegacyErasures() {
    if (legacyChecked) return;
    legacyChecked = true;
    if (!settings.erasures.some((spot) => spot && !Number.isFinite(spot.sx))) return;
    const baseSettings = source.settings.mode === 'book' && source.settings.split == null
      ? { ...source.settings, split: detectGutter(pixels, source.settings.corners) }
      : source.settings;
    settings.erasures = settings.erasures.map((spot) => (
      !spot || Number.isFinite(spot.sx) ? spot : erasureToSource(pixels, baseSettings, spot.side, spot, { cache: renderCache })
    ));
  }

  function planForMode() {
    return modeChangePlan && modeChangePlan.toMode === settings.mode ? modeChangePlan : null;
  }

  function hideModeConfirm(restoreSave = true) {
    modeConfirm.hidden = true;
    if (restoreSave) saveButton.hidden = false;
  }

  function showModeConfirm() {
    const plan = planForMode();
    modeConfirmText.textContent = plan
      ? plan.confirmText
      : '스캔 유형을 바꾸면 이 사진의 페이지 수와 순서가 바뀌어요. 계속 편집하면 기존 페이지는 그대로 남아요.';
    modeConfirm.hidden = false;
    saveButton.hidden = true;
    modeCancelButton.focus();
  }

  function syncModeUi() {
    bookControls.hidden = !isBook();
    const plan = planForMode();
    modeNote.hidden = !plan;
    if (plan) modeNote.textContent = plan.summaryText;
    const subtitle = dialog.querySelector('.dialog-header p');
    if (subtitle) {
      subtitle.textContent = isBook()
        ? '같은 사진에서 만든 두 페이지의 테두리와 보정을 함께 바꿉니다.'
        : '원본 사진을 그대로 보관하고, 스캔 결과만 바꿉니다.';
    }
    if (!modeChanged()) hideModeConfirm();
  }

  function switchMode(nextMode) {
    if (nextMode === settings.mode) return;
    upgradeLegacyErasures();
    settings.mode = nextMode;
    autoSplit = undefined;
    if (nextMode === 'book') {
      settings.split ??= null;
      settings.spreadTurns ??= 0;
      settings.straighten ??= true;
      settings.erasures = rebindSpreadErasures(pixels, settings);
    } else {
      for (const key of ['split', 'spreadTurns', 'straighten']) {
        if (Object.hasOwn(initialSettings, key)) settings[key] = initialSettings[key];
        else delete settings[key];
      }
      settings.erasures = settings.erasures.map((spot) => (spot ? { ...spot, side: 0 } : spot));
      activeSide = 0;
    }
    syncModeUi();
    const sideSelect = dialog.querySelector('[data-side]');
    if (sideSelect) sideSelect.value = String(activeSide);
    showTab('result');
    const modeMessage = nextMode === 'book'
      ? '책 모드로 바꿔 왼쪽·오른쪽 두 장 미리보기를 보여줘요.'
      : '문서 모드로 바꿔 한 장 미리보기를 보여줘요.';
    const plan = planForMode();
    announce(plan ? `${modeMessage} ${plan.summaryText}` : modeMessage);
  }

  function setDiscardPrompt(open) {
    if (open) hideModeConfirm(false);
    if (open && !confirmingDiscard) {
      focusBeforeDiscard = dialog.contains(document.activeElement) && !discardConfirm.contains(document.activeElement)
        ? document.activeElement
        : null;
      warningBeforeDiscard = warning.textContent;
    }
    confirmingDiscard = open;
    discardConfirm.hidden = !open;
    saveButton.hidden = open;
    if (open) {
      warning.textContent = DISCARD_WARNING;
      keepEditingButton.focus();
    } else {
      if (warning.textContent === DISCARD_WARNING) warning.textContent = warningBeforeDiscard;
      warningBeforeDiscard = '';
    }
  }

  function announce(text) {
    editorStatus.textContent = text;
  }

  function selectCorner(index, announceSelection = true) {
    selectedCorner = index;
    handles.forEach((handle, i) => {
      handle.setAttribute('aria-pressed', String(i === index));
      handle.classList.toggle('selected', i === index);
    });
    cornerButtons.forEach((button, i) => {
      button.setAttribute('aria-pressed', String(i === index));
    });
    if (announceSelection) {
      const { x, y } = settings.corners[index];
      announce(`${cornerNames[index]} 모서리 선택됨, 가로 ${Math.round(x * 100)}%, 세로 ${Math.round(y * 100)}%`);
    }
  }

  function moveCorner(index, dx, dy, step) {
    upgradeLegacyErasures();
    selectCorner(index, false);
    const { x, y } = settings.corners[index];
    settings.corners[index] = { x: fraction(x + dx * step), y: fraction(y + dy * step) };
    autoSplit = undefined;
    refresh();
    const next = settings.corners[index];
    announce(`${cornerNames[index]} 모서리 위치 가로 ${Math.round(next.x * 100)}%, 세로 ${Math.round(next.y * 100)}%`);
  }

  function resultTabOpen() {
    return tab === 'result' && !result.hidden;
  }

  function erasePercent(input) {
    if (input.value.trim() === '' || !Number.isFinite(input.valueAsNumber)) return null;
    const percent = input.valueAsNumber;
    if (percent < 0 || percent > 100) return null;
    return percent;
  }

  function eraseCoordsValid() {
    return erasePercent(eraseXInput) != null && erasePercent(eraseYInput) != null;
  }

  function coordLabel(input) {
    const percent = erasePercent(input);
    if (percent != null) return `${percent}%`;
    if (input.value.trim() === '') return '비어 있음';
    return `${input.value.trim()}%는 사용할 수 없음`;
  }

  function previewIsCurrent() {
    return previewReady && resultTabOpen() && Boolean(resultSheet.querySelector('canvas'));
  }

  function syncEraserTarget(announcePos = false) {
    const editable = erase && previewIsCurrent() && !working;
    eraseTarget.hidden = !editable;
    eraseTarget.style.left = `${eraserPos.x * 100}%`;
    eraseTarget.style.top = `${eraserPos.y * 100}%`;
    eraseTarget.setAttribute('aria-description', `가로 ${coordLabel(eraseXInput)}, 세로 ${coordLabel(eraseYInput)}`);
    eraseXInput.disabled = !editable;
    eraseYInput.disabled = !editable;
    applyEraseButton.disabled = !editable || !eraseCoordsValid();
    if (announcePos) announce(`지울 위치 가로 ${Math.round(eraserPos.x * 100)}%, 세로 ${Math.round(eraserPos.y * 100)}%`);
  }

  function setEraserPos(x, y, announcePos = false) {
    eraserPos = { x: fraction(x), y: fraction(y) };
    if (document.activeElement !== eraseXInput) eraseXInput.value = String(Math.round(eraserPos.x * 100));
    if (document.activeElement !== eraseYInput) eraseYInput.value = String(Math.round(eraserPos.y * 100));
    syncEraserTarget(announcePos);
  }

  function failEdit(error) {
    previewReady = false;
    const failure = message(error, '모서리를 서로 교차하지 않게 맞춰 주세요.');
    if (confirmingDiscard) warningBeforeDiscard = failure;
    else warning.textContent = failure;
    resultSheet.querySelector('canvas')?.remove();
    saveButton.disabled = true;
    syncEraserTarget(false);
    applyEditorZooms();
  }

  function applyErasure(x, y) {
    if (!erase || working || !previewIsCurrent() || !Number.isFinite(x) || !Number.isFinite(y)) return;
    try {
      setEraserPos(x, y, false);
      const spot = {
        x: eraserPos.x,
        y: eraserPos.y,
        radius: radius.valueAsNumber / 100,
      };
      settings.erasures.push(erasureToSource(pixels, effectiveSettings(), activeSide, spot, { cache: renderCache }));
      refresh();
      announce(`가로 ${Math.round(eraserPos.x * 100)}%, 세로 ${Math.round(eraserPos.y * 100)}% 위치를 지웠습니다.`);
    } catch (error) {
      failEdit(error);
    }
  }

  function drawOutline() {
    polygon.setAttribute('points', settings.corners.map(({ x, y }) => `${x * 1000},${y * 1000}`).join(' '));
    settings.corners.forEach(({ x, y }, index) => {
      handles[index].style.left = `${x * 100}%`;
      handles[index].style.top = `${y * 100}%`;
    });
    selectCorner(selectedCorner, false);
  }

  function refresh() {
    if (confirmingDiscard) setDiscardPrompt(false);
    cancelAnimationFrame(frame);
    const generation = ++previewGeneration;
    drawOutline();
    undo.disabled = !settings.erasures.some((item) => item.side === activeSide);
    const wasShowingCurrent = previewIsCurrent();
    previewReady = false;
    if (!wasShowingCurrent) syncEraserTarget(false);
    frame = requestAnimationFrame(() => {
      if (working || generation !== previewGeneration) return;
      try {
        if (splitInput && isBook()) splitInput.valueAsNumber = (settings.split ?? automaticSplit()) * 100;
        if (tab === 'result') {
          const previews = renderEditedPages(650, activeSide);
          const oldCanvas = resultSheet.querySelector('canvas');
          if (oldCanvas) oldCanvas.replaceWith(previews[activeSide]);
          else resultSheet.prepend(previews[activeSide]);
          previewReady = true;
        }
        if (confirmingDiscard) warningBeforeDiscard = '';
        else warning.textContent = '';
        saveButton.disabled = false;
        syncEraserTarget(false);
        applyEditorZooms();
      } catch (error) {
        failEdit(error);
      }
    });
  }

  function showTab(next) {
    pinches.crop.reset();
    pinches.result.reset();
    handleDrag = null;
    tab = next;
    crop.hidden = next !== 'crop';
    cropControls.hidden = next !== 'crop';
    result.hidden = next !== 'result';
    dialog.querySelector('[data-crop-hint]').hidden = crop.hidden;
    dialog.querySelector('[data-result-hint]').hidden = result.hidden;
    for (const button of dialog.querySelectorAll('[data-tab]')) button.setAttribute('aria-pressed', String(button.dataset.tab === next));
    updateZoomToolbar();
    refresh();
  }

  function setPoint(event, index) {
    upgradeLegacyErasures();
    const bounds = sourceSheet.getBoundingClientRect();
    settings.corners[index] = { x: fraction((event.clientX - bounds.left) / bounds.width), y: fraction((event.clientY - bounds.top) / bounds.height) };
    autoSplit = undefined;
    refresh();
  }

  handles.forEach((handle, index) => {
    handle.addEventListener('pointerdown', (event) => {
      if (working || event.button !== 0 || pinches.crop.active()) return;
      selectCorner(index, true);
      handle.setPointerCapture(event.pointerId);
      handleDrag = {
        handle,
        pointerId: event.pointerId,
        index,
        origin: { ...settings.corners[index] },
        autoSplit,
        moved: false,
      };
    });
    handle.addEventListener('pointermove', (event) => {
      if (!working && !pinches.crop.active() && handleDrag?.pointerId === event.pointerId && handle.hasPointerCapture(event.pointerId)) {
        handleDrag.moved = true;
        setPoint(event, index);
      }
    });
    handle.addEventListener('pointerup', (event) => {
      if (handleDrag?.pointerId === event.pointerId) handleDrag = null;
    });
    handle.addEventListener('pointercancel', (event) => {
      if (handleDrag?.pointerId === event.pointerId) handleDrag = null;
    });
    handle.addEventListener('click', () => {
      if (!working) selectCorner(index, true);
    });
    handle.addEventListener('keydown', (event) => {
      const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
      if (!direction || working) return;
      event.preventDefault();
      moveCorner(index, direction[0], direction[1], event.shiftKey ? 0.04 : 0.01);
    });
  });

  eraseTarget.addEventListener('keydown', (event) => {
    const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!direction || working || !erase) return;
    event.preventDefault();
    const step = event.shiftKey ? 0.04 : 0.01;
    setEraserPos(eraserPos.x + direction[0] * step, eraserPos.y + direction[1] * step, true);
  });

  result.addEventListener('click', (event) => {
    if (!erase || working || !previewIsCurrent() || !(event.target instanceof HTMLCanvasElement)) return;
    const bounds = event.target.getBoundingClientRect();
    applyErasure((event.clientX - bounds.left) / bounds.width, (event.clientY - bounds.top) / bounds.height);
  });

  crop.addEventListener('keydown', (event) => handleStageZoomKey(event, 'crop'));
  result.addEventListener('keydown', (event) => handleStageZoomKey(event, 'result'));
  crop.addEventListener('pointerdown', (event) => startStagePan(event, 'crop'));
  result.addEventListener('pointerdown', (event) => startStagePan(event, 'result'));
  crop.addEventListener('pointermove', moveStagePan);
  result.addEventListener('pointermove', moveStagePan);
  crop.addEventListener('pointerup', endStagePan);
  result.addEventListener('pointerup', endStagePan);
  crop.addEventListener('pointercancel', endStagePan);
  result.addEventListener('pointercancel', endStagePan);
  for (const [stage, name] of [[crop, 'crop'], [result, 'result']]) {
    stage.addEventListener('wheel', (event) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      const deltaY = normalizeWheelDelta(event.deltaY, event.deltaMode, window.innerHeight || 400);
      setEditorZoom(name, zooms[name].scale * Math.exp(-deltaY * 0.0015));
    }, { passive: false });
  }
  window.addEventListener('resize', applyEditorZooms);
  dialog.addEventListener('close', () => {
    pinches.crop.reset();
    pinches.result.reset();
    handleDrag = null;
    window.removeEventListener('resize', applyEditorZooms);
  }, { once: true });

  dialog.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button || working) return;
    if (button.dataset.tab) showTab(button.dataset.tab);
    else if (button.hasAttribute('data-zoom-in')) stepEditorZoom(tab, 1);
    else if (button.hasAttribute('data-zoom-out')) stepEditorZoom(tab, -1);
    else if (button.hasAttribute('data-zoom-fit')) fitEditorZoom(tab);
    else if (button.dataset.pan) {
      const [dx, dy] = button.dataset.pan.split(',').map(Number);
      panEditorZoom(tab, dx * zoomPanStep, dy * zoomPanStep);
    }
    else if (button.dataset.selectCorner != null) selectCorner(Number(button.dataset.selectCorner), true);
    else if (button.dataset.nudge) {
      const [dx, dy] = button.dataset.nudge.split(',').map(Number);
      moveCorner(selectedCorner, dx, dy, 0.02);
    } else if (button === eraseTarget || button.hasAttribute('data-apply-erase')) {
      if (!previewIsCurrent()) return;
      if (!eraseCoordsValid()) {
        announce('지울 위치의 가로와 세로를 0에서 100 사이로 입력해 주세요.');
        return;
      }
      applyErasure(eraseXInput.valueAsNumber / 100, eraseYInput.valueAsNumber / 100);
    } else if (button.hasAttribute('data-rotate')) {
      upgradeLegacyErasures();
      settings.turns = (settings.turns + 1) % 4;
      showTab('result');
    } else if (button.hasAttribute('data-spread-rotate')) {
      upgradeLegacyErasures();
      settings.spreadTurns = ((settings.spreadTurns ?? 0) + 1) % 4;
      settings.split = null;
      autoSplit = undefined;
      settings.erasures = rebindSpreadErasures(pixels, settings);
      showTab('result');
      announce(settings.spreadTurns % 2 ? '가로 책등을 세운 뒤 나눕니다' : '원래 방향으로 나눕니다');
    } else if (button.hasAttribute('data-detect')) {
      const outline = detectDocument(pixels, settings.mode);
      if (outline) {
        upgradeLegacyErasures();
        settings.corners = outline.corners;
        autoSplit = undefined;
        showTab('crop');
      } else {
        if (confirmingDiscard) setDiscardPrompt(false);
        warning.textContent = '테두리를 찾지 못했어요. 모서리를 직접 맞춰 주세요.';
      }
    } else if (button.hasAttribute('data-full')) {
      upgradeLegacyErasures();
      settings.corners = fullCorners();
      autoSplit = undefined;
      showTab('crop');
    } else if (button.hasAttribute('data-auto-split')) {
      try {
        upgradeLegacyErasures();
        automaticSplit();
        settings.split = null;
        showTab('result');
      } catch (error) {
        if (confirmingDiscard) setDiscardPrompt(false);
        warning.textContent = message(error, '먼저 테두리 네 점을 맞춰 주세요.');
      }
    } else if (button.hasAttribute('data-erase')) {
      erase = !erase;
      button.setAttribute('aria-pressed', String(erase));
      dialog.querySelector('[data-erase-tools]').hidden = !erase;
      result.classList.toggle('erasing', erase);
      dialog.querySelector('[data-result-hint]').textContent = erase ? '미리보기에서 지울 곳을 누르거나, 지울 위치·선택 위치 지우기 버튼을 사용하세요.' : '저장 전 스캔 결과를 확인하세요.';
      if (erase) {
        showTab('result');
        announce('가림 지우기 모드를 켰습니다. 방향키나 위치 입력으로 지울 곳을 정한 뒤 선택 위치 지우기를 누르세요.');
      } else {
        syncEraserTarget(false);
        if (confirmingDiscard) setDiscardPrompt(false);
        announce('가림 지우기 모드를 껐습니다.');
      }
    } else if (button === undo) {
      const index = settings.erasures.findLastIndex((item) => item.side === activeSide);
      if (index !== -1) {
        settings.erasures.splice(index, 1);
        announce('마지막 가림 지우기를 되돌렸습니다.');
      }
      showTab('result');
    }
  });
  dialog.addEventListener('change', (event) => {
    const target = event.target;
    if (target.name === 'edit-mode') {
      switchMode(target.value);
      return;
    }
    if (target.id === 'scan-filter') settings.filter = target.value;
    else if (target.hasAttribute('data-straighten')) {
      upgradeLegacyErasures();
      settings.straighten = target.checked;
    } else if (target.hasAttribute('data-side')) activeSide = Number(target.value);
    else return;
    showTab('result');
  });
  for (const input of [eraseXInput, eraseYInput]) {
    input.addEventListener('input', () => {
      const x = erasePercent(eraseXInput);
      const y = erasePercent(eraseYInput);
      if (x == null || y == null) {
        syncEraserTarget(false);
        return;
      }
      eraserPos = { x: fraction(x / 100), y: fraction(y / 100) };
      syncEraserTarget(true);
    });
  }
  splitInput?.addEventListener('input', () => {
    upgradeLegacyErasures();
    settings.split = splitInput.valueAsNumber / 100;
    showTab('result');
  });
  dialog.addEventListener('cancel', (event) => {
    if (event.defaultPrevented || working || !hasChanges()) return;
    event.preventDefault();
    setDiscardPrompt(true);
  });
  keepEditingButton.addEventListener('click', () => {
    if (working) return;
    setDiscardPrompt(false);
    const fallback = saveButton.disabled ? dialog.querySelector('[data-close]') : saveButton;
    const target = focusBeforeDiscard?.isConnected && !focusBeforeDiscard.disabled && !focusBeforeDiscard.closest('[hidden]')
      ? focusBeforeDiscard
      : fallback;
    focusBeforeDiscard = null;
    target?.focus();
  });
  discardChangesButton.addEventListener('click', () => {
    if (working) return;
    confirmingDiscard = false;
    dialog.close();
  });
  async function performSave() {
    if (working) return;
    working = true;
    setBusy(dialog, true);
    controls.inert = true;
    saveButton.disabled = true;
    keepEditingButton.disabled = true;
    discardChangesButton.disabled = true;
    modeCancelButton.disabled = true;
    modeApplyButton.disabled = true;
    warning.textContent = '보정한 이미지를 저장하고 있어요…';
    try {
      await save(settings, (side) => renderEditedPages(2048, side)[side]);
      changed = true;
      dialog.close();
    } catch (error) {
      warning.textContent = message(error, '보정을 저장하지 못했어요.');
    } finally {
      working = false;
      controls.inert = false;
      setBusy(dialog, false);
      saveButton.disabled = false;
      keepEditingButton.disabled = false;
      discardChangesButton.disabled = false;
      modeCancelButton.disabled = false;
      modeApplyButton.disabled = false;
    }
  }
  saveButton.addEventListener('click', async () => {
    if (!hasChanges()) { dialog.close(); return; }
    if (modeChanged()) {
      showModeConfirm();
      return;
    }
    await performSave();
  });
  modeCancelButton.addEventListener('click', () => {
    if (working) return;
    hideModeConfirm(true);
    saveButton.focus();
    announce('스캔 유형 변경을 취소했어요. 기존 페이지는 그대로 남아요.');
  });
  modeApplyButton.addEventListener('click', async () => {
    if (working) return;
    hideModeConfirm(false);
    saveButton.hidden = false;
    await performSave();
  });
  syncModeUi();
  refresh();
}
