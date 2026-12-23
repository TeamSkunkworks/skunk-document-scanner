import assert from 'node:assert/strict';
import test from 'node:test';
import { createViewportZoomController, defaultPanStep, maxZoom, minZoom } from '../src/zoom.js';

function createClassList() {
  const classes = new Set();
  return {
    add(name) {
      classes.add(name);
    },
    remove(name) {
      classes.delete(name);
    },
    toggle(name, force) {
      if (force === undefined) {
        if (classes.has(name)) {
          classes.delete(name);
          return false;
        }
        classes.add(name);
        return true;
      }
      if (force) classes.add(name);
      else classes.delete(name);
      return Boolean(force);
    },
    contains(name) {
      return classes.has(name);
    },
  };
}

function createFakeViewport({
  clientWidth = 220,
  clientHeight = 220,
  rect = { left: 100, top: 50, width: 220, height: 220 },
  padding = { paddingLeft: '10px', paddingRight: '10px', paddingTop: '10px', paddingBottom: '10px' },
} = {}) {
  const listeners = new Map();
  const captured = [];
  const viewport = {
    clientWidth,
    clientHeight,
    padding,
    captured,
    classList: createClassList(),
    getBoundingClientRect: () => rect,
    setPointerCapture: (pointerId) => captured.push(pointerId),
    addEventListener(type, listener, options) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ listener, options });
    },
    removeEventListener(type, listener) {
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(type, list.filter((entry) => entry.listener !== listener));
    },
    dispatch(type, event) {
      for (const entry of [...(listeners.get(type) ?? [])]) {
        entry.listener(event);
      }
    },
    listenerOptions(type) {
      return (listeners.get(type) ?? []).map((entry) => entry.options);
    },
    listenerCount(type) {
      return (listeners.get(type) ?? []).length;
    },
  };
  return viewport;
}

function createFakeContent({ offsetWidth = 200, offsetHeight = 200 } = {}) {
  const properties = new Map();
  return {
    offsetWidth,
    offsetHeight,
    style: {
      transform: '',
      setProperty(name, value) {
        properties.set(name, value);
      },
      getPropertyValue(name) {
        return properties.get(name) ?? '';
      },
    },
  };
}

function withMockBrowserGlobals(t, { innerHeight = 800 } = {}) {
  const previousGetComputedStyle = globalThis.getComputedStyle;
  const previousWindow = globalThis.window;
  globalThis.getComputedStyle = (element) => element.padding ?? {
    paddingLeft: '0px',
    paddingRight: '0px',
    paddingTop: '0px',
    paddingBottom: '0px',
  };
  globalThis.window = { innerHeight };
  t.after(() => {
    if (previousGetComputedStyle === undefined) delete globalThis.getComputedStyle;
    else globalThis.getComputedStyle = previousGetComputedStyle;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });
}

function createEvent(overrides = {}) {
  let prevented = false;
  return {
    preventDefault() {
      prevented = true;
    },
    get defaultPrevented() {
      return prevented;
    },
    ...overrides,
  };
}

test('defaultPanStep is 56 and createViewportZoomController clamps padding-aware pan and updates DOM', (t) => {
  withMockBrowserGlobals(t);
  assert.equal(defaultPanStep, 56);

  const viewport = createFakeViewport({
    clientWidth: 240,
    clientHeight: 220,
    padding: { paddingLeft: '20px', paddingRight: '20px', paddingTop: '10px', paddingBottom: '10px' },
  });
  const content = createFakeContent({ offsetWidth: 200, offsetHeight: 200 });
  const applied = [];
  let clamping = true;

  const controller = createViewportZoomController({
    getViewport: () => viewport,
    getContent: () => content,
    shouldClamp: () => clamping,
    onApply: ({ state }) => applied.push(state),
  });

  controller.setScale(2);
  assert.deepEqual(controller.getState(), { scale: 2, x: 0, y: 0 });
  assert.equal(content.style.transform, 'translate(0px, 0px) scale(2)');
  assert.equal(viewport.classList.contains('zoomed'), true);

  controller.panBy(500, -500);
  assert.deepEqual(controller.getState(), { scale: 2, x: 100, y: -100 });
  assert.equal(content.style.transform, 'translate(100px, -100px) scale(2)');

  clamping = false;
  controller.panBy(150, 0);
  assert.deepEqual(controller.getState(), { scale: 2, x: 250, y: -100 });

  clamping = true;
  controller.apply();
  assert.deepEqual(controller.getState(), { scale: 2, x: 100, y: -100 });

  controller.setScale(minZoom);
  assert.deepEqual(controller.getState(), { scale: 1, x: 0, y: 0 });
  assert.equal(content.style.transform, '');
  assert.equal(viewport.classList.contains('zoomed'), false);
  assert.equal(applied.length, 5);
});

