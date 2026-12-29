import { setFieldError } from '../ui.js';
import { fraction } from './markup.js';

export function pointerToNormalized(event, bounds) {
  return {
    x: fraction((event.clientX - bounds.left) / bounds.width),
    y: fraction((event.clientY - bounds.top) / bounds.height),
  };
}

export function drawOutline({ polygons, handles, corners, selectedCorner, onSelectCorner }) {
  const points = corners.map(({ x, y }) => `${x * 1000},${y * 1000}`).join(' ');
  for (const shape of polygons) shape.setAttribute('points', points);
  corners.forEach(({ x, y }, index) => {
    handles[index].style.left = `${x * 100}%`;
    handles[index].style.top = `${y * 100}%`;
  });
  onSelectCorner(selectedCorner, false);
}

export function erasePercent(input) {
  if (input.value.trim() === '' || !Number.isFinite(input.valueAsNumber)) return null;
  const percent = input.valueAsNumber;
  if (percent < 0 || percent > 100) return null;
  return percent;
}

export function eraseCoordsValid(eraseXInput, eraseYInput) {
  return erasePercent(eraseXInput) != null && erasePercent(eraseYInput) != null;
}

function coordLabel(input) {
  const percent = erasePercent(input);
  if (percent != null) return `${percent}%`;
  if (input.value.trim() === '') return '비어 있음';
  return `${input.value.trim()}%는 사용할 수 없음`;
}

export function syncEraseCoordErrors(eraseXInput, eraseYInput, eraseError) {
  const xValid = erasePercent(eraseXInput) != null;
  const yValid = erasePercent(eraseYInput) != null;
  const errorMessage = !xValid && !yValid
    ? '가로와 세로 위치를 0에서 100 사이로 입력해 주세요.'
    : !xValid
      ? '가로 위치를 0에서 100 사이로 입력해 주세요.'
      : !yValid
        ? '세로 위치를 0에서 100 사이로 입력해 주세요.'
        : '';
  setFieldError(eraseXInput, eraseError, xValid ? '' : errorMessage);
  setFieldError(eraseYInput, eraseError, yValid ? '' : errorMessage);
}

export function syncEraserTarget({ eraseTarget, eraseXInput, eraseYInput, eraseError, applyEraseButton, eraserPos, editable, announcePos, announce }) {
  eraseTarget.hidden = !editable;
  eraseTarget.style.left = `${eraserPos.x * 100}%`;
  eraseTarget.style.top = `${eraserPos.y * 100}%`;
  eraseTarget.setAttribute('aria-description', `가로 ${coordLabel(eraseXInput)}, 세로 ${coordLabel(eraseYInput)}`);
  eraseXInput.disabled = !editable;
  eraseYInput.disabled = !editable;
  if (!editable) {
    setFieldError(eraseXInput, eraseError, '');
    setFieldError(eraseYInput, eraseError, '');
  } else {
    syncEraseCoordErrors(eraseXInput, eraseYInput, eraseError);
  }
  applyEraseButton.disabled = !editable || !eraseCoordsValid(eraseXInput, eraseYInput);
  if (announcePos) announce(`지울 위치 가로 ${Math.round(eraserPos.x * 100)}%, 세로 ${Math.round(eraserPos.y * 100)}%`);
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export const MAGNIFIER_DEFAULT_SIZE = 104;
const MAGNIFIER_STAGE_MARGIN = 10;
const MAGNIFIER_HANDLE_CLEARANCE = 56;
const MAGNIFIER_DEFAULT_ZOOM = 3;
const MAGNIFIER_DEFAULT_BG = '#e7ede6';
const MAGNIFIER_MIN_SAMPLE_SPAN = 16;

export function computeMagnifierPosition({
  stageRect,
  handlePoint,
  size,
  margin = MAGNIFIER_STAGE_MARGIN,
  clearance = MAGNIFIER_HANDLE_CLEARANCE,
}) {
  const maxLeft = Math.max(margin, stageRect.width - size - margin);
  const maxTop = Math.max(margin, stageRect.height - size - margin);
  const localX = handlePoint.x - stageRect.left;
  const localY = handlePoint.y - stageRect.top;
  const aboveTop = localY - clearance - size;
  let left;
  let top;
  if (aboveTop >= margin) {
    left = localX - size / 2;
    top = aboveTop;
  } else {
    top = margin;
    left = localX <= stageRect.width / 2
      ? Math.max(localX + clearance, maxLeft)
      : Math.min(localX - clearance - size, margin);
  }
  return {
    left: Math.round(clamp(left, margin, maxLeft)),
    top: Math.round(clamp(top, margin, maxTop)),
  };
}

export function drawMagnifier({
  canvas,
  source,
  point,
  corners,
  cornerIndex,
  sheetRect,
  background = MAGNIFIER_DEFAULT_BG,
  zoom = MAGNIFIER_DEFAULT_ZOOM,
}) {
  const sourceWidth = source?.naturalWidth || source?.width || 0;
  const sourceHeight = source?.naturalHeight || source?.height || 0;
  if (!(sourceWidth > 0 && sourceHeight > 0)) return false;
  const ctx = canvas?.getContext?.('2d');
  if (!ctx) return false;
  const cssSize = Math.max(1, Math.round(canvas.clientWidth || canvas.width || MAGNIFIER_DEFAULT_SIZE));
  const dpr = Math.min(globalThis.devicePixelRatio || 1, 2);
  const pixelSize = Math.max(1, Math.round(cssSize * dpr));
  if (canvas.width !== pixelSize || canvas.height !== pixelSize) {
    canvas.width = pixelSize;
    canvas.height = pixelSize;
  }
  const mid = pixelSize / 2;
  ctx.save();
  ctx.beginPath();
  ctx.arc(mid, mid, mid, 0, Math.PI * 2);
  ctx.clip();
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, pixelSize, pixelSize);

  const scaleX = sheetRect?.width > 0 ? sourceWidth / sheetRect.width : sourceWidth / 320;
  const scaleY = sheetRect?.height > 0 ? sourceHeight / sheetRect.height : sourceHeight / 320;
  const baseScale = Math.max(scaleX, scaleY);
  const sampleSpan = clamp((cssSize / Math.max(1, zoom)) * baseScale, MAGNIFIER_MIN_SAMPLE_SPAN, Math.max(sourceWidth, sourceHeight));
  const cx = fraction(point.x) * sourceWidth;
  const cy = fraction(point.y) * sourceHeight;
  const sx0 = cx - sampleSpan / 2;
  const sy0 = cy - sampleSpan / 2;

  const clampedX = Math.max(0, sx0);
  const clampedY = Math.max(0, sy0);
  const clampedRight = Math.min(sourceWidth, sx0 + sampleSpan);
  const clampedBottom = Math.min(sourceHeight, sy0 + sampleSpan);
  const clampedW = clampedRight - clampedX;
  const clampedH = clampedBottom - clampedY;
  if (clampedW > 0 && clampedH > 0) {
    const dx = ((clampedX - sx0) / sampleSpan) * pixelSize;
    const dy = ((clampedY - sy0) / sampleSpan) * pixelSize;
    const dw = (clampedW / sampleSpan) * pixelSize;
    const dh = (clampedH / sampleSpan) * pixelSize;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(source, clampedX, clampedY, clampedW, clampedH, dx, dy, dw, dh);
  }

  if (Array.isArray(corners) && corners.length === 4 && cornerIndex >= 0 && cornerIndex < 4) {
    const prev = corners[(cornerIndex + 3) % 4];
    const next = corners[(cornerIndex + 1) % 4];
    const mapPoint = (pt) => ({
      x: ((fraction(pt.x) * sourceWidth - sx0) / sampleSpan) * pixelSize,
      y: ((fraction(pt.y) * sourceHeight - sy0) / sampleSpan) * pixelSize,
    });
    const prevPx = mapPoint(prev);
    const nextPx = mapPoint(next);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const [strokeStyle, lineWidth] of [['#10382b', 4 * dpr], ['#a4f396', 2 * dpr]]) {
      ctx.beginPath();
      ctx.moveTo(prevPx.x, prevPx.y);
      ctx.lineTo(mid, mid);
      ctx.lineTo(nextPx.x, nextPx.y);
      ctx.strokeStyle = strokeStyle;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
    }
  }

  const gap = 5 * dpr;
  const arm = 15 * dpr;
  ctx.lineCap = 'round';
  for (const [strokeStyle, lineWidth] of [['#ffffffcc', 3 * dpr], ['#10382b', 1.5 * dpr]]) {
    ctx.beginPath();
    ctx.moveTo(mid - arm, mid);
    ctx.lineTo(mid - gap, mid);
    ctx.moveTo(mid + gap, mid);
    ctx.lineTo(mid + arm, mid);
    ctx.moveTo(mid, mid - arm);
    ctx.lineTo(mid, mid - gap);
    ctx.moveTo(mid, mid + gap);
    ctx.lineTo(mid, mid + arm);
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
  ctx.restore();
  return true;
}

