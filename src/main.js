import './style.css';
import { openConfirm, openRename } from './actions/dialogs.js';
import { applyOcrPatch, isEditedOcr, mergePreservedOcr, preservedOcrWithoutLines } from './actions/ocr-state.js';
import { openDiagnostics, recordStorageBlocked, recordStorageListFailure, recordStorageOpenFailure, recordStorageVersionChange, recordStorageWriteFailure, setDiagnosticRevision } from './diagnostics.js';
import { LibraryConflictError, collectOcrPages, isLibraryConflict, LIBRARY_CONFLICT_DELETED_MESSAGE, normalized as normalize, openLibrary, pageIdsAfterMove, resolveAppendedDocument, searchExcerpts, searchIndexFor, searchWithIndex, summaryThumbnail } from './store.js';
import { announce, captureFocusDescriptor, handoffFocusOnDisable, icon, message, requestDialogClose, restoreFocusDescriptor, setFieldError } from './ui.js';
import { openHelpDialog } from './main/help-dialog.js';
import { bulkDeleteResultMessage, orderedSelectedDocuments, pruneSelectedDocuments } from './main/library-selection.js';
import { createDocumentMediaUrls } from './main/media-urls.js';
import { adjacentPageId, pageNavigationOffsetForKeyEvent } from './main/page-navigation.js';
import { batchDeleteResultMessage, batchRotateResultMessage, buildBatchDeletePlan, collectBatchRotatePlan, nextRotatedTurns, pruneSelectedPages, togglePageSelection } from './main/page-selection.js';
import { createPageZoomController } from './main/page-zoom.js';
import { clearReadingPageId, loadReadingPageId, readingRouteHash, resolveReadingPageId, saveReadingPageId } from './main/reading-position.js';
import { createStorageUI } from './main/storage-ui.js';
import { documentPageState, documentView, frame, libraryResults, libraryView, searchHitsKey, searchHitsMarkup, syncPageOcrChip } from './views.js';
import { canvasBlob, decodeImage, fullCorners, thumbnailBlob, thumbnailFromBlob } from './vision/decode.js';

setDiagnosticRevision(document.querySelector('meta[name="skunk-release"]')?.content);

const app = document.querySelector('#app');
app.dataset.booted = '1';
const toastNode = document.querySelector('#toast');
const dateFormat = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'medium', timeStyle: 'short' });
const titles = new Intl.Collator('ko-KR', { numeric: true });
const routeId = () => new URLSearchParams(location.hash.slice(1)).get('doc');
const routePage = () => new URLSearchParams(location.hash.slice(1)).get('page') ?? undefined;

function readingStorage() {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}
const id = () => crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4)), (number) => number.toString(16).padStart(8, '0')).join('');
let library;
let summaries;
let activeDoc = null;
let navigation = 0;
let pageId;
let readingPositionPersistSuppressed = false;
const documentMediaUrls = createDocumentMediaUrls();
const libraryUrls = new Map();
const libraryCards = new Map();
let libraryEmptyKey = '';
let coverBackfillScheduled = false;
let coverBackfillResume = false;
let searchWarmupScheduled = false;
let pageBackfillDoc = null;
let pageBackfillResume = false;
let query = '';
let sort = 'newest';
let selectionMode = false;
const selectedDocIds = new Set();
let visibleDocIds = [];
let pageSelectionMode = false;
const selectedPageIds = new Set();
let pageSelectionAnchorId = null;
let batchWorking = false;
let batchStatusText = '';
const SEARCH_DEBOUNCE_MS = 150;
let searchDebounceTimer = null;
const legacyOcrPages = new Map();
const legacyLoads = new Map();
const expandedSearchDocs = new Set();
let reordering = false;
let libraryClosed = false;
let versionChangeHandled = false;
let versionChangeScreenShown = false;
let syncDeferred = false;
let syncRunning = null;
let pendingEditor;
let pendingWorkflow;
let pendingWorkflowAction;
let pendingWorkflowTrigger;
let historyPop = false;
let explicitClose = false;
let privateLabel = '이 브라우저에 저장';
let toastTimer;
let toastSerial = 0;
const storageUI = createStorageUI({ app, getNavigation: () => navigation });
const pageZoom = createPageZoomController({ app, getCurrentPage: () => current().page });

function toast(text) {
  clearTimeout(toastTimer);
  toastSerial += 1;
  const serial = toastSerial;
  if (toastNode.textContent === text) {
    toastNode.textContent = '';
    setTimeout(() => {
      if (serial === toastSerial) toastNode.textContent = text;
    }, 60);
  } else {
    toastNode.textContent = text;
  }
  toastTimer = setTimeout(() => {
    if (serial === toastSerial) toastNode.textContent = '';
  }, 3700);
}

function libraryImageURL(blob) {
  if (!blob) return '';
  if (!libraryUrls.has(blob)) libraryUrls.set(blob, URL.createObjectURL(blob));
  return libraryUrls.get(blob);
}

function pruneLibraryUrls() {
  const live = new Set();
  for (const summary of summaries?.values() ?? []) {
    const cover = summaryThumbnail(summary);
    if (cover) live.add(cover);
  }
  for (const page of activeDoc?.pages ?? []) {
    if (page?.thumbnail) live.add(page.thumbnail);
  }
  for (const [blob, url] of [...libraryUrls]) {
    if (live.has(blob)) continue;
    URL.revokeObjectURL(url);
    libraryUrls.delete(blob);
  }
}

async function thumbnailOrNull(source) {
  try {
    return await thumbnailBlob(source);
  } catch {
    return null;
  }
}

async function settleAll(promises) {
  const results = await Promise.allSettled(promises);
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
  return results.map((result) => result.value);
}

function scheduleIdle(run, timeout = 2000) {
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(() => run(), { timeout });
  else setTimeout(run, 0);
}

function nextFramePause() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function scheduleSearchWarmup() {
  if (searchWarmupScheduled || !summaries) return;
  searchWarmupScheduled = true;
  scheduleIdle(async () => {
    try {
      for (const doc of [...summaries.values()]) {
        if (summaries.get(doc.id) !== doc) continue;
        searchIndexFor(doc);
        await nextFramePause();
      }
    } catch {
    } finally {
      searchWarmupScheduled = false;
    }
  }, 3000);
}

function libraryCardStaticKey(doc) {
  const cover = summaryThumbnail(doc);
  return JSON.stringify([
    doc.title,
    doc.updatedAt ?? 0,
    doc.pageCount ?? 0,
    (doc.ocrTexts?.length ?? 0) + (doc.ocrPages?.length ?? 0) > 0,
    cover ? libraryImageURL(cover) : '',
    selectionMode ? 'selection' : '',
  ]);
}

function cancelSearchDebounce(clearExpanded = false) {
  if (searchDebounceTimer !== null) {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
    if (clearExpanded) expandedSearchDocs.clear();
  }
}

function libraryCardHitsKey(doc) {
  return searchHitsKey(doc, expandedSearchDocs);
}

function createLibraryCard(doc, needle) {
  const template = document.createElement('template');
  template.innerHTML = libraryResults([doc], needle, libraryImageURL, expandedSearchDocs, { mode: selectionMode, selectedIds: selectedDocIds });
  return template.content.querySelector('.document-card');
}

function updateLibraryCardHits(card, doc) {
  const markup = searchHitsMarkup(doc, expandedSearchDocs);
  const existing = card.querySelector(':scope > .search-hits');
  if (!markup) {
    existing?.remove();
    return;
  }
  const template = document.createElement('template');
  template.innerHTML = markup;
  const next = template.content.firstElementChild;
  if (existing) existing.replaceWith(next);
  else card.append(next);
}

function scheduleCoverThumbnailBackfill() {
  if (!summaries || activeDoc || hasOpenDialog()) return;
  if (coverBackfillScheduled) {
    coverBackfillResume = true;
    return;
  }
  coverBackfillScheduled = true;
  scheduleIdle(async () => {
    try {
      for (const summary of [...summaries.values()]) {
        if (activeDoc || hasOpenDialog()) break;
        if (summaries.get(summary.id) !== summary) continue;
        if (summary.coverThumbnail || !(summary.cover instanceof Blob)) continue;
        try {
          const thumbnail = await thumbnailFromBlob(summary.cover);
          const current = summaries.get(summary.id);
          if (!current || current.coverThumbnail) continue;
          const next = { ...current, coverThumbnail: thumbnail };
          delete next.cover;
          delete next.matches;
          summaries.set(next.id, next);
          const entry = libraryCards.get(next.id);
          if (entry) {
            entry.staticKey = libraryCardStaticKey(next);
            const image = entry.node.querySelector('.card-cover img');
            if (image) image.src = libraryImageURL(thumbnail);
          }
          pruneLibraryUrls();
          try {
            await library.setCoverThumbnail(next.id, next.revision ?? 0, thumbnail);
          } catch {
          }
        } catch {
        }
        await nextFramePause();
      }
    } finally {
      coverBackfillScheduled = false;
      if (coverBackfillResume) {
        coverBackfillResume = false;
        scheduleCoverThumbnailBackfill();
      }
    }
  });
}

function schedulePageThumbnailBackfill(doc) {
  if (!doc || activeDoc !== doc || hasOpenDialog()) return;
  if (pageBackfillDoc === doc) {
    pageBackfillResume = true;
    return;
  }
  if (!doc.pages?.some((page) => !page.thumbnail && page.image instanceof Blob)) return;
  pageBackfillDoc = doc;
  pageBackfillResume = false;
  const revision = doc.revision ?? 0;
  scheduleIdle(async () => {
    const generated = new Map();
    try {
      for (const page of doc.pages) {
        if (activeDoc !== doc || hasOpenDialog()) break;
        if (page.thumbnail || !(page.image instanceof Blob)) continue;
        try {
          const thumbnail = await thumbnailFromBlob(page.image);
          page.thumbnail = thumbnail;
          generated.set(page.id, thumbnail);
          if (activeDoc !== doc) break;
          const url = libraryImageURL(thumbnail);
          const image = app.querySelector(`.page-row[data-id="${CSS.escape(page.id)}"] img`);
          if (image) image.src = url;
        } catch {
        }
        await nextFramePause();
      }
      if (generated.size > 0 && (doc.revision ?? 0) === revision) {
        try {
          await library.setPageThumbnails(doc.id, revision, generated);
        } catch {
        }
      }
    } finally {
      if (pageBackfillDoc === doc) {
        pageBackfillDoc = null;
        if (pageBackfillResume) {
          pageBackfillResume = false;
          schedulePageThumbnailBackfill(doc);
        }
      }
    }
  }, 1500);
}

function dropLegacyOcrPages(docId) {
  const prefix = `${docId}:`;
  for (const key of legacyOcrPages.keys()) if (key.startsWith(prefix)) legacyOcrPages.delete(key);
}

function scheduleLegacyExcerpts(doc) {
  const key = `${doc.id}:${doc.revision ?? 0}`;
  if (legacyOcrPages.has(key) || legacyLoads.has(key)) return;
  const revision = doc.revision ?? 0;
  const pending = library.get(doc.id).then((live) => {
    const current = summaries.get(doc.id);
    if (!live || !current || (current.revision ?? 0) !== revision || (live.revision ?? 0) !== revision) return;
    dropLegacyOcrPages(doc.id);
    legacyOcrPages.set(key, collectOcrPages(live.pages).ocrPages);
    if (!activeDoc && query.trim()) refreshResults();
  }).catch(() => undefined).finally(() => {
    if (legacyLoads.get(key) === pending) legacyLoads.delete(key);
  });
  legacyLoads.set(key, pending);
}

