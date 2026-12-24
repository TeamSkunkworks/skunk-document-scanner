import { isLibraryConflict } from '../store.js';
import { dialogHeader, escape, message, openDialog, setBusy } from '../ui.js';

const SHAREABLE_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'text/plain']);

export function prepareShareFile(blob, filename) {
  const type = (blob.type || '').split(';')[0].trim().toLowerCase();
  if (!SHAREABLE_TYPES.has(type)) return null;
  return new File([blob], filename, { type });
}

export function openConfirm({ title, description, confirm, onSaved, confirmLabel = '삭제' }) {
  let removed = false;
  const dialog = openDialog('action-dialog', `
    ${dialogHeader(title)}
    <div class="action-body"><p class="confirmation">${escape(description)}</p><p class="inline-message" role="status" aria-busy="false"></p></div>
    <footer class="dialog-footer"><button type="button" class="button secondary" data-cancel>취소</button>
      <button type="button" class="button danger" data-confirm>${escape(confirmLabel)}</button></footer>`, () => { if (removed) onSaved(); });
  const remove = dialog.querySelector('[data-confirm]');
  const cancel = dialog.querySelector('[data-cancel]');
  cancel.addEventListener('click', () => dialog.close());
  remove.addEventListener('click', async () => {
    setBusy(dialog, true);
    remove.disabled = cancel.disabled = true;
    try {
      await confirm();
      removed = true;
      dialog.close();
    } catch (error) {
      dialog.querySelector('.inline-message').textContent = message(error, '삭제하지 못했어요.');
    } finally {
      remove.disabled = cancel.disabled = false;
      setBusy(dialog, false);
    }
  });
}

export function openRename(doc, save, onSaved, { reload, saveAsNew } = {}) {
  let savedPath = null;
  let conflictError = null;
  let baseTitle = doc.title;
  const dialog = openDialog('action-dialog', `
    ${dialogHeader('문서 이름 변경')}
    <form class="action-body rename-form"><label class="field">문서 이름<input name="title" required maxlength="120" value="${escape(doc.title)}" autofocus></label>
      <div class="ocr-guard" data-conflict-panel hidden>
        <p data-conflict-message></p>
        <div class="actions-row">
          <button type="button" class="button primary" data-conflict-reapply>최신 버전에 다시 적용</button>
          <button type="button" class="button secondary" data-conflict-preserve>새 문서로 따로 보관</button>
          <button type="button" class="button quiet" data-conflict-cancel>계속 편집</button>
        </div>
      </div>
      <p class="inline-message" role="status" aria-busy="false"></p><button class="button primary" type="submit">이름 저장</button></form>`, () => { if (savedPath) onSaved(savedPath); });
  const form = dialog.querySelector('form');
  const status = dialog.querySelector('.inline-message');
  const conflictPanel = dialog.querySelector('[data-conflict-panel]');
  const conflictMessage = dialog.querySelector('[data-conflict-message]');
  const reapplyButton = dialog.querySelector('[data-conflict-reapply]');
  const preserveButton = dialog.querySelector('[data-conflict-preserve]');
  const cancelConflictButton = dialog.querySelector('[data-conflict-cancel]');
  form.elements.title.select();

  function showConflict(error) {
    conflictError = error;
    conflictMessage.textContent = message(error, '다른 탭에서 문서가 변경됐어요.');
    conflictPanel.hidden = false;
    reapplyButton.hidden = error.code !== 'changed' || typeof reload !== 'function';
    preserveButton.hidden = typeof saveAsNew !== 'function';
    (reapplyButton.hidden ? preserveButton : reapplyButton).focus({ preventScroll: true });
  }

  function clearConflict() {
    conflictError = null;
    conflictPanel.hidden = true;
    conflictMessage.textContent = '';
  }

  function setControlsDisabled(disabled) {
    for (const control of form.elements) control.disabled = disabled;
  }

  cancelConflictButton.addEventListener('click', () => {
    clearConflict();
    status.textContent = '입력한 이름은 그대로 남아 있어요.';
    form.elements.title.focus();
  });

  reapplyButton.addEventListener('click', async () => {
    if (!conflictError || typeof reload !== 'function') return;
    setBusy(dialog, true);
    setControlsDisabled(true);
    try {
      const latest = await reload();
      baseTitle = typeof latest?.title === 'string' ? latest.title : null;
    } catch (error) {
      if (isLibraryConflict(error)) showConflict(error);
      status.textContent = message(error, '최신 버전을 불러오지 못했어요.');
      return;
    } finally {
      setControlsDisabled(false);
      setBusy(dialog, false);
    }
    clearConflict();
    form.requestSubmit();
  });

  preserveButton.addEventListener('click', async () => {
    if (!conflictError || typeof saveAsNew !== 'function') return;
    const title = form.elements.title.value.trim();
    if (!title) {
      status.textContent = '문서 이름을 입력해 주세요.';
      return;
    }
    setBusy(dialog, true);
    setControlsDisabled(true);
    try {
      await saveAsNew(title);
      savedPath = 'preserved';
      dialog.close();
    } catch (error) {
      if (isLibraryConflict(error)) showConflict(error);
      status.textContent = message(error, '새 문서로 따로 보관하지 못했어요.');
    } finally {
      setControlsDisabled(false);
      setBusy(dialog, false);
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const title = form.elements.title.value.trim();
    if (!title) { status.textContent = '문서 이름을 입력해 주세요.'; return; }
    if (title === baseTitle && !conflictError) { dialog.close(); return; }
    setBusy(dialog, true);
    setControlsDisabled(true);
    try {
      await save(title);
      savedPath = 'saved';
      dialog.close();
    } catch (error) {
      if (isLibraryConflict(error) && (reload || saveAsNew)) showConflict(error);
      status.textContent = message(error, '이름을 저장하지 못했어요.');
    } finally {
      setControlsDisabled(false);
      setBusy(dialog, false);
    }
  });
}
