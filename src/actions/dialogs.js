import { isLibraryConflict } from '../store.js';
import { conflictPanelMarkup, createConflictController, dialogHeader, escape, handoffDialogFocus, message, openDialog, setBusy, setFieldError } from '../ui.js';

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
    const finishFocus = handoffDialogFocus(dialog, remove);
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
      finishFocus?.(remove);
    }
  });
}

export function openRename(doc, save, onSaved, { reload, saveAsNew } = {}) {
  let savedPath = null;
  let baseTitle = doc.title;
  const dialog = openDialog('action-dialog', `
    ${dialogHeader('문서 이름 변경')}
    <form class="action-body rename-form" novalidate><label class="field">문서 이름<input name="title" required maxlength="120" value="${escape(doc.title)}" autofocus></label>
      <p id="rename-title-error" class="field-error" data-rename-error role="alert"></p>
      ${conflictPanelMarkup()}
      <p class="inline-message" role="status" aria-busy="false"></p><button class="button primary" type="submit">이름 저장</button></form>`, () => { if (savedPath) onSaved(savedPath); });
  const form = dialog.querySelector('form');
  const titleInput = form.elements.title;
  const titleError = dialog.querySelector('[data-rename-error]');
  const status = dialog.querySelector('.inline-message');
  const conflict = createConflictController(dialog, { reload, saveAsNew });
  titleInput.select();

  function validateTitle() {
    const title = titleInput.value.trim();
    if (!title) {
      setFieldError(titleInput, titleError, '문서 이름을 입력해 주세요.');
      titleInput.focus();
      return '';
    }
    setFieldError(titleInput, titleError, '');
    return title;
  }

  titleInput.addEventListener('input', () => {
    if (titleInput.value.trim()) setFieldError(titleInput, titleError, '');
  });

  function setControlsDisabled(disabled) {
    for (const control of form.elements) control.disabled = disabled;
  }

  conflict.cancelButton.addEventListener('click', () => {
    conflict.clear();
    status.textContent = '입력한 이름은 그대로 남아 있어요.';
    form.elements.title.focus();
  });

  conflict.reapplyButton.addEventListener('click', async () => {
    if (!conflict.current() || typeof reload !== 'function') return;
    const finishFocus = handoffDialogFocus(dialog, conflict.reapplyButton);
    setBusy(dialog, true);
    setControlsDisabled(true);
    let failed = false;
    try {
      const latest = await reload();
      baseTitle = typeof latest?.title === 'string' ? latest.title : null;
    } catch (error) {
      failed = true;
      if (isLibraryConflict(error)) conflict.show(error);
      status.textContent = message(error, '최신 버전을 불러오지 못했어요.');
      return;
    } finally {
      setControlsDisabled(false);
      setBusy(dialog, false);
      if (failed) finishFocus?.(conflict.isOpen() ? conflict.primaryAction() : form.elements.title);
    }
    conflict.clear();
    finishFocus?.(form.elements.title);
    form.requestSubmit();
  });

  conflict.preserveButton.addEventListener('click', async () => {
    if (!conflict.current() || typeof saveAsNew !== 'function') return;
    const title = validateTitle();
    if (!title) return;
    const finishFocus = handoffDialogFocus(dialog, conflict.preserveButton);
    setBusy(dialog, true);
    setControlsDisabled(true);
    try {
      await saveAsNew(title);
      savedPath = 'preserved';
      dialog.close();
    } catch (error) {
      if (isLibraryConflict(error)) conflict.show(error);
      status.textContent = message(error, '새 문서로 따로 보관하지 못했어요.');
    } finally {
      setControlsDisabled(false);
      setBusy(dialog, false);
      finishFocus?.(!conflict.preserveButton.hidden ? conflict.preserveButton : conflict.isOpen() ? conflict.primaryAction() : form.elements.title);
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const title = validateTitle();
    if (!title) return;
    if (title === baseTitle && !conflict.current()) { dialog.close(); return; }
    const trigger = dialog.contains(document.activeElement) ? document.activeElement : null;
    const finishFocus = handoffDialogFocus(dialog, trigger);
    setBusy(dialog, true);
    setControlsDisabled(true);
    try {
      await save(title);
      savedPath = 'saved';
      dialog.close();
    } catch (error) {
      if (isLibraryConflict(error) && (reload || saveAsNew)) conflict.show(error);
      status.textContent = message(error, '이름을 저장하지 못했어요.');
    } finally {
      setControlsDisabled(false);
      setBusy(dialog, false);
      finishFocus?.(conflict.isOpen() ? conflict.primaryAction() : trigger ?? form.elements.title);
    }
  });
}
