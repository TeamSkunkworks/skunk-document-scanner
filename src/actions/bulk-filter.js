import { FILTER_OPTIONS, filterLabel, loadDefaultFilter, normalizeFilter } from '../filters.js';
import { isLibraryConflict } from '../store.js';
import { announce, conflictPanelMarkup, createConflictController, dialogHeader, escape, handoffDialogFocus, message, openDialog, setBusy } from '../ui.js';
import { canvasBlob, decodeImage, thumbnailBlob } from '../vision/decode.js';
import { renderPages } from '../vision/render.js';

function createAbortError() {
  return new DOMException('색상 일괄 적용을 중단했어요.', 'AbortError');
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw createAbortError();
}

async function defaultThumbnailOrNull(canvas) {
  try {
    return await thumbnailBlob(canvas);
  } catch {
    return null;
  }
}

function defaultYieldTurn() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function releaseCanvases(canvases) {
  for (const canvas of canvases) {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

export async function applyBulkFilterToDocument({
  doc,
  targetFilter,
  loadSources,
  decode = decodeImage,
  render = renderPages,
  toBlob = canvasBlob,
  toThumbnail = defaultThumbnailOrNull,
  yieldTurn = defaultYieldTurn,
  signal,
  onProgress,
  excludeSourceIds,
}) {
  const normalizedTarget = normalizeFilter(targetFilter);
  const pages = Array.isArray(doc?.pages) ? doc.pages : [];
  const excluded = excludeSourceIds instanceof Set ? excludeSourceIds : new Set(excludeSourceIds ?? []);
  const pagesBySource = new Map();
  const uniqueSourceIds = [];

  for (const page of pages) {
    const sourceId = page?.sourceId;
    if (!sourceId || excluded.has(sourceId)) continue;
    let group = pagesBySource.get(sourceId);
    if (!group) {
      group = [];
      pagesBySource.set(sourceId, group);
      uniqueSourceIds.push(sourceId);
    }
    group.push(page);
  }

  if (!uniqueSourceIds.length) {
    return {
      nextDoc: doc,
      updatedSources: [],
      updatedSourceCount: 0,
      skippedSourceCount: 0,
      targetFilter: normalizedTarget,
    };
  }

  throwIfAborted(signal);
  const loadedSources = await loadSources(uniqueSourceIds);
  throwIfAborted(signal);

  const sourcesToUpdate = [];
  let skippedSourceCount = 0;

  for (const sourceId of uniqueSourceIds) {
    const source = loadedSources.get(sourceId);
    if (!source) {
      throw new Error('일부 원본 사진을 찾지 못해 색상을 변경할 수 없어요. 기존 문서는 그대로 있어요.');
    }
    if (normalizeFilter(source.settings?.filter) === normalizedTarget) {
      skippedSourceCount += 1;
      continue;
    }
    sourcesToUpdate.push(source);
  }

  if (!sourcesToUpdate.length) {
    return {
      nextDoc: doc,
      updatedSources: [],
      updatedSourceCount: 0,
      skippedSourceCount,
      targetFilter: normalizedTarget,
    };
  }

  const updatedPagesById = new Map();
  const updatedSources = [];
  const total = sourcesToUpdate.length;

  for (let index = 0; index < total; index += 1) {
    throwIfAborted(signal);
    const source = sourcesToUpdate[index];
    onProgress?.({ current: index + 1, total, sourceId: source.id });

    const nextSettings = {
      ...source.settings,
      filter: normalizedTarget,
    };
    const isBook = nextSettings.mode === 'book';
    const sourcePages = pagesBySource.get(source.id) ?? [];
    const neededSides = isBook
      ? [...new Set(sourcePages.map((page) => (page.side === 1 ? 1 : 0)))]
      : [0];

    const raw = await decode(source.blob, { allowOversizedResize: true });
    try {
      throwIfAborted(signal);
      let canvases = [];
      try {
        canvases = isBook
          ? render(raw, nextSettings, 2048, neededSides.length === 1 ? { onlySide: neededSides[0] } : undefined)
          : render(raw, nextSettings, 2048);
        for (const page of sourcePages) {
          throwIfAborted(signal);
          const sideIndex = isBook ? (page.side === 1 ? 1 : 0) : 0;
          const canvas = canvases[sideIndex];
          if (!canvas) {
            throw new Error('페이지를 다시 렌더링하지 못했어요. 기존 문서는 그대로 있어요.');
          }
          const thumbnail = await toThumbnail(canvas);
          const image = await toBlob(canvas);
          const nextPage = {
            ...page,
            image,
            width: canvas.width,
            height: canvas.height,
          };
          if (thumbnail) nextPage.thumbnail = thumbnail;
          else delete nextPage.thumbnail;
          updatedPagesById.set(page.id, nextPage);
        }
      } finally {
        releaseCanvases(canvases);
      }
    } finally {
      raw?.close?.();
    }

    updatedSources.push({
      ...source,
      settings: nextSettings,
    });

    await yieldTurn();
    throwIfAborted(signal);
  }

  const nextPages = pages.map((page) => updatedPagesById.get(page.id) ?? page);
  return {
    nextDoc: { ...doc, pages: nextPages },
    updatedSources,
    updatedSourceCount: updatedSources.length,
    skippedSourceCount,
    targetFilter: normalizedTarget,
  };
}

export function openBulkFilterDialog({
  initialFilter = 'auto',
  pageCount = 0,
  apply,
  reload,
  saveAsNew,
  onFinished,
}) {
  let selectedFilter = normalizeFilter(initialFilter);
  let running = false;
  let abortController = null;
  let finishedResult = null;
  let lastRendered = null;

  const dialog = openDialog('action-dialog bulk-filter-dialog', `
    ${dialogHeader('모든 페이지 색상', `${pageCount}장의 페이지에 같은 색상 보정을 적용합니다. 인식된 텍스트는 그대로 유지됩니다.`)}
    <div class="action-body">
      <fieldset class="export-scope" data-bulk-filter-group>
        <legend>적용할 색상</legend>
        <div class="bulk-filter-options">
          ${FILTER_OPTIONS.map((option) => `<label class="export-mode-option"><input type="radio" name="bulk-filter" value="${option.value}"${option.value === selectedFilter ? ' checked' : ''}><span>${escape(option.label)}</span></label>`).join('')}
        </div>
      </fieldset>
      <progress data-bulk-progress max="1" value="0" aria-label="색상 일괄 적용 진행률" hidden></progress>
      <p class="inline-message" role="status" aria-live="polite" aria-atomic="true" aria-busy="false" data-bulk-status></p>
      ${conflictPanelMarkup({
        fallbackMessage: '모든 페이지 색상을 저장하지 못했어요.',
      })}
    </div>
    <footer class="dialog-footer">
      <button type="button" class="button secondary" data-bulk-cancel>취소</button>
      <button type="button" class="button primary" data-bulk-apply>적용</button>
    </footer>`, () => {
    abortController?.abort();
    if (finishedResult) onFinished?.(finishedResult);
  });

  const filterGroup = dialog.querySelector('[data-bulk-filter-group]');
  const filterInputs = [...dialog.querySelectorAll('input[name="bulk-filter"]')];
  const progress = dialog.querySelector('[data-bulk-progress]');
  const status = dialog.querySelector('[data-bulk-status]');
  const cancelButton = dialog.querySelector('[data-bulk-cancel]');
  const applyButton = dialog.querySelector('[data-bulk-apply]');

  const conflict = createConflictController(dialog, {
    reload,
    saveAsNew,
    fallbackMessage: '모든 페이지 색상을 저장하지 못했어요.',
    onShow: () => {
      applyButton.hidden = true;
    },
    onClear: (restoreApply = true) => {
      if (restoreApply) applyButton.hidden = false;
    },
  });

  function setStatus(text, busyState = false) {
    status.setAttribute('aria-busy', String(busyState));
    status.textContent = text;
    if (text) announce(text);
  }

  function setRunningState(active) {
    running = active;
    setBusy(dialog, active);
    filterGroup.disabled = active;
    for (const input of filterInputs) input.disabled = active;
    applyButton.disabled = active;
    conflict.reapplyButton.disabled = active;
    conflict.preserveButton.disabled = active;
    conflict.cancelButton.disabled = active;
    progress.hidden = !active;
    if (active) {
      cancelButton.disabled = false;
      cancelButton.textContent = '적용 중단';
    } else {
      cancelButton.disabled = false;
      cancelButton.textContent = '취소';
    }
  }

  dialog.addEventListener('change', (event) => {
    if (event.target.name === 'bulk-filter') {
      const nextFilter = normalizeFilter(event.target.value);
      if (nextFilter !== selectedFilter) lastRendered = null;
      selectedFilter = nextFilter;
    }
  });

  cancelButton.addEventListener('click', () => {
    if (running) {
      if (!abortController || abortController.signal.aborted) return;
      cancelButton.disabled = true;
      cancelButton.textContent = '중단하는 중…';
      setStatus('색상 일괄 적용 중단을 요청했어요…', true);
      abortController.abort();
      return;
    }
    dialog.close();
  });

  async function runApply(existingFocus = null) {
    if (running) return;
    const active = dialog.contains(document.activeElement) ? document.activeElement : null;
    const finishFocus = existingFocus ?? handoffDialogFocus(dialog, active);
    const controller = new AbortController();
    abortController = controller;
    lastRendered = null;
    progress.value = 0;
    progress.max = 1;
    setRunningState(true);
    setStatus(`${filterLabel(selectedFilter)} 색상을 준비하고 있어요…`, true);
    try {
      const outcome = await apply(selectedFilter, {
        signal: controller.signal,
        onProgress({ current, total }) {
          progress.max = Math.max(1, total);
          progress.value = current;
          setStatus(`원본 사진 보정 중… ${current} / ${total}`, true);
        },
        onRendered(rendered) {
          lastRendered = rendered;
        },
      });
      finishedResult = {
        path: outcome.updatedSourceCount > 0 ? 'saved' : 'unchanged',
        filter: selectedFilter,
        updatedSourceCount: outcome.updatedSourceCount,
        skippedSourceCount: outcome.skippedSourceCount,
      };
      dialog.close();
    } catch (error) {
      if (error?.name === 'AbortError') {
        setStatus('색상 일괄 적용을 중단했어요. 문서는 바뀌지 않았어요.', false);
      } else if (isLibraryConflict(error) && (reload || saveAsNew)) {
        if (error.code !== 'deleted') lastRendered = null;
        conflict.show(error);
        setStatus('', false);
      } else {
        setStatus(message(error, '모든 페이지 색상을 적용하지 못했어요.'), false);
      }
    } finally {
      if (abortController === controller) abortController = null;
      setRunningState(false);
      if (dialog.open) {
        if (!conflict.isOpen()) applyButton.hidden = false;
        finishFocus?.(conflict.isOpen()
          ? conflict.primaryAction()
          : !applyButton.hidden && !applyButton.disabled
            ? applyButton
            : cancelButton);
      }
    }
  }

  applyButton.addEventListener('click', () => {
    void runApply();
  });

  conflict.cancelButton.addEventListener('click', () => {
    if (running) return;
    lastRendered = null;
    conflict.clear();
    setStatus('선택한 색상은 그대로 남아 있어요.', false);
    applyButton.focus();
  });

  conflict.reapplyButton.addEventListener('click', async () => {
    if (running || !conflict.current() || typeof reload !== 'function') return;
    const finishFocus = handoffDialogFocus(dialog, conflict.reapplyButton);
    setRunningState(true);
    progress.hidden = true;
    setStatus('최신 버전을 불러오는 중…', true);
    let failed = false;
    try {
      await reload();
    } catch (error) {
      failed = true;
      if (error?.code !== 'deleted') lastRendered = null;
      if (isLibraryConflict(error)) conflict.show(error);
      setStatus(message(error, '최신 버전을 불러오지 못했어요.'), false);
      return;
    } finally {
      setRunningState(false);
      if (failed && dialog.open) {
        if (!conflict.isOpen()) applyButton.hidden = false;
        finishFocus?.(conflict.isOpen() ? conflict.primaryAction() : applyButton);
      }
    }
    conflict.clear(false);
    await runApply(finishFocus);
  });

  conflict.preserveButton.addEventListener('click', async () => {
    if (running || !conflict.current() || typeof saveAsNew !== 'function') return;
    const finishFocus = handoffDialogFocus(dialog, conflict.preserveButton);
    const controller = new AbortController();
    const isDeletedConflict = conflict.current()?.code === 'deleted';
    const reusableRendered = isDeletedConflict && lastRendered && lastRendered.targetFilter === selectedFilter && lastRendered.updatedSourceCount > 0
      ? lastRendered
      : null;
    abortController = controller;
    setRunningState(true);
    setStatus('새 문서로 따로 저장하는 중…', true);
    try {
      await saveAsNew(selectedFilter, {
        rendered: reusableRendered,
        signal: controller.signal,
        onProgress({ current, total }) {
          progress.max = Math.max(1, total);
          progress.value = current;
          setStatus(`원본 사진 보정 중… ${current} / ${total}`, true);
        },
      });
      finishedResult = {
        path: 'preserved',
        filter: selectedFilter,
      };
      dialog.close();
    } catch (error) {
      if (error?.name === 'AbortError') {
        setStatus('새 문서 저장을 중단했어요. 원래 문서는 바뀌지 않았어요.', false);
      } else {
        if (isLibraryConflict(error)) conflict.show(error);
        setStatus(message(error, '새 문서로 따로 보관하지 못했어요.'), false);
      }
    } finally {
      if (abortController === controller) abortController = null;
      setRunningState(false);
      if (dialog.open) {
        if (!conflict.isOpen()) applyButton.hidden = false;
        finishFocus?.(!conflict.preserveButton.hidden ? conflict.preserveButton : conflict.isOpen() ? conflict.primaryAction() : applyButton);
      }
    }
  });
}

export function remapSourcesForNewDocument(doc, updatedSources, createId) {
  const remapped = new Map();
  const sources = [];
  for (const source of updatedSources) {
    if (!source) continue;
    const nextId = createId();
    remapped.set(source.id, nextId);
    sources.push({ ...source, id: nextId });
  }
  const pages = doc.pages.map((page) => {
    const nextSourceId = remapped.get(page.sourceId);
    return nextSourceId ? { ...page, sourceId: nextSourceId } : page;
  });
  return { nextDoc: { ...doc, pages }, sources, remapped };
}

export function launchBulkFilterWorkflow({
  doc,
  storage,
  loadSources,
  saveDoc,
  reloadDocument,
  saveAsNewDocument,
  createId,
  yieldTurn,
  onPreserved,
  onFinished,
}) {
  let live = doc;
  const runRender = (targetDoc, targetFilter, options) => applyBulkFilterToDocument({
    doc: targetDoc,
    targetFilter,
    loadSources,
    yieldTurn,
    signal: options?.signal,
    onProgress: options?.onProgress,
  });
  openBulkFilterDialog({
    initialFilter: loadDefaultFilter(storage),
    pageCount: doc.pages.length,
    async apply(targetFilter, { signal, onProgress, onRendered }) {
      const built = await runRender(live, targetFilter, { signal, onProgress });
      onRendered?.(built);
      if (built.updatedSourceCount > 0) {
        live = await saveDoc(built.nextDoc, { sources: built.updatedSources });
      }
      return built;
    },
    async reload() {
      live = await reloadDocument(doc.id);
      return live;
    },
    async saveAsNew(targetFilter, { rendered, signal, onProgress }) {
      const normalizedTarget = normalizeFilter(targetFilter);
      let built = rendered && rendered.targetFilter === normalizedTarget && rendered.updatedSourceCount > 0
        ? rendered
        : null;
      if (!built) {
        live = await reloadDocument(doc.id);
        built = await runRender(live, normalizedTarget, { signal, onProgress });
      }
      const { nextDoc, sources } = remapSourcesForNewDocument(built.nextDoc, built.updatedSources, createId);
      const next = await saveAsNewDocument(nextDoc, { sources });
      live = next;
      onPreserved?.(next);
      return next;
    },
    onFinished(result) {
      const notice = result.path === 'preserved'
        ? '모든 페이지 색상을 새 문서로 따로 저장했어요.'
        : result.path === 'unchanged'
          ? `이미 모든 페이지가 ${filterLabel(result.filter)} 색상이에요.`
          : `모든 페이지에 ${filterLabel(result.filter)} 색상을 적용했어요.`;
      onFinished?.(result, notice);
    },
  });
}