test('createViewportZoomController handles keyboard shortcuts and respects target and canInteract guards', (t) => {
  withMockBrowserGlobals(t);
  const viewport = createFakeViewport();
  const content = createFakeContent();
  let interactive = true;

  const controller = createViewportZoomController({
    getViewport: () => viewport,
    getContent: () => content,
    canInteract: () => interactive,
  });

  const ignoredChild = createEvent({ key: '+', target: {} });
  assert.equal(controller.handleKeyDown(ignoredChild, viewport), false);
  assert.equal(ignoredChild.defaultPrevented, false);
  assert.equal(controller.getState().scale, 1);

  const zoomInPlus = createEvent({ key: '+', target: viewport });
  assert.equal(controller.handleKeyDown(zoomInPlus, viewport), true);
  assert.equal(zoomInPlus.defaultPrevented, true);
  assert.equal(controller.getState().scale, 1.5);

  const zoomInEquals = createEvent({ key: '=', target: viewport });
  assert.equal(controller.handleKeyDown(zoomInEquals, viewport), true);
  assert.equal(controller.getState().scale, 2);

  const panRight = createEvent({ key: 'ArrowRight', target: viewport });
  assert.equal(controller.handleKeyDown(panRight, viewport), true);
  assert.equal(panRight.defaultPrevented, true);
  assert.deepEqual(controller.getState(), { scale: 2, x: 56, y: 0 });

  const panDown = createEvent({ key: 'ArrowDown', target: viewport });
  controller.handleKeyDown(panDown, viewport);
  assert.deepEqual(controller.getState(), { scale: 2, x: 56, y: 56 });

  const panLeft = createEvent({ key: 'ArrowLeft', target: viewport });
  controller.handleKeyDown(panLeft, viewport);
  assert.deepEqual(controller.getState(), { scale: 2, x: 0, y: 56 });

  const panUp = createEvent({ key: 'ArrowUp', target: viewport });
  controller.handleKeyDown(panUp, viewport);
  assert.deepEqual(controller.getState(), { scale: 2, x: 0, y: 0 });

  const zoomOutMinus = createEvent({ key: '-', target: viewport });
  controller.handleKeyDown(zoomOutMinus, viewport);
  assert.equal(controller.getState().scale, 1.5);

  const zoomOutUnderscore = createEvent({ key: '_', target: viewport });
  controller.handleKeyDown(zoomOutUnderscore, viewport);
  assert.equal(controller.getState().scale, 1);

  controller.setScale(2);
  interactive = false;
  const blockedZero = createEvent({ key: '0', target: viewport });
  assert.equal(controller.handleKeyDown(blockedZero, viewport), false);
  assert.equal(blockedZero.defaultPrevented, false);
  assert.equal(controller.getState().scale, 2);

  interactive = true;
  const resetZero = createEvent({ key: '0', target: viewport });
  assert.equal(controller.handleKeyDown(resetZero, viewport), true);
  assert.equal(resetZero.defaultPrevented, true);
  assert.deepEqual(controller.getState(), { scale: 1, x: 0, y: 0 });
});

test('createViewportZoomController handles Ctrl and Meta wheel zoom with normalized delta', (t) => {
  withMockBrowserGlobals(t, { innerHeight: 500 });
  const viewport = createFakeViewport();
  const content = createFakeContent();
  const controller = createViewportZoomController({
    getViewport: () => viewport,
    getContent: () => content,
  });

  const plainWheel = createEvent({ deltaY: -100, deltaMode: 0, ctrlKey: false, metaKey: false });
  assert.equal(controller.handleWheel(plainWheel, viewport), false);
  assert.equal(plainWheel.defaultPrevented, false);
  assert.equal(controller.getState().scale, 1);

  const ctrlLineWheel = createEvent({ deltaY: -10, deltaMode: 1, ctrlKey: true, metaKey: false });
  assert.equal(controller.handleWheel(ctrlLineWheel, viewport), true);
  assert.equal(ctrlLineWheel.defaultPrevented, true);
  const expectedAfterCtrl = Math.exp(160 * 0.0015);
  assert.ok(Math.abs(controller.getState().scale - expectedAfterCtrl) < 1e-9);

  const metaPageWheel = createEvent({ deltaY: -2, deltaMode: 2, ctrlKey: false, metaKey: true });
  assert.equal(controller.handleWheel(metaPageWheel, viewport), true);
  assert.equal(controller.getState().scale, maxZoom);
});