export function bindHandleEvents({
  handles,
  getWorking,
  selectCorner,
  setPoint,
  moveCorner,
  isPinchActive = () => false,
  snapshotPoint = () => null,
  restorePoint = () => {},
  onDragStart = () => {},
  onDragMove = () => {},
  onDragEnd = () => {},
}) {
  let activeDrag = null;
  function finishDrag(event) {
    if (activeDrag?.pointerId !== event.pointerId) return;
    const drag = activeDrag;
    activeDrag = null;
    onDragEnd(drag.index, { moved: drag.moved });
  }
  handles.forEach((handle, index) => {
    handle.addEventListener('pointerdown', (event) => {
      if (getWorking() || event.button !== 0 || isPinchActive()) return;
      selectCorner(index, true);
      handle.setPointerCapture(event.pointerId);
      activeDrag = { handle, pointerId: event.pointerId, index, snapshot: snapshotPoint(index), moved: false };
      onDragStart(index, event);
    });
    handle.addEventListener('pointermove', (event) => {
      if (!getWorking() && !isPinchActive() && activeDrag?.pointerId === event.pointerId && handle.hasPointerCapture(event.pointerId)) {
        activeDrag.moved = true;
        setPoint(event, index);
        onDragMove(index, event);
      }
    });
    handle.addEventListener('pointerup', finishDrag);
    handle.addEventListener('pointercancel', finishDrag);
    handle.addEventListener('click', () => {
      if (!getWorking()) selectCorner(index, true);
    });
    handle.addEventListener('keydown', (event) => {
      const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
      if (!direction || getWorking()) return;
      event.preventDefault();
      moveCorner(index, direction[0], direction[1], event.shiftKey ? 0.04 : 0.01);
    });
  });
  return {
    cancelActiveDrag() {
      if (!activeDrag) return;
      const drag = activeDrag;
      activeDrag = null;
      if (drag.handle.hasPointerCapture?.(drag.pointerId)) {
        drag.handle.releasePointerCapture(drag.pointerId);
      }
      if (drag.moved) restorePoint(drag.index, drag.snapshot);
      onDragEnd(drag.index, { moved: false });
    },
    clearActiveDrag() {
      if (!activeDrag) return;
      const drag = activeDrag;
      activeDrag = null;
      onDragEnd(drag.index, { moved: false });
    },
  };
}
