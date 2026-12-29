import { selectedPagesInOrder, selectionOrderList } from '../main/library-selection.js';
import { isLibraryConflict, LibraryConflictError, LIBRARY_CONFLICT_DELETED_MESSAGE } from '../store.js';
import { dialogHeader, escape, handoffDialogFocus, message, openDialog, setBusy, setFieldError } from '../ui.js';

function formatPageNumbersLabel(pageNumbers) {
  if (!pageNumbers.length) return '';
  if (pageNumbers.length <= 5) return pageNumbers.map((number) => `${number}페이지`).join(', ');
  return `${pageNumbers.slice(0, 4).map((number) => `${number}페이지`).join(', ')} 외 ${pageNumbers.length - 4}장`;
}

function bindConflictReload(dialog, status, onReload) {
  const panel = dialog.querySelector('[data-org-conflict]');
  const textNode = dialog.querySelector('[data-org-conflict-message]');
  const reloadButton = dialog.querySelector('[data-org-conflict-reload]');
  const show = (error) => {
    textNode.textContent = message(error, '다른 탭에서 문서가 변경됐어요. 최신 목록을 불러온 뒤 다시 시도해 주세요.');
    panel.hidden = false;
    reloadButton.hidden = typeof onReload !== 'function';
    if (!reloadButton.hidden) reloadButton.focus({ preventScroll: true });
  };
  const clear = () => {
    panel.hidden = true;
    textNode.textContent = '';
  };
  reloadButton?.addEventListener('click', async () => {
    if (typeof onReload !== 'function') return;
    const finishFocus = handoffDialogFocus(dialog, reloadButton);
    setBusy(dialog, true);
    reloadButton.disabled = true;
    try {
      await onReload();
      dialog.close();
    } catch (error) {
      status.textContent = message(error, '최신 목록을 불러오지 못했어요.');
    } finally {
      reloadButton.disabled = false;
      setBusy(dialog, false);
      finishFocus?.(reloadButton);
    }
  });
  return { show, clear, isOpen: () => !panel.hidden, reloadButton };
}