function pruneSelection() {
  if (!summaries) return;
  pruneSelectedDocuments(selectedDocIds, summaries.keys());
  if (!summaries.size) {
    selectionMode = false;
    selectedDocIds.clear();
  }
}

function syncSelectionUI() {
  const toggle = app.querySelector('[data-action="toggle-selection"]');
  if (toggle) {
    toggle.setAttribute('aria-pressed', selectionMode ? 'true' : 'false');
    toggle.disabled = !summaries?.size;
  }
  const backupLibraryButton = app.querySelector('[data-action="backup-library"]');
  if (backupLibraryButton) backupLibraryButton.disabled = !summaries?.size;
  const bar = app.querySelector('[data-selection-bar]');
  if (!bar) return;
  bar.hidden = !selectionMode;
  const countNode = bar.querySelector('[data-selection-count]');
  if (countNode) countNode.textContent = `${selectedDocIds.size}개 선택됨`;
  const selectAllButton = bar.querySelector('[data-action="select-all-visible"]');
  if (selectAllButton) {
    selectAllButton.disabled = !selectionMode || !visibleDocIds.length
      || visibleDocIds.every((docId) => selectedDocIds.has(docId));
  }
  for (const action of ['clear-selection', 'backup-selected', 'delete-selected']) {
    const button = bar.querySelector(`[data-action="${action}"]`);
    if (button) button.disabled = !selectionMode || !selectedDocIds.size;
  }
  for (const input of app.querySelectorAll('[data-select-doc]')) {
    const isSelected = selectedDocIds.has(input.dataset.selectDoc);
    input.checked = isSelected;
    input.closest('.document-card')?.classList.toggle('selected', isSelected);
  }
}

function refreshResults() {
  cancelSearchDebounce(true);
  const needle = normalize(query.trim());
  const visible = [];
  for (const doc of summaries.values()) {
    if (!needle) {
      delete doc.matches;
      visible.push(doc);
      continue;
    }
    const result = searchWithIndex(searchIndexFor(doc), query);
    if (result.hasPages) {
      doc.matches = result.excerpts;
      if (result.titleMatches || result.ocrMatches) visible.push(doc);
      continue;
    }
    if (result.titleMatches || result.ocrMatches) visible.push(doc);
    if (Array.isArray(doc.ocrPages)) {
      doc.matches = [];
      continue;
    }
    if (!result.ocrMatches) {
      doc.matches = [];
      continue;
    }
    const key = `${doc.id}:${doc.revision ?? 0}`;
    const pages = legacyOcrPages.get(key);
    if (pages) doc.matches = searchExcerpts({ ocrPages: pages }, query);
    else {
      doc.matches = [];
      scheduleLegacyExcerpts(doc);
    }
  }
  visible.sort(sort === 'title' ? (a, b) => titles.compare(a.title, b.title) || b.updatedAt - a.updatedAt :
    sort === 'oldest' ? (a, b) => a.updatedAt - b.updatedAt : (a, b) => b.updatedAt - a.updatedAt);
  const countNode = app.querySelector('#doc-count');
  if (countNode) {
    const countText = `${visible.length}개`;
    if (countNode.textContent !== countText) countNode.textContent = countText;
  }
  visibleDocIds = visible.map((doc) => doc.id);
  pruneSelection();
  const container = app.querySelector('#library-results');
  if (!container || activeDoc) {
    syncSelectionUI();
    return;
  }
  if (!visible.length) {
    const emptyKey = needle ? 'search' : 'empty';
    if (libraryEmptyKey !== emptyKey || container.querySelector('.document-grid') || !container.querySelector('.empty-state')) {
      container.innerHTML = libraryResults([], needle, libraryImageURL, expandedSearchDocs);
      libraryEmptyKey = emptyKey;
    }
    syncSelectionUI();
    return;
  }
  libraryEmptyKey = '';
  let grid = container.querySelector('.document-grid');
  if (!grid) {
    container.innerHTML = '';
    grid = document.createElement('div');
    grid.className = 'document-grid';
    container.append(grid);
  }
  const entries = [];
  const visibleNodes = new Set();
  for (const doc of visible) {
    const staticKey = libraryCardStaticKey(doc);
    let entry = libraryCards.get(doc.id);
    if (!entry || entry.staticKey !== staticKey) {
      const replaced = entry?.node;
      entry = {
        node: createLibraryCard(doc, needle),
        staticKey,
        hitsKey: libraryCardHitsKey(doc),
      };
      libraryCards.set(doc.id, entry);
      replaced?.remove();
    } else {
      const hitsKey = libraryCardHitsKey(doc);
      if (entry.hitsKey !== hitsKey) {
        updateLibraryCardHits(entry.node, doc);
        entry.hitsKey = hitsKey;
      }
    }
    entries.push(entry);
    visibleNodes.add(entry.node);
  }
  for (const child of [...grid.children]) {
    if (!visibleNodes.has(child)) child.remove();
  }
  for (let index = 0; index < entries.length; index += 1) {
    const node = entries[index].node;
    const currentNode = grid.children[index];
    if (currentNode === node) continue;
    if (currentNode) grid.insertBefore(node, currentNode);
    else grid.appendChild(node);
  }
  syncSelectionUI();
}

function selectedPage(doc) {
  return doc?.pages.find((item) => item.id === pageId) ?? doc?.pages[0];
}

function current() {
  const doc = activeDoc;
  return { doc, page: selectedPage(doc) };
}

function showLocal() {
  for (const node of app.querySelectorAll('[data-local]')) node.textContent = privateLabel;
}

function applyFocusTarget(target) {
  const element = typeof target === 'function' ? target() : app.querySelector(target);
  if (element === true) return true;
  if (!element?.focus || element.disabled) return false;
  element.focus({ preventScroll: true });
  return document.activeElement === element;
}

function ensurePageRowVisible(row) {
  const list = row?.closest('.page-list');
  if (!list) return;
  const listRect = list.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  const style = getComputedStyle(list);
  const padLeft = parseFloat(style.scrollPaddingLeft) || parseFloat(style.paddingLeft) || 0;
  const padRight = parseFloat(style.scrollPaddingRight) || parseFloat(style.paddingRight) || 0;
  const padTop = parseFloat(style.scrollPaddingTop) || parseFloat(style.paddingTop) || 0;
  const padBottom = parseFloat(style.scrollPaddingBottom) || parseFloat(style.paddingBottom) || 0;
  const innerLeft = listRect.left + list.clientLeft + padLeft;
  const innerRight = listRect.left + list.clientLeft + list.clientWidth - padRight;
  const innerTop = listRect.top + list.clientTop + padTop;
  const innerBottom = listRect.top + list.clientTop + list.clientHeight - padBottom;
  if (rowRect.right > innerRight) list.scrollLeft += rowRect.right - innerRight;
  else if (rowRect.left < innerLeft) list.scrollLeft -= innerLeft - rowRect.left;
  if (rowRect.bottom > innerBottom) list.scrollTop += rowRect.bottom - innerBottom;
  else if (rowRect.top < innerTop) list.scrollTop -= innerTop - rowRect.top;
}

function focusPageRow() {
  const row = app.querySelector('[data-action="page"][aria-current="true"]');
  if (!row) return applyFocusTarget('[data-document-title]');
  row.focus({ preventScroll: true });
  ensurePageRowVisible(row);
  return document.activeElement === row;
}

function updateActivePageInPlace(doc, page, clickedRow, navigationAction) {
  if (!doc || !page) return false;
  const viewport = app.querySelector('[data-page-viewport]');
  const image = viewport?.querySelector('img');
  const counter = viewport?.querySelector('.page-counter');
  const toolbar = app.querySelector('.page-toolbar');
  const isPageRowClick = clickedRow?.matches?.('.page-row[data-action="page"]') && clickedRow.dataset.id === page.id;
  const targetRow = isPageRowClick
    ? clickedRow
    : app.querySelector(`.page-row[data-action="page"][data-id="${CSS.escape(page.id)}"]`);
  if (!viewport || !image || !counter || !toolbar || !targetRow) return false;
  const index = doc.pages.indexOf(page);
  if (index < 0) return false;
  const count = doc.pages.length;
  const pageState = documentPageState(index, count, page);
  const activeElement = document.activeElement;
  const activeAction = activeElement?.dataset?.action;
  const focusAction = navigationAction ?? (activeAction === 'prev-page' || activeAction === 'next-page' || activeAction === 'page' ? activeAction : undefined);

  readingPositionPersistSuppressed = false;
  pageId = page.id;
  saveReadingPageId(readingStorage(), doc.id, page.id);
  setRoute(doc.id, true, page.id);

  image.src = documentMediaUrls.setPreview(page.image);
  image.setAttribute('width', String(page.width));
  image.setAttribute('height', String(page.height));
  image.alt = pageState.previewAlt;
  counter.textContent = pageState.counterText;

  const prevPageButton = viewport.querySelector('[data-action="prev-page"]');
  const nextPageButton = viewport.querySelector('[data-action="next-page"]');
  for (const [button, disabled] of [[prevPageButton, pageState.prevPageDisabled], [nextPageButton, pageState.nextPageDisabled]]) {
    if (button && !disabled) button.disabled = false;
  }
  for (const [button, disabled, fallback] of [[prevPageButton, pageState.prevPageDisabled, nextPageButton], [nextPageButton, pageState.nextPageDisabled, prevPageButton]]) {
    if (!button || !disabled) continue;
    handoffFocusOnDisable(button, () => (fallback && !fallback.disabled ? fallback : viewport));
    button.disabled = true;
  }

  syncPageOcrChip(toolbar.querySelector('[data-action="ocr"]')?.parentElement, pageState);

  const moveBefore = toolbar.querySelector('[data-action="move-before"]');
  if (moveBefore) moveBefore.disabled = pageState.moveBeforeDisabled;
  const moveAfter = toolbar.querySelector('[data-action="move-after"]');
  if (moveAfter) moveAfter.disabled = pageState.moveAfterDisabled;

  const moveForm = app.querySelector('[data-page-move]');
  if (moveForm) {
    const positionInput = moveForm.querySelector('input[name="position"]');
    if (positionInput) {
      positionInput.value = '';
      setFieldError(positionInput, moveForm.querySelector('[data-page-move-error]'), '');
    }
    const moveHint = moveForm.querySelector('#page-move-hint');
    if (moveHint) moveHint.textContent = pageState.moveHintText;
  }

  pageZoom.resetPinch();
  pageZoom.applyPageZoom();

  for (const activeRow of app.querySelectorAll('[data-action="page"][aria-current="true"]')) {
    if (activeRow !== targetRow) activeRow.removeAttribute('aria-current');
  }
  targetRow.setAttribute('aria-current', 'true');
  if (isPageRowClick || focusAction === 'page') {
    targetRow.focus({ preventScroll: true });
  } else if (focusAction === 'prev-page' || focusAction === 'next-page') {
    const preferred = focusAction === 'prev-page' ? prevPageButton : nextPageButton;
    const other = focusAction === 'prev-page' ? nextPageButton : prevPageButton;
    const target = preferred && !preferred.disabled ? preferred : other && !other.disabled ? other : viewport;
    target?.focus?.({ preventScroll: true });
  } else if (!activeElement || activeElement === document.body) {
    viewport.focus({ preventScroll: true });
  }
  if (document.activeElement === viewport) announce(pageState.counterText);
  ensurePageRowVisible(targetRow);
  return true;
}

