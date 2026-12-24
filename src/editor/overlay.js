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

export function bindHandleEvents({ handles, getWorking, selectCorner, setPoint, moveCorner, isPinchActive = () => false, snapshotPoint = () => null, restorePoint = () => {}, onDragEnd = () => {} }) {
  let activeDrag = null;
  function finishDrag(event) {
    if (activeDrag?.pointerId !== event.pointerId) return;
    const drag = activeDrag;
    activeDrag = null;
    if (drag.moved) onDragEnd(drag.index);
  }
  handles.forEach((handle, index) => {
    handle.addEventListener('pointerdown', (event) => {
      if (getWorking() || event.button !== 0 || isPinchActive()) return;
      selectCorner(index, true);
      handle.setPointerCapture(event.pointerId);
      activeDrag = { handle, pointerId: event.pointerId, index, snapshot: snapshotPoint(index), moved: false };
    });
    handle.addEventListener('pointermove', (event) => {
      if (!getWorking() && !isPinchActive() && activeDrag?.pointerId === event.pointerId && handle.hasPointerCapture(event.pointerId)) {
        activeDrag.moved = true;
        setPoint(event, index);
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
    },
    clearActiveDrag() {
      activeDrag = null;
    },
  };
}
