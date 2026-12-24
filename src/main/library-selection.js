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

export function bulkDeleteResultMessage({ deleted = 0, alreadyDeleted = 0, failed = 0 } = {}) {
  const parts = [];
  if (deleted) parts.push(`${deleted}개 문서를 삭제했어요.`);
  if (alreadyDeleted) parts.push(`이미 삭제된 문서 ${alreadyDeleted}개는 건너뛰었어요.`);
  if (failed) parts.push(`삭제하지 못한 문서 ${failed}개는 그대로 있어요.`);
  return parts.join(' ') || '삭제한 문서가 없어요.';
}
