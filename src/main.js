import './style.css';
import { applyOcrPatch, isEditedOcr, openBackupDialog, openConfirm, openExport, openRecognition, openRename, openRestoreDialog } from './actions.js';
import { createBackupBlob } from './backup.js';
import { openEditor } from './editor.js';
import { buildModeChangePages, describeModeChange, restructurePagesForModeChange } from './mode-change.js';
import { openScanner } from './scanner.js';
import { collectOcrPages, normalized as normalize, ocrMatches, openLibrary, searchExcerpts } from './store.js';
import { message, requestDialogClose } from './ui.js';
import { openHelpDialog } from './main/help-dialog.js';
import { createPageZoomController } from './main/page-zoom.js';
import { createStorageUI } from './main/storage-ui.js';
import { documentView, frame, libraryResults, libraryView } from './views.js';
import { canvasBlob, decodeImage, detectDocument, fullCorners, renderPages } from './vision.js';

const app = document.querySelector('#app');
app.dataset.booted = '1';
const toastNode = document.querySelector('#toast');
const dateFormat = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'medium', timeStyle: 'short' });
const titles = new Intl.Collator('ko-KR', { numeric: true });
const routeId = () => new URLSearchParams(location.hash.slice(1)).get('doc');
const id = () => crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4)), (number) => number.toString(16).padStart(8, '0')).join('');
let library;
let summaries;
let activeDoc = null;
let navigation = 0;
let pageId;
let urls = new Map();
let query = '';
let sort = 'newest';
const legacyOcrPages = new Map();
const legacyLoads = new Map();
const expandedSearchDocs = new Set();
let reordering = false;
let pendingEditor;
let historyPop = false;
let explicitClose = false;
let privateLabel = '이 브라우저에 저장';
let toastTimer;
const storageUI = createStorageUI({ app, getNavigation: () => navigation });
const pageZoom = createPageZoomController({ app, getCurrentPage: () => current().page });

function toast(text) {
  clearTimeout(toastTimer);
  toastNode.textContent = text;
  toastNode.hidden = false;
  toastTimer = setTimeout(() => { toastNode.hidden = true; }, 3700);
}

