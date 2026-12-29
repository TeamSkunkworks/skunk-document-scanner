import { isSafeId } from './ids.js';

function tailKey(docId) {
  return `${docId}\0tail`;
}

function pageKey(docId, pageId) {
  return `${docId}\0page\0${pageId}`;
}

function orderKey(docId, seq) {
  return `${docId}\0ord\0${String(seq).padStart(8, '0')}`;
}

function deleteIncremental(docs, docId, tail) {
  if (!tail) return;
  for (let seq = 0; seq < (tail.count ?? 0); seq += 1) docs.delete(orderKey(docId, seq));
  for (const pageId of tail.pageIds ?? []) docs.delete(pageKey(docId, pageId));
  docs.delete(tailKey(docId));
}

function result(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const LIBRARY_CHANGE_CHANNEL = 'skunk-scan-library';

export class LibraryConflictError extends Error {
  constructor(messageText, { docId, code } = {}) {
    super(messageText);
    this.name = 'LibraryConflictError';
    this.docId = docId;
    this.code = code;
  }
}

export function isLibraryConflict(error) {
  return error instanceof LibraryConflictError
    || (error?.name === 'LibraryConflictError' && typeof error?.code === 'string');
}

const LIBRARY_CONFLICT_CHANGED_MESSAGE = '다른 탭에서 문서가 변경됐어요. 최신 버전을 불러와 다시 적용하거나 새 문서로 따로 보관할 수 있어요.';
export const LIBRARY_CONFLICT_DELETED_MESSAGE = '다른 탭에서 문서가 삭제됐어요. 수정 내용을 새 문서로 따로 보관할 수 있어요.';
export const LIBRARY_CLOSED_MESSAGE = '다른 탭에서 보관함이 업그레이드됐어요. 새로고침한 뒤 다시 시도해 주세요. 기존 문서는 그대로 있어요.';

export function collectOcrPages(pages) {
  const ocrTexts = [];
  const ocrPages = [];
  pages.forEach((page, index) => {
    const text = page.ocr?.text;
    if (!text) return;
    ocrTexts.push(text);
    ocrPages.push({ id: page.id, number: index + 1, text });
  });
  return { ocrTexts, ocrPages };
}

export function normalized(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase();
}

function foldOcrWhitespace(text) {
  return text.replace(/\s{2,}|[^\S ]/g, ' ');
}

function normalizedOcr(value) {
  return foldOcrWhitespace(normalized(value));
}

function mapNormIndex(original, normIndex, roundUp = false) {
  let low = 0;
  let high = original.length;
  let exact = normIndex === 0;
  while (low < high) {
    const index = Math.ceil((low + high) / 2);
    const length = normalizedOcr(original.slice(0, index)).length;
    if (length <= normIndex) {
      low = index;
      exact = length === normIndex;
    } else {
      high = index - 1;
    }
  }
  return roundUp && !exact ? low + 1 : low;
}

function excerptFor(original, normIndex, normLength) {
  const start = mapNormIndex(original, normIndex);
  const end = mapNormIndex(original, normIndex + normLength, true);
  const from = Math.max(0, start - 36);
  const to = Math.min(original.length, end + 36);
  return `${from > 0 ? '…' : ''}${original.slice(from, to)}${to < original.length ? '…' : ''}`;
}

export const SEARCH_EXCERPT_LIMIT = 5;

const pageSearchDataCache = new WeakMap();
const summarySearchIndexCache = new WeakMap();

function dataForText(text) {
  return {
    text,
    normalized: normalizedOcr(text),
    starts: null,
    ends: null,
    mapChecked: false,
  };
}

function dataForPage(page) {
  const text = String(page?.text ?? '');
  if (!page || typeof page !== 'object') return dataForText(text);
  const cached = pageSearchDataCache.get(page);
  if (cached && cached.text === text) return cached;
  const data = dataForText(text);
  pageSearchDataCache.set(page, data);
  return data;
}

function mapForData(data) {
  if (data.mapChecked) return data.starts ? data : null;
  data.mapChecked = true;
  const starts = [];
  const ends = [];
  let candidate = '';
  let inWhitespace = false;
  let sourceIndex = 0;
  for (const char of data.text) {
    const start = sourceIndex;
    sourceIndex += char.length;
    const end = sourceIndex;
    for (const pieceChar of normalized(char)) {
      if (/\s/.test(pieceChar)) {
        if (inWhitespace) {
          if (ends.length) ends[ends.length - 1] = end;
          continue;
        }
        inWhitespace = true;
        candidate += ' ';
        starts.push(start);
        ends.push(end);
      } else {
        inWhitespace = false;
        candidate += pieceChar;
        for (let unit = 0; unit < pieceChar.length; unit += 1) {
          starts.push(start);
          ends.push(end);
        }
      }
    }
  }
  if (candidate !== data.normalized) return null;
  data.starts = Int32Array.from(starts);
  data.ends = Int32Array.from(ends);
  return data;
}

function excerptForData(data, at, needleLength) {
  const mapped = mapForData(data);
  if (!mapped) return excerptFor(data.text, at, needleLength);
  const start = mapped.starts[at] ?? data.text.length;
  const end = mapped.ends[at + needleLength - 1] ?? data.text.length;
  const from = Math.max(0, start - 36);
  const to = Math.min(data.text.length, end + 36);
  return `${from > 0 ? '…' : ''}${data.text.slice(from, to)}${to < data.text.length ? '…' : ''}`;
}

export function searchIndexFor(summary) {
  if (!summary || typeof summary !== 'object') {
    return { titleNormalized: '', pages: null, texts: null };
  }
  const pagesLength = Array.isArray(summary.ocrPages) ? summary.ocrPages.length : -1;
  const textsLength = Array.isArray(summary.ocrTexts) ? summary.ocrTexts.length : -1;
  const cached = summarySearchIndexCache.get(summary);
  if (cached
    && cached.title === summary.title
    && cached.ocrPages === summary.ocrPages
    && cached.ocrTexts === summary.ocrTexts
    && cached.pagesLength === pagesLength
    && cached.textsLength === textsLength
    && (!cached.ocrPageRefs || cached.ocrPageRefs.every((page, index) => summary.ocrPages[index] === page && String(page?.text ?? '') === cached.pageTexts[index]))
    && (!cached.ocrTextValues || cached.ocrTextValues.every((text, index) => summary.ocrTexts[index] === text))) {
    return cached.index;
  }
  const pages = Array.isArray(summary.ocrPages) && summary.ocrPages.length > 0
    ? summary.ocrPages.map((page) => ({ id: page?.id, number: page?.number, data: dataForPage(page) }))
    : null;
  const texts = pages || !Array.isArray(summary.ocrTexts)
    ? null
    : summary.ocrTexts.map((text) => normalizedOcr(text ?? ''));
  const index = {
    titleNormalized: normalized(summary.title),
    pages,
    texts,
  };
  summarySearchIndexCache.set(summary, {
    title: summary.title,
    ocrPages: summary.ocrPages,
    ocrTexts: summary.ocrTexts,
    pagesLength,
    textsLength,
    ocrPageRefs: Array.isArray(summary.ocrPages) ? [...summary.ocrPages] : null,
    pageTexts: Array.isArray(summary.ocrPages) ? summary.ocrPages.map((page) => String(page?.text ?? '')) : null,
    ocrTextValues: Array.isArray(summary.ocrTexts) ? [...summary.ocrTexts] : null,
    index,
  });
  return index;
}

function finishExcerpts(excerpts, omittedCount, extraHitsOrBuilder) {
  Object.defineProperty(excerpts, 'omittedCount', { value: omittedCount });
  if (typeof extraHitsOrBuilder === 'function') {
    let resolved = false;
    let cached = null;
    Object.defineProperty(excerpts, 'extraHits', {
      get() {
        if (!resolved) {
          cached = extraHitsOrBuilder();
          resolved = true;
        }
        return cached;
      },
    });
  } else {
    Object.defineProperty(excerpts, 'extraHits', { value: extraHitsOrBuilder });
  }
  return excerpts;
}

export function searchWithIndex(index, query) {
  const titleNeedle = normalized(String(query ?? '').trim());
  const needle = normalizedOcr(query).trim();
  const excerpts = [];
  if (!titleNeedle || !index) {
    return { titleMatches: false, ocrMatches: false, excerpts: finishExcerpts(excerpts, 0, []), hasPages: Boolean(index?.pages) };
  }
  const titleMatches = index.titleNormalized.includes(titleNeedle);
  let ocrMatches = false;
  if (index.pages) {
    const deferredMatches = [];
    for (const page of index.pages) {
      const at = page.data.normalized.indexOf(needle);
      if (at < 0) continue;
      ocrMatches = true;
      if (excerpts.length < SEARCH_EXCERPT_LIMIT) {
        excerpts.push({
          pageId: page.id,
          pageNumber: page.number,
          excerpt: excerptForData(page.data, at, needle.length),
        });
      } else {
        deferredMatches.push({ page, at });
      }
    }
    const extraHits = deferredMatches.length
      ? () => deferredMatches.map(({ page, at }) => ({
        pageId: page.id,
        pageNumber: page.number,
        excerpt: excerptForData(page.data, at, needle.length),
      }))
      : [];
    finishExcerpts(excerpts, deferredMatches.length, extraHits);
  } else {
    if (index.texts) ocrMatches = index.texts.some((text) => text.includes(needle));
    finishExcerpts(excerpts, 0, []);
  }
  return { titleMatches, ocrMatches, excerpts, hasPages: Boolean(index.pages) };
}

export function ocrMatches(summary, needle) {
  const foldedNeedle = foldOcrWhitespace(String(needle ?? '')).trim();
  if (!foldedNeedle) return false;
  const index = searchIndexFor(summary);
  if (index.pages) return index.pages.some((page) => page.data.normalized.includes(foldedNeedle));
  if (!index.texts) return false;
  return index.texts.some((text) => text.includes(foldedNeedle));
}

export function searchExcerpts(summary, query) {
  if (!normalizedOcr(query).trim()) return [];
  const { excerpts } = searchWithIndex(searchIndexFor(summary), query);
  return excerpts;
}

export function summaryThumbnail(summary) {
  return summary?.coverThumbnail ?? summary?.cover ?? null;
}

export function pageThumbnail(page) {
  return page?.thumbnail ?? page?.image ?? null;
}

function summarize({ id, title, updatedAt, pages, revision = 0 }) {
  const { ocrTexts, ocrPages } = collectOcrPages(pages);
  const summary = { id, title, updatedAt, pageCount: pages.length, ocrTexts, ocrPages, revision };
  if (pages[0]?.thumbnail) summary.coverThumbnail = pages[0].thumbnail;
  else summary.cover = pages[0]?.image ?? null;
  return summary;
}

function storedSummary(summary) {
  const stored = { ...summary };
  if (Array.isArray(stored.ocrPages) && stored.ocrPages.length > 0) delete stored.ocrTexts;
  if (stored.coverThumbnail) delete stored.cover;
  delete stored.matches;
  return stored;
}

function sameIdSequence(first, second) {
  return first.length === second.length && first.every((value, index) => value === second[index]);
}

function sameIdSet(first, second) {
  if (first.length !== second.length || new Set(first).size !== first.length) return false;
  const secondSet = new Set(second);
  return first.every((value) => secondSet.has(value));
}

export function pageIdsAfterMove(pages, pageId, position) {
  if (!Number.isInteger(position) || position < 1 || position > pages.length) return null;
  const from = pages.findIndex((page) => page.id === pageId);
  const to = position - 1;
  if (from < 0 || from === to) return null;
  const ids = pages.map((page) => page.id);
  ids.splice(from, 1);
  ids.splice(to, 0, pageId);
  return ids;
}

export function mergeAppendedPages(appended, pages, summary) {
  const mergedPages = [...(appended.pages ?? []), ...pages];
  if (Number.isInteger(summary?.pageCount) && mergedPages.length !== summary.pageCount) return null;
  return { ...appended, pages: mergedPages };
}

export async function resolveAppendedDocument(appended, pages, summary, reload) {
  const merged = mergeAppendedPages(appended, pages, summary);
  if (merged) return merged;
  const fallback = { ...appended, pages: [...(appended.pages ?? []), ...pages] };
  try {
    return await reload(appended.id) ?? fallback;
  } catch {
    return fallback;
  }
}

function storedLayout(main, tail) {
  return {
    inlineIds: Array.isArray(main?.pages) ? main.pages.map((page) => page.id) : [],
    legacyIds: Array.isArray(tail?.pageIds) ? [...tail.pageIds] : [],
    orderCount: Number.isInteger(tail?.count) ? tail.count : 0,
  };
}

function readMainAndTail(docs, docId, onReady, onError) {
  let mainRecord;
  let tailRecord;
  let remaining = 2;
  let failed = false;
  const reportError = (error) => {
    if (failed) return;
    failed = true;
    onError(error);
  };
  const finishRead = () => {
    if (failed) return;
    remaining -= 1;
    if (remaining !== 0) return;
    try {
      onReady(mainRecord, tailRecord);
    } catch (error) {
      reportError(error);
    }
  };
  const mainReq = docs.get(docId);
  mainReq.onerror = () => reportError(mainReq.error);
  mainReq.onsuccess = () => {
    mainRecord = mainReq.result;
    finishRead();
  };
  const tailReq = docs.get(tailKey(docId));
  tailReq.onerror = () => reportError(tailReq.error);
  tailReq.onsuccess = () => {
    tailRecord = tailReq.result;
    finishRead();
  };
}

function readStoredLayoutOrThrow(doc, current, mainRecord, tailRecord) {
  if (!current) {
    throw new LibraryConflictError(LIBRARY_CONFLICT_DELETED_MESSAGE, { docId: doc.id, code: 'deleted' });
  }
  const layout = storedLayout(mainRecord, tailRecord);
  const prefixLength = layout.inlineIds.length + layout.legacyIds.length;
  const storedCount = prefixLength + layout.orderCount;
  const prefixMatches = sameIdSequence(
    [...layout.inlineIds, ...layout.legacyIds],
    doc.pages.slice(0, prefixLength).map((page) => page.id),
  );
  if (storedCount !== doc.pages.length || !prefixMatches) {
    throw new Error('문서 형식을 확인할 수 없어요. 기존 문서는 그대로 있어요.');
  }
  return { layout, prefixLength };
}

function refreshedSummary(current, { title, updatedAt, revision, pages, rebuildCover = false }) {
  const { ocrTexts, ocrPages } = collectOcrPages(pages);
  const summary = { ...current, title, updatedAt, revision, pageCount: pages.length };
  if (Array.isArray(current?.ocrPages)) {
    summary.ocrPages = ocrPages;
    summary.ocrTexts = ocrTexts;
  } else {
    summary.ocrTexts = ocrTexts;
    delete summary.ocrPages;
  }
  if (rebuildCover) {
    if (pages[0]?.thumbnail) {
      summary.coverThumbnail = pages[0].thumbnail;
      delete summary.cover;
    } else {
      summary.cover = pages[0]?.image ?? null;
      delete summary.coverThumbnail;
    }
  }
  return storedSummary(summary);
}

const DEFAULT_CORNERS = [
  { x: 0, y: 0 },
  { x: 1, y: 0 },
  { x: 1, y: 1 },
  { x: 0, y: 1 },
];

function createId() {
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), (number) => number.toString(16).padStart(8, '0')).join('');
}

