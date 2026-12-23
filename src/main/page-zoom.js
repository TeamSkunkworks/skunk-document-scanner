import { clampZoom, clampedPan, createPinchController, formatZoom, maxZoom, nextZoom, normalizeWheelDelta } from '../zoom.js';

export function createPageZoomController({ app, getCurrentPage }) {
  let pageZoom = { scale: 1, x: 0, y: 0 };
  let pageZoomPageId;
  let pagePanDrag = null;
  const pagePanStep = 56;
  const pagePinch = createPinchController({
    getState: () => pageZoom,
    getCenter: () => {
      const rect = app.querySelector('[data-page-viewport]')?.getBoundingClientRect();
      return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : undefined;
    },
    apply: ({ scale, x, y }) => {
      pageZoom.scale = scale;
      pageZoom.x = x;
      pageZoom.y = y;
      applyPageZoom();
    },
  });

  function applyPageZoom() {
    const viewport = app.querySelector('[data-page-viewport]');
    const image = viewport?.querySelector('img');
    if (!viewport || !image) return;
    const page = getCurrentPage();
    if (pageZoomPageId !== page?.id) {
      pageZoom = { scale: 1, x: 0, y: 0 };
      pageZoomPageId = page?.id;
    }
    pageZoom.scale = clampZoom(pageZoom.scale);
    if (pageZoom.scale <= 1) {
      pageZoom.scale = 1;
      pageZoom.x = 0;
      pageZoom.y = 0;
    } else if (image.offsetWidth && image.offsetHeight) {
      const style = getComputedStyle(viewport);
      const pan = clampedPan(pageZoom, {
        contentWidth: image.offsetWidth,
        contentHeight: image.offsetHeight,
        viewportWidth: viewport.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        viewportHeight: viewport.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
        scale: pageZoom.scale,
      });
      pageZoom.x = pan.x;
      pageZoom.y = pan.y;
    }
    image.style.transform = pageZoom.scale === 1 ? '' : `translate(${pageZoom.x}px, ${pageZoom.y}px) scale(${pageZoom.scale})`;
    viewport.classList.toggle('zoomed', pageZoom.scale > 1);
    const level = app.querySelector('[data-zoom-level]');
    if (level) level.textContent = formatZoom(pageZoom.scale);
    const panTools = app.querySelector('[data-pan-tools]');
    const zoomInButton = app.querySelector('[data-action="zoom-in"]');
    const zoomOutButton = app.querySelector('[data-action="zoom-out"]');
    const zoomFitButton = app.querySelector('[data-action="zoom-fit"]');
    const activeElement = document.activeElement;
    const shouldRelocateFocus = pageZoom.scale <= 1 && activeElement
      && (panTools?.contains(activeElement) || activeElement === zoomOutButton || activeElement === zoomFitButton);
    if (panTools) panTools.hidden = pageZoom.scale <= 1;
    const states = [
      ['zoom-out', pageZoom.scale > 1],
      ['zoom-fit', pageZoom.scale > 1],
      ['zoom-in', pageZoom.scale < maxZoom],
      ['pan-up', pageZoom.scale > 1],
      ['pan-down', pageZoom.scale > 1],
      ['pan-left', pageZoom.scale > 1],
      ['pan-right', pageZoom.scale > 1],
    ];
    for (const [action, enabled] of states) {
      const button = app.querySelector(`[data-action="${action}"]`);
      if (button) button.disabled = !enabled;
    }
    if (shouldRelocateFocus) {
      const target = zoomInButton && !zoomInButton.disabled ? zoomInButton : viewport;
      target.focus?.({ preventScroll: true });
    }
  }

  function setPageZoom(scale) {
    pageZoom.scale = clampZoom(scale);
    applyPageZoom();
  }

  function panPageZoom(dx, dy) {
    if (pageZoom.scale <= 1) return;
    pageZoom.x += dx;
    pageZoom.y += dy;
    applyPageZoom();
  }

  function endPagePan(event) {
    pagePinch.up(event);
    if (!pagePanDrag || event.pointerId !== pagePanDrag.pointerId) return;
    pagePanDrag.viewport.classList.remove('dragging');
    pagePanDrag = null;
  }

  app.addEventListener('keydown', (event) => {
    const viewport = event.target.closest?.('[data-page-viewport]');
    if (!viewport || event.target !== viewport) return;
    const directions = { ArrowUp: [0, -pagePanStep], ArrowDown: [0, pagePanStep], ArrowLeft: [-pagePanStep, 0], ArrowRight: [pagePanStep, 0] };
    const direction = directions[event.key];
    if (direction) {
      event.preventDefault();
      panPageZoom(direction[0], direction[1]);
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      setPageZoom(nextZoom(pageZoom.scale, 1));
    } else if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      setPageZoom(nextZoom(pageZoom.scale, -1));
    } else if (event.key === '0') {
      event.preventDefault();
      setPageZoom(1);
    }
  });

  app.addEventListener('wheel', (event) => {
    if (!event.target.closest?.('[data-page-viewport]') || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    const deltaY = normalizeWheelDelta(event.deltaY, event.deltaMode, window.innerHeight || 400);
    setPageZoom(pageZoom.scale * Math.exp(-deltaY * 0.0015));
  }, { passive: false });

  app.addEventListener('pointerdown', (event) => {
    const viewport = event.target.closest?.('[data-page-viewport]');
    if (!viewport || event.target.closest('button')) return;
    if (pagePinch.down(event)) {
      if (pagePanDrag) {
        pagePanDrag.viewport.classList.remove('dragging');
        pagePanDrag = null;
      }
      return;
    }
    if (pagePinch.active() || pageZoom.scale <= 1 || event.button !== 0) return;
    pagePanDrag = { pointerId: event.pointerId, viewport, startX: event.clientX, startY: event.clientY, originX: pageZoom.x, originY: pageZoom.y };
    viewport.setPointerCapture?.(event.pointerId);
    viewport.classList.add('dragging');
  });

  app.addEventListener('pointermove', (event) => {
    if (pagePinch.move(event)) return;
    if (!pagePanDrag || event.pointerId !== pagePanDrag.pointerId) return;
    pageZoom.x = pagePanDrag.originX + event.clientX - pagePanDrag.startX;
    pageZoom.y = pagePanDrag.originY + event.clientY - pagePanDrag.startY;
    applyPageZoom();
  });

  app.addEventListener('pointerup', endPagePan);
  app.addEventListener('pointercancel', endPagePan);

  window.addEventListener('resize', () => {
    if (app.querySelector('[data-page-viewport]')) applyPageZoom();
  });

  return {
    applyPageZoom,
    setPageZoom,
    panPageZoom,
    zoomIn: () => setPageZoom(nextZoom(pageZoom.scale, 1)),
    zoomOut: () => setPageZoom(nextZoom(pageZoom.scale, -1)),
    zoomFit: () => setPageZoom(1),
    panStep: pagePanStep,
    resetPinch: () => pagePinch.reset(),
  };
}
