import { openConfirm } from '../actions/dialogs.js';
import { isEditedOcr, mergePreservedOcr, preservedOcrWithoutLines } from '../actions/ocr-state.js';
import { LibraryConflictError, isLibraryConflict, LIBRARY_CONFLICT_DELETED_MESSAGE } from '../store.js';
import { announce, handoffFocusOnDisable, icon } from '../ui.js';
import {
  batchDeleteResultMessage,
  batchRotateResultMessage,
  buildBatchDeletePlan,
  collectBatchRotatePlan,
  nextRotatedTurns,
  pruneSelectedPages,
  togglePageSelection,
} from './page-selection.js';

export function createPageBatchController({
  app,
  current,
  getActiveDoc,
  setActiveDoc,
  getPageId,
  setPageId,
  getNavigation,
  library,
  decodeImage,
  canvasBlob,
  thumbnailOrNull,
  saveDoc,
  refreshSummaries,
  refreshStorageStatus,
  render,
  saved,
  toast,
  focusPageRow,
  clearReadingPositionSuppress,
  onBatchFinish,
}) {
  let mode = false;
  const selectedIds = new Set();
  let anchorId = null;
  let working = false;
  let statusText = '';

  function reset() {
    mode = false;
    selectedIds.clear();
    anchorId = null;
    statusText = '';
  }

  function prune(doc) {
    if (!doc?.pages?.length) {
      reset();
      return;
    }
    pruneSelectedPages(selectedIds, doc.pages);
    if (anchorId && !doc.pages.some((item) => item.id === anchorId)) {
      anchorId = null;
    }
  }

  function renderPreservingScroll(focusTarget) {
    const oldList = app.querySelector('.page-list');
    const oldTop = oldList?.scrollTop ?? 0;
    const oldLeft = oldList?.scrollLeft ?? 0;
    render(focusTarget);
    const nextList = app.querySelector('.page-list');
    if (nextList) {
      nextList.scrollTop = oldTop;
      nextList.scrollLeft = oldLeft;
    }
  }

  function syncUI() {
    const { doc } = current();
    if (!doc || !mode) return;
    const count = doc.pages.length;
    const selectedCount = doc.pages.filter((item) => selectedIds.has(item.id)).length;
    const allSelected = count > 0 && selectedCount === count;
    const batchDisabled = working || selectedCount === 0;
    const toggleButton = app.querySelector('[data-action="toggle-page-selection"]');
    if (toggleButton) toggleButton.disabled = working;
    const countNode = app.querySelector('[data-page-selection-count]');
    if (countNode) countNode.textContent = `${selectedCount}장 선택됨`;
    const selectAllButton = app.querySelector('[data-action="select-all-pages"]');
    const clearButton = app.querySelector('[data-action="clear-page-selection"]');
    const selectAllDisabled = working || allSelected;
    if (selectAllButton) {
      if (selectAllDisabled) handoffFocusOnDisable(selectAllButton, () => (clearButton && !batchDisabled ? clearButton : toggleButton));
      selectAllButton.disabled = selectAllDisabled;
    }
    if (clearButton) {
      if (batchDisabled) handoffFocusOnDisable(clearButton, () => (selectAllButton && !selectAllDisabled ? selectAllButton : toggleButton));
      clearButton.disabled = batchDisabled;
    }
    for (const row of app.querySelectorAll('.page-stack.selecting .page-row[data-action="page"]')) {
      const isChecked = selectedIds.has(row.dataset.id);
      row.classList.toggle('selected', isChecked);
      row.setAttribute('aria-checked', isChecked ? 'true' : 'false');
      row.disabled = working;
      const checkBox = row.querySelector('.page-check');
      if (checkBox) checkBox.innerHTML = isChecked ? icon('check') : '';
    }
    for (const action of ['batch-rotate-left', 'batch-rotate-right', 'batch-delete-pages']) {
      const button = app.querySelector(`[data-action="${action}"]`);
      if (!button) continue;
      if (batchDisabled) handoffFocusOnDisable(button, () => toggleButton);
      button.disabled = batchDisabled;
    }
    const deleteLabel = app.querySelector('[data-action="batch-delete-pages"] span');
    if (deleteLabel) deleteLabel.textContent = selectedCount > 0 ? `선택 삭제 (${selectedCount})` : '선택 삭제';
    const statusNode = app.querySelector('[data-batch-status]');
    if (statusNode) statusNode.textContent = statusText;
  }

  function toggle(doc) {
    if (!doc?.pages?.length || working) return;
    mode = !mode;
    if (!mode) {
      selectedIds.clear();
      anchorId = null;
    }
    renderPreservingScroll('[data-action="toggle-page-selection"]');
    announce(mode ? '페이지 선택 모드를 켰어요.' : '페이지 선택 모드를 종료했어요.');
  }

  function handlePageClick(doc, targetId, shiftKey, button) {
    if (!mode || !doc) return false;
    const result = togglePageSelection(doc.pages, selectedIds, anchorId, targetId, shiftKey);
    anchorId = result.anchorId;
    syncUI();
    button.focus({ preventScroll: true });
    return true;
  }

  function selectAll(doc) {
    if (!doc || !mode) return;
    for (const item of doc.pages) selectedIds.add(item.id);
    anchorId = doc.pages[doc.pages.length - 1]?.id ?? null;
    syncUI();
  }

  function clearSelection(doc) {
    if (!doc || !mode) return;
    selectedIds.clear();
    anchorId = null;
    syncUI();
  }

  function handleEscape() {
    if (!mode || working) return false;
    reset();
    renderPreservingScroll('[data-action="toggle-page-selection"]');
    announce('페이지 선택 모드를 종료했어요.');
    return true;
  }

  function openDelete(doc) {
    if (!doc || !mode || working) return;
    const initialPlan = buildBatchDeletePlan(doc, selectedIds, getPageId());
    if (!initialPlan.removedCount) return;
    const targetIds = new Set(selectedIds);
    let removedCount = 0;
    openConfirm({
      title: `선택한 ${initialPlan.removedCount}장을 삭제할까요?`,
      description: `선택한 ${initialPlan.removedCount}장과 인식한 텍스트가 삭제됩니다.`,
      confirmLabel: `${initialPlan.removedCount}장 삭제`,
      async confirm() {
        working = true;
        syncUI();
        let succeeded = false;
        try {
          try {
            const built = buildBatchDeletePlan(doc, targetIds, getPageId());
            await saveDoc(built.nextDoc, { removedSources: built.removedSources });
            removedCount = built.removedCount;
            setPageId(built.nextPageId);
          } catch (error) {
            if (!isLibraryConflict(error) || error.code !== 'changed') throw error;
            const latest = await library.get(doc.id);
            if (!latest) throw new LibraryConflictError(LIBRARY_CONFLICT_DELETED_MESSAGE, { docId: doc.id, code: 'deleted' });
            const built = buildBatchDeletePlan(latest, targetIds, getPageId());
            if (!built.removedCount) {
              await refreshSummaries();
              setActiveDoc(latest);
              setPageId(latest.pages[0]?.id);
            } else {
              await saveDoc(built.nextDoc, { removedSources: built.removedSources });
              removedCount = built.removedCount;
              setPageId(built.nextPageId);
            }
          }
          await refreshStorageStatus();
          succeeded = true;
        } finally {
          working = false;
          if (!succeeded) syncUI();
          onBatchFinish();
        }
      },
      onSaved() {
        selectedIds.clear();
        anchorId = null;
        if (!getActiveDoc()?.pages.length) mode = false;
        clearReadingPositionSuppress();
        saved(batchDeleteResultMessage(removedCount), focusPageRow);
      },
    });
  }

  async function rotate(doc, delta, trigger) {
    if (!doc || !mode || working) return;
    const targetIds = new Set(selectedIds);
    const initialPlan = collectBatchRotatePlan(doc, targetIds);
    if (!initialPlan.sourceIds.length) return;
    const generation = getNavigation();
    const docId = doc.id;
    const isCurrent = () => generation === getNavigation() && getActiveDoc()?.id === docId;
    const triggerAction = trigger?.dataset?.action ?? (delta < 0 ? 'batch-rotate-left' : 'batch-rotate-right');
    working = true;
    statusText = '회전 준비 중…';
    syncUI();
    let completed = false;
    try {
      const vision = await import('../vision.js');
      if (!isCurrent()) return;
      const renderRotatedDoc = async (baseDoc) => {
        const plan = collectBatchRotatePlan(baseDoc, targetIds);
        if (!plan.sourceIds.length) {
          return { plan, nextDoc: baseDoc, sources: [], rotatedCount: 0, preservedCount: 0 };
        }
        const loadedSources = await library.sources(plan.sourceIds);
        if (!isCurrent()) return null;
        const renderedBySource = new Map();
        const updatedSourceMap = new Map();
        for (let index = 0; index < plan.sourceIds.length; index += 1) {
          if (!isCurrent()) return null;
          const sourceId = plan.sourceIds[index];
          statusText = `회전 적용 중… (${index + 1}/${plan.sourceIds.length})`;
          syncUI();
          const source = loadedSources.get(sourceId);
          if (!source) throw new Error('원본 사진을 찾지 못했어요.');
          const raw = await decodeImage(source.blob);
          try {
            const cache = vision.createRenderCache();
            const settings = structuredClone(source.settings);
            if (Array.isArray(settings.erasures) && settings.erasures.some((spot) => spot && !Number.isFinite(spot.sx))) {
              const baseSettings = source.settings.mode === 'book' && source.settings.split == null
                ? { ...source.settings, split: vision.detectGutter(raw, source.settings.corners) }
                : source.settings;
              settings.erasures = settings.erasures.map((spot) => (
                !spot || Number.isFinite(spot.sx) ? spot : vision.erasureToSource(raw, baseSettings, spot.side, spot, { cache })
              ));
            }
            settings.turns = nextRotatedTurns(settings.turns, delta);
            const neededSides = [...new Set(baseDoc.pages.filter((item) => item.sourceId === sourceId).map((item) => item.side))];
            const option = settings.mode === 'book' && neededSides.length === 1
              ? { onlySide: neededSides[0], cache }
              : { cache };
            const canvases = vision.renderPages(raw, settings, 2048, option);
            const sideRenders = new Map();
            try {
              for (let side = 0; side < canvases.length; side += 1) {
                const canvas = canvases[side];
                if (!canvas) continue;
                try {
                  const thumbnail = await thumbnailOrNull(canvas);
                  sideRenders.set(side, {
                    image: await canvasBlob(canvas),
                    thumbnail,
                    width: canvas.width,
                    height: canvas.height,
                  });
                } finally {
                  canvas.width = 0;
                  canvas.height = 0;
                }
              }
            } finally {
              for (const canvas of canvases) {
                if (canvas) {
                  canvas.width = 0;
                  canvas.height = 0;
                }
              }
            }
            renderedBySource.set(sourceId, sideRenders);
            updatedSourceMap.set(sourceId, { ...source, settings });
          } finally {
            raw.close?.();
          }
        }
        if (!isCurrent()) return null;
        let rotatedCount = 0;
        let preservedCount = 0;
        const usedSourceIds = new Set();
        const pages = baseDoc.pages.map((item) => {
          const rendered = renderedBySource.get(item.sourceId)?.get(item.side);
          if (!rendered) return item;
          usedSourceIds.add(item.sourceId);
          rotatedCount += 1;
          const nextPage = {
            ...item,
            image: rendered.image,
            width: rendered.width,
            height: rendered.height,
          };
          if (rendered.thumbnail) nextPage.thumbnail = rendered.thumbnail;
          else delete nextPage.thumbnail;
          const edited = isEditedOcr(item.ocr);
          if (edited) preservedCount += 1;
          nextPage.ocr = null;
          nextPage.preservedOcr = edited
            ? mergePreservedOcr(item.preservedOcr ?? null, { text: item.ocr.text, reason: 'edit', savedAt: Date.now() })
            : preservedOcrWithoutLines(item.preservedOcr);
          return nextPage;
        });
        const sources = [...usedSourceIds].map((sourceId) => updatedSourceMap.get(sourceId)).filter(Boolean);
        return { plan, nextDoc: { ...baseDoc, pages }, sources, rotatedCount, preservedCount };
      };
      let applied = await renderRotatedDoc(doc);
      if (!applied || !isCurrent()) return;
      try {
        await saveDoc(applied.nextDoc, { sources: applied.sources });
      } catch (error) {
        if (!isLibraryConflict(error) || error.code !== 'changed') throw error;
        const latest = await library.get(doc.id);
        if (!latest) throw new LibraryConflictError(LIBRARY_CONFLICT_DELETED_MESSAGE, { docId: doc.id, code: 'deleted' });
        if (!isCurrent()) return;
        applied = await renderRotatedDoc(latest);
        if (!applied || !isCurrent()) return;
        if (applied.rotatedCount > 0) {
          await saveDoc(applied.nextDoc, { sources: applied.sources });
        } else {
          await refreshSummaries();
          setActiveDoc(latest);
        }
      }
      void refreshStorageStatus();
      if (!isCurrent()) return;
      completed = true;
      working = false;
      statusText = '';
      renderPreservingScroll(`[data-action="${triggerAction}"]`);
      if (applied.rotatedCount > 0) {
        toast(batchRotateResultMessage({
          rotatedCount: applied.rotatedCount,
          delta,
          unselectedSiblingCount: applied.plan.unselectedSiblingCount,
          preservedCount: applied.preservedCount,
        }));
      }
    } finally {
      working = false;
      statusText = '';
      if (!completed && isCurrent()) {
        syncUI();
      }
      onBatchFinish();
    }
  }

  return {
    reset,
    prune,
    toggle,
    handlePageClick,
    selectAll,
    clearSelection,
    handleEscape,
    openDelete,
    rotate,
    isWorking: () => working,
    viewState: () => (mode ? { mode, selectedIds, working, statusText } : undefined),
  };
}
