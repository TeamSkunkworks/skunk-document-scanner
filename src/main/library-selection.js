export function pruneSelectedDocuments(selectedIds, availableIds) {
  const available = availableIds instanceof Set ? availableIds : new Set(availableIds ?? []);
  for (const docId of [...selectedIds]) {
    if (!available.has(docId)) selectedIds.delete(docId);
  }
  return selectedIds;
}

export function orderedSelectedDocuments(selectedIds, availableIds) {
  const available = [...(availableIds ?? [])];
  const availableSet = new Set(available);
  const ordered = available.filter((docId) => selectedIds.has(docId));
  for (const docId of selectedIds) {
    if (!availableSet.has(docId)) ordered.push(docId);
  }
  return ordered;
}

export function selectionOrderList(selectedIds, availableIds) {
  if (!availableIds) return [...(selectedIds ?? [])];
  const available = availableIds instanceof Set ? availableIds : new Set(availableIds);
  return [...(selectedIds ?? [])].filter((docId) => available.has(docId));
}

export function selectionOrderMap(selectedIds, availableIds) {
  const order = new Map();
  selectionOrderList(selectedIds, availableIds).forEach((docId, index) => {
    order.set(docId, index + 1);
  });
  return order;
}

export function pruneSelectedPages(selectedPageIds, pages) {
  const available = new Set((pages ?? []).map((page) => page?.id).filter(Boolean));
  for (const pageId of [...selectedPageIds]) {
    if (!available.has(pageId)) selectedPageIds.delete(pageId);
  }
  return selectedPageIds;
}

export function selectedPagesInOrder(selectedPageIds, pages) {
  return (pages ?? []).filter((page) => selectedPageIds.has(page?.id));
}

export function bulkDeleteResultMessage({ deleted = 0, alreadyDeleted = 0, failed = 0 } = {}) {
  const parts = [];
  if (deleted) parts.push(`${deleted}개 문서를 삭제했어요.`);
  if (alreadyDeleted) parts.push(`이미 삭제된 문서 ${alreadyDeleted}개는 건너뛰었어요.`);
  if (failed) parts.push(`삭제하지 못한 문서 ${failed}개는 그대로 있어요.`);
  return parts.join(' ') || '삭제한 문서가 없어요.';
}