function showPage(nextPageId, navigationAction) {
  const { doc } = current();
  const nextPage = doc?.pages.find((item) => item.id === nextPageId);
  if (doc && nextPage && updateActivePageInPlace(doc, nextPage, null, navigationAction)) return;
  const activeElement = document.activeElement;
  const activeAction = navigationAction ?? activeElement?.dataset?.action;
  const shouldFocusViewport = !activeElement || activeElement === document.body;
  readingPositionPersistSuppressed = false;
  pageId = nextPageId;
  const oldList = app.querySelector('.page-list');
  const oldTop = oldList?.scrollTop ?? 0;
  const oldLeft = oldList?.scrollLeft ?? 0;
  render();
  const nextList = app.querySelector('.page-list');
  if (nextList) {
    nextList.scrollTop = oldTop;
    nextList.scrollLeft = oldLeft;
  }
  if (activeAction === 'page') {
    focusPageRow();
    return;
  }
  ensurePageRowVisible(app.querySelector('[data-action="page"][aria-current="true"]'));
  const viewport = app.querySelector('[data-page-viewport]');
  if (activeAction === 'prev-page' || activeAction === 'next-page') {
    const otherAction = activeAction === 'prev-page' ? 'next-page' : 'prev-page';
    const preferred = app.querySelector(`[data-action="${activeAction}"]`);
    const other = app.querySelector(`[data-action="${otherAction}"]`);
    const target = preferred && !preferred.disabled ? preferred : other && !other.disabled ? other : viewport;
    target?.focus?.({ preventScroll: true });
    if (viewport && document.activeElement === viewport && doc && nextPage) {
      announce(documentPageState(doc.pages.indexOf(nextPage), doc.pages.length, nextPage).counterText);
    }
    return;
  }
  if (shouldFocusViewport) viewport?.focus?.({ preventScroll: true });
  if (viewport && document.activeElement === viewport && doc && nextPage) {
    announce(documentPageState(doc.pages.indexOf(nextPage), doc.pages.length, nextPage).counterText);
  }
}

function showAdjacentPage(offset, navigationAction) {
  const { doc, page } = current();
  const targetId = adjacentPageId(doc?.pages ?? [], page?.id, offset);
  if (!targetId) return false;
  showPage(targetId, navigationAction);
  return true;
}

function resetPageSelection() {
  pageSelectionMode = false;
  selectedPageIds.clear();
  pageSelectionAnchorId = null;
  batchStatusText = '';
}

function prunePageSelection(doc) {
  if (!doc?.pages?.length) {
    resetPageSelection();
    return;
  }
  pruneSelectedPages(selectedPageIds, doc.pages);
  if (pageSelectionAnchorId && !doc.pages.some((item) => item.id === pageSelectionAnchorId)) {
    pageSelectionAnchorId = null;
  }
}

function syncPageSelectionUI() {
  const { doc } = current();
  if (!doc || !pageSelectionMode) return;
  const count = doc.pages.length;
  const selectedCount = doc.pages.filter((item) => selectedPageIds.has(item.id)).length;
  const allSelected = count > 0 && selectedCount === count;
  const batchDisabled = batchWorking || selectedCount === 0;
  const toggleButton = app.querySelector('[data-action="toggle-page-selection"]');
  if (toggleButton) toggleButton.disabled = batchWorking;
  const countNode = app.querySelector('[data-page-selection-count]');
  if (countNode) countNode.textContent = `${selectedCount}장 선택됨`;
  const selectAllButton = app.querySelector('[data-action="select-all-pages"]');
  const clearButton = app.querySelector('[data-action="clear-page-selection"]');
  if (selectAllButton) {
    const nextDisabled = batchWorking || allSelected;
    if (nextDisabled) handoffFocusOnDisable(selectAllButton, () => (clearButton && !batchDisabled ? clearButton : toggleButton));
    selectAllButton.disabled = nextDisabled;
  }
  if (clearButton) {
    if (batchDisabled) handoffFocusOnDisable(clearButton, () => (selectAllButton && !selectAllButton.disabled ? selectAllButton : toggleButton));
    clearButton.disabled = batchDisabled;
  }
  for (const row of app.querySelectorAll('.page-stack.selecting .page-row[data-action="page"]')) {
    const isChecked = selectedPageIds.has(row.dataset.id);
    row.classList.toggle('selected', isChecked);
    row.setAttribute('aria-checked', isChecked ? 'true' : 'false');
    row.disabled = batchWorking;
    const checkBox = row.querySelector('.page-check');
    if (checkBox) checkBox.innerHTML = isChecked ? icon('check') : '';
  }
  for (const action of ['batch-rotate-left', 'batch-rotate-right', 'batch-delete-pages']) {
    const button = app.querySelector(`[data-action="${action}"]`);
    if (!button) continue;
    if (batchDisabled) handoffFocusOnDisable(button, () => toggleButton);
    button.disabled = batchDisabled;
  }
  const deleteLabel = app.querySelector('[data-action="batch-delete-pages"] span');
  if (deleteLabel) deleteLabel.textContent = selectedCount > 0 ? `선택 삭제 (${selectedCount})` : '선택 삭제';
  const statusNode = app.querySelector('[data-batch-status]');
  if (statusNode) statusNode.textContent = batchStatusText;
}

function render(focusTarget) {
  pageZoom.resetPinch();
  const active = document.activeElement;
  const captured = active && app.contains(active) ? captureFocusDescriptor(active) : null;
  const { doc, page } = current();
  if (doc) {
    prunePageSelection(doc);
    pageId = page?.id;
    if (!readingPositionPersistSuppressed) {
      if (page) {
        saveReadingPageId(readingStorage(), doc.id, page.id);
        setRoute(doc.id, true, page.id);
      } else {
        clearReadingPageId(readingStorage(), doc.id);
        setRoute(doc.id, true);
      }
    }
  }
  document.title = doc ? `${doc.title} — 스컹크 스캔` : '스컹크 스캔 — 내 보관함';
  if (doc) {
    documentMediaUrls.reconcile(doc, page, (imageURL) => {
      app.innerHTML = frame(documentView(doc, page, imageURL, {
        mode: pageSelectionMode,
        selectedIds: selectedPageIds,
        working: batchWorking,
        statusText: batchStatusText,
      }), false);
    });
    pageZoom.applyPageZoom();
    schedulePageThumbnailBackfill(doc);
  } else {
    documentMediaUrls.release();
    pruneLibraryUrls();
    app.innerHTML = frame(libraryView(query, sort, storageUI.getStatus(), storageUI.getMessage(), summaries.size > 0, { mode: selectionMode, selectedCount: selectedDocIds.size }), true);
    app.querySelector('.footer-links').insertAdjacentHTML('beforeend', '<button type="button" class="text-button" data-action="diagnostics">로컬 진단 정보</button>');
    refreshResults();
    scheduleCoverThumbnailBackfill();
  }
  showLocal();
  if (focusTarget === undefined || !applyFocusTarget(focusTarget)) {
    // A same-tab reload can replace the page list after keyboard focus landed.
    // If that target is gone, keep the selected page row focused.
    if (!restoreFocusDescriptor(captured) && doc && !hasOpenDialog()) focusPageRow();
  }
}

function setRoute(next, replace = false, selectedPageId) {
  const pageForRoute = next && selectedPageId !== null && !readingPositionPersistSuppressed
    ? (next === activeDoc?.id
      ? resolveReadingPageId({ explicitPageId: selectedPageId, routePageId: pageId, pages: activeDoc.pages })
      : selectedPageId)
    : undefined;
  const hash = readingRouteHash(next, pageForRoute);
  if (hash !== location.hash) history[replace ? 'replaceState' : 'pushState'](null, '', hash || `${location.pathname}${location.search}`);
}

function go(doc, selected, replace = false, focusTarget, persistReadingPosition = true) {
  cancelSearchDebounce(true);
  ++navigation;
  readingPositionPersistSuppressed = !persistReadingPosition;
  const previousDocId = activeDoc?.id;
  const moved = previousDocId !== doc?.id;
  const active = document.activeElement;
  const userInitiated = Boolean(active && app.contains(active));
  activeDoc = doc;
  pageId = doc
    ? resolveReadingPageId({ explicitPageId: selected, storedPageId: loadReadingPageId(readingStorage(), doc.id), pages: doc.pages })
    : undefined;
  if (moved) {
    resetPageSelection();
    storageUI.clearMessage();
  }
  setRoute(doc?.id, replace, persistReadingPosition ? pageId : null);
  if (focusTarget !== undefined) render(focusTarget);
  else if (moved && userInitiated) {
    render(doc
      ? '[data-document-title]'
      : () => (previousDocId
        ? app.querySelector(`.document-card-open[data-id="${CSS.escape(previousDocId)}"]`)
        : null) ?? app.querySelector('[data-library-title]'));
  } else render();
  if (moved) window.scrollTo(0, 0);
}

async function openDocument(docId, replace = false, page) {
  cancelSearchDebounce(true);
  const request = ++navigation;
  const doc = !summaries.has(docId) ? null : activeDoc?.id === docId ? activeDoc : await library.get(docId);
  const selected = doc
    ? resolveReadingPageId({
      explicitPageId: page,
      routePageId: routeId() === docId ? routePage() : undefined,
      storedPageId: loadReadingPageId(readingStorage(), doc.id),
      pages: doc.pages,
    })
    : undefined;
  if (request === navigation) {
    if (docId && !doc) clearReadingPageId(readingStorage(), docId);
    go(doc ?? null, selected, replace);
    if (docId !== null && !doc) toast('요청한 문서를 찾을 수 없어요. 이 브라우저의 이 사이트에 저장된 문서만 링크로 열 수 있어요.');
  }
}

async function saveDoc(doc, options, rebase) {
  try {
    const { doc: next, summary } = await library.save({ ...doc, updatedAt: Date.now() }, options);
    summaries.set(next.id, summary);
    dropLegacyOcrPages(next.id);
    if (activeDoc?.id === next.id) activeDoc = next;
    pruneLibraryUrls();
    return next;
  } catch (error) {
    recordStorageWriteFailure('save', error);
    if (!rebase || !isLibraryConflict(error) || error.code !== 'changed') throw error;
    const latest = await library.get(doc.id);
    if (!latest) throw new LibraryConflictError(LIBRARY_CONFLICT_DELETED_MESSAGE, { docId: doc.id, code: 'deleted' });
    const rebased = await rebase(latest, doc);
    if (!rebased) throw error;
    return saveDoc(rebased, options);
  }
}

async function appendDoc(doc, pages, options) {
  let appendResult;
  try {
    appendResult = await library.appendPages({ ...doc, updatedAt: Date.now() }, pages, options);
  } catch (error) {
    recordStorageWriteFailure('append', error);
    throw error;
  }
  const { doc: appended, summary } = appendResult;
  summaries.set(appended.id, summary);
  dropLegacyOcrPages(appended.id);
  const next = await resolveAppendedDocument(appended, pages, summary, (id) => library.get(id));
  if (activeDoc?.id === next.id) activeDoc = next;
  pruneLibraryUrls();
  return next;
}