test('createViewportZoomController supports pointer drag, pinch handoff, custom canPinch, and reset', (t) => {
  withMockBrowserGlobals(t);
  const viewport = createFakeViewport({
    clientWidth: 200,
    clientHeight: 200,
    rect: { left: 0, top: 0, width: 200, height: 200 },
    padding: { paddingLeft: '0px', paddingRight: '0px', paddingTop: '0px', paddingBottom: '0px' },
  });
  const content = createFakeContent({ offsetWidth: 200, offsetHeight: 200 });
  let pinchStarts = 0;

  const controller = createViewportZoomController({
    getViewport: () => viewport,
    getContent: () => content,
    canPinch: (event) => !event.target?.closest?.('button:not(.corner-handle)'),
    onPinchStart: () => {
      pinchStarts += 1;
    },
  });

  const unbind = controller.bind(viewport);
  assert.deepEqual(viewport.listenerOptions('wheel'), [{ passive: false }]);

  controller.setScale(2);
  const stageTarget = { closest: () => null };
  viewport.dispatch('pointerdown', { pointerId: 1, button: 0, clientX: 100, clientY: 100, target: stageTarget });
  assert.equal(viewport.classList.contains('dragging'), true);
  assert.deepEqual(viewport.captured, [1]);

  viewport.dispatch('pointermove', { pointerId: 1, clientX: 140, clientY: 70 });
  assert.deepEqual(controller.getState(), { scale: 2, x: 40, y: -30 });

  viewport.dispatch('pointerdown', { pointerId: 2, button: 0, clientX: 180, clientY: 70, target: stageTarget });
  assert.equal(pinchStarts, 1);
  assert.equal(controller.pinchActive(), true);
  assert.equal(viewport.classList.contains('dragging'), false);

  viewport.dispatch('pointermove', { pointerId: 2, clientX: 200, clientY: 70 });
  assert.ok(controller.getState().scale > 2);

  viewport.dispatch('pointerup', { pointerId: 1 });
  viewport.dispatch('pointerup', { pointerId: 2 });
  assert.equal(controller.pinchActive(), false);

  const cornerHandleTarget = {
    closest(selector) {
      return selector === 'button' ? {} : null;
    },
  };
  viewport.dispatch('pointerdown', { pointerId: 10, button: 0, clientX: 80, clientY: 100, target: cornerHandleTarget });
  assert.equal(viewport.classList.contains('dragging'), false);
  viewport.dispatch('pointerdown', { pointerId: 11, button: 0, clientX: 120, clientY: 100, target: cornerHandleTarget });
  assert.equal(pinchStarts, 2);
  assert.equal(controller.pinchActive(), true);

  controller.reset();
  assert.equal(controller.pinchActive(), false);
  assert.deepEqual(controller.getState(), { scale: 1, x: 0, y: 0 });
  assert.equal(content.style.transform, '');
  assert.equal(viewport.classList.contains('zoomed'), false);

  unbind();
  assert.equal(viewport.listenerCount('keydown'), 0);
  assert.equal(viewport.listenerCount('wheel'), 0);
  assert.equal(viewport.listenerCount('pointerdown'), 0);
  assert.equal(viewport.listenerCount('pointermove'), 0);
  assert.equal(viewport.listenerCount('pointerup'), 0);
  assert.equal(viewport.listenerCount('pointercancel'), 0);
  assert.equal(viewport.listenerCount('lostpointercapture'), 0);
});

