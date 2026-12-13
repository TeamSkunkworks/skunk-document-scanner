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

export function preservedEditedOcr(ocr, reason, savedAt = Date.now()) {
  const preserved = { text: ocr?.text ?? '', reason, savedAt };
  if (Array.isArray(ocr?.lines) && ocr.lines.length > 0) preserved.lines = ocr.lines;
  return preserved;
}

export function preservedOcrWithoutLines(preservedOcr) {
  if (!preservedOcr) return null;
  const { lines, ...rest } = preservedOcr;
  return rest;
}

export function savedTextStatus(placement, text, readyStatus) {
  if (!text.trim() || placement === 'full') return readyStatus;
  if (placement === 'partial') {
    return `${readyStatus} 일부 줄은 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.`;
  }
  return `${readyStatus} 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.`;
}
