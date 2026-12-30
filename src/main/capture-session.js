export function capturePageMatcher({ sourceId, pageIds } = {}) {
  const idSet = Array.isArray(pageIds) && pageIds.length > 0 ? new Set(pageIds) : null;
  if (idSet) return (page) => idSet.has(page.id);
  if (sourceId) return (page) => page.sourceId === sourceId;
  return () => false;
}

export function removeCapturePages(pages, capture) {
  const matches = capturePageMatcher(capture);
  const remainingPages = pages.filter((page) => !matches(page));
  const removedCount = pages.length - remainingPages.length;
  const sourceId = capture?.sourceId;
  const removeSource = Boolean(
    removedCount > 0
    && sourceId
    && !remainingPages.some((page) => page.sourceId === sourceId),
  );
  return { remainingPages, removedCount, removeSource };
}

export function applyCaptureUpdate(pages, capture, rendered) {
  const matches = capturePageMatcher(capture);
  return pages.map((item) => {
    if (!matches(item)) return item;
    const output = rendered[item.side] ?? rendered[0];
    if (!output) return item;
    const nextPage = { ...item, image: output.image, width: output.width, height: output.height };
    if (output.thumbnail) nextPage.thumbnail = output.thumbnail;
    else delete nextPage.thumbnail;
    return nextPage;
  });
}

export function shouldCleanupEmptyScanDoc({ currentDoc, preservedAsNew = false, target }) {
  return Boolean((!currentDoc || preservedAsNew) && target && target.pages.length === 0);
}

