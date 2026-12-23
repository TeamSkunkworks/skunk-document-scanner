import assert from 'node:assert/strict';
import test from 'node:test';
import { conflictPanelMarkup, createConflictController } from '../src/ui.js';
import { editorMarkup } from '../src/editor/markup.js';

function createFakeElement() {
  const focusCalls = [];
  return {
    hidden: false,
    textContent: '',
    focusCalls,
    focus(options) {
      focusCalls.push(options);
    },
  };
}

function createFakeDialog(messageKey = 'data-conflict-message') {
  const messageEl = createFakeElement();
  const reapplyButton = createFakeElement();
  const preserveButton = createFakeElement();
  const cancelButton = createFakeElement();
  const panel = {
    hidden: true,
    querySelector(selector) {
      if (selector.includes(messageKey)) return messageEl;
      if (selector === '[data-conflict-reapply]') return reapplyButton;
      if (selector === '[data-conflict-preserve]') return preserveButton;
      if (selector === '[data-conflict-cancel]') return cancelButton;
      return null;
    },
  };
  return {
    panel,
    messageEl,
    reapplyButton,
    preserveButton,
    cancelButton,
    querySelector(selector) {
      return selector === '[data-conflict-panel]' ? panel : null;
    },
  };
}

test('conflictPanelMarkup renders default dialog conflict panel markup', () => {
  const html = conflictPanelMarkup();
  assert.match(html, /^<div class="ocr-guard" data-conflict-panel hidden>/);
  assert.ok(html.includes('<p data-conflict-message></p>'));
  assert.ok(html.includes('<button type="button" class="button primary" data-conflict-reapply>최신 버전에 다시 적용</button>'));
  assert.ok(html.includes('<button type="button" class="button secondary" data-conflict-preserve>새 문서로 따로 보관</button>'));
  assert.ok(html.includes('<button type="button" class="button quiet" data-conflict-cancel>계속 편집</button>'));
  assert.equal(html.includes('role='), false);
  assert.equal(html.includes('aria-labelledby='), false);
});

test('conflictPanelMarkup rejects invalid messageAttr names', () => {
  assert.throws(() => conflictPanelMarkup({ messageAttr: '' }), TypeError);
  assert.throws(() => conflictPanelMarkup({ messageAttr: 'data-conflict-message><script>' }), TypeError);
  assert.throws(() => conflictPanelMarkup({ messageAttr: 'Data-Conflict' }), TypeError);
  assert.throws(() => conflictPanelMarkup({ messageAttr: null }), TypeError);
});

test('editorMarkup renders editor conflict panel attributes and button classes', () => {
  const html = editorMarkup({
    book: false,
    settings: { filter: 'auto', split: 0.5, straighten: false },
    side: 0,
  });
  assert.ok(html.includes('<div class="mode-change-confirm" data-conflict-panel role="region" aria-labelledby="conflict-text" hidden>'));
  assert.ok(html.includes('<p id="conflict-text" data-conflict-text></p>'));
  assert.ok(html.includes('<button type="button" class="button secondary" data-conflict-reapply>최신 버전에 다시 적용</button>'));
  assert.ok(html.includes('<button type="button" class="button primary" data-conflict-preserve>새 문서로 따로 보관</button>'));
  assert.ok(html.includes('<button type="button" class="button secondary" data-conflict-cancel>계속 편집</button>'));
});

test('createConflictController manages visibility, payload, focus, and hooks', () => {
  const dialog = createFakeDialog('data-conflict-text');
  const events = [];
  const conflict = createConflictController(dialog, {
    reload: () => {},
    saveAsNew: () => {},
    fallbackMessage: '보정을 저장하지 못했어요.',
    onShow: (error, payload) => {
      events.push(['show', error.code, payload, dialog.reapplyButton.focusCalls.length]);
    },
    onClear: (restoreSave = true) => {
      events.push(['clear', restoreSave]);
    },
  });

  assert.equal(conflict.isOpen(), false);
  assert.equal(conflict.current(), null);

  const changedError = { code: 'changed', message: 'conflict' };
  conflict.show(changedError);
  assert.equal(conflict.isOpen(), true);
  assert.equal(conflict.current(), changedError);
  assert.equal(dialog.messageEl.textContent, '보정을 저장하지 못했어요.');
  assert.equal(dialog.reapplyButton.hidden, false);
  assert.equal(dialog.preserveButton.hidden, false);
  assert.deepEqual(dialog.reapplyButton.focusCalls, [{ preventScroll: true }]);
  assert.deepEqual(events[0], ['show', 'changed', changedError, 0]);

  const deletedError = { code: 'deleted', message: '다른 탭에서 문서가 삭제됐어요.' };
  const payload = { kind: 'text' };
  conflict.show(deletedError, payload);
  assert.equal(conflict.current(), payload);
  assert.equal(dialog.messageEl.textContent, '다른 탭에서 문서가 삭제됐어요.');
  assert.equal(dialog.reapplyButton.hidden, true);
  assert.equal(dialog.preserveButton.hidden, false);
  assert.deepEqual(dialog.preserveButton.focusCalls, [{ preventScroll: true }]);

  conflict.clear(false);
  assert.equal(conflict.isOpen(), false);
  assert.equal(conflict.current(), null);
  assert.equal(dialog.messageEl.textContent, '');
  assert.deepEqual(events[2], ['clear', false]);

  conflict.show(changedError);
  conflict.clear();
  assert.equal(conflict.isOpen(), false);
  assert.equal(conflict.current(), null);
  assert.deepEqual(events[4], ['clear', true]);
});

test('createConflictController hides actions when reload or saveAsNew is absent', () => {
  const dialog = createFakeDialog();
  const conflict = createConflictController(dialog, {
    reload: null,
    saveAsNew: () => {},
  });

  conflict.show({ code: 'changed', message: 'conflict' });
  assert.equal(dialog.messageEl.textContent, '다른 탭에서 문서가 변경됐어요.');
  assert.equal(dialog.reapplyButton.hidden, true);
  assert.equal(dialog.preserveButton.hidden, false);
  assert.deepEqual(dialog.preserveButton.focusCalls, [{ preventScroll: true }]);

  const noPreserveDialog = createFakeDialog();
  const noPreserve = createConflictController(noPreserveDialog, {
    reload: () => {},
    saveAsNew: null,
  });
  noPreserve.show({ code: 'changed', message: 'conflict' });
  assert.equal(noPreserveDialog.reapplyButton.hidden, false);
  assert.equal(noPreserveDialog.preserveButton.hidden, true);
  assert.deepEqual(noPreserveDialog.reapplyButton.focusCalls, [{ preventScroll: true }]);

  const noActionsDialog = createFakeDialog();
  const noActions = createConflictController(noActionsDialog, {
    reload: null,
    saveAsNew: null,
  });
  noActions.show({ code: 'deleted', message: '다른 탭에서 문서가 삭제됐어요.' });
  assert.equal(noActionsDialog.reapplyButton.hidden, true);
  assert.equal(noActionsDialog.preserveButton.hidden, true);
  assert.deepEqual(noActionsDialog.reapplyButton.focusCalls, []);
  assert.deepEqual(noActionsDialog.preserveButton.focusCalls, []);
  assert.deepEqual(noActionsDialog.cancelButton.focusCalls, [{ preventScroll: true }]);
});
