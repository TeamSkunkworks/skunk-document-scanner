import { handoffFocusOnDisable } from '../ui.js';
import { createViewportZoomController, defaultPanStep, formatZoom, maxZoom } from '../zoom.js';

export function createPageZoomController({ app, getCurrentPage }) {
  let pageZoomPageId;
  const controller = createViewportZoomController({
    getViewport: () => app.querySelector('[data-page-viewport]'),
    getContent: (viewport) => viewport?.querySelector('img'),
    onApply: ({ state, viewport }) => {
      const level = app.querySelector('[data-zoom-level]');
      if (level) level.textContent = formatZoom(state.scale);
      const panTools = app.querySelector('[data-pan-tools]');
      const zoomInButton = app.querySelector('[data-action="zoom-in"]');
      const zoomOutButton = app.querySelector('[data-action="zoom-out"]');
      const states = [
        ['zoom-out', state.scale > 1],
        ['zoom-fit', state.scale > 1],
        ['zoom-in', state.scale < maxZoom],
        ['pan-up', state.scale > 1],
        ['pan-down', state.scale > 1],
        ['pan-left', state.scale > 1],
        ['pan-right', state.scale > 1],
      ];
      if (panTools && state.scale > 1) panTools.hidden = false;
      for (const [action, enabled] of states) {
        if (!enabled) continue;
        const button = app.querySelector(`[data-action="${action}"]`);
        if (button) button.disabled = false;
      }
      if (panTools && state.scale <= 1) {
        handoffFocusOnDisable(panTools, () => (zoomInButton && !zoomInButton.disabled ? zoomInButton : viewport));
        panTools.hidden = true;
      }
      for (const [action, enabled] of states) {
        if (enabled) continue;
        const button = app.querySelector(`[data-action="${action}"]`);
        if (!button) continue;
        const fallback = action === 'zoom-in'
          ? () => (zoomOutButton && !zoomOutButton.disabled ? zoomOutButton : viewport)
          : () => (zoomInButton && !zoomInButton.disabled ? zoomInButton : viewport);
        handoffFocusOnDisable(button, fallback);
        button.disabled = true;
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
  app.addEventListener('lostpointercapture', (event) => {
    const viewport = event.target.closest?.('[data-page-viewport]');
    if (viewport) controller.handleLostPointerCapture(event, viewport);
  });

  window.addEventListener('resize', () => {
    if (app.querySelector('[data-page-viewport]')) applyPageZoom();
  });

  return {
    applyPageZoom,
    panPageZoom: (dx, dy) => controller.panBy(dx, dy),
    zoomIn: () => controller.stepZoom(1),
    zoomOut: () => controller.stepZoom(-1),
    zoomFit: () => controller.reset(),
    panStep: defaultPanStep,
    getZoomScale: () => controller.getState().scale,
    resetPinch: () => controller.resetGestures(),
  };
}