async function renameDoc(doc, title) {
  let renameResult;
  try {
    renameResult = await library.renameDocument(doc, title, Date.now());
  } catch (error) {
    recordStorageWriteFailure('rename', error);
    throw error;
  }
  const { doc: next, summary } = renameResult;
  summaries.set(next.id, summary);
  dropLegacyOcrPages(next.id);
  if (activeDoc?.id === next.id) activeDoc = next;
  pruneLibraryUrls();
  return next;
}

async function savePageTexts(doc, pages) {
  if (!pages.length) return doc;
  let updateResult;
  try {
    updateResult = await library.updatePageTexts(doc, pages, Date.now());
  } catch (error) {
    recordStorageWriteFailure('update-texts', error);
    throw error;
  }
  const { doc: next, summary } = updateResult;
  summaries.set(next.id, summary);
  dropLegacyOcrPages(next.id);
  if (activeDoc?.id === next.id) activeDoc = next;
  pruneLibraryUrls();
  return next;
}

async function reorderDoc(doc, pageIds) {
  let reorderResult;
  try {
    reorderResult = await library.reorderPages(doc, pageIds);
  } catch (error) {
    recordStorageWriteFailure('reorder', error);
    throw error;
  }
  const { doc: next, summary } = reorderResult;
  summaries.set(next.id, summary);
  dropLegacyOcrPages(next.id);
  if (activeDoc?.id === next.id) activeDoc = next;
  pruneLibraryUrls();
  return next;
}

async function refreshSummaries() {
  try {
    summaries = new Map((await library.list()).map((doc) => [doc.id, doc]));
    pruneSelection();
  } catch (error) {
    recordStorageListFailure(error);
    throw error;
  }
  return summaries;
}

async function saveAsNewDocument(doc, options = {}) {
  const provided = [options.source, ...(options.sources ?? [])].filter(Boolean);
  const providedIds = new Set(provided.map((item) => item.id));
  const copiedSources = [];
  const remappedSources = new Map();
  const pageSources = new Map();
  const unprovidedSourceIds = [];
  const requestedSourceIds = new Set();
  for (const page of doc.pages) {
    const sourceId = page.sourceId;
    if (!sourceId || providedIds.has(sourceId) || requestedSourceIds.has(sourceId)) continue;
    requestedSourceIds.add(sourceId);
    unprovidedSourceIds.push(sourceId);
  }
  const originals = unprovidedSourceIds.length ? await library.sources(unprovidedSourceIds) : new Map();
  const checkedSources = new Set();
  for (const page of doc.pages) {
    const sourceId = page.sourceId;
    if (!sourceId || providedIds.has(sourceId) || remappedSources.has(sourceId) || pageSources.has(page.id)) continue;
    if (!checkedSources.has(sourceId)) {
      checkedSources.add(sourceId);
      const original = originals.get(sourceId);
      if (original) {
        const copyId = id();
        remappedSources.set(sourceId, copyId);
        copiedSources.push({ ...original, id: copyId });
      }
    }
    if (!remappedSources.has(sourceId) && page.image) {
      const copyId = id();
      pageSources.set(page.id, copyId);
      copiedSources.push({
        id: copyId,
        blob: page.image,
        settings: { mode: 'document', corners: fullCorners(), split: null, straighten: true, filter: 'color', turns: 0, erasures: [] },
      });
    }
  }
  const pages = doc.pages.map((page) => {
    const nextSourceId = pageSources.get(page.id) ?? remappedSources.get(page.sourceId);
    return nextSourceId ? { ...page, sourceId: nextSourceId } : page;
  });
  const preserved = { ...doc, pages, id: id(), revision: undefined, createdAt: doc.createdAt ?? Date.now(), updatedAt: Date.now() };
  let saved;
  try {
    saved = await library.save(preserved, { ...options, sources: [...(options.sources ?? []), ...copiedSources] });
  } catch (error) {
    recordStorageWriteFailure('save', error);
    throw error;
  }
  const { doc: next, summary } = saved;
  summaries.set(next.id, summary);
  dropLegacyOcrPages(next.id);
  pruneLibraryUrls();
  return next;
}

async function reloadDocument(docId) {
  const latest = await library.get(docId);
  if (!latest) throw new LibraryConflictError(LIBRARY_CONFLICT_DELETED_MESSAGE, { docId, code: 'deleted' });
  dropLegacyOcrPages(latest.id);
  await refreshSummaries();
  return latest;
}

function hasOpenDialog() {
  return Boolean(document.querySelector('dialog[open]'));
}

async function syncLibrary(change) {
  if (!library || !summaries) return;
  if (hasOpenDialog() || batchWorking) {
    syncDeferred = true;
    if (change?.docId && change.docId === activeDoc?.id) toast('다른 탭에서 문서가 변경됐어요. 편집이 끝나면 최신 내용을 불러옵니다.');
    return;
  }
  if (syncRunning) return syncRunning;
  syncRunning = (async () => {
    try {
      syncDeferred = false;
      const nav = navigation;
      const previous = new Map(summaries);
      await refreshSummaries();
      if (nav !== navigation) return;
      if (activeDoc) {
        const summary = summaries.get(activeDoc.id);
        if (!summary) {
          dropLegacyOcrPages(activeDoc.id);
          clearReadingPageId(readingStorage(), activeDoc.id);
          go(null, undefined, true);
          toast('다른 탭에서 이 문서를 삭제했어요.');
          return;
        }
        if ((summary.revision ?? 0) === (activeDoc.revision ?? 0)) return;
        const latest = await library.get(activeDoc.id);
        if (nav !== navigation) return;
        if (!latest) {
          dropLegacyOcrPages(activeDoc.id);
          clearReadingPageId(readingStorage(), activeDoc.id);
          go(null, undefined, true);
          toast('다른 탭에서 이 문서를 삭제했어요.');
          return;
        }
        dropLegacyOcrPages(latest.id);
        const oldList = app.querySelector('.page-list');
        const oldTop = oldList?.scrollTop ?? 0;
        const oldLeft = oldList?.scrollLeft ?? 0;
        activeDoc = latest;
        render();
        const nextList = app.querySelector('.page-list');
        if (nextList) {
          nextList.scrollTop = oldTop;
          nextList.scrollLeft = oldLeft;
        }
        toast('다른 탭에서 문서가 변경되어 최신 내용을 불러왔어요.');
        return;
      }
      const changedList = previous.size !== summaries.size
        || [...summaries].some(([docId, summary]) => {
          const before = previous.get(docId);
          return !before || before.revision !== summary.revision || before.title !== summary.title || before.updatedAt !== summary.updatedAt || before.pageCount !== summary.pageCount;
        });
      if (!changedList) return;
      const search = app.querySelector('#document-search');
      const focused = document.activeElement === search;
      const start = search?.selectionStart;
      const end = search?.selectionEnd;
      render();
      if (focused) {
        const next = app.querySelector('#document-search');
        next?.focus({ preventScroll: true });
        try {
          next.setSelectionRange(start, end);
        } catch {
        }
      }
    } catch {
    } finally {
      syncRunning = null;
      if (syncDeferred && !hasOpenDialog()) void syncLibrary();
    }
  })();
  return syncRunning;
}

function newTitle(blob) {
  const filename = blob.name?.replace(/\.[^.]+$/, '').trim().slice(0, 120).replace(/[\uD800-\uDBFF]$/u, '');
  return filename || `스캔 ${dateFormat.format(Date.now())}`;
}

function throwIfBackupAborted(signal) {
  if (signal.aborted) throw new DOMException('백업 파일 만들기를 중단했어요.', 'AbortError');
}

async function loadBackupEntry(docId, signal, fallbackTitle = '') {
  throwIfBackupAborted(signal);
  const doc = await library.get(docId);
  throwIfBackupAborted(signal);
  if (!doc) {
    throw new Error(fallbackTitle
      ? `‘${fallbackTitle}’ 문서를 찾지 못해 백업을 만들 수 없어요. 목록을 새로 확인해 주세요.`
      : '백업할 문서를 찾지 못했어요. 기존 문서는 그대로 있어요.');
  }
  const sourceIds = [...new Set(doc.pages.map((page) => page.sourceId))];
  const loadedSources = await library.sources(sourceIds);
  throwIfBackupAborted(signal);
  const sources = [];
  for (const sourceId of sourceIds) {
    const source = loadedSources.get(sourceId);
    if (!source) throw new Error(`‘${doc.title}’의 원본 사진을 찾지 못해 백업을 만들 수 없어요. 기존 문서는 그대로 있어요.`);
    sources.push(source);
  }
  return { doc, sources };
}

const VIEWPORT_ACTIONS = new Set(['zoom-in', 'zoom-out', 'zoom-fit', 'pan-up', 'pan-down', 'pan-left', 'pan-right']);

function clearPendingWorkflow() {
  pendingWorkflowTrigger?.removeAttribute('aria-busy');
  pendingWorkflow = undefined;
  pendingWorkflowAction = undefined;
  pendingWorkflowTrigger = undefined;
}

async function runLazyWorkflow(actionName, checkCurrent, loadAndOpen, trigger) {
  if (pendingWorkflow?.() || hasOpenDialog()) return;
  const generation = navigation;
  const isCurrent = () => pendingWorkflow === isCurrent && generation === navigation && !hasOpenDialog() && checkCurrent();
  pendingWorkflow = isCurrent;
  pendingWorkflowAction = actionName;
  pendingWorkflowTrigger = trigger;
  trigger?.setAttribute('aria-busy', 'true');
  try {
    let open;
    try {
      open = await loadAndOpen(isCurrent);
    } catch (error) {
      if (isCurrent()) throw error;
      return;
    }
    if (!isCurrent()) return;
    if (typeof open === 'function') open();
  } finally {
    if (pendingWorkflow === isCurrent) {
      clearPendingWorkflow();
    } else {
      trigger?.removeAttribute('aria-busy');
    }
  }
}

async function openDocumentBackup(doc, trigger) {
  await runLazyWorkflow('backup-doc', () => activeDoc?.id === doc.id, async () => {
    const [{ openBackupDialog }, { createBackupBlob }] = await Promise.all([
      import('./actions/backup.js'),
      import('./backup.js'),
    ]);
    return () => {
      const currentDoc = activeDoc;
      openBackupDialog({
        heading: '문서 백업',
        description: `‘${currentDoc.title}’의 편집 전 원본 사진, 보정 설정, 문자 인식 텍스트와 페이지 순서를 모두 담은 백업 파일을 만들어요. PDF·JPG 내보내기와 달리 이 파일로 문서를 다시 편집할 수 있어요.`,
        async createBackup(onProgress, { signal }) {
          return createBackupBlob([await loadBackupEntry(currentDoc.id, signal)], { onProgress, signal });
        },
      });
    };
  }, trigger);
}