export function openMergeDialog({ docs, merge, onSaved, onReload }) {
  let result = null;
  const totalPages = docs.reduce((sum, doc) => sum + (doc.pageCount ?? doc.pages?.length ?? 0), 0);
  const defaultTitle = String(docs[0]?.title ?? '합친 문서').slice(0, 120);
  const dialog = openDialog('action-dialog', `
    ${dialogHeader('문서 합치기', `선택한 문서 ${docs.length}개(총 ${totalPages}장)를 순서대로 하나의 문서로 합쳐요.`)}
    <form class="action-body merge-form" novalidate>
      <div class="merge-order-section">
        <p class="field-label">합치기 순서</p>
        <ol class="merge-doc-list">${docs.map((doc, index) => `<li><span class="selection-order-badge" aria-hidden="true">${index + 1}</span><span class="merge-doc-title">${escape(doc.title)}</span><span class="merge-doc-pages">${doc.pageCount ?? doc.pages?.length ?? 0}장</span></li>`).join('')}</ol>
      </div>
      <label class="field">합친 문서 이름<input name="title" required maxlength="120" value="${escape(defaultTitle)}" autofocus></label>
      <p id="merge-title-error" class="field-error" data-merge-error role="alert"></p>
      <fieldset class="merge-source-options">
        <legend>합친 뒤 원본 문서</legend>
        <label class="merge-radio-option"><input type="radio" name="sourceMode" value="remove" checked><span><strong>원본 문서 삭제</strong><small>합친 문서만 남기고 선택한 원본 문서 ${docs.length}개를 삭제해요.</small></span></label>
        <label class="merge-radio-option"><input type="radio" name="sourceMode" value="keep"><span><strong>원본 문서 유지</strong><small>원본 문서를 그대로 두고 합친 문서를 새로 만들어요.</small></span></label>
      </fieldset>
      <div class="ocr-guard" data-org-conflict role="alert" hidden>
        <p data-org-conflict-message></p>
        <div class="actions-row"><button type="button" class="button primary" data-org-conflict-reload>최신 목록 불러오기</button></div>
      </div>
      <p class="inline-message" role="status" aria-busy="false"></p>
      <footer class="dialog-footer dialog-footer-inline">
        <button type="button" class="button secondary" data-cancel>취소</button>
        <button type="submit" class="button primary" data-confirm>문서 합치기</button>
      </footer>
    </form>`, () => { if (result) onSaved(result); });
  const form = dialog.querySelector('form');
  const titleInput = form.elements.title;
  const titleError = dialog.querySelector('[data-merge-error]');
  const status = dialog.querySelector('.inline-message');
  const cancel = dialog.querySelector('[data-cancel]');
  const conflict = bindConflictReload(dialog, status, onReload);
  titleInput.select();

  function setControlsDisabled(disabled) {
    for (const control of form.elements) control.disabled = disabled;
  }

  cancel.addEventListener('click', () => dialog.close());
  titleInput.addEventListener('input', () => {
    if (titleInput.value.trim()) setFieldError(titleInput, titleError, '');
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const title = titleInput.value.trim();
    if (!title) {
      setFieldError(titleInput, titleError, '합친 문서 이름을 입력해 주세요.');
      titleInput.focus();
      return;
    }
    setFieldError(titleInput, titleError, '');
    conflict.clear();
    const keepSources = form.elements.sourceMode.value === 'keep';
    const trigger = dialog.contains(document.activeElement) ? document.activeElement : form.querySelector('[data-confirm]');
    const finishFocus = handoffDialogFocus(dialog, trigger);
    setBusy(dialog, true);
    setControlsDisabled(true);
    try {
      result = await merge({ title, keepSources });
      dialog.close();
    } catch (error) {
      if (isLibraryConflict(error)) conflict.show(error);
      status.textContent = message(error, '문서를 합치지 못했어요.');
    } finally {
      setControlsDisabled(false);
      setBusy(dialog, false);
      finishFocus?.(conflict.isOpen() ? conflict.reloadButton : trigger ?? titleInput);
    }
  });
}

export function openMovePagesDialog({ sourceDoc, pageNumbers, targets, move, onSaved, onReload }) {
  let result = null;
  const emptyingSource = pageNumbers.length >= sourceDoc.pages.length;
  const dialog = openDialog('action-dialog', `
    ${dialogHeader('다른 문서로 이동', `선택한 ${pageNumbers.length}장(${formatPageNumbersLabel(pageNumbers)})을 다른 문서의 맨 뒤로 이동해요.`)}
    <form class="action-body move-pages-form" novalidate>
      <label class="field">이동할 문서
        <select name="targetId" required autofocus>
          ${targets.map((doc) => `<option value="${escape(doc.id)}">${escape(doc.title)} (${doc.pageCount}장)</option>`).join('')}
        </select>
      </label>
      <p id="move-target-error" class="field-error" data-move-error role="alert"></p>
      ${emptyingSource ? `<p class="inline-warning" role="note">이 문서의 모든 페이지를 이동하면 ‘${escape(sourceDoc.title)}’ 문서가 비어 보관함에서 삭제돼요.</p>` : ''}
      <div class="ocr-guard" data-org-conflict role="alert" hidden>
        <p data-org-conflict-message></p>
        <div class="actions-row"><button type="button" class="button primary" data-org-conflict-reload>최신 목록 불러오기</button></div>
      </div>
      <p class="inline-message" role="status" aria-busy="false"></p>
      <footer class="dialog-footer dialog-footer-inline">
        <button type="button" class="button secondary" data-cancel>취소</button>
        <button type="submit" class="button primary" data-confirm>페이지 이동</button>
      </footer>
    </form>`, () => { if (result) onSaved(result); });
  const form = dialog.querySelector('form');
  const select = form.elements.targetId;
  const targetError = dialog.querySelector('[data-move-error]');
  const status = dialog.querySelector('.inline-message');
  const cancel = dialog.querySelector('[data-cancel]');
  const conflict = bindConflictReload(dialog, status, onReload);

  function setControlsDisabled(disabled) {
    for (const control of form.elements) control.disabled = disabled;
  }

  cancel.addEventListener('click', () => dialog.close());
  select.addEventListener('change', () => {
    if (select.value) setFieldError(select, targetError, '');
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const targetId = select.value;
    if (!targetId) {
      setFieldError(select, targetError, '이동할 문서를 선택해 주세요.');
      select.focus();
      return;
    }
    setFieldError(select, targetError, '');
    conflict.clear();
    const trigger = dialog.contains(document.activeElement) ? document.activeElement : form.querySelector('[data-confirm]');
    const finishFocus = handoffDialogFocus(dialog, trigger);
    setBusy(dialog, true);
    setControlsDisabled(true);
    try {
      result = await move(targetId);
      dialog.close();
    } catch (error) {
      if (isLibraryConflict(error)) conflict.show(error);
      status.textContent = message(error, '페이지를 이동하지 못했어요.');
    } finally {
      setControlsDisabled(false);
      setBusy(dialog, false);
      finishFocus?.(conflict.isOpen() ? conflict.reloadButton : trigger ?? select);
    }
  });
}

