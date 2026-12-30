import { createRenderCache, decodeImage, detectDocument, detectGutter, detectSpreadGutter, erasureToSource, fullCorners, imageCanvas, isValidCorners, quarterTurns, rebindSpreadErasures, renderPages } from './vision.js';
import { cropGeometry } from './vision/geometry.js';
import { createConflictController, handoffDialogFocus, handoffFocusOnDisable, message, openDialog, setBusy } from './ui.js';
import { cornerNames, DISCARD_WARNING, editorMarkup, formatToneValue, fraction, hideModeConfirm, normalizePageOrder, normalizeSide, normalizeToneValue, pageOrderLabel, planForMode, resultCanvasLabel, showModeConfirm, sourceCanvasLabel, syncModeUi } from './editor/markup.js';
import { bindHandleEvents, computeMagnifierPosition, drawMagnifier, drawOutline, eraseCoordsValid, erasePercent, MAGNIFIER_DEFAULT_SIZE, pointerToNormalized, syncEraserTarget } from './editor/overlay.js';
import { createZoomPanController } from './editor/zoom-pan.js';
import { isLibraryConflict } from './store.js';
import { defaultPanStep } from './zoom.js';

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) sorted[key] = canonicalValue(value[key]);
    }
    return sorted;
  }
  return value;
}

export function normalizeSettingsForCompare(settings) {
  const mode = settings.mode === 'book' ? 'book' : 'document';
  const turns = ((settings.turns ?? 0) % 4 + 4) % 4;
  const spreadTurns = ((settings.spreadTurns ?? 0) % 4 + 4) % 4;
  const pageOrder = normalizePageOrder(settings.pageOrder);
  const brightness = normalizeToneValue(settings.brightness);
  const contrast = normalizeToneValue(settings.contrast);
  return canonicalValue({
    ...settings,
    mode,
    pageOrder,
    split: settings.split ?? null,
    turns,
    spreadTurns,
    brightness,
    contrast,
  });
}

export function canonicalSettingsKey(settings) {
  return JSON.stringify(normalizeSettingsForCompare(settings));
}

