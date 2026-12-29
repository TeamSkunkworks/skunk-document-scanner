export function pruneSelectedPages(selectedIds, pages) {
  const available = new Set((pages ?? []).map((page) => page?.id).filter(Boolean));
  for (const pageId of [...selectedIds]) {
    if (!available.has(pageId)) selectedIds.delete(pageId);
  }
  return selectedIds;
}

export function togglePageSelection(pages, selectedIds, anchorId, targetId, shiftKey = false) {
  const list = Array.isArray(pages) ? pages : [];
  const targetIndex = list.findIndex((page) => page?.id === targetId);
  if (targetIndex < 0) return { anchorId };
  if (shiftKey && anchorId) {
    const anchorIndex = list.findIndex((page) => page?.id === anchorId);
    if (anchorIndex >= 0) {
      const start = Math.min(anchorIndex, targetIndex);
      const end = Math.max(anchorIndex, targetIndex);
      const shouldSelect = selectedIds.has(anchorId);
      for (let index = start; index <= end; index += 1) {
        const id = list[index]?.id;
        if (!id) continue;
        if (shouldSelect) selectedIds.add(id);
        else selectedIds.delete(id);
      }
      return { anchorId };
    }
  }
  if (selectedIds.has(targetId)) selectedIds.delete(targetId);
  else selectedIds.add(targetId);
  return { anchorId: targetId };
}

export function buildBatchDeletePlan(doc, selectedIds, currentPageId) {
  const pages = Array.isArray(doc?.pages) ? doc.pages : [];
  const keptPages = [];
  const removedPages = [];
  let firstRemovedIndex = -1;
  let currentIndex = -1;
  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index];
    if (page.id === currentPageId) currentIndex = index;
    if (selectedIds.has(page.id)) {
      if (firstRemovedIndex < 0) firstRemovedIndex = index;
      removedPages.push(page);
    } else {
      keptPages.push(page);
    }
  }
  const remainingSources = new Set(keptPages.map((page) => page.sourceId).filter(Boolean));
  const removedSources = [];
  const seenRemovedSources = new Set();
  for (const page of removedPages) {
    const sourceId = page.sourceId;
    if (!sourceId || remainingSources.has(sourceId) || seenRemovedSources.has(sourceId)) continue;
    seenRemovedSources.add(sourceId);
    removedSources.push(sourceId);
  }
  const currentKept = keptPages.some((page) => page.id === currentPageId);
  let nextPageId;
  if (currentKept) {
    nextPageId = currentPageId;
  } else if (keptPages.length > 0) {
    const anchorIndex = currentIndex >= 0 ? currentIndex : Math.max(0, firstRemovedIndex);
    nextPageId = keptPages[Math.min(anchorIndex, keptPages.length - 1)]?.id;
  }
  return {
    nextDoc: { ...doc, pages: keptPages },
    removedCount: removedPages.length,
    removedSources,
    nextPageId,
  };
}

export function collectBatchRotatePlan(doc, selectedIds) {
  const pages = Array.isArray(doc?.pages) ? doc.pages : [];
  const selectedPages = pages.filter((page) => selectedIds.has(page.id));
  const sourceIds = [];
  const sourceSet = new Set();
  for (const page of selectedPages) {
    if (!page.sourceId || sourceSet.has(page.sourceId)) continue;
    sourceSet.add(page.sourceId);
    sourceIds.push(page.sourceId);
  }
  const affectedPageIds = new Set();
  let unselectedSiblingCount = 0;
  for (const page of pages) {
    if (!sourceSet.has(page.sourceId)) continue;
    affectedPageIds.add(page.id);
    if (!selectedIds.has(page.id)) unselectedSiblingCount += 1;
  }
  return {
    selectedPages,
    sourceIds,
    affectedPageIds,
    unselectedSiblingCount,
  };
}

export function nextRotatedTurns(turns, delta) {
  return (((turns ?? 0) + delta) % 4 + 4) % 4;
}

export function batchDeleteResultMessage(removedCount) {
  if (!removedCount) return '삭제한 페이지가 없어요.';
  return removedCount === 1 ? '페이지를 삭제했어요.' : `${removedCount}장을 삭제했어요.`;
}

export function batchRotateResultMessage({ rotatedCount = 0, delta = 1, unselectedSiblingCount = 0, preservedCount = 0 } = {}) {
  const direction = delta < 0 ? '왼쪽으로' : '오른쪽으로';
  const parts = [`${rotatedCount}장을 ${direction} 회전했어요.`];
  if (unselectedSiblingCount > 0) {
    parts.push(`같은 양면 스캔의 ${unselectedSiblingCount}장도 함께 회전했어요.`);
  }
  if (preservedCount > 0) {
    parts.push('저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.');
  }
  return parts.join(' ');
}