function readSourcesInTx(originals, sourceIds, onReady, onError) {
  const uniqueIds = [...new Set(sourceIds)].filter((sourceId) => typeof sourceId === 'string' && sourceId.length > 0);
  const found = new Map();
  if (uniqueIds.length === 0) {
    onReady(found);
    return;
  }
  let remaining = uniqueIds.length;
  let failed = false;
  const reportError = (error) => {
    if (failed) return;
    failed = true;
    onError(error);
  };
  for (const sourceId of uniqueIds) {
    const req = originals.get(sourceId);
    req.onerror = () => reportError(req.error);
    req.onsuccess = () => {
      if (failed) return;
      if (req.result) found.set(sourceId, req.result);
      remaining -= 1;
      if (remaining !== 0) return;
      try {
        onReady(found);
      } catch (error) {
        reportError(error);
      }
    };
  }
}

function readTailsInTx(docs, docIds, onReady, onError) {
  const uniqueIds = [...new Set(docIds)].filter((docId) => typeof docId === 'string' && docId.length > 0);
  const tails = new Map();
  if (uniqueIds.length === 0) {
    onReady(tails);
    return;
  }
  let remaining = uniqueIds.length;
  let failed = false;
  const reportError = (error) => {
    if (failed) return;
    failed = true;
    onError(error);
  };
  for (const docId of uniqueIds) {
    const req = docs.get(tailKey(docId));
    req.onerror = () => reportError(req.error);
    req.onsuccess = () => {
      if (failed) return;
      tails.set(docId, req.result);
      remaining -= 1;
      if (remaining !== 0) return;
      try {
        onReady(tails);
      } catch (error) {
        reportError(error);
      }
    };
  }
}

