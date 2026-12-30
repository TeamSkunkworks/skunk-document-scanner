import { isSafeId } from '../ids.js';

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

function readTailsInTx(docs, docIds, tailKey, onReady, onError) {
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
        settings: { mode: 'document', corners: DEFAULT_CORNERS.map((corner) => ({ ...corner })), split: null, straighten: true, filter: 'color', turns: 0, erasures: [] },
      });
    }
  }
  const remappedPages = pages.map((page) => {
    const nextSourceId = pageSources.get(page.id) ?? remappedSources.get(page.sourceId);
    return nextSourceId ? { ...page, sourceId: nextSourceId } : { ...page };
  });
  return { pages: remappedPages, clonedSources };
}

export async function mergeDocumentsInLibrary(runtime, sourceDocs, { title, keepSources = false, id: newDocId, updatedAt = Date.now(), makeId = createId } = {}) {
  const { writeMany, notifyChange, summarize, storedSummary, deleteIncremental, tailKey, pageKey } = runtime;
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
  await writeMany(['documents', 'summaries', 'sources'], checks, (tx, _currents, fail) => {
    const docs = tx.objectStore('documents');
    const summariesStore = tx.objectStore('summaries');
    const originals = tx.objectStore('sources');
    const sourceIdsToClone = keepSources
      ? [...new Set(rawPages.map((page) => page.sourceId).filter(Boolean))]
      : [];
    const docIdsForTails = keepSources ? [] : sourceDocs.map((doc) => doc.id);
    readTailsInTx(docs, docIdsForTails, tailKey, (tails) => {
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
}

export async function movePagesBetweenDocumentsInLibrary(runtime, sourceDoc, targetDoc, pageIds, { updatedAt = Date.now(), deleteEmptySource = true, makeId = createId } = {}) {
  const { writeMany, notifyChange, summarize, storedSummary, deleteIncremental, tailKey, pageKey } = runtime;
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
  await writeMany(['documents', 'summaries', 'sources'], checks, (tx, _currents, fail) => {
    const docs = tx.objectStore('documents');
    const summariesStore = tx.objectStore('summaries');
    const originals = tx.objectStore('sources');
    readTailsInTx(docs, [sourceDoc.id, targetDoc.id], tailKey, (tails) => {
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
}

export async function splitDocumentInLibrary(runtime, sourceDoc, pageIds, { title, id: newDocId, updatedAt = Date.now(), deleteEmptySource = true, makeId = createId } = {}) {
  const { writeMany, notifyChange, summarize, storedSummary, deleteIncremental, tailKey, pageKey } = runtime;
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
  await writeMany(['documents', 'summaries', 'sources'], checks, (tx, _currents, fail) => {
    const docs = tx.objectStore('documents');
    const summariesStore = tx.objectStore('summaries');
    const originals = tx.objectStore('sources');
    readTailsInTx(docs, [sourceDoc.id], tailKey, (tails) => {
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
}