function media(render) {
  const next = new Map();
  render((blob) => {
    if (!next.has(blob)) next.set(blob, urls.get(blob) ?? URL.createObjectURL(blob));
    return next.get(blob);
  });
  for (const [blob, url] of urls) if (!next.has(blob)) URL.revokeObjectURL(url);
  urls = next;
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

function refreshResults() {
  const needle = normalize(query.trim());
  const visible = [];
  for (const doc of summaries.values()) {
    if (!needle) {
      delete doc.matches;
      visible.push(doc);
      continue;
    }
    const titleMatches = normalize(doc.title).includes(needle);
    if (Array.isArray(doc.ocrPages) && doc.ocrPages.length > 0) {
      doc.matches = searchExcerpts(doc, query);
      if (titleMatches || doc.matches.length > 0) visible.push(doc);
      continue;
    }
    const ocrMatched = ocrMatches(doc, needle);
    if (titleMatches || ocrMatched) visible.push(doc);
    if (Array.isArray(doc.ocrPages)) {
      doc.matches = [];
      continue;
    }
    if (!ocrMatched) {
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
  app.querySelector('#doc-count').textContent = `${visible.length}개`;
  media((imageURL) => { app.querySelector('#library-results').innerHTML = libraryResults(visible, needle, imageURL, expandedSearchDocs); });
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

function render() {
  pageZoom.resetPinch();
  const { doc, page } = current();
  document.title = doc ? `${doc.title} — 스컹크 스캔` : '스컹크 스캔 — 내 보관함';
  if (doc) {
    media((imageURL) => { app.innerHTML = frame(documentView(doc, page, imageURL), false); });
    pageZoom.applyPageZoom();
  } else {
    app.innerHTML = frame(libraryView(query, sort, storageUI.getStatus(), storageUI.getMessage(), summaries.size > 0), true);
    refreshResults();
  }
  showLocal();
}

function setRoute(next, replace = false) {
  const hash = next ? `#doc=${next}` : '';
  if (hash !== location.hash) history[replace ? 'replaceState' : 'pushState'](null, '', hash || `${location.pathname}${location.search}`);
}

function go(doc, selected, replace = false) {
  ++navigation;
  const moved = activeDoc?.id !== doc?.id;
  activeDoc = doc;
  pageId = selected;
  if (moved) storageUI.clearMessage();
  setRoute(doc?.id, replace);
  render();
  if (moved) window.scrollTo(0, 0);
}

async function openDocument(docId, replace = false, page) {
  const request = ++navigation;
  const doc = !summaries.has(docId) ? null : activeDoc?.id === docId ? activeDoc : await library.get(docId);
  const selected = page && doc?.pages.some((item) => item.id === page) ? page : undefined;
  if (request === navigation) {
    go(doc ?? null, selected, replace);
    if (docId !== null && !doc) toast('요청한 문서를 찾을 수 없어요. 이 브라우저의 이 사이트에 저장된 문서만 링크로 열 수 있어요.');
  }
}

async function saveDoc(doc, options) {
  const { doc: next, summary } = await library.save({ ...doc, updatedAt: Date.now() }, options);
  summaries.set(next.id, summary);
  dropLegacyOcrPages(next.id);
  if (activeDoc?.id === next.id) activeDoc = next;
  return next;
}

async function appendDoc(doc, pages, options) {
  const { doc: next, summary } = await library.appendPages({ ...doc, updatedAt: Date.now() }, pages, options);
  summaries.set(next.id, summary);
  dropLegacyOcrPages(next.id);
  return next;
}

function newTitle(blob) {
  const filename = blob.name?.replace(/\.[^.]+$/, '').trim().slice(0, 120).replace(/[\uD800-\uDBFF]$/u, '');
  return filename || `스캔 ${dateFormat.format(Date.now())}`;
}

async function loadBackupEntry(docId) {
  const doc = await library.get(docId);
  if (!doc) throw new Error('백업할 문서를 찾지 못했어요. 기존 문서는 그대로 있어요.');
  const sources = [];
  for (const sourceId of new Set(doc.pages.map((page) => page.sourceId))) {
    const source = await library.source(sourceId);
    if (!source) throw new Error(`‘${doc.title}’의 원본 사진을 찾지 못해 백업을 만들 수 없어요. 기존 문서는 그대로 있어요.`);
    sources.push(source);
  }
  return { doc, sources };
}

function openDocumentBackup(doc) {
  openBackupDialog({
    heading: '문서 백업',
    description: `‘${doc.title}’의 편집 전 원본 사진, 보정 설정, 문자 인식 텍스트와 페이지 순서를 모두 담은 백업 파일을 만들어요. PDF·JPG 내보내기와 달리 이 파일로 문서를 다시 편집할 수 있어요.`,
    async createBackup(onProgress) {
      return createBackupBlob([await loadBackupEntry(doc.id)], { onProgress });
    },
  });
}

function openLibraryBackup() {
  openBackupDialog({
    heading: '전체 백업',
    description: `보관함의 문서 ${summaries.size}개를 편집 전 원본 사진, 보정 설정, 문자 인식 텍스트와 페이지 순서까지 모두 담은 하나의 백업 파일로 만들어요. 새 브라우저에서는 백업 복원하기로 문서를 다시 편집할 수 있어요.`,
    async createBackup(onProgress) {
      const entries = [];
      for (const docId of summaries.keys()) entries.push(await loadBackupEntry(docId));
      return createBackupBlob(entries, { filename: '스컹크 스캔 전체 백업.zip', onProgress });
    },
  });
}

function openBackupRestore() {
  let restoredCount = 0;
  openRestoreDialog({
    async restore(parsed) {
      restoredCount = parsed.documents.length;
      const restoredSummaries = await library.restore(parsed.documents);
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
}

function scan(doc, importOnly) {
  let target = doc;
  let newest;
  const added = [];
  const noteExplicit = (event) => {
    const scanner = document.querySelector('dialog.scanner-dialog[open]');
    if (!scanner) return;
    const explicit = event.type === 'keydown'
      ? event.key === 'Escape'
      : scanner.contains(event.target) && Boolean(event.target.closest('[data-done], [data-close]'));
    if (explicit) explicitClose = true;
  };
  document.addEventListener('click', noteExplicit, true);
  document.addEventListener('keydown', noteExplicit, true);
  openScanner({ importOnly, storageStatus: storageUI.getStatus(), initialSavedKeys: (doc?.pages ?? []).map((page) => page.importedFileKey).filter(Boolean), async append(blob, { mode, pixels, corners, fileKey }) {
    const raw = pixels ?? await decodeImage(blob);
    try {
      const detected = corners === undefined ? detectDocument(raw, mode)?.corners : corners;
      const source = {
        id: id(), blob,
        settings: { mode, corners: detected ?? fullCorners(), split: null, straighten: true, filter: 'auto', turns: 0, erasures: [] },
      };
      const importedFileKey = pixels ? undefined : fileKey;
      const pages = await Promise.all(renderPages(raw, source.settings).map(async (canvas, side) => ({
        id: id(), sourceId: source.id, side, width: canvas.width, height: canvas.height, image: await canvasBlob(canvas), ocr: null,
        ...(importedFileKey ? { importedFileKey } : {}),
      })));
      const receiving = target ?? { id: id(), title: newTitle(blob), createdAt: Date.now(), pages: [] };
      target = await appendDoc(receiving, pages, { source });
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
    const quotaOnly = failureSummary ? failureSummary.other === 0 && failureSummary.quota > 0 : true;
    if (count) {
      storageUI.clearMessage();
      const next = { ...target, pages: [...(doc?.pages ?? []), ...added] };
      if (activeDoc?.id === next.id) activeDoc = next;
      if (!historyPop && closedExplicitly) go(next, newest);
      else if (!historyPop && !routeId()) render();
      toast(pending
        ? quotaOnly
          ? `${count}장을 보관함에 저장했어요. 실패한 사진 ${pending}장은 저장 공간이 부족해 보관함에 없어요. 이미 저장된 문서는 그대로 있어요.`
          : `${count}장을 보관함에 저장했어요. 실패한 사진 ${pending}장은 보관함에 저장되지 않았어요. 이미 저장된 문서는 그대로 있어요.`
        : `${count}장을 보관함에 저장했어요.`);
    } else if (pending) {
      if (!historyPop && !routeId()) render();
      toast(quotaOnly
        ? '실패한 사진은 저장 공간이 부족해 보관함에 저장되지 않았어요. 이미 저장된 문서는 그대로 있어요.'
        : '실패한 사진은 보관함에 저장되지 않았어요. 이미 저장된 문서는 그대로 있어요.');
    }
    if (count) void storageUI.refreshStatus();
  } });
}

async function editPage(doc, page, isCurrent) {
  const original = await library.source(page.sourceId);
  if (!isCurrent()) return;
  if (!original) throw new Error('원본 사진을 찾지 못했어요.');
  const originalMode = original.settings.mode === 'book' ? 'book' : 'document';
  const modeChangePlan = describeModeChange(doc.pages, original.id, originalMode, originalMode === 'book' ? 'document' : 'book');
  let preservedCount = 0;
  let modeChangeSaved = false;
  await openEditor({ source: original, side: page.side, isCurrent, modeChangePlan,
    async save(settings, renderSide) {
      if (settings.mode !== originalMode) {
        const renders = [renderSide(0)];
        if (settings.mode === 'book') renders.push(renderSide(1));
        const rendered = await Promise.all(renders.map(async (canvas) => ({
          image: await canvasBlob(canvas),
          width: canvas.width,
          height: canvas.height,
        })));
        const replacements = buildModeChangePages({
          pages: doc.pages,
          sourceId: original.id,
          mode: settings.mode,
          renders: rendered,
          makeId: id,
          savedAt: Date.now(),
        });
        const pages = restructurePagesForModeChange(doc.pages, original.id, replacements);
        await saveDoc({ ...doc, pages }, { source: { ...original, settings } });
        pageId = replacements[0]?.id;
        preservedCount = modeChangePlan.editedPageNumbers.length + (modeChangePlan.hasPreserved ? 1 : 0);
        modeChangeSaved = true;
        return;
      }
      const { erasures: oldSpots, filter: oldFilter, ...oldSpatial } = { ...original.settings, mode: originalMode };
      const { erasures: newSpots, filter: newFilter, ...newSpatial } = settings;
      const filterChanged = oldFilter !== newFilter;
      const spatialChanged = JSON.stringify(oldSpatial) !== JSON.stringify(newSpatial);
      let nextPreservedCount = 0;
      const changed = await Promise.all(doc.pages.map(async (item) => {
        if (item.sourceId !== original.id) return item;
        const spots = (values) => (values ?? []).filter((spot) => spot.side === item.side);
        const spotsChanged = JSON.stringify(spots(oldSpots)) !== JSON.stringify(spots(newSpots));
        if (!filterChanged && !spatialChanged && !spotsChanged) return item;
        const image = renderSide(item.side);
        if (!spatialChanged && !spotsChanged) {
          return { ...item, image: await canvasBlob(image), width: image.width, height: image.height };
        }
        const edited = isEditedOcr(item.ocr);
        if (edited) nextPreservedCount += 1;
        return {
          ...item,
          image: await canvasBlob(image),
          width: image.width,
          height: image.height,
          ocr: null,
          preservedOcr: edited ? { text: item.ocr.text, reason: 'edit', savedAt: Date.now() } : (item.preservedOcr ?? null),
        };
      }));
      await saveDoc({ ...doc, pages: changed }, { source: { ...original, settings } });
      preservedCount = nextPreservedCount;
    }, onSaved() {
      render();
      toast(modeChangeSaved
        ? (preservedCount > 0
          ? '스캔 유형을 바꿔 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.'
          : '스캔 유형을 바꿔 저장했어요.')
        : preservedCount > 0
          ? '보정을 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.'
          : '보정을 저장했어요.');
    },
  });
}

function saved(text) { render(); toast(text); }

function help() {
  openHelpDialog('문자 인식 모델과 검색 가능한 PDF 글꼴은 필요할 때 각 창에서 오프라인으로 준비할 수 있어요');
}

app.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!summaries || !button || reordering) return;
  const { doc, page } = current();
  const { action, id: selected } = button.dataset;
  if (action !== 'edit') pendingEditor = undefined;
  try {
    switch (action) {
      case 'home': go(null); break;
      case 'open': await openDocument(selected, false, button.dataset.page); break;
      case 'page': {
        pageId = selected;
        const oldTop = app.querySelector('.page-list').scrollTop;
        render();
        app.querySelector('.page-list').scrollTop = oldTop;
        app.querySelector('[data-action="page"][aria-current="true"]').focus({ preventScroll: true });
        break;
      }
      case 'scan': scan(doc, false); break;
      case 'import': scan(doc, true); break;
      case 'help': help(); break;
      case 'refresh-storage': {
        button.disabled = true;
        button.textContent = '확인하는 중…';
        await storageUI.refreshStatus('저장 상태를 다시 확인했어요.');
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
      case 'apply-sw-update': {
        storageUI.applyServiceWorkerUpdate(button);
        break;
      }
      case 'clear-search': {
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
      case 'backup-doc': openDocumentBackup(doc); break;
      case 'backup-library': openLibraryBackup(); break;
      case 'restore-backup': openBackupRestore(); break;
      case 'export': openExport(doc, page); break;
      case 'ocr': {
        let live = doc;
        openRecognition({ doc, page, async save(updates) {
          live = await saveDoc({ ...live, pages: live.pages.map((item) => updates.has(item.id) ? applyOcrPatch(item, updates.get(item.id)) : item) });
        }, onSaved: render });
        break;
      }
      case 'rename': openRename(doc, (title) => saveDoc({ ...doc, title }), () => saved('문서 이름을 바꿨어요.')); break;
      case 'delete-doc': openConfirm({
        title: '문서를 삭제할까요?', description: `‘${doc.title}’과 원본 사진이 이 기기에서 삭제됩니다.`,
        async confirm() { await library.remove(doc); summaries.delete(doc.id); dropLegacyOcrPages(doc.id); },
        onSaved() { go(null, undefined, true); toast('문서를 삭제했어요.'); },
      }); break;
      case 'delete-page': openConfirm({
        title: '이 페이지를 삭제할까요?', description: '이 페이지와 인식한 텍스트가 삭제됩니다.',
        async confirm() {
          const pages = doc.pages.filter((item) => item.id !== page.id);
          const removedSources = pages.some((item) => item.sourceId === page.sourceId) ? [] : [page.sourceId];
          await saveDoc({ ...doc, pages }, { removedSources });
          pageId = pages[Math.min(doc.pages.indexOf(page), pages.length - 1)]?.id;
        }, onSaved() { saved('페이지를 삭제했어요.'); },
      }); break;
      case 'move-before':
      case 'move-after': {
        const index = doc.pages.indexOf(page);
        const next = index + (action === 'move-before' ? -1 : 1);
        if (next < 0 || next >= doc.pages.length) break;
        reordering = true;
        try {
          const pages = doc.pages.slice();
          [pages[index], pages[next]] = [pages[next], pages[index]];
          await saveDoc({ ...doc, pages });
          pageId = page.id;
          saved('페이지 순서를 바꿨어요.');
        } finally {
          reordering = false;
        }
        break;
      }
    }
  } catch (error) { toast(message(error, '작업을 완료하지 못했어요. 다시 시도해 주세요.')); }
});

app.addEventListener('input', (event) => {
  if (event.target.id === 'document-search') {
    query = event.target.value;
    expandedSearchDocs.clear();
    refreshResults();
  }
});
app.addEventListener('change', (event) => {
  if (event.target.id === 'document-sort') {
    sort = event.target.value;
    refreshResults();
  }
});
window.addEventListener('popstate', async () => {
  if (!summaries) return;
  explicitClose = false;
  const dialog = document.querySelector('dialog[open]');
  historyPop = true;
  try {
    if (dialog && !requestDialogClose(dialog)) {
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
  app.innerHTML = `<main class="startup" role="status" aria-live="polite">
    <h1>보관함 업그레이드를 기다리는 중이에요</h1>
    <p>다른 탭이나 창에서 스컹크 스캔이 열려 있어 보관함을 업그레이드하지 못하고 있어요. 열려 있는 다른 탭을 닫으면 자동으로 열립니다.</p>
    <div class="startup-actions">
      <button type="button" class="startup-button" data-startup-retry>다시 시도</button>
    </div>
  </main>`;
  app.querySelector('[data-startup-retry]')?.addEventListener('click', () => {
    location.reload();
  });
}

function showStartupError() {
  app.innerHTML = `<main class="startup" role="alert">
    <h1>보관함을 열 수 없어요</h1>
    <p>브라우저의 사이트 데이터 저장을 허용한 뒤 다시 시도해 주세요.</p>
    <div class="startup-actions">
      <button type="button" class="startup-button" data-startup-retry>다시 시도</button>
    </div>
  </main>`;
  app.querySelector('[data-startup-retry]')?.addEventListener('click', () => {
    void boot();
  });
}

async function boot() {
  app.innerHTML = '<main class="startup startup-loading" aria-busy="true">보관함을 여는 중…</main>';
  try {
    library = await openLibrary({ onBlocked: showBlocked });
    summaries = new Map((await library.list()).map((doc) => [doc.id, doc]));
    await storageUI.initStatus();
    await openDocument(routeId(), true);
  } catch {
    showStartupError();
  }
}

await boot();

storageUI.startServiceWorkerLifecycle();