function clonePagesSources(pages, sourceIdsToClone, loadedSources, makeId) {
  const cloneSet = new Set(sourceIdsToClone);
  const remappedSources = new Map();
  const pageSources = new Map();
  const clonedSources = [];
  for (const page of pages) {
    const sourceId = page?.sourceId;
    if (!sourceId || !cloneSet.has(sourceId)) continue;
    if (!remappedSources.has(sourceId)) {
      const original = loadedSources.get(sourceId);
      if (original) {
        const copyId = makeId();
        remappedSources.set(sourceId, copyId);
        clonedSources.push({ ...original, id: copyId });
      }
    }
    if (!remappedSources.has(sourceId) && page.image && !pageSources.has(page.id)) {
      const copyId = makeId();
      pageSources.set(page.id, copyId);
      clonedSources.push({
        id: copyId,
        blob: page.image,
        settings: { mode: 'document', corners: DEFAULT_CORNERS, split: null, straighten: true, filter: 'color', turns: 0, erasures: [] },
      });
    }
  }
  const remappedPages = pages.map((page) => {
    const nextSourceId = pageSources.get(page.id) ?? remappedSources.get(page.sourceId);
    return nextSourceId ? { ...page, sourceId: nextSourceId } : { ...page };
  });
  return { pages: remappedPages, clonedSources };
}

