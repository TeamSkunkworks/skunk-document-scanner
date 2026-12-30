import { MAX_DOCUMENT_TAGS, MAX_TAG_LENGTH, isLibraryConflict, mergeTagChanges, normalizeTag, normalizeTags, normalized } from '../store.js';
import { conflictPanelMarkup, createConflictController, dialogHeader, escape, handoffDialogFocus, icon, message, openDialog, setBusy, setFieldError } from '../ui.js';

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

function sameTagList(first, second) {
  return first.length === second.length && first.every((tag, index) => tag === second[index]);
}

export function openTagEditor(doc, { existingTags = [], save, onSaved, reload, saveAsNew } = {}) {
  let savedPath = null;
  let baseTags = normalizeTags(doc.tags);
  let draftTags = [];
  let draftTagsByKey = new Map();
  const allSuggestions = normalizeTags(existingTags).map((tag) => ({ tag, key: normalized(tag) }));

  function setDraftTags(nextTags) {
    draftTags = normalizeTags(nextTags);
    draftTagsByKey = new Map(draftTags.map((tag) => [normalized(tag), tag]));
  }

  setDraftTags(baseTags);
  const dialog = openDialog('action-dialog tag-dialog', `
    ${dialogHeader('문서 태그 편집', `문서당 최대 ${MAX_DOCUMENT_TAGS}개, 태그당 ${MAX_TAG_LENGTH}자까지 입력할 수 있어요.`)}
    <form class="action-body tag-editor-form" novalidate>
      <div class="tag-draft-section">
        <p class="field-label">적용된 태그 (<span data-tag-count>${draftTags.length}</span>/${MAX_DOCUMENT_TAGS})</p>
        <div class="tag-draft-list" data-tag-draft-list></div>
      </div>
      <div class="field">
        <label for="tag-editor-input">새 태그 추가</label>
        <div class="tag-input-row">
          <input id="tag-editor-input" name="tag" type="text" maxlength="${MAX_TAG_LENGTH}" placeholder="예: 영수증, 의료, 세금" autocomplete="off" autofocus>
          <button type="button" class="button secondary" data-add-tag>${icon('plus')}추가</button>
        </div>
      </div>
      <p id="tag-editor-error" class="field-error" data-tag-error role="alert"></p>
      <div class="tag-suggestions-section" data-tag-suggestions-section hidden>
        <p class="field-label">기존 태그에서 선택</p>
        <div class="tag-suggestions" data-tag-suggestions></div>
      </div>
      ${conflictPanelMarkup()}
      <p class="inline-message" role="status" aria-busy="false"></p>
      <div class="actions-row">
        <button type="button" class="button secondary" data-close>취소</button>
        <button class="button primary" type="submit">태그 저장</button>
      </div>
    </form>`, () => { if (savedPath) onSaved?.(savedPath); });

  const form = dialog.querySelector('form');
  const tagInput = form.elements.tag;
  const addButton = dialog.querySelector('[data-add-tag]');
  const draftList = dialog.querySelector('[data-tag-draft-list]');
  const countNode = dialog.querySelector('[data-tag-count]');
  const suggestionsSection = dialog.querySelector('[data-tag-suggestions-section]');
  const suggestionsList = dialog.querySelector('[data-tag-suggestions]');
  const tagError = dialog.querySelector('[data-tag-error]');
  const status = dialog.querySelector('.inline-message');
  const conflict = createConflictController(dialog, { reload, saveAsNew });

  function findDraftTag(candidate) {
    return draftTagsByKey.get(normalized(candidate));
  }

  function renderDrafts() {
    countNode.textContent = String(draftTags.length);
    if (!draftTags.length) {
      draftList.innerHTML = '<p class="field-hint">아직 추가된 태그가 없어요.</p>';
    } else {
      draftList.innerHTML = draftTags.map((tag) => `<span class="tag-draft-chip"><span>${escape(tag)}</span><button type="button" class="tag-remove-button" data-remove-tag="${escape(tag)}" aria-label="${escape(tag)} 태그 제거">${icon('x')}</button></span>`).join('');
    }
    const availableSuggestions = allSuggestions.filter((item) => !draftTagsByKey.has(item.key));
    suggestionsSection.hidden = availableSuggestions.length === 0;
    suggestionsList.innerHTML = availableSuggestions.map((item) => `<button type="button" class="tag-suggestion-chip" data-suggest-tag="${escape(item.tag)}">${icon('plus')}<span>${escape(item.tag)}</span></button>`).join('');
  }

  function tryAddTag(rawValue) {
    const trimmed = String(rawValue ?? '').trim();
    if (!trimmed) {
      setFieldError(tagInput, tagError, '태그를 입력해 주세요.');
      tagInput.focus();
      return false;
    }
    if (trimmed.length > MAX_TAG_LENGTH) {
      setFieldError(tagInput, tagError, `태그는 ${MAX_TAG_LENGTH}자 이하로 입력해 주세요.`);
      tagInput.focus();
      return false;
    }
    const tag = normalizeTag(trimmed);
    if (!tag) {
      setFieldError(tagInput, tagError, '태그를 입력해 주세요.');
      tagInput.focus();
      return false;
    }
    const existing = findDraftTag(tag);
    if (existing) {
      const duplicateMessage = existing === tag
        ? '이미 추가된 태그예요.'
        : `‘${existing}’ 태그가 이미 추가되어 있어요.`;
      setFieldError(tagInput, tagError, duplicateMessage);
      tagInput.focus();
      return false;
    }
    if (draftTags.length >= MAX_DOCUMENT_TAGS) {
      setFieldError(tagInput, tagError, `문서당 태그는 최대 ${MAX_DOCUMENT_TAGS}개까지 추가할 수 있어요.`);
      tagInput.focus();
      return false;
    }
    setDraftTags([...draftTags, tag]);
    setFieldError(tagInput, tagError, '');
    renderDrafts();
    return true;
  }

  function setControlsDisabled(disabled) {
    for (const control of form.elements) control.disabled = disabled;
    for (const button of dialog.querySelectorAll('[data-remove-tag], [data-suggest-tag]')) button.disabled = disabled;
  }

  renderDrafts();

  tagInput.addEventListener('input', () => {
    setFieldError(tagInput, tagError, '');
  });

  tagInput.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229 || event.key !== 'Enter') return;
    event.preventDefault();
    if (!tagInput.value.trim()) return;
    if (tryAddTag(tagInput.value)) tagInput.value = '';
  });

  addButton.addEventListener('click', () => {
    if (tryAddTag(tagInput.value)) {
      tagInput.value = '';
      tagInput.focus();
    }
  });

  dialog.addEventListener('click', (event) => {
    const removeButton = event.target.closest('[data-remove-tag]');
    if (removeButton && !removeButton.disabled) {
      const targetTag = removeButton.dataset.removeTag;
      setDraftTags(draftTags.filter((item) => item !== targetTag));
      setFieldError(tagInput, tagError, '');
      renderDrafts();
      tagInput.focus();
      return;
    }
    const suggestButton = event.target.closest('[data-suggest-tag]');
    if (suggestButton && !suggestButton.disabled) {
      if (tryAddTag(suggestButton.dataset.suggestTag)) tagInput.focus();
    }
  });

  conflict.cancelButton.addEventListener('click', () => {
    conflict.clear();
    status.textContent = '편집한 태그는 그대로 남아 있어요.';
    tagInput.focus();
  });

  conflict.reapplyButton.addEventListener('click', async () => {
    if (!conflict.current() || typeof reload !== 'function') return;
    const finishFocus = handoffDialogFocus(dialog, conflict.reapplyButton);
    setBusy(dialog, true);
    setControlsDisabled(true);
    let failed = false;
    let merged = null;
    try {
      const latest = await reload();
      const latestTags = normalizeTags(latest?.tags);
      merged = mergeTagChanges(baseTags, draftTags, latestTags);
      baseTags = latestTags;
      setDraftTags(merged.tags);
      renderDrafts();
    } catch (error) {
      failed = true;
      if (isLibraryConflict(error)) conflict.show(error);
      status.textContent = message(error, '최신 버전을 불러오지 못했어요.');
      return;
    } finally {
      setControlsDisabled(false);
      setBusy(dialog, false);
      if (failed) finishFocus?.(conflict.isOpen() ? conflict.primaryAction() : tagInput);
    }
    conflict.clear();
    if (merged?.truncated) {
      status.textContent = `최신 태그와 합치면 최대 ${MAX_DOCUMENT_TAGS}개를 넘어 일부 태그를 적용하지 못했어요. 확인 후 다시 저장해 주세요.`;
      finishFocus?.(tagInput);
      return;
    }
    finishFocus?.(tagInput);
    form.requestSubmit();
  });

  conflict.preserveButton.addEventListener('click', async () => {
    if (!conflict.current() || typeof saveAsNew !== 'function') return;
    if (tagInput.value.trim()) {
      if (!tryAddTag(tagInput.value)) return;
      tagInput.value = '';
    }
    const finishFocus = handoffDialogFocus(dialog, conflict.preserveButton);
    setBusy(dialog, true);
    setControlsDisabled(true);
    try {
      await saveAsNew([...draftTags]);
      savedPath = 'preserved';
      dialog.close();
    } catch (error) {
      if (isLibraryConflict(error)) conflict.show(error);
      status.textContent = message(error, '새 문서로 따로 보관하지 못했어요.');
    } finally {
      setControlsDisabled(false);
      setBusy(dialog, false);
      finishFocus?.(!conflict.preserveButton.hidden ? conflict.preserveButton : conflict.isOpen() ? conflict.primaryAction() : tagInput);
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (tagInput.value.trim()) {
      if (!tryAddTag(tagInput.value)) return;
      tagInput.value = '';
    }
    if (sameTagList(draftTags, baseTags) && !conflict.current()) {
      dialog.close();
      return;
    }
    const trigger = dialog.contains(document.activeElement) ? document.activeElement : null;
    const finishFocus = handoffDialogFocus(dialog, trigger);
    setBusy(dialog, true);
    setControlsDisabled(true);
    try {
      await save([...draftTags]);
      savedPath = 'saved';
      dialog.close();
    } catch (error) {
      if (isLibraryConflict(error) && (reload || saveAsNew)) conflict.show(error);
      status.textContent = message(error, '태그를 저장하지 못했어요.');
    } finally {
      setControlsDisabled(false);
      setBusy(dialog, false);
      finishFocus?.(conflict.isOpen() ? conflict.primaryAction() : trigger ?? tagInput);
    }
  });
}