export function startScanWorkflow({
  doc,
  importOnly,
  openScanner,
  detectDocument,
  renderPages,
  decodeImage,
  fullCorners,
  normalizePageOrder,
  settleAll,
  thumbnailOrNull,
  canvasBlob,
  makeId,
  newTitle,
  appendDoc,
  saveDoc,
  isLibraryConflict,
  LibraryConflictError,
  LIBRARY_CONFLICT_DELETED_MESSAGE,
  library,
  storageUI,
  recordStorageWriteFailure,
  clearDeletedDocumentState,
  refreshSummaries,
  routeId,
  render,
  go,
  toast,
  focusPageRow,
  getActiveDoc,
  setActiveDoc,
  getExplicitClose,
  setExplicitClose,
  isHistoryPop,
}) {
  const currentDoc = doc ? getActiveDoc() : null;
  let target = currentDoc;
  let newest;
  let preservedAsNew = false;
  const added = [];
  const noteExplicit = (event) => {
    const scanner = document.querySelector('dialog.scanner-dialog[open]');
    if (!scanner) return;
    const explicit = event.type === 'keydown'
      ? event.key === 'Escape'
      : scanner.contains(event.target) && Boolean(event.target.closest('[data-done], [data-close], [data-discard-captures]'));
    if (explicit) setExplicitClose(true);
  };
  document.addEventListener('click', noteExplicit, true);
  document.addEventListener('keydown', noteExplicit, true);
  async function persistPages(receiving, pages, source) {
    try {
      target = await appendDoc(receiving, pages, { source });
    } catch (error) {
      if (!isLibraryConflict(error)) throw error;
      if (error.code === 'changed') {
        const latest = await library.get(receiving.id);
        if (!latest) throw new LibraryConflictError(LIBRARY_CONFLICT_DELETED_MESSAGE, { docId: receiving.id, code: 'deleted' });
        target = await appendDoc(latest, pages, { source });
      } else {
        target = await appendDoc({ id: makeId(), title: receiving.title, createdAt: Date.now(), pages: [] }, pages, { source });
        preservedAsNew = true;
      }
    }
    added.push(...pages);
    newest = pages[0].id;
  }
  openScanner({
    importOnly,
    storageStatus: storageUI.getStatus(),
    initialSavedKeys: (currentDoc?.pages ?? []).map((page) => page.importedFileKey).filter(Boolean),
    async append(blob, { mode, bookOrder, pixels, corners, fileKey, signal, onProgress, onPageSaved }) {
      const { isPdfFile, importPdfPages } = await import('../vision/pdf-import-helpers.js');
      if (!pixels && isPdfFile(blob)) {
        return importPdfPages(blob, {
          mode,
          pageOrder: normalizePageOrder(bookOrder),
          fileKey,
          signal,
          onProgress,
          onPageSaved,
          decodeImage,
          renderPages,
          canvasBlob,
          fullCorners,
          createId: makeId,
          getReceiving: () => target ?? { id: makeId(), title: newTitle(blob), createdAt: Date.now(), pages: [] },
          persistPages,
          settleAll,
          thumbnailOrNull,
        });
      }
      const raw = pixels ?? await decodeImage(blob);
      try {
        const detected = corners === undefined ? detectDocument(raw, mode)?.corners : corners;
        const pageOrder = normalizePageOrder(bookOrder);
        const source = {
          id: makeId(),
          blob,
          settings: {
            mode,
            ...(mode === 'book' ? { pageOrder } : {}),
            corners: detected ?? fullCorners(),
            split: null,
            straighten: true,
            filter: 'auto',
            brightness: 0,
            contrast: 0,
            turns: 0,
            erasures: [],
          },
        };
        const importedFileKey = pixels ? undefined : fileKey;
        const rendered = renderPages(raw, source.settings).map((canvas, side) => ({ canvas, side }));
        const ordered = mode === 'book' && pageOrder === 'rtl' && rendered.length === 2
          ? [rendered[1], rendered[0]]
          : rendered;
        const pages = await settleAll(ordered.map(async ({ canvas, side }) => {
          try {
            const thumbnail = await thumbnailOrNull(canvas);
            return {
              id: makeId(),
              sourceId: source.id,
              side,
              width: canvas.width,
              height: canvas.height,
              image: await canvasBlob(canvas),
              ocr: null,
              ...(thumbnail ? { thumbnail } : {}),
              ...(importedFileKey ? { importedFileKey } : {}),
            };
          } finally {
            if (canvas) {
              canvas.width = 0;
              canvas.height = 0;
            }
          }
        }));
        const receiving = target ?? { id: makeId(), title: newTitle(blob), createdAt: Date.now(), pages: [] };
        await persistPages(receiving, pages, source);
        return {
          count: pages.length,
          sourceId: source.id,
          pageIds: pages.map((page) => page.id),
          thumbnail: pages[0]?.thumbnail ?? pages[0]?.image ?? null,
          filter: source.settings.filter,
          turns: source.settings.turns,
        };
      } finally {
        if (!pixels) raw.close?.();
      }
    },
    async onRemoveCapture({ sourceId, pageIds }) {
      if (!target || (!sourceId && !(Array.isArray(pageIds) && pageIds.length))) return { removedCount: 0 };
      const { remainingPages, removedCount, removeSource } = removeCapturePages(target.pages, { sourceId, pageIds });
      if (!removedCount) return { removedCount: 0 };
      const saveOptions = removeSource ? { removedSources: [sourceId] } : undefined;
      target = await saveDoc({ ...target, pages: remainingPages }, saveOptions);
      const matchesRemoved = capturePageMatcher({ sourceId, pageIds });
      for (let index = added.length - 1; index >= 0; index -= 1) {
        if (matchesRemoved(added[index])) added.splice(index, 1);
      }
      newest = added.length ? added[added.length - 1].id : remainingPages[remainingPages.length - 1]?.id;
      return { removedCount };
    },
    async onUpdateCapture({ sourceId, pageIds }, { filter, turns } = {}) {
      if (!target || !sourceId) throw new Error('보정할 촬영본을 찾지 못했어요.');
      const original = await library.source(sourceId);
      if (!original) throw new Error('원본 사진을 찾지 못했어요.');
      const nextTurns = (((turns ?? original.settings.turns ?? 0) % 4) + 4) % 4;
      const nextSettings = {
        ...original.settings,
        filter: filter ?? original.settings.filter ?? 'auto',
        turns: nextTurns,
      };
      const raw = await decodeImage(original.blob);
      try {
        const rendered = await settleAll(renderPages(raw, nextSettings).map(async (canvas) => {
          try {
            const thumbnail = await thumbnailOrNull(canvas);
            return {
              image: await canvasBlob(canvas),
              thumbnail: thumbnail ?? null,
              width: canvas.width,
              height: canvas.height,
            };
          } finally {
            if (canvas) {
              canvas.width = 0;
              canvas.height = 0;
            }
          }
        }));
        const updatedPages = applyCaptureUpdate(target.pages, { sourceId, pageIds }, rendered);
        target = await saveDoc({ ...target, pages: updatedPages }, { source: { ...original, settings: nextSettings } });
        return {
          thumbnail: rendered[0]?.thumbnail ?? rendered[0]?.image ?? null,
          filter: nextSettings.filter,
          turns: nextSettings.turns,
        };
      } finally {
        raw.close?.();
      }
    },
    onFinish(count, pending = 0, failureSummary) {
      document.removeEventListener('click', noteExplicit, true);
      document.removeEventListener('keydown', noteExplicit, true);
      const closedExplicitly = getExplicitClose();
      setExplicitClose(false);
      const { quota, other, cancelled = 0 } = failureSummary;
      const failurePending = quota + other;
      const failureReason = quota > 0 && other > 0
        ? ` 저장 공간 부족 ${quota}장, 그 외 원인 ${other}장이에요.`
        : '';
      const failed = !failurePending ? '' : count
        ? quota && !other
          ? `실패한 사진 ${failurePending}장은 저장 공간이 부족해 보관함에 없어요.`
          : `실패한 사진 ${failurePending}장은 보관함에 저장되지 않았어요.${failureReason}`
        : quota && !other
          ? `실패한 사진은 저장 공간이 부족해 보관함에 저장되지 않았어요. 총 ${failurePending}장이에요.`
          : `실패한 사진은 보관함에 저장되지 않았어요. 총 ${failurePending}장이에요.${failureReason}`;
      const cancelledText = !cancelled ? '' : count
        ? `중단해 가져오지 않은 사진 ${cancelled}장은 보관함에 없어요.`
        : `중단해 가져오지 않은 사진은 보관함에 없어요. 총 ${cancelled}장이에요.`;
      const notSaved = [failed, cancelledText].filter(Boolean).join(' ');
      if (shouldCleanupEmptyScanDoc({ currentDoc, preservedAsNew, target })) {
        const emptyDoc = target;
        const fromHistoryPop = isHistoryPop();
        target = null;
        void library.remove(emptyDoc).then(() => {
          clearDeletedDocumentState(emptyDoc.id);
          if (!fromHistoryPop && !routeId()) render();
        }).catch(async (error) => {
          recordStorageWriteFailure('remove', error);
          try {
            await refreshSummaries();
          } catch {}
          if (!fromHistoryPop && !routeId()) render();
        });
      }
      if (count && target) {
        storageUI.clearMessage();
        const next = target;
        if (getActiveDoc()?.id === next.id) setActiveDoc(next);
        if (!isHistoryPop() && (preservedAsNew || closedExplicitly)) go(next, newest, false, doc ? focusPageRow : '[data-document-title]', false);
        else if (!isHistoryPop() && !routeId()) render();
        const success = preservedAsNew
          ? `${count}장을 새 문서로 따로 저장했어요. 원래 문서는 다른 탭에서 삭제됐어요.`
          : `${count}장을 보관함에 저장했어요.`;
        toast(notSaved ? `${success} ${notSaved}${preservedAsNew ? '' : ' 이미 저장된 문서는 그대로 있어요.'}` : success);
      } else if (pending) {
        if (!isHistoryPop() && !routeId()) render();
        toast(`${notSaved} 이미 저장된 문서는 그대로 있어요.`);
      }
      if (count) void storageUI.refreshStatus();
    },
  });
}