export function openSplitDocumentDialog({ sourceDoc, pageNumbers, split, onSaved, onReload }) {
  let result = null;
  const emptyingSource = pageNumbers.length >= sourceDoc.pages.length;
  const suffix = ' (분리)';
  const baseTitle = String(sourceDoc.title ?? '새 문서');
  const defaultTitle = `${baseTitle.slice(0, Math.max(1, 120 - suffix.length))}${suffix}`;
  const dialog = openDialog('action-dialog', `
    ${dialogHeader('새 문서로 분리', `선택한 ${pageNumbers.length}장(${formatPageNumbersLabel(pageNumbers)})을 새 문서로 분리해요.`)}
    <form class="action-body split-pages-form" novalidate>
      <label class="field">새 문서 이름<input name="title" required maxlength="120" value="${escape(defaultTitle)}" autofocus></label>
      <p id="split-title-error" class="field-error" data-split-error role="alert"></p>
      ${emptyingSource ? `<p class="inline-warning" role="note">이 문서의 모든 페이지를 분리하면 원래 문서 ‘${escape(sourceDoc.title)}’는 비어 보관함에서 삭제돼요.</p>` : ''}
      <div class="ocr-guard" data-org-conflict role="alert" hidden>
        <p data-org-conflict-message></p>
        <div class="actions-row"><button type="button" class="button primary" data-org-conflict-reload>최신 목록 불러오기</button></div>
      </div>
      <p class="inline-message" role="status" aria-busy="false"></p>
      <footer class="dialog-footer dialog-footer-inline">
        <button type="button" class="button secondary" data-cancel>취소</button>
        <button type="submit" class="button primary" data-confirm>새 문서로 분리</button>
      </footer>
    </form>`, () => { if (result) onSaved(result); });
  const form = dialog.querySelector('form');
  const titleInput = form.elements.title;
  const titleError = dialog.querySelector('[data-split-error]');
  const status = dialog.querySelector('.inline-message');
  const cancel = dialog.querySelector('[data-cancel]');
  const conflict = bindConflictReload(dialog, status, onReload);
  titleInput.select();

  function setControlsDisabled(disabled) {
    for (const control of form.elements) control.disabled = disabled;
  }

  cancel.addEventListener('click', () => dialog.close());
  titleInput.addEventListener('input', () => {
    if (titleInput.value.trim()) setFieldError(titleInput, titleError, '');
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const title = titleInput.value.trim();
    if (!title) {
      setFieldError(titleInput, titleError, '새 문서 이름을 입력해 주세요.');
      titleInput.focus();
      return;
    }
    setFieldError(titleInput, titleError, '');
    conflict.clear();
    const trigger = dialog.contains(document.activeElement) ? document.activeElement : form.querySelector('[data-confirm]');
    const finishFocus = handoffDialogFocus(dialog, trigger);
    setBusy(dialog, true);
    setControlsDisabled(true);
    try {
      result = await split(title);
      dialog.close();
    } catch (error) {
      if (isLibraryConflict(error)) conflict.show(error);
      status.textContent = message(error, '문서를 분리하지 못했어요.');
    } finally {
      setControlsDisabled(false);
      setBusy(dialog, false);
      finishFocus?.(conflict.isOpen() ? conflict.reloadButton : trigger ?? titleInput);
    }
  });
}

