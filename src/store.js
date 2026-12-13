function isSafeId(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0');
}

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

export function ocrMatches(summary, needle) {
  const foldedNeedle = foldOcrWhitespace(String(needle ?? '')).trim();
  if (!foldedNeedle) return false;
  if (Array.isArray(summary?.ocrPages) && summary.ocrPages.length > 0) {
    return summary.ocrPages.some((page) => normalizedOcr(page?.text).includes(foldedNeedle));
  }
  if (!Array.isArray(summary?.ocrTexts)) return false;
  return summary.ocrTexts.some((text) => normalizedOcr(text).includes(foldedNeedle));
}

export function searchExcerpts(summary, query) {
  const needle = normalizedOcr(query).trim();
  if (!needle || !summary?.ocrPages) return [];
  const hits = [];
  const extraHits = [];
  let total = 0;
  for (const page of summary.ocrPages) {
    const text = String(page.text ?? '');
    const at = normalizedOcr(text).indexOf(needle);
    if (at < 0) continue;
    total += 1;
    const entry = { pageId: page.id, pageNumber: page.number, excerpt: excerptFor(text, at, needle.length) };
    if (hits.length < SEARCH_EXCERPT_LIMIT) hits.push(entry);
    else extraHits.push(entry);
  }
  Object.defineProperty(hits, 'omittedCount', { value: Math.max(0, total - hits.length) });
  Object.defineProperty(hits, 'extraHits', { value: extraHits });
  return hits;
}

function summarize({ id, title, updatedAt, pages, revision = 0 }) {
  const { ocrTexts, ocrPages } = collectOcrPages(pages);
  return { id, title, updatedAt, pageCount: pages.length, cover: pages[0]?.image ?? null, ocrTexts, ocrPages, revision };
}

export async function openLibrary({ onBlocked } = {}) {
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
  db.onversionchange = () => db.close();

  function read(store, key) {
    const data = db.transaction(store).objectStore(store);
    return result(data.get(key));
  }

  function write(stores, doc, enqueue) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, 'readwrite');
      let failure;
      const fail = (error) => {
        failure = error;
        tx.abort();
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
            throw new Error(current
              ? '다른 탭에서 문서가 변경됐어요. 수정 내용을 따로 보관한 뒤 새로고침해 주세요.'
              : '다른 탭에서 문서가 삭제됐어요. 수정 내용을 따로 보관한 뒤 새로고침해 주세요.');
          }
          enqueue(tx, current, fail);
        } catch (error) {
          fail(error);
        }
      };
    });
  }

  return {
    list: () => result(db.transaction('summaries').objectStore('summaries').getAll()),
    async get(id) {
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
      return { ...doc, pages, updatedAt, revision };
    },
    source: (id) => read('sources', id),
    async save(doc, { source, removedSources = [] } = {}) {
      const next = { ...doc, revision: (doc.revision ?? 0) + 1 };
      const summary = summarize(next);
      const stores = ['documents', 'summaries'];
      if (source || removedSources.length) stores.push('sources');
      await write(stores, doc, (tx, _current, fail) => {
        const docs = tx.objectStore('documents');
        const tailReq = docs.get(tailKey(doc.id));
        tailReq.onsuccess = () => {
          try {
            deleteIncremental(docs, doc.id, tailReq.result);
            docs.put(next);
            tx.objectStore('summaries').put(summary);
            if (stores.length === 3) {
              const originals = tx.objectStore('sources');
              if (source) originals.put(source);
              for (const id of removedSources) originals.delete(id);
            }
          } catch (error) {
            fail(error);
          }
        };
      });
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
        const ocrTexts = current ? [...current.ocrTexts] : [];
        ocrTexts.push(...added.ocrTexts);
        summary = {
          id: doc.id,
          title: doc.title,
          updatedAt,
          pageCount: (current?.pageCount ?? 0) + pages.length,
          cover: current?.cover ?? pages[0]?.image ?? null,
          ocrTexts,
          revision: nextRevision,
        };
        if (!current || current.ocrPages) {
          const offset = current?.pageCount ?? 0;
          summary.ocrPages = [...(current?.ocrPages ?? []), ...added.ocrPages.map((page) => ({ ...page, number: page.number + offset }))];
        }
        // Tail keeps only a count. Each new page is its own ordered record,
        // so an append rewrites a fixed-size index instead of every page id.
        const putIncremental = (start) => {
          docs.put({ id: tailKey(doc.id), count: start + pages.length, updatedAt, revision: nextRevision });
          pages.forEach((page, index) => docs.put({ id: orderKey(doc.id, start + index), page }));
          tx.objectStore('summaries').put(summary);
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
      return { doc: { ...doc, updatedAt, revision: nextRevision }, summary };
    },
    async restore(entries) {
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
        tx.oncomplete = () => resolve(prepared.map((item) => item.summary));
        tx.onabort = () => reject(failure ?? tx.error ?? new Error('복원하지 못했어요. 기존 문서는 그대로 있어요.'));
        const summariesReq = tx.objectStore('summaries').getAllKeys();
        summariesReq.onerror = () => fail(summariesReq.error ?? new Error('복원하지 못했어요. 기존 문서는 그대로 있어요.'));
        summariesReq.onsuccess = () => {
          const existingIds = new Set((summariesReq.result ?? []).map(String));
          const docsReq = tx.objectStore('documents').getAllKeys();
          docsReq.onerror = () => fail(docsReq.error ?? new Error('복원하지 못했어요. 기존 문서는 그대로 있어요.'));
          docsReq.onsuccess = () => {
            const docKeys = (docsReq.result ?? []).map(String);
            const sourcesReq = tx.objectStore('sources').getAllKeys();
            sourcesReq.onerror = () => fail(sourcesReq.error ?? new Error('복원하지 못했어요. 기존 문서는 그대로 있어요.'));
            sourcesReq.onsuccess = () => {
              try {
                const existingSourceIds = new Set((sourcesReq.result ?? []).map(String));
                for (const item of prepared) {
                  if (existingIds.has(item.doc.id) || docKeys.some((key) => key === item.doc.id || key.startsWith(`${item.doc.id}\0`))) {
                    throw new Error(`이미 보관함에 있는 문서라 복원하지 않았어요. ‘${item.doc.title}’은(는) 기존 문서 그대로 있어요.`);
                  }
                }
                for (const sourceId of sourcesById.keys()) {
                  if (existingSourceIds.has(sourceId)) {
                    throw new Error('이미 보관함에 있는 원본 사진이 있어 복원하지 않았어요. 기존 문서는 그대로 있어요.');
                  }
                }
                const docs = tx.objectStore('documents');
                const summariesStore = tx.objectStore('summaries');
                for (const item of prepared) {
                  docs.put(item.doc);
                  summariesStore.put(item.summary);
                }
                const originals = tx.objectStore('sources');
                for (const source of sourcesById.values()) originals.put(source);
              } catch (error) {
                fail(error);
              }
            };
          };
        };
      });
    },
    remove(doc) {
      return write(['documents', 'summaries', 'sources'], doc, (tx, _current, fail) => {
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
    },
  };
}
