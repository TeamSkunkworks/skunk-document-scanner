const READING_PAGE_PREFIX = 'skunk.reading-page:';

export function readingPageStorageKey(docId) {
  return `${READING_PAGE_PREFIX}${docId}`;
}

export function loadReadingPageId(storage, docId) {
  if (!storage || !docId) return undefined;
  try {
    return storage.getItem(readingPageStorageKey(docId)) || undefined;
  } catch {
    return undefined;
  }
}

export function saveReadingPageId(storage, docId, pageId) {
  if (!storage || !docId || !pageId) return;
  try {
    storage.setItem(readingPageStorageKey(docId), pageId);
  } catch {
  }
}

export function clearReadingPageId(storage, docId) {
  if (!storage || !docId) return;
  try {
    storage.removeItem(readingPageStorageKey(docId));
  } catch {
  }
}

export function resolveReadingPageId({ explicitPageId, routePageId, storedPageId, pages } = {}) {
  const validPageId = (candidate) => (candidate && pages?.some((page) => page.id === candidate) ? candidate : undefined);
  return validPageId(explicitPageId) ?? validPageId(routePageId) ?? validPageId(storedPageId) ?? pages?.[0]?.id;
}

export function readingRouteHash(docId, pageId) {
  if (!docId) return '';
  const params = new URLSearchParams({ doc: docId });
  if (pageId) params.set('page', pageId);
  return `#${params}`;
}
