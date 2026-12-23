import { createViewportZoomController, defaultPanStep, formatZoom, maxZoom } from '../zoom.js';

export function createPageZoomController({ app, getCurrentPage }) {
  let pageZoomPageId;
  const controller = createViewportZoomController({
    getViewport: () => app.querySelector('[data-page-viewport]'),
    getContent: (viewport) => viewport?.querySelector('img'),
    onApply: ({ state }) => {
      const level = app.querySelector('[data-zoom-level]');
      if (level) level.textContent = formatZoom(state.scale);
      const states = [
        ['zoom-out', state.scale > 1],
        ['zoom-fit', state.scale > 1],
        ['zoom-in', state.scale < maxZoom],
        ['pan-up', state.scale > 1],
        ['pan-down', state.scale > 1],
        ['pan-left', state.scale > 1],
        ['pan-right', state.scale > 1],
      ];
      for (const [action, enabled] of states) {
        const button = app.querySelector(`[data-action="${action}"]`);
        if (button) button.disabled = !enabled;
      }
    },
  });

  function applyPageZoom() {
    const viewport = app.querySelector('[data-page-viewport]');
    const image = viewport?.querySelector('img');
    if (!viewport || !image) return;
    const page = getCurrentPage();
    if (pageZoomPageId !== page?.id) {
      controller.reset({ apply: false });
      pageZoomPageId = page?.id;
    }
    controller.apply();
  }

  app.addEventListener('keydown', (event) => {
    const viewport = event.target.closest?.('[data-page-viewport]');
    if (viewport) controller.handleKeyDown(event, viewport);
  });

  app.addEventListener('wheel', (event) => {
    const viewport = event.target.closest?.('[data-page-viewport]');
    if (viewport) controller.handleWheel(event, viewport);
  }, { passive: false });

  app.addEventListener('pointerdown', (event) => {
    const viewport = event.target.closest?.('[data-page-viewport]');
    if (viewport) controller.handlePointerDown(event, viewport);
  });

  app.addEventListener('pointermove', controller.handlePointerMove);
  app.addEventListener('pointerup', controller.handlePointerUp);
  app.addEventListener('pointercancel', controller.handlePointerUp);

  window.addEventListener('resize', () => {
    if (app.querySelector('[data-page-viewport]')) applyPageZoom();
  });

  return {
    applyPageZoom,
    setPageZoom: (scale) => controller.setScale(scale),
    panPageZoom: (dx, dy) => controller.panBy(dx, dy),
    zoomIn: () => controller.stepZoom(1),
    zoomOut: () => controller.stepZoom(-1),
    zoomFit: () => controller.reset(),
    panStep: defaultPanStep,
    resetPinch: () => controller.resetGestures(),
  };
}
