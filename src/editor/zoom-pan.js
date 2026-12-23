import { clampZoom, clampedPan, createPinchController, formatZoom, maxZoom, nextZoom, normalizeWheelDelta } from '../zoom.js';
import { zoomPanStep } from './markup.js';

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
  let editorPanDrag = null;
  const zooms = { crop: { scale: 1, x: 0, y: 0 }, result: { scale: 1, x: 0, y: 0 } };

  function stageForZoom(name) {
    return name === 'crop' ? crop : result;
  }

  function sheetForZoom(name) {
    return name === 'crop' ? sourceSheet : resultSheet;
  }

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

  const panTools = panButtons[0]?.closest?.('[data-pan-tools]') ?? null;

  function updateZoomToolbar() {
    const state = zooms[getTab()];
    zoomLevel.textContent = formatZoom(state.scale);
    const activeElement = document.activeElement;
    const shouldRelocateFocus = state.scale <= 1 && activeElement
      && (panTools?.contains(activeElement) || activeElement === zoomOutButton || activeElement === zoomFitButton);
    if (panTools && !pinches[getTab()].active()) panTools.hidden = state.scale <= 1;
    zoomOutButton.disabled = state.scale <= 1;
    zoomInButton.disabled = state.scale >= maxZoom;
    zoomFitButton.disabled = state.scale <= 1;
    for (const button of panButtons) button.disabled = state.scale <= 1;
    if (shouldRelocateFocus) {
      const target = !zoomInButton.disabled ? zoomInButton : stageForZoom(getTab());
      target?.focus?.({ preventScroll: true });
    }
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
    if (name === getTab()) updateZoomToolbar();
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
    if (getWorking()) return;
    if (!event.target.closest?.('button:not(.corner-handle)') && pinches[name].down(event)) {
      if (editorPanDrag) {
        editorPanDrag.stage.classList.remove('dragging');
        editorPanDrag = null;
      }
      if (name === 'crop') onCropPinchStart?.();
      return;
    }
    if (pinches[name].active() || zooms[name].scale <= 1 || event.button !== 0) return;
    if (event.target.closest?.('button')) return;
    if (name === 'result' && getErase()) return;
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
    if (!pinches.crop.pointerCount() && !pinches.result.pointerCount()) updateZoomToolbar();
    if (!editorPanDrag || event.pointerId !== editorPanDrag.pointerId) return;
    editorPanDrag.stage.classList.remove('dragging');
    editorPanDrag = null;
  }

  function bindZoomEvents(dialog) {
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
    pinchActive: (name) => pinches[name].active(),
    resetPinches() {
      pinches.crop.reset();
      pinches.result.reset();
    },
  };
}
