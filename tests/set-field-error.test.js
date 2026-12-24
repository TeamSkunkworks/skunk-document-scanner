import assert from 'node:assert/strict';
import test from 'node:test';
import { setFieldError } from '../src/ui.js';

function createMockElement(id = '', initialAttrs = {}) {
  const attrs = new Map(Object.entries(initialAttrs));
  return {
    id,
    textContent: '',
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    hasAttribute(name) {
      return attrs.has(name);
    },
  };
}

function createMockRoot(fields) {
  return {
    querySelectorAll(selector) {
      if (selector !== '[aria-invalid="true"]') return [];
      return fields.filter((field) => field.getAttribute('aria-invalid') === 'true');
    },
  };
}

test('setFieldError preserves existing aria-describedby hint IDs and clears only the error ID', () => {
  const input = createMockElement('position-input', { 'aria-describedby': 'page-move-hint extra-hint' });
  const errorEl = createMockElement('page-move-error');

  setFieldError(input, errorEl, '1부터 5까지의 정수를 입력해 주세요.');
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  assert.equal(input.getAttribute('aria-describedby'), 'page-move-hint extra-hint page-move-error');
  assert.equal(errorEl.textContent, '1부터 5까지의 정수를 입력해 주세요.');

  setFieldError(input, errorEl, '1부터 5까지의 정수를 입력해 주세요.');
  assert.equal(input.getAttribute('aria-describedby'), 'page-move-hint extra-hint page-move-error');

  setFieldError(input, errorEl, '');
  assert.equal(input.getAttribute('aria-invalid'), null);
  assert.equal(input.getAttribute('aria-describedby'), 'page-move-hint extra-hint');
  assert.equal(errorEl.textContent, '');
});

test('setFieldError removes aria-describedby when no hint IDs remain and supports shared error elements', () => {
  const first = createMockElement('erase-x', { 'aria-describedby': 'erase-coords-hint' });
  const second = createMockElement('erase-y', { 'aria-describedby': 'erase-coords-hint' });
  const root = createMockRoot([first, second]);
  const sharedError = Object.assign(createMockElement('erase-coords-error'), { getRootNode: () => root });

  setFieldError(first, sharedError, '가로 위치를 0에서 100 사이로 입력해 주세요.');
  setFieldError(second, sharedError, '');
  assert.equal(first.getAttribute('aria-invalid'), 'true');
  assert.equal(first.getAttribute('aria-describedby'), 'erase-coords-hint erase-coords-error');
  assert.equal(second.getAttribute('aria-invalid'), null);
  assert.equal(second.getAttribute('aria-describedby'), 'erase-coords-hint');
  assert.equal(sharedError.textContent, '가로 위치를 0에서 100 사이로 입력해 주세요.');

  setFieldError(first, sharedError, '');
  assert.equal(first.getAttribute('aria-invalid'), null);
  assert.equal(first.getAttribute('aria-describedby'), 'erase-coords-hint');
  assert.equal(sharedError.textContent, '');

  const bareInput = createMockElement('rename-title');
  const bareError = createMockElement('rename-title-error');
  setFieldError(bareInput, bareError, '문서 이름을 입력해 주세요.');
  assert.equal(bareInput.getAttribute('aria-invalid'), 'true');
  assert.equal(bareInput.getAttribute('aria-describedby'), 'rename-title-error');
  setFieldError(bareInput, bareError, '');
  assert.equal(bareInput.getAttribute('aria-invalid'), null);
  assert.equal(bareInput.getAttribute('aria-describedby'), null);
  assert.equal(bareError.textContent, '');
});
