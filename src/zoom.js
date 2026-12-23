export const zoomLevels = [1, 1.5, 2, 2.5, 3, 4];
export const minZoom = zoomLevels[0];
export const maxZoom = zoomLevels[zoomLevels.length - 1];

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
