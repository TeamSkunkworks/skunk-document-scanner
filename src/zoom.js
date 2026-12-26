const zoomLevels = [1, 1.5, 2, 2.5, 3, 4];
export const minZoom = zoomLevels[0];
export const maxZoom = zoomLevels[zoomLevels.length - 1];
export const defaultPanStep = 56;

export function clampZoom(value) {
  if (!Number.isFinite(value)) return minZoom;
  return Math.max(minZoom, Math.min(maxZoom, value));
}

export function nextZoom(value, direction) {
  const current = clampZoom(value);
  if (direction > 0) return zoomLevels.find((level) => level > current + 0.001) ?? maxZoom;
  if (direction < 0) return [...zoomLevels].reverse().find((level) => level < current - 0.001) ?? minZoom;
  return current;
}

export function maxPanOffset(contentSize, viewportSize, scale) {
  if (!Number.isFinite(contentSize) || !Number.isFinite(viewportSize) || !Number.isFinite(scale)) return 0;
  return Math.max(0, (contentSize * scale - viewportSize) / 2);
}

export function clampedPan(pan, { contentWidth, contentHeight, viewportWidth, viewportHeight, scale }) {
  const maxX = maxPanOffset(contentWidth, viewportWidth, scale);
  const maxY = maxPanOffset(contentHeight, viewportHeight, scale);
  const x = Number.isFinite(pan?.x) ? pan.x : 0;
  const y = Number.isFinite(pan?.y) ? pan.y : 0;
  return {
    x: Math.max(-maxX, Math.min(maxX, x)),
    y: Math.max(-maxY, Math.min(maxY, y)),
  };
}

export function formatZoom(scale) {
  return `${Math.round(clampZoom(scale) * 100)}%`;
}

export function normalizeWheelDelta(deltaY, deltaMode = 0, pageHeight = 400) {
  if (!Number.isFinite(deltaY)) return 0;
  if (deltaMode === 1) return deltaY * 16;
  if (deltaMode === 2) return deltaY * (Number.isFinite(pageHeight) && pageHeight > 0 ? pageHeight : 400);
  return deltaY;
}

export function pinchTransform(start, p1, p2) {
  const distance = Math.hypot(p2.x - p1.x, p2.y - p1.y);
  if (!Number.isFinite(start?.distance) || start.distance <= 0 || !Number.isFinite(distance) || distance <= 0) {
    return { scale: clampZoom(start?.scale ?? minZoom), x: start?.x ?? 0, y: start?.y ?? 0 };
  }
  const midX = (p1.x + p2.x) / 2;
  const midY = (p1.y + p2.y) / 2;
  const scale = clampZoom(start.scale * (distance / start.distance));
  const ratio = start.scale > 0 ? scale / start.scale : 1;
  if (Number.isFinite(start.cx) && Number.isFinite(start.cy)) {
    return {
      scale,
      x: midX - start.cx - (start.midX - start.cx - start.x) * ratio,
      y: midY - start.cy - (start.midY - start.cy - start.y) * ratio,
    };
  }
  return {
    scale,
    x: start.x + (midX - start.midX),
    y: start.y + (midY - start.midY),
  };
}

export function createPinchController({ getState, getCenter, apply }) {
  const pointers = new Map();
  let pinch = null;

  function down(event) {
    if (pointers.size >= 2 && !pointers.has(event.pointerId)) return false;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size !== 2) return false;
    const [p1, p2] = [...pointers.values()];
    const state = getState();
    const center = getCenter?.();
    pinch = {
      scale: state.scale,
      x: state.x,
      y: state.y,
      cx: center?.x,
      cy: center?.y,
      distance: Math.hypot(p2.x - p1.x, p2.y - p1.y),
      midX: (p1.x + p2.x) / 2,
      midY: (p1.y + p2.y) / 2,
    };
    return true;
  }

  function move(event) {
    if (!pointers.has(event.pointerId)) return false;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (!pinch || pointers.size !== 2) return false;
    const [p1, p2] = [...pointers.values()];
    apply(pinchTransform(pinch, p1, p2));
    return true;
  }

  function up(event) {
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinch = null;
  }

  function reset() {
    pointers.clear();
    pinch = null;
  }

  return {
    down,
    move,
    up,
    reset,
    active: () => pointers.size >= 2,
    pointerCount: () => pointers.size,
  };
}

