export function isEditedOcr(ocr) {
  return ocr?.edited === true || (ocr?.edited === undefined && Boolean(ocr?.text?.trim()) && (!Array.isArray(ocr.lines) || ocr.lines.length === 0));
}

export function applyOcrPatch(item, update) {
  if (update && typeof update === 'object' && ('ocr' in update || 'preservedOcr' in update)) {
    const next = { ...item };
    if ('ocr' in update) next.ocr = update.ocr;
    if ('preservedOcr' in update) next.preservedOcr = update.preservedOcr;
    return next;
  }
  return { ...item, ocr: update };
}

export function pageSpatialFingerprint(page) {
  if (!Number.isFinite(page?.width) || !Number.isFinite(page?.height)) return null;
  return `${page.width}x${page.height}`;
}

export function preservedEditedOcr(ocr, reason, savedAt = Date.now(), spatial = null) {
  const preserved = { text: ocr?.text ?? '', reason, savedAt };
  if (Array.isArray(ocr?.lines) && ocr.lines.length > 0) {
    preserved.lines = ocr.lines;
    if (spatial) preserved.spatial = spatial;
  }
  return preserved;
}

export function mergePreservedOcr(existing, incoming) {
  if (!existing) return incoming;
  if (!incoming) return existing;
  if (existing.text === incoming.text) return incoming;
  const existingEmpty = !String(existing.text ?? '').trim();
  const incomingEmpty = !String(incoming.text ?? '').trim();
  if (existingEmpty && !incomingEmpty) return incoming;
  if (incomingEmpty && !existingEmpty) {
    const kept = { ...existing };
    delete kept.lines;
    return kept;
  }
  if (existingEmpty && incomingEmpty) return incoming;
  return {
    text: `이전 보관본\n${existing.text ?? ''}\n\n새로 보관한 교정본\n${incoming.text ?? ''}`,
    reason: existing.reason && existing.reason === incoming.reason ? existing.reason : 'mixed',
    savedAt: incoming.savedAt ?? Date.now(),
  };
}

export function preservedOcrWithoutLines(preservedOcr) {
  if (!preservedOcr) return null;
  const { lines, spatial, ...rest } = preservedOcr;
  return rest;
}

export function resolvePreservedLines(preservedOcr, page) {
  const lines = preservedOcr?.lines;
  if (!Array.isArray(lines) || lines.length === 0) return undefined;
  const currentSpatial = pageSpatialFingerprint(page);
  if (preservedOcr.spatial) {
    return currentSpatial && preservedOcr.spatial !== currentSpatial ? undefined : lines;
  }
  if (!Number.isFinite(page?.width) || !Number.isFinite(page?.height)) return lines;
  const outOfBounds = lines.some((line) => {
    const box = line?.box;
    if (!box) return false;
    return box.x0 < 0 || box.y0 < 0 || box.x1 > page.width || box.y1 > page.height;
  });
  return outOfBounds ? undefined : lines;
}

export function unappliedOcrPages(session) {
  if (!session?.resultsByPageId || !Array.isArray(session?.pages)) return [];
  return session.pages.filter((item) => session.resultsByPageId.has(item.id) && !session.appliedIds?.has(item.id));
}

export function hasUnappliedOcrResults(session) {
  return unappliedOcrPages(session).length > 0;
}

export function savedTextStatus(placement, text, readyStatus) {
  if (!text.trim() || placement === 'full') return readyStatus;
  if (placement === 'partial') {
    return `${readyStatus} 일부 줄은 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.`;
  }
  return `${readyStatus} 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.`;
}
