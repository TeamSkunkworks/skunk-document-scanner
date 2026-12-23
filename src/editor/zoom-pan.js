import { createViewportZoomController, formatZoom, maxZoom } from '../zoom.js';

export function createZoomPanController({
  crop,
  sourceSheet,
  result,
  resultSheet,
  zoomLevel,
  zoomOutButton,
  zoomInButton,
  zoomFitButton,
  panButtons,
  getTab,
  getWorking,
  getErase,
  onCropPinchStart,
}) {
  function stageForZoom(name) {
    return name === 'crop' ? crop : result;
  }

  function createStageController(name, stage, sheet) {
    return createViewportZoomController({
      getViewport: () => stage,
      getContent: () => sheet,
      canPinch: (event) => !getWorking() && !event.target?.closest?.('button:not(.corner-handle)'),
      canPan: (event) => !getWorking() && !event.target?.closest?.('button') && !(name === 'result' && getErase()),
      onPinchStart: name === 'crop' ? onCropPinchStart : undefined,
      onPinchEnd: () => {
        if (!controllers.crop.pointerCount() && !controllers.result.pointerCount()) updateZoomToolbar();
      },
      onApply: ({ state, content }) => {
        content.style.setProperty('--zoom-inverse', String(1 / state.scale));
        if (name === getTab()) updateZoomToolbar();
      },
    });
  }

  const controllers = {
    crop: createStageController('crop', crop, sourceSheet),
    result: createStageController('result', result, resultSheet),
  };

  const panTools = panButtons[0]?.closest?.('[data-pan-tools]') ?? null;

  function updateZoomToolbar() {
    const tab = getTab();
    const state = controllers[tab].getState();
    zoomLevel.textContent = formatZoom(state.scale);
    const activeElement = document.activeElement;
    const shouldRelocateFocus = state.scale <= 1 && activeElement
      && (panTools?.contains(activeElement) || activeElement === zoomOutButton || activeElement === zoomFitButton);
    if (panTools && !controllers[tab].pinchActive()) panTools.hidden = state.scale <= 1;
    zoomOutButton.disabled = state.scale <= 1;
    zoomInButton.disabled = state.scale >= maxZoom;
    zoomFitButton.disabled = state.scale <= 1;
    for (const button of panButtons) button.disabled = state.scale <= 1;
    if (shouldRelocateFocus) {
      const target = !zoomInButton.disabled ? zoomInButton : stageForZoom(tab);
      target?.focus?.({ preventScroll: true });
    }
  }

  function applyEditorZooms() {
    controllers.crop.apply();
    controllers.result.apply();
  }

  function stepEditorZoom(name, direction) {
    controllers[name].stepZoom(direction);
  }

  function panEditorZoom(name, dx, dy) {
    controllers[name].panBy(dx, dy);
  }

  function fitEditorZoom(name) {
    controllers[name].reset();
  }

  function resetPinches() {
    controllers.crop.resetGestures();
    controllers.result.resetGestures();
  }

  function bindZoomEvents(dialog) {
    const unbindCrop = controllers.crop.bind(crop);
    const unbindResult = controllers.result.bind(result);
    window.addEventListener('resize', applyEditorZooms);
    dialog.addEventListener('close', () => {
      unbindCrop();
      unbindResult();
      resetPinches();
      window.removeEventListener('resize', applyEditorZooms);
    }, { once: true });
  }

  return {
    updateZoomToolbar,
    applyEditorZooms,
    stepEditorZoom,
    panEditorZoom,
    fitEditorZoom,
    bindZoomEvents,
    pinchActive: (name) => controllers[name].pinchActive(),
    resetPinches,
  };
}