function writeManyInDb(db, ensureOpen, stores, checks, enqueue) {
  return new Promise((resolve, reject) => {
    ensureOpen();
    const tx = db.transaction(stores, 'readwrite');
    let failure;
    let failed = false;
    const fail = (error) => {
      if (failed) return;
      failed = true;
      failure = error;
      try {
        tx.abort();
      } catch {}
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(failure ?? tx.error ?? new Error('저장이 취소됐어요.'));
    const summariesStore = tx.objectStore('summaries');
    if (checks.length === 0) {
      try {
        enqueue(tx, new Map(), fail);
      } catch (error) {
        fail(error);
      }
      return;
    }
    const currents = new Map();
    let remaining = checks.length;
    for (const check of checks) {
      const req = summariesStore.get(check.id);
      req.onerror = () => fail(req.error);
      req.onsuccess = () => {
        if (failed) return;
        try {
          const current = req.result;
          const revision = current ? current.revision ?? 0 : undefined;
          if (revision !== check.revision) {
            throw new LibraryConflictError(current ? LIBRARY_CONFLICT_CHANGED_MESSAGE : LIBRARY_CONFLICT_DELETED_MESSAGE, {
              docId: check.id,
              code: current ? 'changed' : 'deleted',
            });
          }
          currents.set(check.id, current);
          remaining -= 1;
          if (remaining === 0) enqueue(tx, currents, fail);
        } catch (error) {
          fail(error);
        }
      };
    }
  });
}

export async function openLibrary({ onBlocked, onChange, onVersionChange } = {}) {
  const request = indexedDB.open('skunk-scan', 3);
  request.onupgradeneeded = ({ oldVersion }) => {
    if (oldVersion >= 2) return;
    const db = request.result;
    const summaries = db.createObjectStore('summaries', { keyPath: 'id' });
    if (oldVersion === 0) {
      db.createObjectStore('documents', { keyPath: 'id' });
      db.createObjectStore('sources', { keyPath: 'id' });
    } else {
      const migration = request.transaction.objectStore('documents').openCursor();
      migration.onsuccess = () => {
        const cursor = migration.result;
        if (!cursor) return;
        summaries.put(summarize(cursor.value));
        cursor.continue();
      };
    }
  };
  request.onblocked = () => {
    onBlocked?.();
  };
  const db = await result(request);
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(LIBRARY_CHANGE_CHANNEL) : null;
  channel?.unref?.();
  const notifyChange = (change) => {
    try {
      channel?.postMessage({ type: 'library-changed', ...change });
    } catch {
    }
  };
  channel?.addEventListener('message', ({ data }) => {
    if (data?.type === 'library-changed') onChange?.(data);
  });
  let closed = false;

  function ensureOpen() {
    if (!closed) return;
    const error = new Error(LIBRARY_CLOSED_MESSAGE);
    error.name = 'InvalidStateError';
    throw error;
  }

  db.onversionchange = () => {
    if (closed) return;
    closed = true;
    channel?.close();
    db.close();
    try {
      onVersionChange?.();
    } catch {
    }
  };

  function read(store, key) {
    ensureOpen();
    const data = db.transaction(store).objectStore(store);
    return result(data.get(key));
  }

  function write(stores, doc, enqueue) {
    return new Promise((resolve, reject) => {
      ensureOpen();
      const tx = db.transaction(stores, 'readwrite');
      let failure;
      let failed = false;
      const fail = (error) => {
        if (failed) return;
        failed = true;
        failure = error;
        try {
          tx.abort();
        } catch {}
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(failure ?? tx.error ?? new Error('저장이 취소됐어요.'));
      // The summary holds the same revision without reading the stored page images.
      const check = tx.objectStore('summaries').get(doc.id);
      check.onsuccess = () => {
        try {
          const current = check.result;
          const revision = current ? current.revision ?? 0 : undefined;
          if (revision !== doc.revision) {
            throw new LibraryConflictError(current ? LIBRARY_CONFLICT_CHANGED_MESSAGE : LIBRARY_CONFLICT_DELETED_MESSAGE, {
              docId: doc.id,
              code: current ? 'changed' : 'deleted',
            });
          }
          enqueue(tx, current, fail);
        } catch (error) {
          fail(error);
        }
      };
    });
  }

  return {
    list: () => {
      ensureOpen();
      return result(db.transaction('summaries').objectStore('summaries').getAll());
    },
    async get(id) {
      ensureOpen();
      const tx = db.transaction(['documents', 'summaries']);
      const docs = tx.objectStore('documents');
      const [doc, tail, summary] = await Promise.all([
        result(docs.get(id)),
        result(docs.get(tailKey(id))),
        result(tx.objectStore('summaries').get(id)),
      ]);
      if (!doc) return undefined;
      const requests = [];
      for (const pageId of tail?.pageIds ?? []) requests.push(result(docs.get(pageKey(id, pageId))));
      for (let seq = 0; seq < (tail?.count ?? 0); seq += 1) requests.push(result(docs.get(orderKey(id, seq))));
      const pageRecords = requests.length ? await Promise.all(requests) : [];
      const pages = pageRecords.length
        ? [...doc.pages, ...pageRecords.filter(Boolean).map((record) => record.page)]
        : doc.pages;
      const revision = summary?.revision ?? tail?.revision ?? doc.revision ?? 0;
      const updatedAt = Math.max(doc.updatedAt ?? 0, tail?.updatedAt ?? 0, summary?.updatedAt ?? 0);
      return { ...doc, title: summary?.title ?? doc.title, pages, updatedAt, revision };
    },
    source: (id) => read('sources', id),
    async sources(ids) {
      ensureOpen();
      const uniqueIds = [...new Set(ids)].filter((id) => typeof id === 'string' && id.length > 0);
      const records = new Map();
      if (uniqueIds.length === 0) return records;
      const store = db.transaction('sources').objectStore('sources');
      const fetched = await Promise.all(uniqueIds.map((id) => result(store.get(id))));
      for (let index = 0; index < uniqueIds.length; index += 1) {
        if (fetched[index]) records.set(uniqueIds[index], fetched[index]);
      }
      return records;
    },
    async save(doc, { source, sources = [], removedSources = [] } = {}) {
      const next = { ...doc, revision: (doc.revision ?? 0) + 1 };
      const summary = summarize(next);
      const allSources = source ? [source, ...sources] : [...sources];
      const stores = ['documents', 'summaries'];
      if (allSources.length || removedSources.length) stores.push('sources');
      await write(stores, doc, (tx, _current, fail) => {
        const docs = tx.objectStore('documents');
        const tailReq = docs.get(tailKey(doc.id));
        tailReq.onsuccess = () => {
          try {
            deleteIncremental(docs, doc.id, tailReq.result);
            docs.put(next);
            tx.objectStore('summaries').put(storedSummary(summary));
            if (stores.length === 3) {
              const originals = tx.objectStore('sources');
              for (const item of allSources) originals.put(item);
              for (const id of removedSources) originals.delete(id);
            }
          } catch (error) {
            fail(error);
          }
        };
      });
      notifyChange({ docId: doc.id, revision: next.revision, deleted: false });
      return { doc: next, summary };
    },
    async appendPages(doc, pages, { source } = {}) {
      const updatedAt = doc.updatedAt ?? Date.now();
      const nextRevision = (doc.revision ?? 0) + 1;
      const stores = ['documents', 'summaries'];
      if (source) stores.push('sources');
      let summary;
      await write(stores, doc, (tx, current, fail) => {
        const docs = tx.objectStore('documents');
        const added = collectOcrPages(pages);
        const ocrTexts = current ? [...(current.ocrTexts ?? current.ocrPages?.map((page) => page.text) ?? [])] : [];
        ocrTexts.push(...added.ocrTexts);
        summary = {
          id: doc.id,
          title: doc.title,
          updatedAt,
          pageCount: (current?.pageCount ?? 0) + pages.length,
          ocrTexts,
          revision: nextRevision,
        };
        const coverThumbnail = current?.coverThumbnail
          ?? ((current?.pageCount ?? 0) === 0 ? (pages[0]?.thumbnail ?? null) : null);
        if (coverThumbnail) summary.coverThumbnail = coverThumbnail;
        else summary.cover = current?.cover ?? pages[0]?.image ?? null;
        if (!current || current.ocrPages) {
          const offset = current?.pageCount ?? 0;
          summary.ocrPages = [...(current?.ocrPages ?? []), ...added.ocrPages.map((page) => ({ ...page, number: page.number + offset }))];
        }
        // Tail keeps only a count. Each new page is its own ordered record,
        // so an append rewrites a fixed-size index instead of every page id.
        const putIncremental = (start) => {
          docs.put({ id: tailKey(doc.id), count: start + pages.length, updatedAt, revision: nextRevision });
          pages.forEach((page, index) => docs.put({ id: orderKey(doc.id, start + index), page }));
          tx.objectStore('summaries').put(storedSummary(summary));
          if (source) tx.objectStore('sources').put(source);
        };
        const appendFrom = (tail) => {
          const start = tail?.count ?? 0;
          const legacyIds = tail?.pageIds ?? [];
          if (legacyIds.length === 0) {
            putIncremental(start);
            return;
          }
          // The previous commit on this branch stored every page id on the tail.
          // Move those records once so later appends do not rewrite the list.
          let remaining = legacyIds.length;
          legacyIds.forEach((pageId, index) => {
            const req = docs.get(pageKey(doc.id, pageId));
            req.onsuccess = () => {
              try {
                const record = req.result;
                if (record?.page) docs.put({ id: orderKey(doc.id, start + index), page: record.page });
                docs.delete(pageKey(doc.id, pageId));
                remaining -= 1;
                if (remaining === 0) putIncremental(start + legacyIds.length);
              } catch (error) {
                fail(error);
              }
            };
          });
        };
        if (!current) {
          docs.put({
            id: doc.id,
            title: doc.title,
            createdAt: doc.createdAt ?? updatedAt,
            updatedAt,
            revision: nextRevision,
            pages: [],
          });
          putIncremental(0);
          return;
        }
        const tailReq = docs.get(tailKey(doc.id));
        tailReq.onsuccess = () => {
          try {
            appendFrom(tailReq.result);
          } catch (error) {
            fail(error);
          }
        };
      });
      notifyChange({ docId: doc.id, revision: nextRevision, deleted: false });
      return { doc: { ...doc, updatedAt, revision: nextRevision }, summary };
    },
    async renameDocument(doc, title, updatedAt = Date.now()) {
      const nextRevision = (doc.revision ?? 0) + 1;
      let summary;
      await write(['documents', 'summaries'], doc, (tx, current, fail) => {
        const docs = tx.objectStore('documents');
        const mainReq = docs.get(doc.id);
        mainReq.onerror = () => fail(mainReq.error);
        mainReq.onsuccess = () => {
          try {
            if (!current) {
              throw new LibraryConflictError(LIBRARY_CONFLICT_DELETED_MESSAGE, { docId: doc.id, code: 'deleted' });
            }
            summary = storedSummary({ ...current, title, updatedAt, revision: nextRevision });
            tx.objectStore('summaries').put(summary);
            if (mainReq.result) docs.put({ ...mainReq.result, title, updatedAt, revision: nextRevision });
          } catch (error) {
            fail(error);
          }
        };
      });
      notifyChange({ docId: doc.id, revision: nextRevision, deleted: false });
      return { doc: { ...doc, title, updatedAt, revision: nextRevision }, summary };
    },
    async updatePageTexts(doc, pages, updatedAt = Date.now()) {
      if (!Array.isArray(doc.pages) || !Array.isArray(pages)) {
        throw new Error('문서를 불러온 뒤 다시 시도해 주세요. 기존 문서는 그대로 있어요.');
      }
      const indexById = new Map(doc.pages.map((page, index) => [page.id, index]));
      const updatedById = new Map();
      for (const page of pages) {
        if (!page || !indexById.has(page.id) || updatedById.has(page.id)) {
          throw new Error('페이지를 찾지 못했어요. 기존 문서는 그대로 있어요.');
        }
        updatedById.set(page.id, page);
      }
      if (updatedById.size === 0) {
        throw new Error('바꾸려는 페이지가 없어요. 기존 문서는 그대로 있어요.');
      }
      const orderedPages = doc.pages.map((page) => updatedById.get(page.id) ?? page);
      const nextRevision = (doc.revision ?? 0) + 1;
      let summary;
      await write(['documents', 'summaries'], doc, (tx, current, fail) => {
        const docs = tx.objectStore('documents');
        readMainAndTail(docs, doc.id, (mainRecord, tailRecord) => {
          const { layout, prefixLength } = readStoredLayoutOrThrow(doc, current, mainRecord, tailRecord);
          let nextInline = null;
          for (const page of updatedById.values()) {
            const index = indexById.get(page.id);
            if (index < layout.inlineIds.length) {
              nextInline ??= [...mainRecord.pages];
              nextInline[index] = page;
            } else if (index < prefixLength) {
              docs.put({ id: pageKey(doc.id, page.id), page });
            } else {
              docs.put({ id: orderKey(doc.id, index - prefixLength), page });
            }
          }
          if (nextInline) {
            docs.put({ ...mainRecord, pages: nextInline, updatedAt, revision: nextRevision });
          } else if (mainRecord && layout.inlineIds.length === 0) {
            docs.put({ ...mainRecord, updatedAt, revision: nextRevision });
          }
          summary = refreshedSummary(current, {
            title: current.title ?? doc.title,
            updatedAt,
            revision: nextRevision,
            pages: orderedPages,
          });
          tx.objectStore('summaries').put(summary);
        }, fail);
      });
      notifyChange({ docId: doc.id, revision: nextRevision, deleted: false });
      return { doc: { ...doc, pages: orderedPages, updatedAt, revision: nextRevision }, summary };
    },
    async reorderPages(doc, pageIds, updatedAt = Date.now()) {
      if (!Array.isArray(doc.pages)
        || !Array.isArray(pageIds)
        || pageIds.length !== doc.pages.length
        || !sameIdSet(pageIds, doc.pages.map((page) => page.id))) {
        throw new Error('페이지 순서를 바꿀 수 없어요. 기존 순서는 그대로 있어요.');
      }
      const pageById = new Map(doc.pages.map((page) => [page.id, page]));
      const orderedPages = pageIds.map((pageId) => pageById.get(pageId));
      const nextRevision = (doc.revision ?? 0) + 1;
      let summary;
      await write(['documents', 'summaries'], doc, (tx, current, fail) => {
        const docs = tx.objectStore('documents');
        readMainAndTail(docs, doc.id, (mainRecord, tailRecord) => {
          const { layout, prefixLength } = readStoredLayoutOrThrow(doc, current, mainRecord, tailRecord);
          const oldOrderIds = doc.pages.slice(prefixLength).map((page) => page.id);
          const newInlineIds = pageIds.slice(0, layout.inlineIds.length);
          const newLegacyIds = pageIds.slice(layout.inlineIds.length, prefixLength);
          const newOrderIds = pageIds.slice(prefixLength);
          if (sameIdSet(newInlineIds, layout.inlineIds) && sameIdSet(newLegacyIds, layout.legacyIds)) {
            if (!sameIdSequence(newInlineIds, layout.inlineIds)) {
              docs.put({
                ...mainRecord,
                pages: newInlineIds.map((pageId) => pageById.get(pageId)),
                updatedAt,
                revision: nextRevision,
              });
            }
            if (!sameIdSequence(newLegacyIds, layout.legacyIds)) {
              docs.put({ ...tailRecord, pageIds: newLegacyIds, updatedAt, revision: nextRevision });
            }
            newOrderIds.forEach((pageId, seq) => {
              if (pageId !== oldOrderIds[seq]) docs.put({ id: orderKey(doc.id, seq), page: pageById.get(pageId) });
            });
          } else {
            if (mainRecord) {
              docs.put({ ...mainRecord, pages: [], updatedAt, revision: nextRevision });
            } else {
              docs.put({
                id: doc.id,
                title: doc.title,
                createdAt: doc.createdAt ?? updatedAt,
                updatedAt,
                revision: nextRevision,
                pages: [],
              });
            }
            for (const pageId of layout.legacyIds) docs.delete(pageKey(doc.id, pageId));
            docs.put({ id: tailKey(doc.id), count: orderedPages.length, updatedAt, revision: nextRevision });
            orderedPages.forEach((page, seq) => {
              if (seq < oldOrderIds.length && oldOrderIds[seq] === page.id) return;
              docs.put({ id: orderKey(doc.id, seq), page });
            });
          }
          summary = refreshedSummary(current, {
            title: current.title ?? doc.title,
            updatedAt,
            revision: nextRevision,
            pages: orderedPages,
            rebuildCover: pageIds[0] !== doc.pages[0]?.id,
          });
          tx.objectStore('summaries').put(summary);
        }, fail);
      });
      notifyChange({ docId: doc.id, revision: nextRevision, deleted: false });
      return { doc: { ...doc, pages: orderedPages, updatedAt, revision: nextRevision }, summary };
    },
    async restore(entries) {
      ensureOpen();
      for (const entry of entries ?? []) {
        const doc = entry?.doc;
        if (!isSafeId(doc?.id)) throw new Error('백업 파일이 손상되어 복원할 수 없어요. 기존 문서는 그대로 있어요.');
        for (const source of entry?.sources ?? []) {
          if (!isSafeId(source?.id)) throw new Error('백업 파일이 손상되어 복원할 수 없어요. 기존 문서는 그대로 있어요.');
        }
        for (const page of doc.pages ?? []) {
          if (!isSafeId(page?.id) || !isSafeId(page?.sourceId)) throw new Error('백업 파일이 손상되어 복원할 수 없어요. 기존 문서는 그대로 있어요.');
        }
      }
      const prepared = (entries ?? []).map(({ doc, sources = [] }) => {
        const revision = Number.isInteger(doc.revision) && doc.revision > 0 ? doc.revision : 1;
        const next = { ...doc, revision };
        return { doc: next, summary: summarize(next), sources };
      });
      const sourcesById = new Map();
      for (const item of prepared) {
        for (const source of item.sources) {
          if (!sourcesById.has(source.id)) sourcesById.set(source.id, source);
        }
      }
      if (!prepared.length) throw new Error('복원할 문서가 없어요. 기존 문서는 그대로 있어요.');
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['documents', 'summaries', 'sources'], 'readwrite');
        let failure;
        const fail = (error) => {
          if (failure) return;
          failure = error;
          try {
            tx.abort();
          } catch {}
        };
        tx.oncomplete = () => {
          for (const item of prepared) notifyChange({ docId: item.doc.id, revision: item.doc.revision, deleted: false });
          resolve(prepared.map((item) => item.summary));
        };
        tx.onabort = () => reject(failure ?? tx.error ?? new Error('복원하지 못했어요. 기존 문서는 그대로 있어요.'));
        const docs = tx.objectStore('documents');
        const summariesStore = tx.objectStore('summaries');
        const originals = tx.objectStore('sources');
        const sourceIds = [...sourcesById.keys()];
        const docConflicts = new Array(prepared.length).fill(false);
        const sourceConflicts = new Array(sourceIds.length).fill(false);
        let pending = prepared.length * 3 + sourceIds.length;
        const finishCheck = () => {
          if (failure) return;
          pending -= 1;
          if (pending > 0) return;
          try {
            for (let index = 0; index < prepared.length; index += 1) {
              if (docConflicts[index]) {
                throw new Error(`이미 보관함에 있는 문서라 복원하지 않았어요. ‘${prepared[index].doc.title}’은(는) 기존 문서 그대로 있어요.`);
              }
            }
            for (let index = 0; index < sourceIds.length; index += 1) {
              if (sourceConflicts[index]) {
                throw new Error('이미 보관함에 있는 원본 사진이 있어 복원하지 않았어요. 기존 문서는 그대로 있어요.');
              }
            }
            for (const item of prepared) {
              docs.put(item.doc);
              summariesStore.put(storedSummary(item.summary));
            }
            for (const source of sourcesById.values()) originals.put(source);
          } catch (error) {
            fail(error);
          }
        };
        const watchKey = (request, onFound) => {
          request.onerror = () => fail(request.error ?? new Error('복원하지 못했어요. 기존 문서는 그대로 있어요.'));
          request.onsuccess = () => {
            if (failure) return;
            if (request.result !== undefined) onFound();
            finishCheck();
          };
        };
        try {
          for (let index = 0; index < prepared.length; index += 1) {
            const docId = prepared[index].doc.id;
            const markDocConflict = () => {
              docConflicts[index] = true;
            };
            watchKey(summariesStore.getKey(docId), markDocConflict);
            watchKey(docs.getKey(docId), markDocConflict);
            watchKey(docs.getKey(IDBKeyRange.bound(`${docId}\0`, `${docId}\u0001`, false, true)), markDocConflict);
          }
          for (let index = 0; index < sourceIds.length; index += 1) {
            watchKey(originals.getKey(sourceIds[index]), () => {
              sourceConflicts[index] = true;
            });
          }
        } catch (error) {
          fail(error);
        }
      });
    },
    setCoverThumbnail(id, revision, thumbnail) {
      if (!thumbnail) return Promise.resolve(false);
      return write(['summaries'], { id, revision }, (tx, _current, fail) => {
        const summariesStore = tx.objectStore('summaries');
        const request = summariesStore.get(id);
        request.onerror = () => fail(request.error);
        request.onsuccess = () => {
          try {
            const current = request.result;
            if (!current || current.coverThumbnail) return;
            const { cover, ...rest } = current;
            summariesStore.put(storedSummary({ ...rest, coverThumbnail: thumbnail }));
          } catch (error) {
            fail(error);
          }
        };
      }).then(() => true);
    },
    setPageThumbnails(id, revision, thumbnails) {
      const entries = thumbnails instanceof Map
        ? [...thumbnails.entries()]
        : Object.entries(thumbnails ?? {});
      const pending = new Map(entries.filter(([pageId, thumbnail]) => pageId && thumbnail));
      if (pending.size === 0) return Promise.resolve(false);
      let changed = false;
      return write(['documents', 'summaries'], { id, revision }, (tx, _current, fail) => {
        const docs = tx.objectStore('documents');
        readMainAndTail(docs, id, (mainRecord, tailRecord) => {
          if (!mainRecord) return;
          const matched = new Set();
          if (Array.isArray(mainRecord.pages)) {
            let nextInline = null;
            for (let index = 0; index < mainRecord.pages.length; index += 1) {
              const page = mainRecord.pages[index];
              if (!page || !pending.has(page.id)) continue;
              matched.add(page.id);
              if (page.thumbnail) continue;
              nextInline ??= [...mainRecord.pages];
              nextInline[index] = { ...page, thumbnail: pending.get(page.id) };
            }
            if (nextInline) {
              changed = true;
              docs.put({ ...mainRecord, pages: nextInline });
            }
          }
          for (const pageId of tailRecord?.pageIds ?? []) {
            if (!pending.has(pageId) || matched.has(pageId)) continue;
            matched.add(pageId);
            const req = docs.get(pageKey(id, pageId));
            req.onerror = () => fail(req.error);
            req.onsuccess = () => {
              try {
                const record = req.result;
                if (!record?.page || record.page.thumbnail) return;
                changed = true;
                docs.put({ ...record, page: { ...record.page, thumbnail: pending.get(pageId) } });
              } catch (error) {
                fail(error);
              }
            };
          }
          if (matched.size < pending.size && (tailRecord?.count ?? 0) > 0) {
            for (let seq = 0; seq < tailRecord.count; seq += 1) {
              const req = docs.get(orderKey(id, seq));
              req.onerror = () => fail(req.error);
              req.onsuccess = () => {
                try {
                  const record = req.result;
                  const page = record?.page;
                  if (!page || page.thumbnail || !pending.has(page.id)) return;
                  changed = true;
                  docs.put({ ...record, page: { ...page, thumbnail: pending.get(page.id) } });
                } catch (error) {
                  fail(error);
                }
              };
            }
          }
        }, fail);
      }).then(() => changed);
    },
    async mergeDocuments(sourceDocs, { title, keepSources = false, id: newDocId, updatedAt = Date.now(), makeId = createId } = {}) {
      const normalizedTitle = String(title ?? '').trim();
      if (!normalizedTitle) {
        throw new Error('합칠 문서 이름을 입력해 주세요. 기존 문서는 그대로 있어요.');
      }
      if (!Array.isArray(sourceDocs) || sourceDocs.length < 2) {
        throw new Error('합칠 문서를 2개 이상 선택해 주세요. 기존 문서는 그대로 있어요.');
      }
      const seenDocIds = new Set();
      for (const doc of sourceDocs) {
        if (!doc?.id || seenDocIds.has(doc.id) || !Array.isArray(doc.pages)) {
          throw new Error('합칠 문서 정보를 확인할 수 없어요. 기존 문서는 그대로 있어요.');
        }
        seenDocIds.add(doc.id);
      }
      const mergedId = newDocId ?? makeId();
      if (!isSafeId(mergedId) || seenDocIds.has(mergedId)) {
        throw new Error('새 문서 식별자를 만들지 못했어요. 기존 문서는 그대로 있어요.');
      }
      const rawPages = [];
      const seenPageIds = new Set();
      for (const doc of sourceDocs) {
        for (const page of doc.pages) {
          const nextPageId = keepSources || seenPageIds.has(page.id) ? makeId() : page.id;
          seenPageIds.add(nextPageId);
          rawPages.push(nextPageId === page.id ? { ...page } : { ...page, id: nextPageId });
        }
      }
      const checks = [
        { id: mergedId, revision: undefined },
        ...sourceDocs.map((doc) => ({ id: doc.id, revision: doc.revision ?? 0 })),
      ];
      let mergedDoc;
      let mergedSummary;
      await writeManyInDb(db, ensureOpen, ['documents', 'summaries', 'sources'], checks, (tx, _currents, fail) => {
        const docs = tx.objectStore('documents');
        const summariesStore = tx.objectStore('summaries');
        const originals = tx.objectStore('sources');
        const sourceIdsToClone = keepSources
          ? [...new Set(rawPages.map((page) => page.sourceId).filter(Boolean))]
          : [];
        const docIdsForTails = keepSources ? [] : sourceDocs.map((doc) => doc.id);
        readTailsInTx(docs, docIdsForTails, (tails) => {
          readSourcesInTx(originals, sourceIdsToClone, (loadedSources) => {
            const { pages: finalPages, clonedSources } = keepSources
              ? clonePagesSources(rawPages, sourceIdsToClone, loadedSources, makeId)
              : { pages: rawPages, clonedSources: [] };
            mergedDoc = {
              id: mergedId,
              title: normalizedTitle,
              createdAt: updatedAt,
              updatedAt,
              revision: 1,
              pages: finalPages,
            };
            mergedSummary = summarize(mergedDoc);
            docs.put(mergedDoc);
            summariesStore.put(storedSummary(mergedSummary));
            for (const source of clonedSources) originals.put(source);
            if (!keepSources) {
              for (const doc of sourceDocs) {
                deleteIncremental(docs, doc.id, tails.get(doc.id));
                docs.delete(doc.id);
                for (const page of doc.pages) docs.delete(pageKey(doc.id, page.id));
                summariesStore.delete(doc.id);
              }
            }
          }, fail);
        }, fail);
      });
      notifyChange({ docId: mergedDoc.id, revision: mergedDoc.revision, deleted: false });
      const removedDocIds = [];
      if (!keepSources) {
        for (const doc of sourceDocs) {
          removedDocIds.push(doc.id);
          notifyChange({ docId: doc.id, revision: (doc.revision ?? 0) + 1, deleted: true });
        }
      }
      return { doc: mergedDoc, summary: mergedSummary, removedDocIds };
    },
    async movePagesBetweenDocuments(sourceDoc, targetDoc, pageIds, { updatedAt = Date.now(), deleteEmptySource = true, makeId = createId } = {}) {
      if (!sourceDoc?.id || !targetDoc?.id || sourceDoc.id === targetDoc.id
        || !Array.isArray(sourceDoc.pages) || !Array.isArray(targetDoc.pages)) {
        throw new Error('페이지를 이동할 문서를 확인할 수 없어요. 기존 문서는 그대로 있어요.');
      }
      const uniquePageIds = [...new Set(pageIds ?? [])];
      if (!uniquePageIds.length) {
        throw new Error('이동할 페이지를 선택해 주세요. 기존 문서는 그대로 있어요.');
      }
      const sourcePageIds = new Set(sourceDoc.pages.map((page) => page.id));
      if (uniquePageIds.some((pageId) => !sourcePageIds.has(pageId))) {
        throw new Error('이동할 페이지를 찾지 못했어요. 기존 문서는 그대로 있어요.');
      }
      const moveSet = new Set(uniquePageIds);
      const movedPages = sourceDoc.pages.filter((page) => moveSet.has(page.id));
      const remainingPages = sourceDoc.pages.filter((page) => !moveSet.has(page.id));
      const remainingSourceIds = new Set(remainingPages.map((page) => page.sourceId).filter(Boolean));
      const sharedSourceIds = [...new Set(
        movedPages.map((page) => page.sourceId).filter((sourceId) => sourceId && remainingSourceIds.has(sourceId)),
      )];
      const sourceDeleted = remainingPages.length === 0 && deleteEmptySource;
      const targetPageIds = new Set(targetDoc.pages.map((page) => page.id));
      const checks = [
        { id: sourceDoc.id, revision: sourceDoc.revision ?? 0 },
        { id: targetDoc.id, revision: targetDoc.revision ?? 0 },
      ];
      let nextSource = null;
      let nextSourceSummary = null;
      let nextTarget;
      let nextTargetSummary;
      let finalMovedPages = [];
      await writeManyInDb(db, ensureOpen, ['documents', 'summaries', 'sources'], checks, (tx, _currents, fail) => {
        const docs = tx.objectStore('documents');
        const summariesStore = tx.objectStore('summaries');
        const originals = tx.objectStore('sources');
        readTailsInTx(docs, [sourceDoc.id, targetDoc.id], (tails) => {
          readSourcesInTx(originals, sharedSourceIds, (loadedSources) => {
            const { pages: clonedMoved, clonedSources } = clonePagesSources(movedPages, sharedSourceIds, loadedSources, makeId);
            finalMovedPages = clonedMoved.map((page) => {
              if (!targetPageIds.has(page.id)) {
                targetPageIds.add(page.id);
                return page;
              }
              const nextPageId = makeId();
              targetPageIds.add(nextPageId);
              return { ...page, id: nextPageId };
            });
            for (const source of clonedSources) originals.put(source);
            deleteIncremental(docs, targetDoc.id, tails.get(targetDoc.id));
            nextTarget = {
              ...targetDoc,
              pages: [...targetDoc.pages, ...finalMovedPages],
              updatedAt,
              revision: (targetDoc.revision ?? 0) + 1,
            };
            nextTargetSummary = summarize(nextTarget);
            docs.put(nextTarget);
            summariesStore.put(storedSummary(nextTargetSummary));
            deleteIncremental(docs, sourceDoc.id, tails.get(sourceDoc.id));
            if (sourceDeleted) {
              docs.delete(sourceDoc.id);
              for (const page of sourceDoc.pages) docs.delete(pageKey(sourceDoc.id, page.id));
              summariesStore.delete(sourceDoc.id);
            } else {
              nextSource = {
                ...sourceDoc,
                pages: remainingPages,
                updatedAt,
                revision: (sourceDoc.revision ?? 0) + 1,
              };
              nextSourceSummary = summarize(nextSource);
              docs.put(nextSource);
              summariesStore.put(storedSummary(nextSourceSummary));
            }
          }, fail);
        }, fail);
      });
      notifyChange({ docId: nextTarget.id, revision: nextTarget.revision, deleted: false });
      notifyChange({
        docId: sourceDoc.id,
        revision: sourceDeleted ? (sourceDoc.revision ?? 0) + 1 : nextSource.revision,
        deleted: sourceDeleted,
      });
      return {
        sourceDoc: nextSource,
        sourceSummary: nextSourceSummary,
        sourceDeleted,
        targetDoc: nextTarget,
        targetSummary: nextTargetSummary,
        movedPages: finalMovedPages,
      };
    },
    async splitDocument(sourceDoc, pageIds, { title, id: newDocId, updatedAt = Date.now(), deleteEmptySource = true, makeId = createId } = {}) {
      const normalizedTitle = String(title ?? '').trim();
      if (!normalizedTitle) {
        throw new Error('새 문서 이름을 입력해 주세요. 기존 문서는 그대로 있어요.');
      }
      if (!sourceDoc?.id || !Array.isArray(sourceDoc.pages)) {
        throw new Error('분리할 문서를 확인할 수 없어요. 기존 문서는 그대로 있어요.');
      }
      const uniquePageIds = [...new Set(pageIds ?? [])];
      if (!uniquePageIds.length) {
        throw new Error('분리할 페이지를 선택해 주세요. 기존 문서는 그대로 있어요.');
      }
      const sourcePageIds = new Set(sourceDoc.pages.map((page) => page.id));
      if (uniquePageIds.some((pageId) => !sourcePageIds.has(pageId))) {
        throw new Error('분리할 페이지를 찾지 못했어요. 기존 문서는 그대로 있어요.');
      }
      const createdId = newDocId ?? makeId();
      if (!isSafeId(createdId) || createdId === sourceDoc.id) {
        throw new Error('새 문서 식별자를 만들지 못했어요. 기존 문서는 그대로 있어요.');
      }
      const splitSet = new Set(uniquePageIds);
      const splitPages = sourceDoc.pages.filter((page) => splitSet.has(page.id));
      const remainingPages = sourceDoc.pages.filter((page) => !splitSet.has(page.id));
      const remainingSourceIds = new Set(remainingPages.map((page) => page.sourceId).filter(Boolean));
      const sharedSourceIds = [...new Set(
        splitPages.map((page) => page.sourceId).filter((sourceId) => sourceId && remainingSourceIds.has(sourceId)),
      )];
      const sourceDeleted = remainingPages.length === 0 && deleteEmptySource;
      const checks = [
        { id: sourceDoc.id, revision: sourceDoc.revision ?? 0 },
        { id: createdId, revision: undefined },
      ];
      let nextSource = null;
      let nextSourceSummary = null;
      let createdDoc;
      let createdSummary;
      await writeManyInDb(db, ensureOpen, ['documents', 'summaries', 'sources'], checks, (tx, _currents, fail) => {
        const docs = tx.objectStore('documents');
        const summariesStore = tx.objectStore('summaries');
        const originals = tx.objectStore('sources');
        readTailsInTx(docs, [sourceDoc.id], (tails) => {
          readSourcesInTx(originals, sharedSourceIds, (loadedSources) => {
            const { pages: finalSplitPages, clonedSources } = clonePagesSources(splitPages, sharedSourceIds, loadedSources, makeId);
            for (const source of clonedSources) originals.put(source);
            createdDoc = {
              id: createdId,
              title: normalizedTitle,
              createdAt: updatedAt,
              updatedAt,
              revision: 1,
              pages: finalSplitPages,
            };
            createdSummary = summarize(createdDoc);
            docs.put(createdDoc);
            summariesStore.put(storedSummary(createdSummary));
            deleteIncremental(docs, sourceDoc.id, tails.get(sourceDoc.id));
            if (sourceDeleted) {
              docs.delete(sourceDoc.id);
              for (const page of sourceDoc.pages) docs.delete(pageKey(sourceDoc.id, page.id));
              summariesStore.delete(sourceDoc.id);
            } else {
              nextSource = {
                ...sourceDoc,
                pages: remainingPages,
                updatedAt,
                revision: (sourceDoc.revision ?? 0) + 1,
              };
              nextSourceSummary = summarize(nextSource);
              docs.put(nextSource);
              summariesStore.put(storedSummary(nextSourceSummary));
            }
          }, fail);
        }, fail);
      });
      notifyChange({ docId: createdDoc.id, revision: createdDoc.revision, deleted: false });
      notifyChange({
        docId: sourceDoc.id,
        revision: sourceDeleted ? (sourceDoc.revision ?? 0) + 1 : nextSource.revision,
        deleted: sourceDeleted,
      });
      return {
        sourceDoc: nextSource,
        sourceSummary: nextSourceSummary,
        sourceDeleted,
        createdDoc,
        createdSummary,
      };
    },
    async remove(doc) {
      await write(['documents', 'summaries', 'sources'], doc, (tx, _current, fail) => {
        const docs = tx.objectStore('documents');
        const tailReq = docs.get(tailKey(doc.id));
        tailReq.onsuccess = () => {
          try {
            deleteIncremental(docs, doc.id, tailReq.result);
            docs.delete(doc.id);
            for (const page of doc.pages) docs.delete(pageKey(doc.id, page.id));
            tx.objectStore('summaries').delete(doc.id);
            const originals = tx.objectStore('sources');
            for (const id of new Set(doc.pages.map((page) => page.sourceId))) originals.delete(id);
          } catch (error) {
            fail(error);
          }
        };
      });
      notifyChange({ docId: doc.id, revision: (doc.revision ?? 0) + 1, deleted: true });
    },
  };
}