async function reloadSourceAfterConflict(ctx, sourceDocId) {
  await ctx.refreshSummaries();
  const latest = await ctx.library.get(sourceDocId);
  ctx.clearPageSelection();
  if (!latest) {
    ctx.clearDeletedDocumentState(sourceDocId);
    ctx.go(null, undefined, true, '[data-library-title]');
  } else {
    ctx.setActiveDoc(latest);
    ctx.render('[data-action="toggle-page-selection"]');
  }
  ctx.toast('최신 문서 내용을 불러왔어요.');
}

export async function prepareMergeSelectedWorkflow(ctx, selectedDocIds, isCurrent) {
  const docIds = selectionOrderList(selectedDocIds, ctx.summaries.keys());
  if (docIds.length < 2) return null;
  const loaded = await Promise.all(docIds.map((docId) => ctx.library.get(docId)));
  if (!isCurrent()) return null;
  return () => runMergeSelectedWorkflow(ctx, loaded);
}

export async function runMergeSelectedWorkflow(ctx, loaded) {
  if (!Array.isArray(loaded) || loaded.length < 2) return;
  if (loaded.some((doc) => !doc)) {
    await ctx.refreshSummaries();
    ctx.refreshResults();
    ctx.toast('선택한 문서 중 일부가 이미 삭제되어 목록을 새로 불러왔어요.');
    return;
  }
  openMergeDialog({
    docs: loaded,
    async merge({ title, keepSources }) {
      try {
        return await ctx.library.mergeDocuments(loaded, { title, keepSources, makeId: ctx.makeId });
      } catch (error) {
        ctx.recordStorageWriteFailure('merge', error);
        throw error;
      }
    },
    async onReload() {
      await ctx.refreshSummaries();
      ctx.refreshResults();
      ctx.toast('최신 문서 목록을 불러왔어요.');
    },
    onSaved(result) {
      ctx.summaries.set(result.doc.id, result.summary);
      ctx.dropLegacyOcrPages(result.doc.id);
      for (const removedId of result.removedDocIds) ctx.clearDeletedDocumentState(removedId);
      ctx.clearLibrarySelection();
      ctx.pruneSelection();
      ctx.pruneLibraryUrls();
      void ctx.storageUI.refreshStatus();
      ctx.go(result.doc, result.doc.pages[0]?.id, false, '[data-document-title]');
      const notice = `문서 ${loaded.length}개를 ‘${result.doc.title}’로 합쳤어요.`;
      ctx.toast(notice);
      ctx.announce(notice);
    },
  });
}

