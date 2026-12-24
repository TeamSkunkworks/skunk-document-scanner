import assert from 'node:assert/strict';
import test from 'node:test';
import {
  handoffDialogFocus,
  handoffFocusOnDisable,
  preserveBusyFocus,
} from '../src/ui.js';

function createFakeDom() {
  const listeners = new Map();
  const doc = {
    body: { tagName: 'BODY', isConnected: true },
    activeElement: null,
    addEventListener(type, fn, capture) {
      const key = `${type}:${Boolean(capture)}`;
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key).add(fn);
    },
    removeEventListener(type, fn, capture) {
      listeners.get(`${type}:${Boolean(capture)}`)?.delete(fn);
    },
    dispatch(type, capture = true) {
      for (const fn of [...(listeners.get(`${type}:${Boolean(capture)}`) ?? [])]) fn();
    },
  };
  doc.activeElement = doc.body;

  function makeElement(tagName = 'BUTTON', overrides = {}) {
    const elListeners = new Map();
    const children = new Set();
    const el = {
      tagName,
      isConnected: true,
      disabled: false,
      hidden: false,
      inert: false,
      open: tagName === 'DIALOG',
      parent: null,
      focusCalls: [],
      contains(other) {
        if (other === el) return true;
        for (const child of children) {
          if (child.contains(other)) return true;
        }
        return false;
      },
      append(child) {
        child.parent = el;
        children.add(child);
        return child;
      },
      closest(selector) {
        let cur = el;
        while (cur) {
          if (selector === '[hidden]' && cur.hidden) return cur;
          if (selector === '[inert]' && cur.inert) return cur;
          cur = cur.parent;
        }
        return null;
      },
      addEventListener(type, fn) {
        if (!elListeners.has(type)) elListeners.set(type, new Set());
        elListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        elListeners.get(type)?.delete(fn);
      },
      dispatch(type) {
        for (const fn of [...(elListeners.get(type) ?? [])]) fn();
      },
      focus(options) {
        el.focusCalls.push(options);
        if (!el.disabled && !el.hidden && !el.closest('[hidden]') && !el.inert && !el.closest('[inert]') && el.isConnected) {
          doc.activeElement = el;
        }
      },
      ...overrides,
    };
    return el;
  }

  return { doc, makeElement };
}

function withFakeDocument(t, doc) {
  const prev = globalThis.document;
  globalThis.document = doc;
  t.after(() => {
    globalThis.document = prev;
  });
}

test('handoffFocusOnDisable moves focus before disabling or hiding an active control', (t) => {
  const { doc, makeElement } = createFakeDom();
  withFakeDocument(t, doc);

  const panel = makeElement('DIV');
  const button = panel.append(makeElement('BUTTON'));
  const fallback = makeElement('BUTTON');
  const disabledFallback = makeElement('BUTTON', { disabled: true });
  const hiddenFallback = makeElement('BUTTON', { hidden: true });

  button.focus();
  assert.equal(handoffFocusOnDisable(button, () => disabledFallback), false);
  assert.equal(doc.activeElement, button);

  assert.equal(handoffFocusOnDisable(button, () => hiddenFallback), false);
  assert.equal(doc.activeElement, button);

  assert.equal(handoffFocusOnDisable(button, () => button), false);
  assert.equal(doc.activeElement, button);

  assert.equal(handoffFocusOnDisable(panel, () => fallback), true);
  assert.equal(doc.activeElement, fallback);
  assert.deepEqual(fallback.focusCalls, [{ preventScroll: true }]);

  assert.equal(handoffFocusOnDisable(button, () => fallback), false);
});

test('preserveBusyFocus restores focus inside connected containers and cancels on focusin or close', (t) => {
  const { doc, makeElement } = createFakeDom();
  withFakeDocument(t, doc);

  const container = makeElement('SECTION');
  const source = container.append(makeElement('BUTTON'));
  const target = container.append(makeElement('BUTTON'));
  const outside = makeElement('BUTTON');

  source.focus();
  const finish = preserveBusyFocus(container, source);
  assert.equal(typeof finish, 'function');
  source.disabled = true;
  doc.activeElement = doc.body;
  assert.equal(finish(() => target, { preventScroll: true }), true);
  assert.equal(doc.activeElement, target);
  assert.equal(finish(source), false);

  source.disabled = false;
  source.focus();
  const cancelledByFocus = preserveBusyFocus(container, source);
  outside.focus();
  doc.dispatch('focusin', true);
  assert.equal(cancelledByFocus(target), false);
  assert.equal(doc.activeElement, outside);

  const dialog = makeElement('DIALOG', { open: true });
  const dialogSource = dialog.append(makeElement('BUTTON'));
  const dialogTarget = dialog.append(makeElement('BUTTON'));
  dialogSource.focus();
  const finishDialog = handoffDialogFocus(dialog, dialogSource);
  assert.equal(typeof finishDialog, 'function');
  dialog.open = false;
  dialog.dispatch('close');
  assert.equal(finishDialog(dialogTarget), false);
  assert.equal(dialogTarget.focusCalls.length, 0);
});
