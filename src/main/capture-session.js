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