export function createViewportZoomController({
  getViewport,
  getContent,
  panStep = defaultPanStep,
  canInteract = () => true,
  canPinch = (event) => !event.target?.closest?.('button'),
  canPan = (event) => !event.target?.closest?.('button'),
  shouldClamp = () => true,
  onPinchStart,
  onPinchEnd,
  onApply,
}) {
  let state = { scale: minZoom, x: 0, y: 0 };
  let panDrag = null;
  let pinchSession = false;

  const pinch = createPinchController({
    getState: () => state,
    getCenter: () => {
      const rect = getViewport?.()?.getBoundingClientRect?.();
      return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : undefined;
    },
    apply: ({ scale, x, y }) => {
      state.scale = scale;
      state.x = x;
      state.y = y;
      apply();
    },
  });

  function clearDrag() {
    if (panDrag) {
      panDrag.viewport.classList.remove('dragging');
      panDrag = null;
    } else {
      getViewport?.()?.classList.remove('dragging');
    }
  }

  function apply() {
    const viewport = getViewport?.();
    const content = getContent?.(viewport);
    if (!viewport || !content) return;
    state.scale = clampZoom(state.scale);
    if (state.scale <= minZoom) {
      state.scale = minZoom;
      state.x = 0;
      state.y = 0;
    } else if (shouldClamp() && content.offsetWidth && content.offsetHeight && viewport.clientWidth && viewport.clientHeight) {
      const style = globalThis.getComputedStyle?.(viewport);
      const pan = clampedPan(state, {
        contentWidth: content.offsetWidth,
        contentHeight: content.offsetHeight,
        viewportWidth: viewport.clientWidth - (parseFloat(style?.paddingLeft) || 0) - (parseFloat(style?.paddingRight) || 0),
        viewportHeight: viewport.clientHeight - (parseFloat(style?.paddingTop) || 0) - (parseFloat(style?.paddingBottom) || 0),
        scale: state.scale,
      });
      state.x = pan.x;
      state.y = pan.y;
    }
    content.style.transform = state.scale === minZoom ? '' : `translate(${state.x}px, ${state.y}px) scale(${state.scale})`;
    viewport.classList.toggle('zoomed', state.scale > minZoom);
    onApply?.({ state: { ...state }, viewport, content });
  }

  function setScale(scale) {
    state.scale = clampZoom(scale);
    apply();
  }

  function stepZoom(direction) {
    setScale(nextZoom(state.scale, direction));
  }

  function panBy(dx, dy) {
    if (state.scale <= minZoom) return;
    state.x += dx;
    state.y += dy;
    apply();
  }

  function resetGestures() {
    pinchSession = false;
    pinch.reset();
    clearDrag();
  }

  function reset({ apply: shouldApply = true } = {}) {
    state = { scale: minZoom, x: 0, y: 0 };
    resetGestures();
    if (shouldApply) apply();
  }

  function handleKeyDown(event, viewport = getViewport?.()) {
    if (!viewport || event.target !== viewport || !canInteract(event)) return false;
    const directions = {
      ArrowUp: [0, -panStep],
      ArrowDown: [0, panStep],
      ArrowLeft: [-panStep, 0],
      ArrowRight: [panStep, 0],
    };
    const direction = directions[event.key];
    if (direction) {
      event.preventDefault();
      panBy(direction[0], direction[1]);
      return true;
    }
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      stepZoom(1);
      return true;
    }
    if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      stepZoom(-1);
      return true;
    }
    if (event.key === '0') {
      event.preventDefault();
      reset();
      return true;
    }
    return false;
  }

  function handleWheel(event, viewport = getViewport?.()) {
    if (!viewport || !(event.ctrlKey || event.metaKey) || !canInteract(event)) return false;
    event.preventDefault();
    const deltaY = normalizeWheelDelta(event.deltaY, event.deltaMode, globalThis.window?.innerHeight || 400);
    setScale(state.scale * Math.exp(-deltaY * 0.0015));
    return true;
  }

  function handlePointerDown(event, viewport = getViewport?.()) {
    if (!viewport || !canInteract(event)) return false;
    if (canPinch(event) && pinch.down(event)) {
      pinchSession = true;
      clearDrag();
      onPinchStart?.();
      return true;
    }
    if (pinch.active() || state.scale <= minZoom || event.button !== 0 || !canPan(event)) return false;
    panDrag = {
      pointerId: event.pointerId,
      viewport,
      startX: event.clientX,
      startY: event.clientY,
      originX: state.x,
      originY: state.y,
    };
    viewport.setPointerCapture?.(event.pointerId);
    viewport.classList.add('dragging');
    return true;
  }

  function handlePointerMove(event) {
    if (pinch.move(event)) return true;
    if (!panDrag || event.pointerId !== panDrag.pointerId) return false;
    state.x = panDrag.originX + event.clientX - panDrag.startX;
    state.y = panDrag.originY + event.clientY - panDrag.startY;
    apply();
    return true;
  }

  function handlePointerUp(event) {
    pinch.up(event);
    if (pinchSession && pinch.pointerCount() === 0) {
      pinchSession = false;
      onPinchEnd?.();
    }
    if (!panDrag || event.pointerId !== panDrag.pointerId) return false;
    clearDrag();
    return true;
  }

  function handleLostPointerCapture(event, viewport = getViewport?.()) {
    if (!viewport || event.target !== viewport) return false;
    return handlePointerUp(event);
  }

  function bind(viewport = getViewport?.()) {
    if (!viewport) return () => {};
    const ownerWindow = viewport.ownerDocument?.defaultView ?? globalThis.window;
    const onKeyDown = (event) => handleKeyDown(event, viewport);
    const onWheel = (event) => handleWheel(event, viewport);
    const onPointerDown = (event) => handlePointerDown(event, viewport);
    const onLostPointerCapture = (event) => handleLostPointerCapture(event, viewport);
    viewport.addEventListener('keydown', onKeyDown);
    viewport.addEventListener('wheel', onWheel, { passive: false });
    viewport.addEventListener('pointerdown', onPointerDown);
    viewport.addEventListener('pointermove', handlePointerMove);
    viewport.addEventListener('pointerup', handlePointerUp);
    viewport.addEventListener('pointercancel', handlePointerUp);
    viewport.addEventListener('lostpointercapture', onLostPointerCapture);
    ownerWindow?.addEventListener?.('pointerup', handlePointerUp, true);
    ownerWindow?.addEventListener?.('pointercancel', handlePointerUp, true);
    return () => {
      viewport.removeEventListener('keydown', onKeyDown);
      viewport.removeEventListener('wheel', onWheel);
      viewport.removeEventListener('pointerdown', onPointerDown);
      viewport.removeEventListener('pointermove', handlePointerMove);
      viewport.removeEventListener('pointerup', handlePointerUp);
      viewport.removeEventListener('pointercancel', handlePointerUp);
      viewport.removeEventListener('lostpointercapture', onLostPointerCapture);
      ownerWindow?.removeEventListener?.('pointerup', handlePointerUp, true);
      ownerWindow?.removeEventListener?.('pointercancel', handlePointerUp, true);
    };
  }

  return {
    getState: () => ({ ...state }),
    apply,
    setScale,
    stepZoom,
    panBy,
    reset,
    resetGestures,
    pinchActive: () => pinch.active(),
    pointerCount: () => pinch.pointerCount(),
    panStep,
    handleKeyDown,
    handleWheel,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handleLostPointerCapture,
    bind,
  };
}