export async function openEditor({ source, side, isCurrent, save, onSaved, getModeChangePlan, canSwapOrder, getOriginalMode, reload, saveAsNew, canApplyFilterToAll = false }) {
  const modeChangePlan = () => getModeChangePlan?.(settings) ?? null;
  const isOrderSwappable = () => (typeof canSwapOrder === 'function' ? canSwapOrder(settings) : canSwapOrder !== false);
  const pixels = await decodeImage(source.blob, { allowOversizedResize: true });
  if (!isCurrent()) {
    pixels.close?.();
    return;
  }
  const settings = structuredClone(source.settings);
  settings.mode = settings.mode === 'book' ? 'book' : 'document';
  if (settings.mode === 'book') settings.pageOrder = normalizePageOrder(settings.pageOrder);
  settings.brightness = normalizeToneValue(settings.brightness);
  settings.contrast = normalizeToneValue(settings.contrast);
  settings.erasures ??= [];
  const isBook = () => settings.mode === 'book';
  let autoSplitCache;
  const autoSplitKey = () => JSON.stringify({
    corners: canonicalValue(settings.corners),
    spreadTurns: quarterTurns(settings.spreadTurns),
  });
  const hasAutoSplit = () => autoSplitCache?.key === autoSplitKey();
  const automaticSplit = () => {
    const key = autoSplitKey();
    if (autoSplitCache?.key !== key) {
      autoSplitCache = { key, value: detectSpreadGutter(pixels, settings.corners, quarterTurns(settings.spreadTurns)) };
    }
    return autoSplitCache.value;
  };
  const effectiveSettings = () => (isBook() && settings.split == null ? { ...settings, split: automaticSplit() } : settings);
  if (isBook() && settings.erasures.length) {
    try {
      settings.erasures = rebindSpreadErasures(pixels, effectiveSettings());
    } catch {
    }
  }
  const initialSettings = structuredClone(settings);
  const initial = canonicalSettingsKey(initialSettings);
  let applyFilterAll = false;
  const hasChanges = () => canonicalSettingsKey(settings) !== initial || applyFilterAll;
  const book = settings.mode === 'book';
  const initialMode = settings.mode;
  const originalMode = () => getOriginalMode?.() ?? initialMode;
  const modeChanged = () => settings.mode !== originalMode();
  const initialSide = book ? normalizeSide(side) : 0;
  let activeSide = initialSide;
  let tab = 'crop';
  let erase = false;
  let selectedCorner = 0;
  let eraserPos = { x: 0.5, y: 0.5 };
  let previewReady = false;
  let frame;
  let autoSplitTimer = null;
  const autoSplitDebounceMs = 150;
  let toneTimer = null;
  const toneDebounceMs = 150;
  let changed = false;
  let working = false;
  let saveAbortController = null;
  let confirmingDiscard = false;
  let focusBeforeDiscard = null;
  let warningBeforeDiscard = '';
  const bookKeys = ['split', 'spreadTurns', 'straighten', 'pageOrder'];
  let bookDraft;
  const renderCache = createRenderCache();
  let previewGeneration = 0;

  function cancelPendingAutoSplit() {
    if (autoSplitTimer == null) return;
    clearTimeout(autoSplitTimer);
    autoSplitTimer = null;
  }

  function cancelPendingToneRefresh() {
    if (toneTimer == null) return;
    clearTimeout(toneTimer);
    toneTimer = null;
  }

  function scheduleToneRefresh() {
    cancelPendingToneRefresh();
    toneTimer = setTimeout(() => {
      toneTimer = null;
      if (!dialog.open || working || confirmingDiscard) return;
      refresh();
    }, toneDebounceMs);
  }

  function syncAutoSplitInput() {
    if (!dialog.open || !isBook() || settings.split != null) return;
    try {
      splitInput.valueAsNumber = automaticSplit() * 100;
    } catch {
    }
  }

  function scheduleAutoSplitRefresh() {
    cancelPendingAutoSplit();
    if (!isBook() || tab === 'result' || settings.split != null || hasAutoSplit()) return;
    autoSplitTimer = setTimeout(() => {
      autoSplitTimer = null;
      if (!dialog.open || working || confirmingDiscard) return;
      refresh();
    }, autoSplitDebounceMs);
  }

  const dialog = openDialog('editor-dialog', editorMarkup({ book, settings, side: initialSide, canSwapOrder: isOrderSwappable(), canApplyFilterToAll }), () => {
    window.removeEventListener('beforeunload', warnBeforeUnload);
    saveAbortController?.abort();
    cancelPendingAutoSplit();
    cancelPendingToneRefresh();
    cancelAnimationFrame(frame);
    pixels.close?.();
    if (changed) onSaved();
  });

  function warnBeforeUnload(event) {
    if (!dialog.open) return;
    event.preventDefault();
    // WebKit still presents the prompt only when returnValue is set.
    event.returnValue = true;
  }

  const sourceSheet = dialog.querySelector('.source-sheet');
  const sourceCanvas = imageCanvas(pixels, 900);
  sourceCanvas.setAttribute('role', 'img');
  sourceCanvas.setAttribute('aria-label', sourceCanvasLabel(isBook()));
  sourceSheet.prepend(sourceCanvas);
  const polygons = [...sourceSheet.querySelectorAll('.crop-outline polygon')];
  const handles = [...sourceSheet.querySelectorAll('[data-corner]')];
  const cornerButtons = [...dialog.querySelectorAll('[data-select-corner]')];
  const cropControls = dialog.querySelector('[data-crop-controls]');
  const controls = dialog.querySelector('.edit-controls');
  const result = dialog.querySelector('.result-stage');
  const resultSheet = dialog.querySelector('.result-sheet');
  const eraseTarget = dialog.querySelector('[data-erase-target]');
  const eraseXInput = dialog.querySelector('[data-erase-x]');
  const eraseYInput = dialog.querySelector('[data-erase-y]');
  const eraseError = dialog.querySelector('[data-erase-error]');
  const applyEraseButton = dialog.querySelector('[data-apply-erase]');
  const editorStatus = dialog.querySelector('[data-editor-status]');
  const crop = dialog.querySelector('.crop-stage');
  const magnifier = dialog.querySelector('[data-crop-magnifier]');
  const magnifierCanvas = magnifier?.querySelector('canvas') ?? null;
  const warning = dialog.querySelector('.inline-message');
  const discardConfirm = dialog.querySelector('[data-discard-confirm]');
  const keepEditingButton = dialog.querySelector('[data-keep-editing]');
  const discardChangesButton = dialog.querySelector('[data-discard-changes]');
  const saveButton = dialog.querySelector('[data-save]');
  const cancelSaveButton = dialog.querySelector('[data-cancel-save]');
  const resetButton = dialog.querySelector('[data-reset]');
  const filterSelect = dialog.querySelector('#scan-filter');
  const applyFilterAllInput = dialog.querySelector('[data-apply-filter-all]');
  const brightnessInput = dialog.querySelector('#scan-brightness');
  const contrastInput = dialog.querySelector('#scan-contrast');
  const brightnessValue = dialog.querySelector('[data-brightness-value]');
  const contrastValue = dialog.querySelector('[data-contrast-value]');
  const toneResetButton = dialog.querySelector('[data-tone-reset]');
  const sideSelect = dialog.querySelector('[data-side]');
  const undo = dialog.querySelector('[data-undo]');
  const radius = dialog.querySelector('[data-radius]');
  const splitInput = dialog.querySelector('[data-split]');
  const straightenInput = dialog.querySelector('[data-straighten]');
  const bookControls = dialog.querySelector('[data-book-controls]');
  const modeNote = dialog.querySelector('[data-mode-note]');
  const modeConfirm = dialog.querySelector('[data-mode-confirm]');
  const modeConfirmText = dialog.querySelector('[data-mode-confirm-text]');
  const modeCancelButton = dialog.querySelector('[data-mode-cancel]');
  const modeApplyButton = dialog.querySelector('[data-mode-apply]');
  const conflict = createConflictController(dialog, {
    reload,
    saveAsNew,
    fallbackMessage: '보정을 저장하지 못했어요.',
    onShow: () => {
      saveButton.hidden = true;
      warning.textContent = '';
    },
    onClear: (restoreSave = true) => {
      if (restoreSave && modeConfirm.hidden) saveButton.hidden = false;
    },
  });
  const zoomLevel = dialog.querySelector('[data-zoom-level]');
  const zoomOutButton = dialog.querySelector('[data-zoom-out]');
  const zoomInButton = dialog.querySelector('[data-zoom-in]');
  const zoomFitButton = dialog.querySelector('[data-zoom-fit]');
  const panButtons = [...dialog.querySelectorAll('[data-pan]')];

  let handleDragController = null;
  const zoomPan = createZoomPanController({
    crop,
    sourceSheet,
    result,
    resultSheet,
    zoomLevel,
    zoomOutButton,
    zoomInButton,
    zoomFitButton,
    panButtons,
    getTab: () => tab,
    getWorking: () => working,
    getErase: () => erase,
    onCropPinchStart: () => handleDragController?.cancelActiveDrag(),
  });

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

  function syncMode() {
    syncModeUi({
      dialog,
      settings,
      originalMode: originalMode(),
      modeChangePlan: modeChangePlan(settings),
      bookControls,
      modeNote,
      modeConfirm,
      saveButton,
      canSwapOrder: isOrderSwappable(),
    });
    sourceCanvas.setAttribute('aria-label', sourceCanvasLabel(isBook()));
  }

  const INVALID_CORNERS_GUIDANCE = '먼저 테두리 네 모서리가 서로 교차하지 않게 맞춰 주세요. 테두리를 고친 뒤 다시 시도해 주세요.';

  function cornersAreValid() {
    return isValidCorners(pixels, settings.corners);
  }

  function restoreModeRadio() {
    const radio = dialog.querySelector(`input[name="edit-mode"][value="${settings.mode}"]`);
    if (radio) radio.checked = true;
  }

  function restoreSettingsSnapshot(snapshot) {
    for (const key of Object.keys(settings)) delete settings[key];
    Object.assign(settings, snapshot);
  }

  function syncToneControls() {
    const brightness = normalizeToneValue(settings.brightness);
    const contrast = normalizeToneValue(settings.contrast);
    brightnessInput.value = String(brightness);
    contrastInput.value = String(contrast);
    brightnessValue.textContent = formatToneValue(brightness);
    contrastValue.textContent = formatToneValue(contrast);
    toneResetButton.disabled = brightness === 0 && contrast === 0;
  }

  function syncDirtyState() {
    const dirty = hasChanges();
    if (dirty) window.addEventListener('beforeunload', warnBeforeUnload);
    else window.removeEventListener('beforeunload', warnBeforeUnload);
    resetButton.disabled = !dirty;
  }

  function syncControlsFromSettings() {
    filterSelect.value = settings.filter;
    if (applyFilterAllInput) applyFilterAllInput.checked = applyFilterAll;
    syncToneControls();
    straightenInput.checked = Boolean(settings.straighten);
    restoreModeRadio();
    syncMode();
    sideSelect.value = String(activeSide);
    if (isBook() && settings.split != null) splitInput.valueAsNumber = settings.split * 100;
  }

  function rotateBy(delta) {
    upgradeLegacyErasures();
    settings.turns = (((settings.turns ?? 0) + delta) % 4 + 4) % 4;
    showTab('result');
  }

  function guideToFixCorners(guidance = INVALID_CORNERS_GUIDANCE) {
    restoreModeRadio();
    if (confirmingDiscard) setDiscardPrompt(false);
    showTab('crop');
    announce(guidance);
    requestAnimationFrame(() => {
      if (tab === 'crop') warning.textContent = guidance;
    });
    handles[selectedCorner]?.focus({ preventScroll: true });
  }

  function showOperationFailure(error, fallback) {
    const guidance = message(error, fallback);
    restoreModeRadio();
    if (!cornersAreValid()) {
      guideToFixCorners(guidance);
      return;
    }
    if (confirmingDiscard) setDiscardPrompt(false);
    warning.textContent = guidance;
    announce(guidance);
  }

  function switchMode(nextMode) {
    if (nextMode === settings.mode) return;
    if (!cornersAreValid()) {
      guideToFixCorners();
      return;
    }
    const settingsSnapshot = structuredClone(settings);
    const activeSideSnapshot = activeSide;
    try {
      upgradeLegacyErasures();
      settings.mode = nextMode;
      if (nextMode === 'book') {
        if (bookDraft) {
          for (const key of bookKeys) {
            if (Object.hasOwn(bookDraft.settings, key)) settings[key] = bookDraft.settings[key];
            else delete settings[key];
          }
          const { erasures } = settings;
          if (erasures.length === bookDraft.documentErasures.length
            && erasures.every((spot, index) => spot === bookDraft.documentErasures[index])) {
            settings.erasures = bookDraft.settings.erasures;
            legacyChecked = false;
          }
        } else {
          settings.split ??= null;
          settings.spreadTurns ??= 0;
          settings.straighten ??= true;
          settings.pageOrder = normalizePageOrder(settings.pageOrder);
        }
        if (settings.erasures.length) {
          settings.erasures = rebindSpreadErasures(pixels, effectiveSettings());
        }
        straightenInput.checked = Boolean(settings.straighten);
      } else {
        for (const key of bookKeys) {
          if (Object.hasOwn(initialSettings, key)) settings[key] = initialSettings[key];
          else delete settings[key];
        }
        settings.erasures = settings.erasures.map((spot) => (spot ? { ...spot, side: 0 } : spot));
        bookDraft = { settings: settingsSnapshot, documentErasures: settings.erasures.slice() };
        activeSide = 0;
      }
    } catch (error) {
      restoreSettingsSnapshot(settingsSnapshot);
      activeSide = activeSideSnapshot;
      legacyChecked = false;
      showOperationFailure(error, '스캔 유형을 바꾸지 못했어요. 테두리를 확인한 뒤 다시 시도해 주세요.');
      return;
    }
    syncMode();
    const sideSelect = dialog.querySelector('[data-side]');
    if (sideSelect) sideSelect.value = String(activeSide);
    showTab('result');
    const modeMessage = nextMode === 'book'
      ? `책 모드로 바꿔 ${pageOrderLabel(settings.pageOrder)} 순으로 두 장 미리보기를 보여줘요.`
      : '문서 모드로 바꿔 한 장 미리보기를 보여줘요.';
    const plan = planForMode(modeChangePlan(), settings);
    announce(plan ? `${modeMessage} ${plan.summaryText}` : modeMessage);
  }

  function setDiscardPrompt(open) {
    if (open) {
      cancelPendingAutoSplit();
      cancelPendingToneRefresh();
      hideModeConfirm(modeConfirm, saveButton, false);
    }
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
    selectCorner(index, false);
    const current = settings.corners[index];
    const next = { x: fraction(current.x + dx * step), y: fraction(current.y + dy * step) };
    if (next.x !== current.x || next.y !== current.y) {
      upgradeLegacyErasures();
      settings.corners[index] = next;
      refresh({ deferAutoSplit: true });
      scheduleAutoSplitRefresh();
    }
    announce(`${cornerNames[index]} 모서리 위치 가로 ${Math.round(next.x * 100)}%, 세로 ${Math.round(next.y * 100)}%`);
  }

  function resultTabOpen() {
    return tab === 'result' && !result.hidden;
  }

  function previewIsCurrent() {
    return previewReady && resultTabOpen() && Boolean(resultSheet.querySelector('canvas'));
  }

  function updateEraserTarget(announcePos = false) {
    syncEraserTarget({
      eraseTarget,
      eraseXInput,
      eraseYInput,
      eraseError,
      applyEraseButton,
      eraserPos,
      editable: erase && previewIsCurrent() && !working,
      announcePos,
      announce,
    });
  }

  function setEraserPos(x, y, announcePos = false) {
    eraserPos = { x: fraction(x), y: fraction(y) };
    if (document.activeElement !== eraseXInput) eraseXInput.value = String(Math.round(eraserPos.x * 100));
    if (document.activeElement !== eraseYInput) eraseYInput.value = String(Math.round(eraserPos.y * 100));
    updateEraserTarget(announcePos);
  }

  function failEdit(error) {
    previewReady = false;
    const failure = message(error, '모서리를 서로 교차하지 않게 맞춰 주세요.');
    if (confirmingDiscard) warningBeforeDiscard = failure;
    else warning.textContent = failure;
    resultSheet.querySelector('canvas')?.remove();
    saveButton.disabled = true;
    updateEraserTarget(false);
    zoomPan.applyEditorZooms();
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

  function refresh({ deferAutoSplit = false } = {}) {
    if (!deferAutoSplit) cancelPendingAutoSplit();
    cancelPendingToneRefresh();
    if (confirmingDiscard) setDiscardPrompt(false);
    cancelAnimationFrame(frame);
    const generation = ++previewGeneration;
    drawOutline({ polygons, handles, corners: settings.corners, selectedCorner, onSelectCorner: selectCorner });
    if (isBook() && settings.erasures.length && (settings.split != null || hasAutoSplit())) {
      try {
        settings.erasures = rebindSpreadErasures(pixels, effectiveSettings());
      } catch {
      }
    }
    syncDirtyState();
    undo.disabled = !settings.erasures.some((item) => item.side === activeSide);
    const wasShowingCurrent = previewIsCurrent();
    previewReady = false;
    if (!wasShowingCurrent) updateEraserTarget(false);
    frame = requestAnimationFrame(() => {
      if (working || generation !== previewGeneration) return;
      try {
        const shouldSkipAutoSplit = deferAutoSplit && tab !== 'result' && settings.split == null && !hasAutoSplit();
        if (isBook() && !shouldSkipAutoSplit) splitInput.valueAsNumber = (settings.split ?? automaticSplit()) * 100;
        if (tab === 'result') {
          const previewSide = isBook() ? normalizeSide(activeSide) : 0;
          const previews = renderEditedPages(650, previewSide);
          const previewCanvas = previews[previewSide];
          previewCanvas.setAttribute('role', 'img');
          previewCanvas.setAttribute('aria-label', resultCanvasLabel({ book: isBook(), side: previewSide }));
          const oldCanvas = resultSheet.querySelector('canvas');
          if (oldCanvas) oldCanvas.replaceWith(previewCanvas);
          else resultSheet.prepend(previewCanvas);
          previewReady = true;
        } else if (!isBook() || settings.split != null || shouldSkipAutoSplit) {
          cropGeometry(pixels, settings.corners);
        }
        if (confirmingDiscard) warningBeforeDiscard = '';
        else warning.textContent = '';
        saveButton.disabled = false;
        updateEraserTarget(false);
        zoomPan.applyEditorZooms();
      } catch (error) {
        failEdit(error);
      }
    });
  }

  function showTab(next, { deferRefresh = false } = {}) {
    cancelPendingAutoSplit();
    cancelPendingToneRefresh();
    zoomPan.resetPinches();
    handleDragController?.clearActiveDrag();
    hideMagnifier();
    tab = next;
    crop.hidden = next !== 'crop';
    cropControls.hidden = next !== 'crop';
    result.hidden = next !== 'result';
    dialog.querySelector('[data-crop-hint]').hidden = crop.hidden;
    dialog.querySelector('[data-result-hint]').hidden = result.hidden;
    for (const button of dialog.querySelectorAll('[data-tab]')) button.setAttribute('aria-pressed', String(button.dataset.tab === next));
    zoomPan.updateZoomToolbar();
    if (!deferRefresh) refresh();
    if (next === 'result') result.scrollIntoView({ block: 'start', inline: 'nearest' });
  }

  let magnifierFrame = 0;
  let magnifierDragState = null;

  function hideMagnifier() {
    if (magnifierFrame) {
      cancelAnimationFrame(magnifierFrame);
      magnifierFrame = 0;
    }
    magnifierDragState = null;
    if (magnifier) magnifier.hidden = true;
  }

  function renderMagnifier(index) {
    if (!magnifier || !magnifierCanvas || !dialog.open || tab !== 'crop' || working || zoomPan.pinchActive('crop')) {
      hideMagnifier();
      return;
    }
    const point = settings.corners[index];
    if (!point) {
      hideMagnifier();
      return;
    }
    const stageRect = crop.getBoundingClientRect();
    const sheetRect = sourceSheet.getBoundingClientRect();
    if (!(stageRect.width > 0 && stageRect.height > 0) || !(sheetRect.width > 0 && sheetRect.height > 0)) {
      hideMagnifier();
      return;
    }
    const background = magnifierDragState?.hasBackground
      ? magnifierDragState.background
      : (getComputedStyle(crop).getPropertyValue('--stage-bg').trim() || undefined);
    magnifier.hidden = false;
    const size = magnifier.offsetWidth || MAGNIFIER_DEFAULT_SIZE;
    const last = magnifierDragState?.last;
    if (
      last &&
      last.index === index &&
      last.x === point.x &&
      last.y === point.y &&
      last.stageLeft === stageRect.left &&
      last.stageTop === stageRect.top &&
      last.stageWidth === stageRect.width &&
      last.stageHeight === stageRect.height &&
      last.sheetLeft === sheetRect.left &&
      last.sheetTop === sheetRect.top &&
      last.sheetWidth === sheetRect.width &&
      last.sheetHeight === sheetRect.height &&
      last.size === size
    ) {
      return;
    }
    const handlePoint = {
      x: sheetRect.left + point.x * sheetRect.width,
      y: sheetRect.top + point.y * sheetRect.height,
    };
    const { left, top } = computeMagnifierPosition({ stageRect, handlePoint, size });
    magnifier.style.left = `${left}px`;
    magnifier.style.top = `${top}px`;
    const drawn = drawMagnifier({
      canvas: magnifierCanvas,
      source: pixels,
      point,
      corners: settings.corners,
      cornerIndex: index,
      sheetRect,
      background,
    }) || drawMagnifier({
      canvas: magnifierCanvas,
      source: sourceCanvas,
      point,
      corners: settings.corners,
      cornerIndex: index,
      sheetRect,
      background,
    });
    if (!drawn) {
      hideMagnifier();
      return;
    }
    magnifierDragState = {
      index,
      hasBackground: true,
      background,
      last: {
        index,
        x: point.x,
        y: point.y,
        stageLeft: stageRect.left,
        stageTop: stageRect.top,
        stageWidth: stageRect.width,
        stageHeight: stageRect.height,
        sheetLeft: sheetRect.left,
        sheetTop: sheetRect.top,
        sheetWidth: sheetRect.width,
        sheetHeight: sheetRect.height,
        size,
      },
    };
  }

  function scheduleMagnifier(index) {
    if (!magnifierDragState) {
      renderMagnifier(index);
      return;
    }
    magnifierDragState.index = index;
    if (magnifierFrame) return;
    magnifierFrame = requestAnimationFrame(() => {
      magnifierFrame = 0;
      if (!magnifierDragState) return;
      renderMagnifier(magnifierDragState.index);
    });
  }

  function handleMagnifierResize() {
    if (!magnifierDragState) return;
    const activeIndex = magnifierDragState.index;
    magnifierDragState = { index: activeIndex, hasBackground: false, background: undefined, last: null };
    scheduleMagnifier(activeIndex);
  }

  function setPoint(event, index) {
    upgradeLegacyErasures();
    settings.corners[index] = pointerToNormalized(event, sourceSheet.getBoundingClientRect());
    cancelPendingAutoSplit();
    refresh({ deferAutoSplit: true });
  }

  handleDragController = bindHandleEvents({
    handles,
    getWorking: () => working,
    selectCorner,
    setPoint,
    moveCorner,
    onDragStart: (index) => renderMagnifier(index),
    onDragMove: (index) => scheduleMagnifier(index),
    onDragEnd: (_index, { moved } = {}) => {
      hideMagnifier();
      if (moved) refresh();
    },
    isPinchActive: () => zoomPan.pinchActive('crop'),
    snapshotPoint: (index) => ({ ...settings.corners[index] }),
    restorePoint: (index, snapshot) => {
      if (!snapshot) return;
      settings.corners[index] = snapshot;
      refresh();
    },
  });
  function cancelActiveCornerDragOnPointerDown(event) {
    if (working || zoomPan.pinchActive('crop')) return;
    if (!event.target.closest?.('[data-corner]')) return;
    handleDragController?.cancelActiveDrag();
  }
  crop.addEventListener('pointerdown', cancelActiveCornerDragOnPointerDown, { capture: true });
  window.addEventListener('resize', handleMagnifierResize);
  dialog.addEventListener('close', () => {
    window.removeEventListener('resize', handleMagnifierResize);
    handleDragController?.clearActiveDrag();
    hideMagnifier();
  }, { once: true });

  eraseTarget.addEventListener('keydown', (event) => {
    const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!direction || working || !erase) return;
    event.preventDefault();
    const step = event.shiftKey ? 0.04 : 0.01;
    setEraserPos(eraserPos.x + direction[0] * step, eraserPos.y + direction[1] * step, true);
  });

  result.addEventListener('click', (event) => {
    if (!erase || working || !previewIsCurrent() || !(event.target instanceof HTMLCanvasElement)) return;
    const { x, y } = pointerToNormalized(event, event.target.getBoundingClientRect());
    applyErasure(x, y);
  });

  zoomPan.bindZoomEvents(dialog);

  dialog.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button || working) return;
    if (button.dataset.tab) showTab(button.dataset.tab);
    else if (button.hasAttribute('data-zoom-in')) zoomPan.stepEditorZoom(tab, 1);
    else if (button.hasAttribute('data-zoom-out')) zoomPan.stepEditorZoom(tab, -1);
    else if (button.hasAttribute('data-zoom-fit')) zoomPan.fitEditorZoom(tab);
    else if (button.dataset.pan) {
      const [dx, dy] = button.dataset.pan.split(',').map(Number);
      zoomPan.panEditorZoom(tab, dx * defaultPanStep, dy * defaultPanStep);
    }
    else if (button.dataset.selectCorner != null) selectCorner(Number(button.dataset.selectCorner), true);
    else if (button.dataset.nudge) {
      const [dx, dy] = button.dataset.nudge.split(',').map(Number);
      moveCorner(selectedCorner, dx, dy, 0.02);
    } else if (button === eraseTarget || button.hasAttribute('data-apply-erase')) {
      if (!previewIsCurrent()) return;
      if (!eraseCoordsValid(eraseXInput, eraseYInput)) {
        announce(eraseError.textContent || '지울 위치의 가로와 세로를 0에서 100 사이로 입력해 주세요.');
        return;
      }
      applyErasure(eraseXInput.valueAsNumber / 100, eraseYInput.valueAsNumber / 100);
    } else if (button.hasAttribute('data-rotate-left')) {
      rotateBy(-1);
    } else if (button.hasAttribute('data-rotate')) {
      rotateBy(1);
    } else if (button === toneResetButton) {
      if (settings.brightness === 0 && settings.contrast === 0) return;
      settings.brightness = 0;
      settings.contrast = 0;
      handoffFocusOnDisable(toneResetButton, () => brightnessInput);
      syncToneControls();
      if (tab !== 'result') showTab('result');
      else refresh();
      announce('밝기와 대비를 초기화했어요.');
    } else if (button === resetButton) {
      if (!hasChanges()) return;
      restoreSettingsSnapshot(structuredClone(initialSettings));
      applyFilterAll = false;
      activeSide = initialSide;
      bookDraft = undefined;
      legacyChecked = false;
      syncControlsFromSettings();
      refresh();
      announce('보정 설정을 처음 상태로 되돌렸어요.');
      dialog.querySelector(`[data-tab="${tab}"]`).focus({ preventScroll: true });
    } else if (button.hasAttribute('data-swap-order')) {
      if (!isBook() || !isOrderSwappable()) return;
      settings.pageOrder = normalizePageOrder(settings.pageOrder) === 'rtl' ? 'ltr' : 'rtl';
      syncMode();
      refresh();
      announce(`책 페이지 순서를 ${pageOrderLabel(settings.pageOrder)}로 바꿨어요.`);
    } else if (button.hasAttribute('data-spread-rotate')) {
      if (!cornersAreValid()) {
        guideToFixCorners();
      } else {
        const settingsSnapshot = structuredClone(settings);
        let applied = false;
        try {
          upgradeLegacyErasures();
          settings.spreadTurns = ((settings.spreadTurns ?? 0) + 1) % 4;
          settings.split = null;
          if (settings.erasures.length) {
            settings.erasures = rebindSpreadErasures(pixels, effectiveSettings());
          }
          applied = true;
        } catch (error) {
          restoreSettingsSnapshot(settingsSnapshot);
          legacyChecked = false;
          showOperationFailure(error, '펼친 면 회전을 바꾸지 못했어요. 테두리를 확인한 뒤 다시 시도해 주세요.');
        }
        if (applied) {
          showTab('result');
          announce(settings.spreadTurns % 2 ? '가로 책등을 세운 뒤 나눕니다' : '원래 방향으로 나눕니다');
        }
      }
    } else if (button.hasAttribute('data-detect')) {
      const outline = detectDocument(pixels, settings.mode);
      if (outline) {
        upgradeLegacyErasures();
        settings.corners = outline.corners;
        showTab('crop');
      } else {
        if (confirmingDiscard) setDiscardPrompt(false);
        warning.textContent = '테두리를 찾지 못했어요. 모서리를 직접 맞춰 주세요.';
      }
    } else if (button.hasAttribute('data-full')) {
      upgradeLegacyErasures();
      settings.corners = fullCorners();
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
        updateEraserTarget(false);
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
    else if (target.hasAttribute('data-apply-filter-all')) {
      applyFilterAll = target.checked;
      refresh();
      announce(applyFilterAll ? '저장 시 선택한 색상을 모든 페이지에 적용합니다.' : '선택한 색상을 이 사진에만 적용합니다.');
      return;
    } else if (target.hasAttribute('data-straighten')) {
      upgradeLegacyErasures();
      settings.straighten = target.checked;
    } else if (target.hasAttribute('data-side')) {
      activeSide = isBook() ? normalizeSide(Number(target.value)) : 0;
      announce(`${activeSide === 1 ? '오른쪽' : '왼쪽'} 페이지 미리보기로 전환했습니다.`);
    } else return;
    showTab('result');
  });
  for (const input of [eraseXInput, eraseYInput]) {
    input.addEventListener('input', () => {
      const x = erasePercent(eraseXInput);
      const y = erasePercent(eraseYInput);
      if (x == null || y == null) {
        updateEraserTarget(false);
        return;
      }
      eraserPos = { x: fraction(x / 100), y: fraction(y / 100) };
      updateEraserTarget(true);
    });
  }
  for (const [input, key] of [[brightnessInput, 'brightness'], [contrastInput, 'contrast']]) {
    input.addEventListener('input', () => {
      if (working) return;
      if (confirmingDiscard) setDiscardPrompt(false);
      settings[key] = normalizeToneValue(input.valueAsNumber);
      syncToneControls();
      syncDirtyState();
      if (tab !== 'result') showTab('result', { deferRefresh: true });
      scheduleToneRefresh();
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
    scheduleAutoSplitRefresh();
  });
  discardChangesButton.addEventListener('click', () => {
    if (working) return;
    confirmingDiscard = false;
    dialog.close();
  });
  cancelSaveButton.addEventListener('click', () => {
    if (!working || !saveAbortController || saveAbortController.signal.aborted) return;
    cancelSaveButton.disabled = true;
    cancelSaveButton.textContent = '중단하는 중…';
    warning.textContent = '모든 페이지 색상 적용 중단을 요청했어요…';
    announce(warning.textContent);
    saveAbortController.abort();
  });
  async function attemptSave(saveFn, existingFocus = null) {
    if (working) return;
    cancelPendingAutoSplit();
    cancelPendingToneRefresh();
    const active = dialog.contains(document.activeElement) ? document.activeElement : null;
    const finishFocus = existingFocus ?? handoffDialogFocus(dialog, active);
    const controller = applyFilterAll ? new AbortController() : null;
    saveAbortController = controller;
    working = true;
    handleDragController?.clearActiveDrag();
    hideMagnifier();
    setBusy(dialog, true);
    controls.inert = true;
    saveButton.disabled = true;
    keepEditingButton.disabled = true;
    discardChangesButton.disabled = true;
    modeCancelButton.disabled = true;
    modeApplyButton.disabled = true;
    conflict.reapplyButton.disabled = true;
    conflict.preserveButton.disabled = true;
    if (applyFilterAll) {
      cancelSaveButton.hidden = false;
      cancelSaveButton.disabled = false;
      cancelSaveButton.textContent = '적용 중단';
    }
    warning.textContent = applyFilterAll ? '모든 페이지에 색상을 적용하고 있어요…' : '보정한 이미지를 저장하고 있어요…';
    try {
      await saveFn(settings, (side) => renderEditedPages(2048, side)[side], {
        applyFilterAll,
        signal: controller?.signal,
        onProgress({ current, total }) {
          const text = `모든 페이지 색상 적용 중… ${current} / ${total}`;
          warning.textContent = text;
          announce(text);
        },
      });
      changed = true;
      dialog.close();
    } catch (error) {
      if (error?.name === 'AbortError') {
        warning.textContent = '모든 페이지 색상 적용을 중단했어요. 문서는 바뀌지 않았어요.';
        announce(warning.textContent);
      } else if (isLibraryConflict(error) && (reload || saveAsNew)) conflict.show(error);
      else warning.textContent = message(error, '보정을 저장하지 못했어요.');
    } finally {
      if (saveAbortController === controller) saveAbortController = null;
      working = false;
      controls.inert = false;
      setBusy(dialog, false);
      cancelSaveButton.hidden = true;
      cancelSaveButton.disabled = false;
      cancelSaveButton.textContent = '적용 중단';
      saveButton.disabled = !cornersAreValid();
      keepEditingButton.disabled = false;
      discardChangesButton.disabled = false;
      modeCancelButton.disabled = false;
      modeApplyButton.disabled = false;
      conflict.reapplyButton.disabled = false;
      conflict.preserveButton.disabled = false;
      if (!conflict.isOpen()) saveButton.hidden = false;
      finishFocus?.(conflict.isOpen()
        ? conflict.primaryAction()
        : active && !active.hidden && !active.disabled && !active.closest('[hidden]')
          ? active
          : saveButton.disabled
            ? dialog.querySelector('[data-close]') ?? saveButton
            : saveButton);
      if (dialog.open) syncAutoSplitInput();
    }
  }
  async function performSave(existingFocus = null) {
    await attemptSave(save, existingFocus);
  }
  conflict.cancelButton.addEventListener('click', () => {
    if (working) return;
    conflict.clear();
    warning.textContent = '보정 내용은 그대로 남아 있어요.';
    saveButton.focus();
  });
  conflict.reapplyButton.addEventListener('click', async () => {
    if (working || !conflict.current() || typeof reload !== 'function') return;
    cancelPendingAutoSplit();
    cancelPendingToneRefresh();
    const finishFocus = handoffDialogFocus(dialog, conflict.reapplyButton);
    working = true;
    handleDragController?.clearActiveDrag();
    hideMagnifier();
    setBusy(dialog, true);
    controls.inert = true;
    warning.textContent = '최신 버전을 불러오는 중…';
    let failed = false;
    try {
      await reload();
    } catch (error) {
      failed = true;
      if (isLibraryConflict(error)) conflict.show(error);
      warning.textContent = message(error, '최신 버전을 불러오지 못했어요.');
      return;
    } finally {
      working = false;
      controls.inert = false;
      setBusy(dialog, false);
      if (failed) {
        finishFocus?.(conflict.isOpen() ? conflict.primaryAction() : saveButton);
        if (dialog.open) syncAutoSplitInput();
      }
    }
    conflict.clear(false);
    syncMode();
    await performSave(finishFocus);
    if (!dialog.open && !conflict.isOpen()) saveButton.hidden = false;
  });
  conflict.preserveButton.addEventListener('click', async () => {
    if (working || !conflict.current() || typeof saveAsNew !== 'function') return;
    const finishFocus = handoffDialogFocus(dialog, conflict.preserveButton);
    conflict.clear(false);
    await attemptSave(saveAsNew, finishFocus);
  });
  saveButton.addEventListener('click', async () => {
    if (!hasChanges()) { dialog.close(); return; }
    if (modeChanged()) {
      showModeConfirm({ modeConfirm, modeConfirmText, saveButton, modeCancelButton, plan: planForMode(modeChangePlan(), settings) });
      return;
    }
    await performSave();
  });
  modeCancelButton.addEventListener('click', () => {
    if (working) return;
    hideModeConfirm(modeConfirm, saveButton, true);
    saveButton.focus();
    announce('스캔 유형 변경을 취소했어요. 기존 페이지는 그대로 남아요.');
  });
  modeApplyButton.addEventListener('click', async () => {
    if (working) return;
    saveButton.hidden = false;
    handoffFocusOnDisable(modeApplyButton, () => saveButton);
    hideModeConfirm(modeConfirm, saveButton, false);
    await performSave();
  });
  syncMode();
  refresh();
}
