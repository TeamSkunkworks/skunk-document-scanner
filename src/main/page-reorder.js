const DRAG_THRESHOLD = 6;

export function computePageDropTarget(rects, fromIndex, pointerCoord, horizontal = false) {
  if (!Array.isArray(rects) || rects.length < 2) return null;
  if (!Number.isInteger(fromIndex) || fromIndex < 0 || fromIndex >= rects.length) return null;
  if (!Number.isFinite(pointerCoord)) return null;
  let insertIndex = rects.length;
  for (let index = 0; index < rects.length; index += 1) {
    const rect = rects[index];
    const mid = horizontal ? rect.left + rect.width / 2 : rect.top + rect.height / 2;
    if (pointerCoord < mid) {
      insertIndex = index;
      break;
    }
  }
  if (insertIndex === fromIndex || insertIndex === fromIndex + 1) return null;
  if (insertIndex < fromIndex) {
    return {
      targetPosition: insertIndex + 1,
      indicatorIndex: insertIndex,
      indicatorPosition: 'before',
    };
  }
  return {
    targetPosition: insertIndex,
    indicatorIndex: insertIndex - 1,
    indicatorPosition: 'after',
  };
}

function isHorizontalPageList(list, rects) {
  const style = globalThis.getComputedStyle?.(list);
  if (style) {
    if (style.display.includes('flex') && !style.flexDirection.startsWith('column')) return true;
    if (style.display.includes('grid')) return false;
  }
  if (rects.length >= 2) {
    return Math.abs(rects[1].left - rects[0].left) > Math.abs(rects[1].top - rects[0].top);
  }
  return false;
}

export function createPageReorderController({ app, canReorder, onMove }) {
  let drag = null;
  let suppressClick = false;
  let suppressTimer = null;

  function clearDropIndicator() {
    if (drag?.indicatorRow) {
      drag.indicatorRow.removeAttribute('data-drop-position');
      drag.indicatorRow = null;
    }
  }

  function releaseCapture(state) {
    try {
      if (state.row.hasPointerCapture?.(state.pointerId)) {
        state.row.releasePointerCapture(state.pointerId);
      }
    } catch {
    }
  }

  function cancel() {
    if (!drag) return;
    const state = drag;
    drag = null;
    if (state.indicatorRow) state.indicatorRow.removeAttribute('data-drop-position');
    state.row.classList.remove('dragging');
    releaseCapture(state);
  }

  function scheduleClickSuppression() {
    suppressClick = true;
    clearTimeout(suppressTimer);
    suppressTimer = setTimeout(() => {
      suppressClick = false;
      suppressTimer = null;
    }, 0);
  }

  function activateDrag(state) {
    if (state.active) return;
    state.active = true;
    state.row.classList.add('dragging');
    try {
      state.row.setPointerCapture?.(state.pointerId);
    } catch {
    }
  }

  function updateDropTarget(state, clientX, clientY) {
    const rows = [...state.list.querySelectorAll('.page-row[data-action="page"]')];
    const fromIndex = rows.indexOf(state.row);
    if (fromIndex < 0 || rows.length < 2) {
      cancel();
      return;
    }
    const rects = rows.map((row) => row.getBoundingClientRect());
    const horizontal = isHorizontalPageList(state.list, rects);
    const pointerCoord = horizontal ? clientX : clientY;
    const target = computePageDropTarget(rects, fromIndex, pointerCoord, horizontal);
    clearDropIndicator();
    if (!target) {
      state.targetPosition = null;
      return;
    }
    const indicatorRow = rows[target.indicatorIndex];
    if (indicatorRow) {
      indicatorRow.setAttribute('data-drop-position', target.indicatorPosition);
      state.indicatorRow = indicatorRow;
    }
    state.targetPosition = target.targetPosition;
  }

  app.addEventListener('click', (event) => {
    if (!suppressClick) return;
    suppressClick = false;
    clearTimeout(suppressTimer);
    suppressTimer = null;
    event.preventDefault();
    event.stopPropagation();
  }, true);

  app.addEventListener('pointerdown', (event) => {
    if (!canReorder() || event.button !== 0 || event.isPrimary === false) return;
    const row = event.target?.closest?.('.page-row[data-action="page"]');
    if (!row) return;
    const list = row.closest('.page-list');
    if (!list) return;
    const rows = list.querySelectorAll('.page-row[data-action="page"]');
    if (rows.length < 2) return;
    cancel();
    const fromHandle = Boolean(event.target.closest?.('[data-page-drag-handle]'));
    drag = {
      pointerId: event.pointerId,
      row,
      list,
      pageId: row.dataset.id,
      startX: event.clientX,
      startY: event.clientY,
      active: false,
      targetPosition: null,
      indicatorRow: null,
    };
    if (fromHandle) {
      event.preventDefault();
      activateDrag(drag);
    }
  });

  window.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!drag.row.isConnected || !canReorder()) {
      cancel();
      return;
    }
    if (!drag.active) {
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < DRAG_THRESHOLD) return;
      activateDrag(drag);
    }
    event.preventDefault();
    updateDropTarget(drag, event.clientX, event.clientY);
  });

  window.addEventListener('pointerup', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const state = drag;
    drag = null;
    if (state.indicatorRow) state.indicatorRow.removeAttribute('data-drop-position');
    state.row.classList.remove('dragging');
    releaseCapture(state);
    if (!state.active) return;
    scheduleClickSuppression();
    if (state.targetPosition !== null && canReorder()) {
      onMove(state.pageId, state.targetPosition);
    }
  });

  window.addEventListener('pointercancel', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    cancel();
  });

  app.addEventListener('lostpointercapture', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    cancel();
  });

  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !drag?.active) return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  }, true);

  window.addEventListener('blur', cancel);

  return {
    cancel,
    isDragging: () => Boolean(drag?.active),
  };
}
