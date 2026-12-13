import { dialogHeader, escape, message, openDialog, setBusy } from '../ui.js';

const SHAREABLE_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'text/plain']);

export function prepareShareFile(blob, filename) {
  const type = (blob.type || '').split(';')[0].trim().toLowerCase();
  if (!SHAREABLE_TYPES.has(type)) return null;
  return new File([blob], filename, { type });
}

export function openConfirm({ title, description, confirm, onSaved }) {
  let removed = false;
  const dialog = openDialog('action-dialog', `
    ${dialogHeader(title)}
    <div class="action-body"><p class="confirmation">${escape(description)}</p><p class="inline-message" role="status" aria-busy="false"></p></div>
    <footer class="dialog-footer"><button type="button" class="button secondary" data-cancel>취소</button>
      <button type="button" class="button danger" data-confirm>삭제</button></footer>`, () => { if (removed) onSaved(); });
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

export function openRename(doc, save, onSaved) {
  let renamed = false;
  const dialog = openDialog('action-dialog', `
    ${dialogHeader('문서 이름 변경')}
    <form class="action-body rename-form"><label class="field">문서 이름<input name="title" required maxlength="120" value="${escape(doc.title)}" autofocus></label>
      <p class="inline-message" role="status" aria-busy="false"></p><button class="button primary" type="submit">이름 저장</button></form>`, () => { if (renamed) onSaved(); });
  const form = dialog.querySelector('form');
  form.elements.title.select();
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const title = form.elements.title.value.trim();
    const status = dialog.querySelector('.inline-message');
    if (!title) { status.textContent = '문서 이름을 입력해 주세요.'; return; }
    if (title === doc.title) { dialog.close(); return; }
    setBusy(dialog, true);
    for (const control of form.elements) control.disabled = true;
    try {
      await save(title);
      renamed = true;
      dialog.close();
    } catch (error) {
      status.textContent = message(error, '이름을 저장하지 못했어요.');
    } finally {
      for (const control of form.elements) control.disabled = false;
      setBusy(dialog, false);
    }
  });
}