async function openLibraryBackup(trigger) {
  await runLazyWorkflow('backup-library', () => activeDoc === null, async () => {
    const [{ openBackupDialog }, { createBackupBlob }] = await Promise.all([
      import('./actions/backup.js'),
      import('./backup.js'),
    ]);
    return () => openBackupDialog({
      heading: '전체 백업',
      description: `보관함의 문서 ${summaries.size}개를 편집 전 원본 사진, 보정 설정, 문자 인식 텍스트와 페이지 순서까지 모두 담은 하나의 백업 파일로 만들어요. 새 브라우저에서는 백업 복원하기로 문서를 다시 편집할 수 있어요.`,
      async createBackup(onProgress, { signal }) {
        const docIds = [...summaries.keys()];
        async function* streamEntries() {
          for (const docId of docIds) {
            yield await loadBackupEntry(docId, signal);
          }
        }
        return createBackupBlob(streamEntries(), {
          filename: '스컹크 스캔 전체 백업.zip',
          totalDocuments: docIds.length,
          onProgress,
          signal,
        });
      },
    });
  }, trigger);
}

async function openSelectedBackup(trigger) {
  if (!selectionMode || !selectedDocIds.size) return;
  await runLazyWorkflow('backup-selected', () => activeDoc === null, async () => {
    const [{ openBackupDialog }, { createBackupBlob }] = await Promise.all([
      import('./actions/backup.js'),
      import('./backup.js'),
    ]);
    return () => {
      const docIds = selectionMode ? orderedSelectedDocuments(selectedDocIds, summaries.keys()) : [];
      if (!docIds.length) {
        if (selectionMode) toast('선택한 문서가 없어요.');
        return;
      }
      const titles = new Map(docIds.map((docId) => [docId, summaries.get(docId)?.title ?? '']));
      openBackupDialog({
        heading: '선택 백업',
        description: `선택한 문서 ${docIds.length}개를 편집 전 원본 사진, 보정 설정, 문자 인식 텍스트와 페이지 순서까지 모두 담은 하나의 백업 파일로 만들어요. 새 브라우저에서는 백업 복원하기로 문서를 다시 편집할 수 있어요.`,
        async createBackup(onProgress, { signal }) {
          async function* streamEntries() {
            for (const docId of docIds) {
              yield await loadBackupEntry(docId, signal, titles.get(docId));
            }
          }
          return createBackupBlob(streamEntries(), {
            filename: '스컹크 스캔 선택 백업.zip',
            totalDocuments: docIds.length,
            onProgress,
            signal,
          });
        },
      });
    };
  }, trigger);
}

function applyLibraryAfterBulkDelete() {
  if (!summaries.size) render();
  else refreshResults();
}

function clearDeletedDocumentState(docId) {
  summaries.delete(docId);
  selectedDocIds.delete(docId);
  clearReadingPageId(readingStorage(), docId);
  libraryCards.delete(docId);
  dropLegacyOcrPages(docId);
}

async function deleteSelectedDocuments(docIds) {
  let deleted = 0;
  let alreadyDeleted = 0;
  let failed = 0;
  let changed = false;
  try {
    for (const docId of docIds) {
      let outcome;
      try {
        const doc = await library.get(docId);
        if (!doc) {
          outcome = 'already';
        } else {
          try {
            await library.remove(doc);
            outcome = 'deleted';
          } catch (error) {
            if (!isLibraryConflict(error)) throw error;
            if (error.code === 'deleted') {
              outcome = 'already';
            } else {
              const latest = await library.get(docId);
              if (!latest) {
                outcome = 'already';
              } else {
                try {
                  await library.remove(latest);
                  outcome = 'deleted';
                } catch (retryError) {
                  if (isLibraryConflict(retryError) && retryError.code === 'deleted') {
                    outcome = 'already';
                  } else {
                    throw retryError;
                  }
                }
              }
            }
          }
        }
      } catch (error) {
        if (isLibraryConflict(error)) {
          failed += 1;
          continue;
        }
        recordStorageWriteFailure('remove', error);
        throw error;
      }
      if (outcome === 'deleted') deleted += 1;
      else alreadyDeleted += 1;
      changed = true;
      clearDeletedDocumentState(docId);
    }
  } finally {
    pruneSelection();
    pruneLibraryUrls();
    if (changed) applyLibraryAfterBulkDelete();
    try {
      await storageUI.refreshStatus();
    } catch {}
  }
  return { deleted, alreadyDeleted, failed };
}

function openSelectedDelete() {
  const docIds = orderedSelectedDocuments(selectedDocIds, summaries.keys());
  if (!docIds.length) return;
  let result = null;
  openConfirm({
    title: '선택한 문서를 삭제할까요?',
    description: `선택한 문서 ${docIds.length}개와 원본 사진이 이 기기에서 삭제됩니다. 복원하려면 먼저 백업해 두세요.`,
    confirmLabel: `선택 문서 ${docIds.length}개 삭제`,
    async confirm() {
      result = await deleteSelectedDocuments(docIds);
    },
    onSaved() {
      const deleteButton = app.querySelector('[data-action="delete-selected"]');
      const toggleButton = app.querySelector('[data-action="toggle-selection"]');
      const focusTarget = (!deleteButton?.disabled && deleteButton)
        || (!toggleButton?.disabled && toggleButton)
        || app.querySelector('[data-library-title]');
      focusTarget?.focus({ preventScroll: true });
      toast(bulkDeleteResultMessage(result ?? {}));
    },
  });
}

async function openBackupRestore(trigger) {
  await runLazyWorkflow('restore-backup', () => activeDoc === null, async () => {
    const { openRestoreDialog } = await import('./actions/backup.js');
    return () => {
      let restoredCount = 0;
      openRestoreDialog({
        async restore(parsed) {
          restoredCount = parsed.documents.length;
          let restoredSummaries;
          try {
            restoredSummaries = await library.restore(parsed.documents);
          } catch (error) {
            recordStorageWriteFailure('restore', error);
            throw error;
          }
          for (const summary of restoredSummaries) {
            summaries.set(summary.id, summary);
            dropLegacyOcrPages(summary.id);
          }
        },
        onRestored() {
          go(null, undefined, true);
          toast(restoredCount === 1 ? '백업을 복원했어요. 1개 문서를 보관함에 추가했어요.' : `백업을 복원했어요. ${restoredCount}개 문서를 보관함에 추가했어요.`);
          void storageUI.refreshStatus();
        },
      });
    };
  }, trigger);
}