test('createViewportZoomController enforces canPan and canInteract on pointerdown and dispatches bound keydown and wheel events', (t) => {
  withMockBrowserGlobals(t, { innerHeight: 500 });
  const viewport = createFakeViewport({
    clientWidth: 200,
    clientHeight: 200,
    rect: { left: 0, top: 0, width: 200, height: 200 },
    padding: { paddingLeft: '0px', paddingRight: '0px', paddingTop: '0px', paddingBottom: '0px' },
  });
  const content = createFakeContent({ offsetWidth: 200, offsetHeight: 200 });
  let interactive = true;
  let allowPan = true;
  let pinchStarts = 0;
  let pinchEnds = 0;

  const controller = createViewportZoomController({
    getViewport: () => viewport,
    getContent: () => content,
    canInteract: () => interactive,
    canPan: (event) => allowPan && !event.target?.closest?.('button'),
    onPinchStart: () => {
      pinchStarts += 1;
    },
    onPinchEnd: () => {
      pinchEnds += 1;
    },
  });

  const unbind = controller.bind(viewport);
  const stageTarget = { closest: () => null };

  const keyZoomIn = createEvent({ key: '+', target: viewport });
  viewport.dispatch('keydown', keyZoomIn);
  assert.equal(keyZoomIn.defaultPrevented, true);
  assert.equal(controller.getState().scale, 1.5);

  const keyPan = createEvent({ key: 'ArrowRight', target: viewport });
  viewport.dispatch('keydown', keyPan);
  assert.equal(keyPan.defaultPrevented, true);
  assert.deepEqual(controller.getState(), { scale: 1.5, x: 50, y: 0 });

  const wheelZoomIn = createEvent({ deltaY: -100, deltaMode: 0, ctrlKey: true, metaKey: false });
  viewport.dispatch('wheel', wheelZoomIn);
  assert.equal(wheelZoomIn.defaultPrevented, true);
  assert.ok(controller.getState().scale > 1.5);

  controller.setScale(2);
  allowPan = false;
  viewport.dispatch('pointerdown', { pointerId: 1, button: 0, clientX: 100, clientY: 100, target: stageTarget });
  assert.equal(viewport.classList.contains('dragging'), false);
  assert.deepEqual(viewport.captured, []);
  viewport.dispatch('pointerup', { pointerId: 1 });
  assert.equal(pinchEnds, 0);

  interactive = false;
  allowPan = true;
  viewport.dispatch('pointerdown', { pointerId: 2, button: 0, clientX: 80, clientY: 100, target: stageTarget });
  viewport.dispatch('pointerdown', { pointerId: 3, button: 0, clientX: 120, clientY: 100, target: stageTarget });
  assert.equal(viewport.classList.contains('dragging'), false);
  assert.equal(pinchStarts, 0);
  assert.equal(controller.pinchActive(), false);
  assert.equal(controller.pointerCount(), 0);

  interactive = true;
  viewport.dispatch('pointerdown', { pointerId: 4, button: 0, clientX: 80, clientY: 100, target: stageTarget });
  assert.equal(controller.pointerCount(), 1);
  viewport.dispatch('pointerdown', { pointerId: 5, button: 0, clientX: 120, clientY: 100, target: stageTarget });
  assert.equal(pinchStarts, 1);
  assert.equal(controller.pointerCount(), 2);
  assert.equal(pinchEnds, 0);

  viewport.dispatch('pointerup', { pointerId: 4 });
  assert.equal(controller.pointerCount(), 1);
  assert.equal(pinchEnds, 0);

  viewport.dispatch('pointerup', { pointerId: 5 });
  assert.equal(controller.pointerCount(), 0);
  assert.equal(pinchEnds, 1);

  unbind();
  const afterUnbindKey = createEvent({ key: '0', target: viewport });
  viewport.dispatch('keydown', afterUnbindKey);
  assert.equal(afterUnbindKey.defaultPrevented, false);
  assert.equal(controller.getState().scale, 2);
});

test('createViewportZoomController cleans up drag and pinch on pointercancel and viewport lostpointercapture', (t) => {
  withMockBrowserGlobals(t);
  const viewport = createFakeViewport({
    clientWidth: 200,
    clientHeight: 200,
    rect: { left: 0, top: 0, width: 200, height: 200 },
    padding: { paddingLeft: '0px', paddingRight: '0px', paddingTop: '0px', paddingBottom: '0px' },
  });
  const content = createFakeContent({ offsetWidth: 200, offsetHeight: 200 });
  let pinchEnds = 0;

  const controller = createViewportZoomController({
    getViewport: () => viewport,
    getContent: () => content,
    onPinchEnd: () => {
      pinchEnds += 1;
    },
  });

  const unbind = controller.bind(viewport);
  const stageTarget = { closest: () => null };
  const childHandle = { closest: () => null };

  controller.setScale(2);
  viewport.dispatch('pointerdown', { pointerId: 1, button: 0, clientX: 100, clientY: 100, target: stageTarget });
  assert.equal(viewport.classList.contains('dragging'), true);
  assert.equal(controller.pointerCount(), 1);

  viewport.dispatch('lostpointercapture', { pointerId: 1, target: childHandle });
  assert.equal(viewport.classList.contains('dragging'), true);
  assert.equal(controller.pointerCount(), 1);

  viewport.dispatch('lostpointercapture', { pointerId: 1, target: viewport });
  assert.equal(viewport.classList.contains('dragging'), false);
  assert.equal(controller.pointerCount(), 0);

  viewport.dispatch('pointerdown', { pointerId: 2, button: 0, clientX: 80, clientY: 100, target: stageTarget });
  viewport.dispatch('pointerdown', { pointerId: 3, button: 0, clientX: 120, clientY: 100, target: stageTarget });
  assert.equal(controller.pinchActive(), true);
  assert.equal(controller.pointerCount(), 2);

  viewport.dispatch('lostpointercapture', { pointerId: 2, target: childHandle });
  assert.equal(controller.pinchActive(), true);
  assert.equal(controller.pointerCount(), 2);
  assert.equal(pinchEnds, 0);

  viewport.dispatch('lostpointercapture', { pointerId: 2, target: viewport });
  assert.equal(controller.pinchActive(), false);
  assert.equal(controller.pointerCount(), 1);
  assert.equal(pinchEnds, 0);

  viewport.dispatch('pointercancel', { pointerId: 3 });
  assert.equal(controller.pointerCount(), 0);
  assert.equal(pinchEnds, 1);

  unbind();
});
