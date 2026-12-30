import { isEditedOcr, mergePreservedOcr, preservedOcrWithoutLines } from '../actions/ocr-state.js';
import { canonicalSettingsKey, openEditor } from '../editor.js';
import { buildModeChangePages, describeModeChange, restructurePagesForModeChange } from '../mode-change.js';
import { normalizePageOrder } from '../page-order.js';
import { canvasBlob } from '../vision/decode.js';

export async function launchEditPageWorkflow({
  doc,
  page,
  original: initialOriginal,
  isCurrent,
  loadSource,
  loadSources,
  saveDoc,
  reloadDocument,
  saveAsNewDocument,
  createId,
  settleAll,
  thumbnailOrNull,
  yieldTurn,
  onPreserved,
  onPageId,
  onSaved,
}) {
  let original = initialOriginal;
  let originalMode = original.settings.mode === 'book' ? 'book' : 'document';
  let targetMode = originalMode === 'book' ? 'document' : 'book';
  const canApplyFilterToAll = new Set(doc.pages.map((item) => item.sourceId)).size > 1;
  let modeChangePlan = describeModeChange(doc.pages, original.id, targetMode, original.settings.pageOrder);
  let preservedCount = 0;
  let modeChangeSaved = false;
  let appliedFilterToAll = false;
  let preservedAsNew = false;
  let editorBase = doc;

  function hasBothSpreadSides(baseDoc = editorBase) {
    if (originalMode !== 'book') return true;
    let hasLeft = false;
    let hasRight = false;
    for (const item of baseDoc.pages) {
      if (item.sourceId !== original.id) continue;
      if (item.side === 0) hasLeft = true;
      else if (item.side === 1) hasRight = true;
    }
    return hasLeft && hasRight;
  }

  function refreshModeChangePlan(baseDoc = editorBase, pageOrder = 'ltr') {
    modeChangePlan = describeModeChange(baseDoc.pages, original.id, targetMode, pageOrder);
    return modeChangePlan;
  }

  async function applyFilterToOtherSources(baseDoc, targetFilter, options) {
    if (!options?.applyFilterAll) return { nextDoc: baseDoc, updatedSources: [], applied: false };
    const { applyBulkFilterToDocument } = await import('../actions/bulk-filter.js');
    const bulk = await applyBulkFilterToDocument({
      doc: baseDoc,
      targetFilter,
      excludeSourceIds: new Set([original.id]),
      loadSources,
      yieldTurn,
      signal: options.signal,
      onProgress: options.onProgress,
    });
    return { nextDoc: bulk.nextDoc, updatedSources: bulk.updatedSources, applied: bulk.updatedSourceCount > 0 };
  }

  async function buildEdited(baseDoc, settings, renderSide, options = {}) {
    if (!baseDoc.pages.some((item) => item.sourceId === original.id)) {
      throw new Error('페이지가 삭제되어 적용할 수 없어요.');
    }
    if (settings.mode !== originalMode) {
      const canvases = [];
      try {
        canvases.push(renderSide(0));
        if (settings.mode === 'book') canvases.push(renderSide(1));
        const rendered = await settleAll(canvases.map(async (canvas) => {
          try {
            const thumbnail = await thumbnailOrNull(canvas);
            return {
              image: await canvasBlob(canvas),
              ...(thumbnail ? { thumbnail } : {}),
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
        const replacements = buildModeChangePages({
          pages: baseDoc.pages,
          sourceId: original.id,
          mode: settings.mode,
          pageOrder: settings.pageOrder,
          renders: rendered,
          makeId: createId,
          savedAt: Date.now(),
        });
        const pages = restructurePagesForModeChange(baseDoc.pages, original.id, replacements);
        const bulk = await applyFilterToOtherSources({ ...baseDoc, pages }, settings.filter, options);
        return {
          nextDoc: bulk.nextDoc,
          replacements,
          extraSources: bulk.updatedSources,
          appliedFilterToAll: bulk.applied,
          nextPreservedCount: replacements.filter((item) => item.preservedOcr).length,
        };
      } finally {
        for (const canvas of canvases) {
          if (canvas) {
            canvas.width = 0;
            canvas.height = 0;
          }
        }
      }
    }
    const { erasures: oldSpots, filter: oldFilter, brightness: oldBrightness = 0, contrast: oldContrast = 0, pageOrder: oldPageOrder, ...oldSpatial } = { ...original.settings, mode: originalMode };
    const { erasures: newSpots, filter: newFilter, brightness: newBrightness = 0, contrast: newContrast = 0, pageOrder: newPageOrder, ...newSpatial } = settings;
    const orderChanged = originalMode === 'book' && normalizePageOrder(oldPageOrder) !== normalizePageOrder(newPageOrder);
    const toneChanged = oldFilter !== newFilter || oldBrightness !== newBrightness || oldContrast !== newContrast;
    const spatialChanged = canonicalSettingsKey(oldSpatial) !== canonicalSettingsKey(newSpatial);
    let nextPreservedCount = 0;
    const changed = await settleAll(baseDoc.pages.map(async (item) => {
      if (item.sourceId !== original.id) return item;
      const spots = (values) => (values ?? []).filter((spot) => spot.side === item.side);
      const spotsChanged = JSON.stringify(spots(oldSpots)) !== JSON.stringify(spots(newSpots));
      if (!toneChanged && !spatialChanged && !spotsChanged) return item;
      const canvas = renderSide(item.side);
      try {
        const thumbnail = await thumbnailOrNull(canvas);
        const rendered = { ...item, image: await canvasBlob(canvas), width: canvas.width, height: canvas.height };
        if (thumbnail) rendered.thumbnail = thumbnail;
        else delete rendered.thumbnail;
        if (!spatialChanged && !spotsChanged) {
          return rendered;
        }
        const edited = isEditedOcr(item.ocr);
        if (edited) nextPreservedCount += 1;
        return {
          ...rendered,
          ocr: null,
          preservedOcr: edited ? mergePreservedOcr(item.preservedOcr ?? null, { text: item.ocr.text, reason: 'edit', savedAt: Date.now() }) : (spatialChanged ? preservedOcrWithoutLines(item.preservedOcr) : (item.preservedOcr ?? null)),
        };
      } finally {
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
      }
    }));
    const finalPages = [...changed];
    if (orderChanged) {
      const leftIndex = finalPages.findIndex((item) => item.sourceId === original.id && item.side === 0);
      const rightIndex = finalPages.findIndex((item) => item.sourceId === original.id && item.side === 1);
      if (leftIndex !== -1 && rightIndex !== -1) {
        [finalPages[leftIndex], finalPages[rightIndex]] = [finalPages[rightIndex], finalPages[leftIndex]];
      }
    }
    const bulk = await applyFilterToOtherSources({ ...baseDoc, pages: finalPages }, settings.filter, options);
    return {
      nextDoc: bulk.nextDoc,
      extraSources: bulk.updatedSources,
      appliedFilterToAll: bulk.applied,
      nextPreservedCount,
    };
  }

  function noteBuilt(built) {
    appliedFilterToAll = Boolean(built.appliedFilterToAll);
    if (built.replacements) {
      onPageId?.(built.replacements[0]?.id);
      preservedCount = built.nextPreservedCount;
      modeChangeSaved = true;
    } else {
      preservedCount = built.nextPreservedCount;
      modeChangeSaved = false;
    }
  }

  await openEditor({
    source: original,
    side: page.side,
    isCurrent,
    canApplyFilterToAll,
    getModeChangePlan: (currentSettings) => refreshModeChangePlan(editorBase, currentSettings?.pageOrder),
    canSwapOrder: () => hasBothSpreadSides(editorBase),
    getOriginalMode: () => originalMode,
    async save(settings, renderSide, options) {
      const built = await buildEdited(editorBase, settings, renderSide, options);
      editorBase = await saveDoc(built.nextDoc, { source: { ...original, settings }, sources: built.extraSources });
      noteBuilt(built);
    },
    async reload() {
      const latestDoc = await reloadDocument(doc.id);
      editorBase = latestDoc;
      const pageStillPresent = latestDoc.pages.some((item) => item.sourceId === original.id);
      if (!pageStillPresent) {
        refreshModeChangePlan(editorBase);
        return editorBase;
      }
      const latestSource = await loadSource(original.id);
      if (!latestSource) throw new Error('원본 사진을 찾지 못했어요.');
      original = latestSource;
      originalMode = original.settings.mode === 'book' ? 'book' : 'document';
      targetMode = originalMode === 'book' ? 'document' : 'book';
      refreshModeChangePlan(editorBase);
      return editorBase;
    },
    async saveAsNew(settings, renderSide, options) {
      const built = await buildEdited(editorBase, settings, renderSide, options);
      const { remapSourcesForNewDocument } = await import('../actions/bulk-filter.js');
      const { nextDoc, sources, remapped } = remapSourcesForNewDocument(built.nextDoc, [{ ...original, settings }, ...built.extraSources], createId);
      const newSourceId = remapped.get(original.id);
      const next = await saveAsNewDocument(nextDoc, { sources });
      editorBase = next;
      preservedAsNew = true;
      onPreserved?.(next);
      noteBuilt(built);
      if (!built.replacements) {
        const nextPageId = nextDoc.pages.find((item) => item.sourceId === newSourceId)?.id;
        if (nextPageId) onPageId?.(nextPageId);
      }
    },
    onSaved() {
      const notice = preservedAsNew
        ? '보정을 새 문서로 따로 저장했어요.'
        : modeChangeSaved
          ? (preservedCount > 0
            ? '스캔 유형을 바꿔 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.'
            : '스캔 유형을 바꿔 저장했어요.')
          : appliedFilterToAll
            ? (preservedCount > 0
              ? '모든 페이지에 색상을 적용하고 보정을 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.'
              : '모든 페이지에 색상을 적용하고 보정을 저장했어요.')
            : preservedCount > 0
              ? '보정을 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.'
              : '보정을 저장했어요.';
      onSaved?.(notice);
    },
  });
}