export function runMovePagesWorkflow(ctx, sourceDoc, selectedPageIds) {
  if (!sourceDoc) return;
  const selectedPages = selectedPagesInOrder(selectedPageIds, sourceDoc.pages);
  if (!selectedPages.length) return;
  const targets = [...ctx.summaries.values()]
    .filter((summary) => summary.id !== sourceDoc.id)
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  if (!targets.length) {
    ctx.toast('이동할 다른 문서가 없어요.');
    return;
  }
  const pageNumbers = selectedPages.map((item) => sourceDoc.pages.indexOf(item) + 1);
  const moveIds = selectedPages.map((item) => item.id);
  const targetRevisionsAtDialogOpen = new Map(targets.map((summary) => [summary.id, summary.revision ?? 0]));
  openMovePagesDialog({
    sourceDoc,
    pageNumbers,
    targets,
    async move(targetId) {
      const targetDoc = await ctx.library.get(targetId);
      if (!targetDoc) {
        throw new LibraryConflictError(LIBRARY_CONFLICT_DELETED_MESSAGE, { docId: targetId, code: 'deleted' });
      }
      const targetWithDialogOpenRevision = {
        ...targetDoc,
        revision: targetRevisionsAtDialogOpen.get(targetId) ?? targetDoc.revision,
      };
      try {
        return await ctx.library.movePagesBetweenDocuments(
          sourceDoc,
          targetWithDialogOpenRevision,
          moveIds,
          { makeId: ctx.makeId },
        );
      } catch (error) {
        ctx.recordStorageWriteFailure('move-pages', error);
        throw error;
      }
    },
    onReload: () => reloadSourceAfterConflict(ctx, sourceDoc.id),
    onSaved(result) {
      ctx.summaries.set(result.targetDoc.id, result.targetSummary);
      ctx.libraryCards.delete(result.targetDoc.id);
      ctx.dropLegacyOcrPages(result.targetDoc.id);
      if (result.sourceDeleted) {
        ctx.clearDeletedDocumentState(sourceDoc.id);
      } else {
        ctx.summaries.set(result.sourceDoc.id, result.sourceSummary);
        ctx.libraryCards.delete(result.sourceDoc.id);
        ctx.dropLegacyOcrPages(result.sourceDoc.id);
      }
      ctx.clearPageSelection();
      ctx.pruneSelection();
      ctx.pruneLibraryUrls();
      void ctx.storageUI.refreshStatus();
      const movedCount = result.movedPages.length;
      if (result.sourceDeleted) {
        ctx.go(result.targetDoc, result.movedPages[0]?.id, false, '[data-document-title]');
        const notice = `‘${result.targetDoc.title}’에 ${movedCount}장을 이동하고 빈 문서를 삭제했어요.`;
        ctx.toast(notice);
        ctx.announce(notice);
      } else {
        ctx.setActiveDoc(result.sourceDoc);
        if (!result.sourceDoc.pages.some((item) => item.id === ctx.getPageId())) {
          ctx.setPageId(result.sourceDoc.pages[0]?.id);
        }
        ctx.render('[data-action="toggle-page-selection"]');
        const notice = `‘${result.targetDoc.title}’에 ${movedCount}장을 이동했어요.`;
        ctx.toast(notice);
        ctx.announce(notice);
      }
    },
  });
}

export function runSplitPagesWorkflow(ctx, sourceDoc, selectedPageIds) {
  if (!sourceDoc) return;
  const selectedPages = selectedPagesInOrder(selectedPageIds, sourceDoc.pages);
  if (!selectedPages.length) return;
  const pageNumbers = selectedPages.map((item) => sourceDoc.pages.indexOf(item) + 1);
  const splitIds = selectedPages.map((item) => item.id);
  openSplitDocumentDialog({
    sourceDoc,
    pageNumbers,
    async split(title) {
      try {
        return await ctx.library.splitDocument(sourceDoc, splitIds, { title, makeId: ctx.makeId });
      } catch (error) {
        ctx.recordStorageWriteFailure('split-doc', error);
        throw error;
      }
    },
    onReload: () => reloadSourceAfterConflict(ctx, sourceDoc.id),
    onSaved(result) {
      ctx.summaries.set(result.createdDoc.id, result.createdSummary);
      ctx.dropLegacyOcrPages(result.createdDoc.id);
      if (result.sourceDeleted) {
        ctx.clearDeletedDocumentState(sourceDoc.id);
      } else {
        ctx.summaries.set(result.sourceDoc.id, result.sourceSummary);
        ctx.libraryCards.delete(result.sourceDoc.id);
        ctx.dropLegacyOcrPages(result.sourceDoc.id);
      }
      ctx.clearPageSelection();
      ctx.pruneSelection();
      ctx.pruneLibraryUrls();
      void ctx.storageUI.refreshStatus();
      ctx.go(result.createdDoc, result.createdDoc.pages[0]?.id, false, '[data-document-title]');
      const notice = result.sourceDeleted
        ? `‘${result.createdDoc.title}’로 ${result.createdDoc.pages.length}장을 분리하고 빈 문서를 삭제했어요.`
        : `‘${result.createdDoc.title}’로 ${result.createdDoc.pages.length}장을 분리했어요.`;
      ctx.toast(notice);
      ctx.announce(notice);
    },
  });
}
