export function adjacentPageId(pages, currentPageId, offset) {
  if (!Array.isArray(pages) || !currentPageId || !offset) return undefined;
  const index = pages.findIndex((page) => page?.id === currentPageId);
  if (index < 0) return undefined;
  return pages[index + offset]?.id;
}

export function pageNavigationOffsetForKeyEvent(event, { dialogOpen = false, zoomScale = 1 } = {}) {
  if (!event || dialogOpen || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return undefined;
  if (typeof zoomScale === 'number' && zoomScale > 1) return undefined;
  const target = event.target;
  if (target?.isContentEditable || target?.closest?.('input, textarea, select')) return undefined;
  if (event.key === 'PageDown' || event.key === ']') return 1;
  if (event.key === 'PageUp' || event.key === '[') return -1;
  return undefined;
}