async function scan(doc, importOnly, trigger) {
  await runLazyWorkflow(importOnly ? 'import' : 'scan', () => (doc ? activeDoc?.id === doc.id : activeDoc === null), async () => {
    const [{ openScanner }, { detectDocument }, { renderPages }] = await Promise.all([
      import('./scanner.js'),
      import('./vision/detect.js'),
      import('./vision/render.js'),
    ]);
    return () => {
      const currentDoc = doc ? activeDoc : null;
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
        if (explicit) explicitClose = true;
      };
      document.addEventListener('click', noteExplicit, true);
      document.addEventListener('keydown', noteExplicit, true);
      openScanner({ importOnly, storageStatus: storageUI.getStatus(), initialSavedKeys: (currentDoc?.pages ?? []).map((page) => page.importedFileKey).filter(Boolean), async append(blob, { mode, pixels, corners, fileKey }) {
        const raw = pixels ?? await decodeImage(blob);
        try {
          const detected = corners === undefined ? detectDocument(raw, mode)?.corners : corners;
          const source = {
            id: id(), blob,
            settings: { mode, corners: detected ?? fullCorners(), split: null, straighten: true, filter: 'auto', turns: 0, erasures: [] },
          };
          const importedFileKey = pixels ? undefined : fileKey;
          const pages = await settleAll(renderPages(raw, source.settings).map(async (canvas, side) => {
            try {
              const thumbnail = await thumbnailOrNull(canvas);
              return {
                id: id(), sourceId: source.id, side, width: canvas.width, height: canvas.height, image: await canvasBlob(canvas), ocr: null,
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
          const receiving = target ?? { id: id(), title: newTitle(blob), createdAt: Date.now(), pages: [] };
          try {
            target = await appendDoc(receiving, pages, { source });
          } catch (error) {
            if (!isLibraryConflict(error)) throw error;
            if (error.code === 'changed') {
              const latest = await library.get(receiving.id);
              if (!latest) throw new LibraryConflictError(LIBRARY_CONFLICT_DELETED_MESSAGE, { docId: receiving.id, code: 'deleted' });
              target = await appendDoc(latest, pages, { source });
            } else {
              target = await appendDoc({ id: id(), title: receiving.title, createdAt: Date.now(), pages: [] }, pages, { source });
              preservedAsNew = true;
            }
          }
          added.push(...pages);
          newest = pages[0].id;
          return pages.length;
        } finally {
          if (!pixels) raw.close?.();
        }
      }, onFinish(count, pending = 0, failureSummary) {
        document.removeEventListener('click', noteExplicit, true);
        document.removeEventListener('keydown', noteExplicit, true);
        const closedExplicitly = explicitClose;
        explicitClose = false;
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
        if (count) {
          storageUI.clearMessage();
          const next = target;
          if (activeDoc?.id === next.id) activeDoc = next;
          if (!historyPop && (preservedAsNew || closedExplicitly)) go(next, newest, false, doc ? focusPageRow : '[data-document-title]', false);
          else if (!historyPop && !routeId()) render();
          const success = preservedAsNew
            ? `${count}장을 새 문서로 따로 저장했어요. 원래 문서는 다른 탭에서 삭제됐어요.`
            : `${count}장을 보관함에 저장했어요.`;
          toast(notSaved ? `${success} ${notSaved}${preservedAsNew ? '' : ' 이미 저장된 문서는 그대로 있어요.'}` : success);
        } else if (pending) {
          if (!historyPop && !routeId()) render();
          toast(`${notSaved} 이미 저장된 문서는 그대로 있어요.`);
        }
        if (count) void storageUI.refreshStatus();
      } });
    };
  }, trigger);
}

async function editPage(doc, page, isCurrent) {
  const original = await library.source(page.sourceId);
  if (!isCurrent()) return;
  if (!original) throw new Error('원본 사진을 찾지 못했어요.');
  const [{ canonicalSettingsKey, openEditor }, { buildModeChangePages, describeModeChange, restructurePagesForModeChange }] = await Promise.all([
    import('./editor.js'),
    import('./mode-change.js'),
  ]);
  if (!isCurrent()) return;
  const originalMode = original.settings.mode === 'book' ? 'book' : 'document';
  const targetMode = originalMode === 'book' ? 'document' : 'book';
  let modeChangePlan = describeModeChange(doc.pages, original.id, targetMode);
  let preservedCount = 0;
  let modeChangeSaved = false;
  let preservedAsNew = false;
  let editorBase = doc;
  function refreshModeChangePlan(baseDoc = editorBase) {
    modeChangePlan = describeModeChange(baseDoc.pages, original.id, targetMode);
    return modeChangePlan;
  }
  async function buildEdited(baseDoc, settings, renderSide) {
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
          renders: rendered,
          makeId: id,
          savedAt: Date.now(),
        });
        const pages = restructurePagesForModeChange(baseDoc.pages, original.id, replacements);
        return {
          nextDoc: { ...baseDoc, pages },
          replacements,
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
    const { erasures: oldSpots, filter: oldFilter, ...oldSpatial } = { ...original.settings, mode: originalMode };
    const { erasures: newSpots, filter: newFilter, ...newSpatial } = settings;
    const filterChanged = oldFilter !== newFilter;
    const spatialChanged = canonicalSettingsKey(oldSpatial) !== canonicalSettingsKey(newSpatial);
    let nextPreservedCount = 0;
    const changed = await settleAll(baseDoc.pages.map(async (item) => {
      if (item.sourceId !== original.id) return item;
      const spots = (values) => (values ?? []).filter((spot) => spot.side === item.side);
      const spotsChanged = JSON.stringify(spots(oldSpots)) !== JSON.stringify(spots(newSpots));
      if (!filterChanged && !spatialChanged && !spotsChanged) return item;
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
    return { nextDoc: { ...baseDoc, pages: changed }, nextPreservedCount };
  }
  function noteBuilt(built) {
    if (built.replacements) {
      pageId = built.replacements[0]?.id;
      preservedCount = built.nextPreservedCount;
      modeChangeSaved = true;
    } else {
      preservedCount = built.nextPreservedCount;
      modeChangeSaved = false;
    }
  }
  await openEditor({ source: original, side: page.side, isCurrent,
    getModeChangePlan: () => modeChangePlan,
    async save(settings, renderSide) {
      const built = await buildEdited(editorBase, settings, renderSide);
      editorBase = await saveDoc(built.nextDoc, { source: { ...original, settings } });
      noteBuilt(built);
    },
    async reload() {
      editorBase = await reloadDocument(doc.id);
      refreshModeChangePlan(editorBase);
      return editorBase;
    },
    async saveAsNew(settings, renderSide) {
      const built = await buildEdited(editorBase, settings, renderSide);
      const newSourceId = id();
      const pages = built.nextDoc.pages.map((item) => item.sourceId === original.id ? { ...item, sourceId: newSourceId } : item);
      const next = await saveAsNewDocument({ ...built.nextDoc, pages }, { source: { ...original, id: newSourceId, settings } });
      editorBase = next;
      preservedAsNew = true;
      if (activeDoc?.id === doc.id) {
        activeDoc = next;
        setRoute(next.id, true);
      }
      noteBuilt(built);
      if (!built.replacements) pageId = pages.find((item) => item.sourceId === newSourceId)?.id ?? pageId;
    }, onSaved() {
      render('[data-action="edit"]');
      toast(preservedAsNew
        ? '보정을 새 문서로 따로 저장했어요.'
        : modeChangeSaved
          ? (preservedCount > 0
            ? '스캔 유형을 바꿔 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.'
            : '스캔 유형을 바꿔 저장했어요.')
          : preservedCount > 0
            ? '보정을 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.'
            : '보정을 저장했어요.');
    },
  });
}

function openBatchDeletePages(doc) {
  if (!doc || !pageSelectionMode || batchWorking) return;
  const initialPlan = buildBatchDeletePlan(doc, selectedPageIds, pageId);
  if (!initialPlan.removedCount) return;
  const targetIds = new Set(selectedPageIds);
  let removedCount = 0;
  openConfirm({
    title: `선택한 ${initialPlan.removedCount}장을 삭제할까요?`,
    description: `선택한 ${initialPlan.removedCount}장과 인식한 텍스트가 삭제됩니다.`,
    confirmLabel: `${initialPlan.removedCount}장 삭제`,
    async confirm() {
      batchWorking = true;
      syncPageSelectionUI();
      try {
        try {
          const built = buildBatchDeletePlan(doc, targetIds, pageId);
          await saveDoc(built.nextDoc, { removedSources: built.removedSources });
          removedCount = built.removedCount;
          pageId = built.nextPageId;
        } catch (error) {
          if (!isLibraryConflict(error) || error.code !== 'changed') throw error;
          const latest = await library.get(doc.id);
          if (!latest) throw new LibraryConflictError(LIBRARY_CONFLICT_DELETED_MESSAGE, { docId: doc.id, code: 'deleted' });
          const built = buildBatchDeletePlan(latest, targetIds, pageId);
          if (!built.removedCount) {
            await refreshSummaries();
            activeDoc = latest;
            pageId = latest.pages[0]?.id;
          } else {
            await saveDoc(built.nextDoc, { removedSources: built.removedSources });
            removedCount = built.removedCount;
            pageId = built.nextPageId;
          }
        }
        await storageUI.refreshStatus();
      } finally {
        batchWorking = false;
        if (syncDeferred && !hasOpenDialog()) void syncLibrary();
      }
    },
    onSaved() {
      selectedPageIds.clear();
      pageSelectionAnchorId = null;
      if (!activeDoc?.pages.length) pageSelectionMode = false;
      readingPositionPersistSuppressed = false;
      saved(batchDeleteResultMessage(removedCount), focusPageRow);
    },
  });
}

async function batchRotatePages(doc, delta, trigger) {
  if (!doc || !pageSelectionMode || batchWorking) return;
  const plan = collectBatchRotatePlan(doc, selectedPageIds);
  if (!plan.sourceIds.length) return;
  const generation = navigation;
  const docId = doc.id;
  const triggerAction = trigger?.dataset?.action ?? (delta < 0 ? 'batch-rotate-left' : 'batch-rotate-right');
  batchWorking = true;
  batchStatusText = '회전 준비 중…';
  syncPageSelectionUI();
  try {
    const { createRenderCache, detectGutter, erasureToSource, renderPages } = await import('./vision.js');
    if (generation !== navigation || activeDoc?.id !== docId) return;
    const loadedSources = await library.sources(plan.sourceIds);
    if (generation !== navigation || activeDoc?.id !== docId) return;
    const renderedBySource = new Map();
    const updatedSourceMap = new Map();
    for (let index = 0; index < plan.sourceIds.length; index += 1) {
      if (generation !== navigation || activeDoc?.id !== docId) return;
      const sourceId = plan.sourceIds[index];
      batchStatusText = `회전 적용 중… (${index + 1}/${plan.sourceIds.length})`;
      syncPageSelectionUI();
      const source = loadedSources.get(sourceId);
      if (!source) throw new Error('원본 사진을 찾지 못했어요.');
      const raw = await decodeImage(source.blob);
      try {
        const cache = createRenderCache();
        const settings = structuredClone(source.settings);
        if (Array.isArray(settings.erasures) && settings.erasures.some((spot) => spot && !Number.isFinite(spot.sx))) {
          const baseSettings = source.settings.mode === 'book' && source.settings.split == null
            ? { ...source.settings, split: detectGutter(raw, source.settings.corners) }
            : source.settings;
          settings.erasures = settings.erasures.map((spot) => (
            !spot || Number.isFinite(spot.sx) ? spot : erasureToSource(raw, baseSettings, spot.side, spot, { cache })
          ));
        }
        settings.turns = nextRotatedTurns(settings.turns, delta);
        const neededSides = [...new Set(doc.pages.filter((item) => item.sourceId === sourceId).map((item) => item.side))];
        const option = settings.mode === 'book' && neededSides.length === 1
          ? { onlySide: neededSides[0], cache }
          : { cache };
        const canvases = renderPages(raw, settings, 2048, option);
        const sideRenders = new Map();
        try {
          for (let side = 0; side < canvases.length; side += 1) {
            const canvas = canvases[side];
            if (!canvas) continue;
            try {
              const thumbnail = await thumbnailOrNull(canvas);
              sideRenders.set(side, {
                image: await canvasBlob(canvas),
                thumbnail,
                width: canvas.width,
                height: canvas.height,
              });
            } finally {
              canvas.width = 0;
              canvas.height = 0;
            }
          }
        } finally {
          for (const canvas of canvases) {
            if (canvas) {
              canvas.width = 0;
              canvas.height = 0;
            }
          }
        }
        renderedBySource.set(sourceId, sideRenders);
        updatedSourceMap.set(sourceId, { ...source, settings });
      } finally {
        raw.close?.();
      }
    }
    if (generation !== navigation || activeDoc?.id !== docId) return;
    const applyRenders = (baseDoc) => {
      let rotatedCount = 0;
      let preservedCount = 0;
      const usedSourceIds = new Set();
      const pages = baseDoc.pages.map((item) => {
        const rendered = renderedBySource.get(item.sourceId)?.get(item.side);
        if (!rendered) return item;
        usedSourceIds.add(item.sourceId);
        rotatedCount += 1;
        const nextPage = {
          ...item,
          image: rendered.image,
          width: rendered.width,
          height: rendered.height,
        };
        if (rendered.thumbnail) nextPage.thumbnail = rendered.thumbnail;
        else delete nextPage.thumbnail;
        const edited = isEditedOcr(item.ocr);
        if (edited) preservedCount += 1;
        nextPage.ocr = null;
        nextPage.preservedOcr = edited
          ? mergePreservedOcr(item.preservedOcr ?? null, { text: item.ocr.text, reason: 'edit', savedAt: Date.now() })
          : preservedOcrWithoutLines(item.preservedOcr);
        return nextPage;
      });
      const sources = [...usedSourceIds].map((sourceId) => updatedSourceMap.get(sourceId)).filter(Boolean);
      return { nextDoc: { ...baseDoc, pages }, sources, rotatedCount, preservedCount };
    };
    let applied = applyRenders(doc);
    try {
      await saveDoc(applied.nextDoc, { sources: applied.sources });
    } catch (error) {
      if (!isLibraryConflict(error) || error.code !== 'changed') throw error;
      const latest = await library.get(doc.id);
      if (!latest) throw new LibraryConflictError(LIBRARY_CONFLICT_DELETED_MESSAGE, { docId: doc.id, code: 'deleted' });
      applied = applyRenders(latest);
      if (applied.rotatedCount > 0) {
        await saveDoc(applied.nextDoc, { sources: applied.sources });
      } else {
        await refreshSummaries();
        activeDoc = latest;
      }
    }
    void storageUI.refreshStatus();
    if (generation !== navigation || activeDoc?.id !== docId) return;
    batchWorking = false;
    batchStatusText = '';
    const oldList = app.querySelector('.page-list');
    const oldTop = oldList?.scrollTop ?? 0;
    const oldLeft = oldList?.scrollLeft ?? 0;
    render(`[data-action="${triggerAction}"]`);
    const nextList = app.querySelector('.page-list');
    if (nextList) {
      nextList.scrollTop = oldTop;
      nextList.scrollLeft = oldLeft;
    }
    if (applied.rotatedCount > 0) {
      toast(batchRotateResultMessage({
        rotatedCount: applied.rotatedCount,
        delta,
        unselectedSiblingCount: plan.unselectedSiblingCount,
        preservedCount: applied.preservedCount,
      }));
    }
  } finally {
    const wasWorking = batchWorking;
    batchWorking = false;
    batchStatusText = '';
    if (wasWorking && generation === navigation && activeDoc?.id === docId) {
      syncPageSelectionUI();
    }
    if (syncDeferred && !hasOpenDialog()) void syncLibrary();
  }
}

function saved(text, focusTarget) { render(focusTarget); toast(text); }

function help() {
  openHelpDialog('문자 인식 모델과 검색 가능한 PDF 글꼴은 필요할 때 각 창에서 오프라인으로 준비할 수 있어요');
}

app.addEventListener('click', async (event) => {
  const skipLink = event.target.closest('a.skip-link');
  if (skipLink) {
    event.preventDefault();
    const workspace = app.querySelector('#workspace');
    if (workspace) {
      workspace.focus({ preventScroll: true });
      workspace.scrollIntoView({ block: 'start' });
    }
    return;
  }
  const button = event.target.closest('button[data-action]');
  if (button?.dataset.action === 'diagnostics') {
    openDiagnostics();
    return;
  }
  if (!summaries || !button || reordering || batchWorking) return;
  const { doc, page } = current();
  const { action, id: selected } = button.dataset;
  if (action !== 'edit') pendingEditor = undefined;
  if (action !== pendingWorkflowAction && !VIEWPORT_ACTIONS.has(action)) {
    clearPendingWorkflow();
  }
  try {
    switch (action) {
      case 'home': go(null); break;
      case 'open': await openDocument(selected, false, button.dataset.page); break;
      case 'page': {
        if (pageSelectionMode && doc) {
          const result = togglePageSelection(doc.pages, selectedPageIds, pageSelectionAnchorId, selected, event.shiftKey);
          pageSelectionAnchorId = result.anchorId;
          syncPageSelectionUI();
          button.focus({ preventScroll: true });
          break;
        }
        readingPositionPersistSuppressed = false;
        pageId = selected;
        const nextPage = selectedPage(doc);
        if (updateActivePageInPlace(doc, nextPage, button)) break;
        const oldList = app.querySelector('.page-list');
        const oldTop = oldList?.scrollTop ?? 0;
        const oldLeft = oldList?.scrollLeft ?? 0;
        render(focusPageRow);
        const nextList = app.querySelector('.page-list');
        if (nextList) {
          nextList.scrollTop = oldTop;
          nextList.scrollLeft = oldLeft;
        }
        ensurePageRowVisible(app.querySelector('[data-action="page"][aria-current="true"]'));
        break;
      }
      case 'toggle-page-selection': {
        if (!doc?.pages.length) break;
        pageSelectionMode = !pageSelectionMode;
        if (!pageSelectionMode) {
          selectedPageIds.clear();
          pageSelectionAnchorId = null;
        }
        const oldList = app.querySelector('.page-list');
        const oldTop = oldList?.scrollTop ?? 0;
        const oldLeft = oldList?.scrollLeft ?? 0;
        render('[data-action="toggle-page-selection"]');
        const nextList = app.querySelector('.page-list');
        if (nextList) {
          nextList.scrollTop = oldTop;
          nextList.scrollLeft = oldLeft;
        }
        announce(pageSelectionMode ? '페이지 선택 모드를 켰어요.' : '페이지 선택 모드를 종료했어요.');
        break;
      }
      case 'select-all-pages': {
        if (!doc || !pageSelectionMode) break;
        for (const item of doc.pages) selectedPageIds.add(item.id);
        pageSelectionAnchorId = doc.pages[doc.pages.length - 1]?.id ?? null;
        syncPageSelectionUI();
        break;
      }
      case 'clear-page-selection': {
        if (!doc || !pageSelectionMode) break;
        selectedPageIds.clear();
        pageSelectionAnchorId = null;
        syncPageSelectionUI();
        break;
      }
      case 'batch-rotate-left': await batchRotatePages(doc, -1, button); break;
      case 'batch-rotate-right': await batchRotatePages(doc, 1, button); break;
      case 'batch-delete-pages': openBatchDeletePages(doc); break;
      case 'prev-page': showAdjacentPage(-1, action); break;
      case 'next-page': showAdjacentPage(1, action); break;
      case 'scan': await scan(doc, false, button); break;
      case 'import': await scan(doc, true, button); break;
      case 'help': help(); break;
      case 'refresh-storage': {
        await storageUI.refreshStatus('저장 상태를 다시 확인했어요.', button);
        await storageUI.syncServiceWorker();
        break;
      }
      case 'request-persist': {
        await storageUI.requestPersist(button);
        break;
      }
      case 'retry-sw': {
        await storageUI.retryServiceWorker(button);
        break;
      }
      case 'retry-sw-update': {
        await storageUI.retryServiceWorkerUpdate(button);
        break;
      }
      case 'apply-sw-update': {
        await storageUI.applyServiceWorkerUpdate(button);
        break;
      }
      case 'clear-search': {
        cancelSearchDebounce();
        query = '';
        expandedSearchDocs.clear();
        const input = app.querySelector('#document-search');
        input.value = '';
        refreshResults();
        input.focus();
        break;
      }
      case 'toggle-search-hits': {
        const docId = button.dataset.id;
        if (!docId) break;
        cancelSearchDebounce(false);
        if (expandedSearchDocs.has(docId)) expandedSearchDocs.delete(docId);
        else expandedSearchDocs.add(docId);
        refreshResults();
        const toggled = app.querySelector(`button[data-action="toggle-search-hits"][data-id="${CSS.escape(docId)}"]`);
        toggled?.focus();
        break;
      }
      case 'zoom-in': pageZoom.zoomIn(); break;
      case 'zoom-out': pageZoom.zoomOut(); break;
      case 'zoom-fit': pageZoom.zoomFit(); break;
      case 'pan-up': pageZoom.panPageZoom(0, -pageZoom.panStep); break;
      case 'pan-down': pageZoom.panPageZoom(0, pageZoom.panStep); break;
      case 'pan-left': pageZoom.panPageZoom(-pageZoom.panStep, 0); break;
      case 'pan-right': pageZoom.panPageZoom(pageZoom.panStep, 0); break;
      case 'edit': {
        if (pendingEditor?.() || routeId() !== doc.id) break;
        const generation = navigation;
        const isCurrent = () => pendingEditor === isCurrent && generation === navigation
          && activeDoc === doc && selectedPage(doc) === page && routeId() === doc.id;
        pendingEditor = isCurrent;
        try { await editPage(doc, page, isCurrent); }
        catch (error) { if (isCurrent()) throw error; }
        finally { if (pendingEditor === isCurrent) pendingEditor = undefined; }
        break;
      }
      case 'toggle-selection': {
        if (!summaries.size) break;
        selectionMode = !selectionMode;
        if (!selectionMode) selectedDocIds.clear();
        refreshResults();
        break;
      }
      case 'select-all-visible': {
        for (const docId of visibleDocIds) if (summaries.has(docId)) selectedDocIds.add(docId);
        syncSelectionUI();
        break;
      }
      case 'clear-selection': {
        selectedDocIds.clear();
        syncSelectionUI();
        break;
      }
      case 'backup-selected': await openSelectedBackup(button); break;
      case 'delete-selected': openSelectedDelete(); break;
      case 'backup-doc': await openDocumentBackup(doc, button); break;
      case 'backup-library': await openLibraryBackup(button); break;
      case 'restore-backup': await openBackupRestore(button); break;
      case 'export': {
        await runLazyWorkflow('export', () => activeDoc?.id === doc.id && selectedPage(activeDoc)?.id === page?.id, async () => {
          const { openExport } = await import('./actions/export.js');
          return () => openExport(activeDoc, selectedPage(activeDoc));
        }, button);
        break;
      }
      case 'ocr': {
        await runLazyWorkflow('ocr', () => activeDoc?.id === doc.id && selectedPage(activeDoc)?.id === page?.id, async () => {
          const { openRecognition } = await import('./actions/recognition.js');
          return () => {
            const currentDoc = activeDoc;
            const currentPage = selectedPage(currentDoc);
            let live = currentDoc;
            openRecognition({ doc: currentDoc, page: currentPage, async save(updates) {
              if ([...updates.keys()].some((pageId) => !live.pages.some((item) => item.id === pageId))) {
                throw new Error('페이지가 삭제되어 적용할 수 없어요.');
              }
              const changedPages = live.pages
                .filter((item) => updates.has(item.id))
                .map((item) => applyOcrPatch(item, updates.get(item.id)));
              live = await savePageTexts(live, changedPages);
            }, async reload() {
              live = await reloadDocument(currentDoc.id);
              return live;
            }, async saveAsNew(updates) {
              const pages = live.pages.map((item) => updates.has(item.id) ? applyOcrPatch(item, updates.get(item.id)) : item);
              for (const [pageId, patch] of updates) {
                if (pages.some((item) => item.id === pageId)) continue;
                const missing = currentDoc.pages.find((item) => item.id === pageId);
                if (missing) pages.push(applyOcrPatch(missing, patch));
              }
              const next = await saveAsNewDocument({ ...live, pages });
              live = next;
              if (activeDoc?.id === currentDoc.id) {
                activeDoc = next;
                setRoute(next.id, true);
              }
              return next;
            }, onSaved: () => render('[data-action="ocr"]') });
          };
        }, button);
        break;
      }
      case 'rename': {
        let base = doc;
        openRename(doc, async (title) => {
          base = await renameDoc(base, title);
        }, (path) => saved(path === 'preserved' ? '수정 내용을 새 문서로 따로 보관했어요.' : '문서 이름을 바꿨어요.', '[data-action="rename"]'), {
          async reload() {
            base = await reloadDocument(doc.id);
            return base;
          },
          async saveAsNew(title) {
            const next = await saveAsNewDocument({ ...base, title });
            base = next;
            if (activeDoc?.id === doc.id) {
              activeDoc = next;
              setRoute(next.id, true);
            }
            return next;
          },
        });
        break;
      }
      case 'delete-doc': openConfirm({
        title: '문서를 삭제할까요?', description: `‘${doc.title}’과 원본 사진이 이 기기에서 삭제됩니다.`,
        async confirm() {
          try {
            await library.remove(doc);
          } catch (error) {
            if (!isLibraryConflict(error)) {
              recordStorageWriteFailure('remove', error);
              throw error;
            }
            if (error.code !== 'deleted') {
              try {
                const latest = await library.get(doc.id);
                if (latest) await library.remove(latest);
              } catch (retryError) {
                recordStorageWriteFailure('remove', retryError);
                throw retryError;
              }
            }
          }
          summaries.delete(doc.id);
          clearReadingPageId(readingStorage(), doc.id);
          libraryCards.delete(doc.id);
          dropLegacyOcrPages(doc.id);
          pruneLibraryUrls();
          await storageUI.refreshStatus();
        },
        onSaved() { go(null, undefined, true, '[data-library-title]'); toast('문서를 삭제했어요.'); },
      }); break;
      case 'delete-page': openConfirm({
        title: '이 페이지를 삭제할까요?', description: '이 페이지와 인식한 텍스트가 삭제됩니다.',
        async confirm() {
          const build = (base) => {
            const pages = base.pages.filter((item) => item.id !== page.id);
            const removedSources = pages.some((item) => item.sourceId === page.sourceId) ? [] : [page.sourceId];
            return { nextDoc: { ...base, pages }, removedSources, index: base.pages.findIndex((item) => item.id === page.id) };
          };
          try {
            const built = build(doc);
            await saveDoc(built.nextDoc, { removedSources: built.removedSources });
            pageId = built.nextDoc.pages[Math.min(built.index, built.nextDoc.pages.length - 1)]?.id;
          } catch (error) {
            if (!isLibraryConflict(error) || error.code !== 'changed') throw error;
            const latest = await library.get(doc.id);
            if (!latest) throw new LibraryConflictError(LIBRARY_CONFLICT_DELETED_MESSAGE, { docId: doc.id, code: 'deleted' });
            if (!latest.pages.some((item) => item.id === page.id)) {
              await refreshSummaries();
              activeDoc = latest;
              pageId = latest.pages[0]?.id;
            } else {
              const built = build(latest);
              await saveDoc(built.nextDoc, { removedSources: built.removedSources });
              pageId = built.nextDoc.pages[Math.min(built.index, built.nextDoc.pages.length - 1)]?.id;
            }
          }
          await storageUI.refreshStatus();
        }, onSaved() { readingPositionPersistSuppressed = false; saved('페이지를 삭제했어요.', focusPageRow); },
      }); break;
      case 'move-before':
      case 'move-after': {
        const offset = action === 'move-before' ? -1 : 1;
        await movePage(doc, page, (pages) => {
          const currentPosition = pages.findIndex((item) => item.id === page.id) + 1;
          return currentPosition + offset;
        });
        break;
      }
    }
  } catch (error) { toast(message(error, '작업을 완료하지 못했어요. 다시 시도해 주세요.')); }
});

async function movePage(doc, page, targetPosition) {
  const orderFor = (base) => pageIdsAfterMove(base.pages, page.id, targetPosition(base.pages));
  const order = orderFor(doc);
  if (!order) return;
  const generation = navigation;
  reordering = true;
  try {
    try {
      await reorderDoc(doc, order);
    } catch (error) {
      if (!isLibraryConflict(error) || error.code !== 'changed') throw error;
      const latest = await library.get(doc.id);
      if (!latest) throw new LibraryConflictError(LIBRARY_CONFLICT_DELETED_MESSAGE, { docId: doc.id, code: 'deleted' });
      if (generation !== navigation) return;
      const latestOrder = orderFor(latest);
      if (!latestOrder) {
        await refreshSummaries();
        if (generation !== navigation) return;
        activeDoc = latest;
        render(focusPageRow);
        toast('다른 탭에서 페이지가 변경되어 최신 순서를 불러왔어요. 순서는 바꾸지 않았어요.');
        return;
      }
      await reorderDoc(latest, latestOrder);
    }
    if (generation !== navigation) return;
    pageId = page.id;
    readingPositionPersistSuppressed = false;
    saved('페이지 순서를 바꿨어요.', focusPageRow);
  } finally {
    reordering = false;
  }
}

app.addEventListener('submit', async (event) => {
  const form = event.target;
  if (!form.matches('[data-page-move]')) return;
  event.preventDefault();
  if (reordering || batchWorking) return;
  const { doc, page } = current();
  if (!page) return;
  const input = form.elements.position;
  const errorEl = form.querySelector('[data-page-move-error]');
  if (!input.validity.valid) {
    setFieldError(input, errorEl, `1부터 ${doc.pages.length}까지의 정수를 입력해 주세요.`);
    input.focus();
    return;
  }
  setFieldError(input, errorEl, '');
  pendingEditor = undefined;
  clearPendingWorkflow();
  const position = input.valueAsNumber;
  try {
    await movePage(doc, page, () => position);
  } catch (error) {
    toast(message(error, '페이지 순서를 바꾸지 못했어요. 다시 시도해 주세요.'));
  }
});

app.addEventListener('input', (event) => {
  if (event.target.id === 'document-search') {
    query = event.target.value;
    cancelSearchDebounce();
    if (!query.trim()) {
      expandedSearchDocs.clear();
      refreshResults();
    } else {
      searchDebounceTimer = setTimeout(() => {
        searchDebounceTimer = null;
        expandedSearchDocs.clear();
        if (!activeDoc) refreshResults();
      }, SEARCH_DEBOUNCE_MS);
    }
    return;
  }
  if (event.target.matches('[data-page-move] input[name="position"]') && event.target.validity.valid) {
    const errorEl = event.target.closest('[data-page-move]')?.querySelector('[data-page-move-error]');
    setFieldError(event.target, errorEl, '');
  }
});
app.addEventListener('change', (event) => {
  const selectInput = event.target.closest?.('[data-select-doc]');
  if (selectInput) {
    const docId = selectInput.dataset.selectDoc;
    if (!docId || !summaries?.has(docId)) {
      selectInput.checked = false;
      syncSelectionUI();
      return;
    }
    if (selectInput.checked) selectedDocIds.add(docId);
    else selectedDocIds.delete(docId);
    syncSelectionUI();
    return;
  }
  if (event.target.id === 'document-sort') {
    cancelSearchDebounce(true);
    sort = event.target.value;
    refreshResults();
  }
});
document.addEventListener('keydown', (event) => {
  if (!summaries || libraryClosed || reordering || batchWorking) return;
  const { doc, page } = current();
  if (!doc) return;
  if (event.key === 'Escape' && pageSelectionMode && !hasOpenDialog()) {
    event.preventDefault();
    resetPageSelection();
    const oldList = app.querySelector('.page-list');
    const oldTop = oldList?.scrollTop ?? 0;
    const oldLeft = oldList?.scrollLeft ?? 0;
    render('[data-action="toggle-page-selection"]');
    const nextList = app.querySelector('.page-list');
    if (nextList) {
      nextList.scrollTop = oldTop;
      nextList.scrollLeft = oldLeft;
    }
    announce('페이지 선택 모드를 종료했어요.');
    return;
  }
  if (!page) return;
  const offset = pageNavigationOffsetForKeyEvent(event, { dialogOpen: hasOpenDialog(), zoomScale: pageZoom.getZoomScale() });
  if (!offset) return;
  if (doc.pages.length > 1) event.preventDefault();
  showAdjacentPage(offset);
});
new MutationObserver(() => {
  if (libraryClosed && !versionChangeScreenShown) {
    const dialogs = document.querySelectorAll('dialog[open]');
    if (dialogs.length) {
      dialogs.forEach(insertLibraryClosedNotice);
      return;
    }
    showLibraryVersionChangedScreen();
    return;
  }
  if (hasOpenDialog()) return;
  if (syncDeferred) void syncLibrary();
  if (activeDoc) schedulePageThumbnailBackfill(activeDoc);
  else scheduleCoverThumbnailBackfill();
}).observe(document.body, { childList: true });
window.addEventListener('focus', () => { void syncLibrary(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void syncLibrary();
});
window.addEventListener('popstate', async () => {
  if (!summaries) return;
  explicitClose = false;
  const dialogs = document.querySelectorAll('dialog[open]');
  const topDialog = dialogs[dialogs.length - 1];
  historyPop = true;
  try {
    if (topDialog && (!requestDialogClose(topDialog) || dialogs.length > 1)) {
      setRoute(activeDoc?.id);
      return;
    }
    try { await openDocument(routeId(), true); }
    catch (error) { toast(message(error, '문서를 열 수 없어요. 다시 시도해 주세요.')); }
  } finally {
    historyPop = false;
  }
});

function showBlocked() {
  recordStorageBlocked();
  app.innerHTML = `<main class="startup">
    <h1>보관함 업그레이드를 기다리는 중이에요</h1>
    <p>다른 탭이나 창에서 스컹크 스캔이 열려 있어 보관함을 업그레이드하지 못하고 있어요. 열려 있는 다른 탭을 닫으면 자동으로 열립니다.</p>
    <div class="startup-actions">
      <button type="button" class="startup-button" data-startup-retry>다시 시도</button>
      <button type="button" class="button secondary" data-action="diagnostics">로컬 진단 정보</button>
    </div>
  </main>`;
  app.querySelector('[data-startup-retry]')?.addEventListener('click', () => {
    location.reload();
  });
  announce('보관함 업그레이드를 기다리는 중이에요. 다른 탭이나 창에서 스컹크 스캔이 열려 있어 보관함을 업그레이드하지 못하고 있어요. 열려 있는 다른 탭을 닫으면 자동으로 열립니다.');
}

function showLibraryVersionChangedScreen() {
  versionChangeScreenShown = true;
  app.innerHTML = `<main class="startup">
    <h1>보관함이 다른 탭에서 업그레이드됐어요</h1>
    <p>다른 탭에서 보관함 형식이 바뀌어 이 탭의 보관함 연결이 닫혔어요. 저장된 문서는 그대로 있어요. 새로고침하면 새 보관함을 열 수 있어요.</p>
    <div class="startup-actions">
      <button type="button" class="startup-button" data-library-reload>새로고침</button>
      <button type="button" class="button secondary" data-action="diagnostics">로컬 진단 정보</button>
    </div>
  </main>`;
  const reloadButton = app.querySelector('[data-library-reload]');
  reloadButton?.addEventListener('click', () => {
    location.reload();
  });
  reloadButton?.focus({ preventScroll: true });
  announce('보관함이 다른 탭에서 업그레이드됐어요. 다른 탭에서 보관함 형식이 바뀌어 이 탭의 보관함 연결이 닫혔어요. 저장된 문서는 그대로 있어요. 새로고침하면 새 보관함을 열 수 있어요.', { assertive: true });
}

function insertLibraryClosedNotice(dialog) {
  if (dialog.querySelector('[data-library-closed-notice]')) return;
  const notice = document.createElement('div');
  notice.className = 'library-closed-notice';
  notice.dataset.libraryClosedNotice = '';
  notice.setAttribute('role', 'alert');
  notice.innerHTML = '<strong>보관함이 다른 탭에서 업그레이드됐어요</strong><p>지금 입력하거나 편집 중인 내용은 이 창에 그대로 있어요. 작업을 마친 뒤 새로고침하면 새 보관함을 열 수 있어요. 새로고침하면 입력한 내용은 사라질 수 있어요.</p>';
  const header = dialog.querySelector('.dialog-header');
  if (header) header.after(notice);
  else dialog.prepend(notice);
}

function handleLibraryVersionChange() {
  libraryClosed = true;
  if (versionChangeHandled) return;
  versionChangeHandled = true;
  recordStorageVersionChange();
  const dialogs = document.querySelectorAll('dialog[open]');
  if (dialogs.length) {
    dialogs.forEach(insertLibraryClosedNotice);
    return;
  }
  showLibraryVersionChangedScreen();
}

function showStartupError() {
  app.innerHTML = `<main class="startup">
    <h1>보관함을 열 수 없어요</h1>
    <p>브라우저의 사이트 데이터 저장을 허용한 뒤 다시 시도해 주세요.</p>
    <div class="startup-actions">
      <button type="button" class="startup-button" data-startup-retry>다시 시도</button>
      <button type="button" class="button secondary" data-action="diagnostics">로컬 진단 정보</button>
    </div>
  </main>`;
  app.querySelector('[data-startup-retry]')?.addEventListener('click', () => {
    void boot();
  });
  announce('보관함을 열 수 없어요. 브라우저의 사이트 데이터 저장을 허용한 뒤 다시 시도해 주세요.', { assertive: true });
}

async function boot() {
  app.innerHTML = '<main class="startup startup-loading" aria-busy="true">보관함을 여는 중…</main>';
  try {
    library = await openLibrary({ onBlocked: showBlocked, onVersionChange: handleLibraryVersionChange, onChange: (change) => { void syncLibrary(change); } }).catch((error) => {
      recordStorageOpenFailure(error);
      throw error;
    });
    await refreshSummaries();
    storageUI.getStatus().loading = true;
    void storageUI.initStatus()
      .catch(() => { storageUI.getStatus().loading = false; })
      .then(() => storageUI.updatePanel());
    await openDocument(routeId(), true);
    scheduleCoverThumbnailBackfill();
    scheduleSearchWarmup();
  } catch {
    if (!libraryClosed) showStartupError();
  }
}

await boot();

storageUI.startServiceWorkerLifecycle();
