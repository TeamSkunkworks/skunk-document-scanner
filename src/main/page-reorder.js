const DRAG_THRESHOLD = 6;
const AUTO_SCROLL_EDGE = 44;
const AUTO_SCROLL_MAX_STEP = 14;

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

export function computeAutoScrollDelta(
  containerRect,
  pointerCoord,
  horizontal = false,
  edgeSize = AUTO_SCROLL_EDGE,
  maxStep = AUTO_SCROLL_MAX_STEP,
) {
  if (!containerRect || !Number.isFinite(pointerCoord)) return 0;
  if (!Number.isFinite(edgeSize) || edgeSize <= 0 || !Number.isFinite(maxStep) || maxStep <= 0) return 0;
  const start = horizontal ? containerRect.left : containerRect.top;
  const size = horizontal ? containerRect.width : containerRect.height;
  if (!Number.isFinite(start) || !Number.isFinite(size) || size <= 0) return 0;
  const end = start + size;
  const zone = Math.min(edgeSize, size / 2);
  if (pointerCoord < start + zone) {
    const ratio = Math.min(1, Math.max(0, (start + zone - pointerCoord) / zone));
    return -Math.ceil(ratio * maxStep);
  }
  if (pointerCoord > end - zone) {
    const ratio = Math.min(1, Math.max(0, (pointerCoord - (end - zone)) / zone));
    return Math.ceil(ratio * maxStep);
  }
  return 0;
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

function canScrollList(list, horizontal, delta) {
  if (delta === 0) return false;
  if (horizontal) {
    return delta < 0 ? list.scrollLeft > 0 : list.scrollLeft + list.clientWidth < list.scrollWidth;
  }
  return delta < 0 ? list.scrollTop > 0 : list.scrollTop + list.clientHeight < list.scrollHeight;
}

export function createPageReorderController({ app, canReorder, onMove }) {
  let drag = null;
  let suppressedRow = null;
  let suppressTimer = null;

  function clearDropIndicator(state = drag) {
    if (state?.indicatorRow) {
      state.indicatorRow.removeAttribute('data-drop-position');
      state.indicatorRow = null;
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

  function cleanupDrag(state) {
    if (state.autoScrollFrame !== null) {
      cancelAnimationFrame(state.autoScrollFrame);
      state.autoScrollFrame = null;
    }
    if (state.onListScroll) {
      state.list.removeEventListener('scroll', state.onListScroll);
      state.onListScroll = null;
    }
    if (state.onWindowResize) {
      window.removeEventListener('resize', state.onWindowResize);
      state.onWindowResize = null;
    }
    clearDropIndicator(state);
    state.row.classList.remove('dragging');
    releaseCapture(state);
  }

  function cancel() {
    if (!drag) return;
    const state = drag;
    drag = null;
    cleanupDrag(state);
  }

  function clearClickSuppression() {
    suppressedRow = null;
    clearTimeout(suppressTimer);
    suppressTimer = null;
  }

  function scheduleClickSuppression(row) {
    suppressedRow = row;
    clearTimeout(suppressTimer);
    suppressTimer = setTimeout(clearClickSuppression, 0);
  }

  function refreshLayout(state, measureDirection = false) {
    state.rects = state.rows.map((row) => row.getBoundingClientRect());
    state.listRect = state.list.getBoundingClientRect();
    if (measureDirection) {
      state.horizontal = isHorizontalPageList(state.list, state.rects);
    }
  }

  function updateDropTarget(state, clientX, clientY) {
    if (!state.rows || state.fromIndex < 0 || state.rows.length < 2) {
      cancel();
      return;
    }
    const pointerCoord = state.horizontal ? clientX : clientY;
    const target = computePageDropTarget(state.rects, state.fromIndex, pointerCoord, state.horizontal);
    clearDropIndicator(state);
    if (!target) {
      state.targetPosition = null;
      return;
    }
    const indicatorRow = state.rows[target.indicatorIndex];
    if (indicatorRow) {
      indicatorRow.setAttribute('data-drop-position', target.indicatorPosition);
      state.indicatorRow = indicatorRow;
    }
    state.targetPosition = target.targetPosition;
  }

  function stepAutoScroll(state) {
    state.autoScrollFrame = null;
    if (drag !== state || !state.active) return;
    if (!state.row.isConnected || !canReorder()) {
      cancel();
      return;
    }
    const pointerCoord = state.horizontal ? state.lastClientX : state.lastClientY;
    const delta = computeAutoScrollDelta(state.listRect, pointerCoord, state.horizontal);
    if (!canScrollList(state.list, state.horizontal, delta)) return;
    const before = state.horizontal ? state.list.scrollLeft : state.list.scrollTop;
    if (state.horizontal) state.list.scrollLeft += delta;
    else state.list.scrollTop += delta;
    const after = state.horizontal ? state.list.scrollLeft : state.list.scrollTop;
    if (after === before) return;
    refreshLayout(state, false);
    updateDropTarget(state, state.lastClientX, state.lastClientY);
    if (canScrollList(state.list, state.horizontal, delta)) {
      state.autoScrollFrame = requestAnimationFrame(() => stepAutoScroll(state));
    }
  }

  function syncAutoScroll(state) {
    const pointerCoord = state.horizontal ? state.lastClientX : state.lastClientY;
    const delta = computeAutoScrollDelta(state.listRect, pointerCoord, state.horizontal);
    if (!canScrollList(state.list, state.horizontal, delta)) {
      if (state.autoScrollFrame !== null) {
        cancelAnimationFrame(state.autoScrollFrame);
        state.autoScrollFrame = null;
      }
      return;
    }
    if (state.autoScrollFrame === null) {
      state.autoScrollFrame = requestAnimationFrame(() => stepAutoScroll(state));
    }
  }

  function activateDrag(state) {
    if (state.active) return true;
    const rows = [...state.list.querySelectorAll('.page-row[data-action="page"]')];
    const fromIndex = rows.indexOf(state.row);
    if (fromIndex < 0 || rows.length < 2) {
      cancel();
      return false;
    }
    state.rows = rows;
    state.fromIndex = fromIndex;
    refreshLayout(state, true);
    state.onListScroll = () => {
      if (drag !== state || !state.active) return;
      refreshLayout(state, false);
      updateDropTarget(state, state.lastClientX, state.lastClientY);
    };
    state.onWindowResize = () => {
      if (drag !== state || !state.active) return;
      refreshLayout(state, true);
      updateDropTarget(state, state.lastClientX, state.lastClientY);
    };
    state.list.addEventListener('scroll', state.onListScroll, { passive: true });
    window.addEventListener('resize', state.onWindowResize, { passive: true });
    state.active = true;
    state.row.classList.add('dragging');
    try {
      state.row.setPointerCapture?.(state.pointerId);
    } catch {
    }
    return true;
  }

  app.addEventListener('click', (event) => {
    if (!suppressedRow) return;
    const clickedRow = event.target?.closest?.('.page-row[data-action="page"]');
    const matches = clickedRow === suppressedRow;
    clearClickSuppression();
    if (!matches) return;
    event.preventDefault();
    event.stopPropagation();
  }, true);

  app.addEventListener('pointerdown', (event) => {
    clearClickSuppression();
    if (!canReorder() || event.button !== 0 || event.isPrimary === false) return;
    const row = event.target?.closest?.('.page-row[data-action="page"]');
    if (!row) return;
    const fromHandle = Boolean(event.target.closest?.('[data-page-drag-handle]'));
    if (event.pointerType === 'touch' && !fromHandle) return;
    const list = row.closest('.page-list');
    if (!list) return;
    const rows = list.querySelectorAll('.page-row[data-action="page"]');
    if (rows.length < 2) return;
    cancel();
    drag = {
      pointerId: event.pointerId,
      row,
      list,
      pageId: row.dataset.id,
      startX: event.clientX,
      startY: event.clientY,
      lastClientX: event.clientX,
      lastClientY: event.clientY,
      active: false,
      moved: false,
      targetPosition: null,
      indicatorRow: null,
      rows: null,
      fromIndex: -1,
      rects: null,
      listRect: null,
      horizontal: false,
      autoScrollFrame: null,
      onListScroll: null,
      onWindowResize: null,
    };
    if (fromHandle) {
      activateDrag(drag);
    }
  });

  window.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!drag.row.isConnected || !canReorder()) {
      cancel();
      return;
    }
    drag.lastClientX = event.clientX;
    drag.lastClientY = event.clientY;
    const movedEnough = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) >= DRAG_THRESHOLD;
    if (movedEnough) drag.moved = true;
    if (!drag.active) {
      if (!movedEnough) return;
      if (!activateDrag(drag)) return;
    }
    event.preventDefault();
    updateDropTarget(drag, event.clientX, event.clientY);
    syncAutoScroll(drag);
  });

  window.addEventListener('pointerup', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const state = drag;
    drag = null;
    cleanupDrag(state);
    if (!state.active) return;
    if (state.moved || state.targetPosition !== null) {
      scheduleClickSuppression(state.row);
    }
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
  };
}
