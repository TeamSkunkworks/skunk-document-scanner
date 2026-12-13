import './style.css';
import { applyOcrPatch, isEditedOcr, openConfirm, openExport, openRecognition, openRename } from './actions.js';
import { openEditor } from './editor.js';
import { buildModeChangePages, describeModeChange, restructurePagesForModeChange } from './mode-change.js';
import { openScanner } from './scanner.js';
import { collectOcrPages, normalized as normalize, ocrMatches, openLibrary, searchExcerpts } from './store.js';
import { dialogHeader, icon, message, openDialog, requestDialogClose } from './ui.js';
import { persistRequestMessage, readStorageStatus, requestPersistentStorage, summarizeStorage } from './storage.js';
import { documentView, frame, libraryResults, libraryView, storagePanel } from './views.js';
import { canvasBlob, decodeImage, detectDocument, fullCorners, renderPages } from './vision.js';
import { clampZoom, clampedPan, createPinchController, formatZoom, maxZoom, nextZoom, normalizeWheelDelta } from './zoom.js';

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
let storageStatus = summarizeStorage({ offlineReady: null, swState: 'unknown' });
let swRegistration = null;
let applyingSwUpdate = false;
let swSyncGeneration = 0;
let storageMessage = '';
let toastTimer;
let pageZoom = { scale: 1, x: 0, y: 0 };
let pageZoomPageId;
const pagePinch = createPinchController({
  getState: () => pageZoom,
  getCenter: () => {
    const rect = app.querySelector('[data-page-viewport]')?.getBoundingClientRect();
    return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : undefined;
  },
  apply: ({ scale, x, y }) => {
    pageZoom.scale = scale;
    pageZoom.x = x;
    pageZoom.y = y;
    applyPageZoom();
  },
});
let pagePanDrag = null;
const pagePanStep = 56;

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

function updateStoragePanel(focusMessage = false) {
  const panel = app.querySelector('[data-storage-panel]');
  if (!panel) return;
  const hadFocus = panel.contains(document.activeElement);
  panel.outerHTML = storagePanel(storageStatus, storageMessage);
  if (hadFocus || focusMessage) app.querySelector('[data-storage-message]')?.focus({ preventScroll: true });
}

async function refreshStorageStatus(messageText = '') {
  const nav = navigation;
  const panel = app.querySelector('[data-storage-panel]');
  const hadFocus = panel?.contains(document.activeElement) ?? false;
  if (!messageText) storageMessage = '';
  const next = await readStorageStatus(undefined, storageStatus.offlineReady);
  storageStatus = summarizeStorage({ ...next, offlineReady: storageStatus.offlineReady, swState: storageStatus.swState });
  if (nav === navigation) storageMessage = messageText;
  updateStoragePanel(hadFocus);
}

function applyPageZoom() {
  const viewport = app.querySelector('[data-page-viewport]');
  const image = viewport?.querySelector('img');
  if (!viewport || !image) return;
  const page = current().page;
  if (pageZoomPageId !== page?.id) {
    pageZoom = { scale: 1, x: 0, y: 0 };
    pageZoomPageId = page?.id;
  }
  pageZoom.scale = clampZoom(pageZoom.scale);
  if (pageZoom.scale <= 1) {
    pageZoom.scale = 1;
    pageZoom.x = 0;
    pageZoom.y = 0;
  } else if (image.offsetWidth && image.offsetHeight) {
    const style = getComputedStyle(viewport);
    const pan = clampedPan(pageZoom, {
      contentWidth: image.offsetWidth,
      contentHeight: image.offsetHeight,
      viewportWidth: viewport.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      viewportHeight: viewport.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
      scale: pageZoom.scale,
    });
    pageZoom.x = pan.x;
    pageZoom.y = pan.y;
  }
  image.style.transform = pageZoom.scale === 1 ? '' : `translate(${pageZoom.x}px, ${pageZoom.y}px) scale(${pageZoom.scale})`;
  viewport.classList.toggle('zoomed', pageZoom.scale > 1);
  const level = app.querySelector('[data-zoom-level]');
  if (level) level.textContent = formatZoom(pageZoom.scale);
  const states = [
    ['zoom-out', pageZoom.scale > 1],
    ['zoom-fit', pageZoom.scale > 1],
    ['zoom-in', pageZoom.scale < maxZoom],
    ['pan-up', pageZoom.scale > 1],
    ['pan-down', pageZoom.scale > 1],
    ['pan-left', pageZoom.scale > 1],
    ['pan-right', pageZoom.scale > 1],
  ];
  for (const [action, enabled] of states) {
    const button = app.querySelector(`[data-action="${action}"]`);
    if (button) button.disabled = !enabled;
  }
}

function setPageZoom(scale) {
  pageZoom.scale = clampZoom(scale);
  applyPageZoom();
}

function panPageZoom(dx, dy) {
  if (pageZoom.scale <= 1) return;
  pageZoom.x += dx;
  pageZoom.y += dy;
  applyPageZoom();
}

function render() {
  pagePinch.reset();
  const { doc, page } = current();
  document.title = doc ? `${doc.title} — 스컹크 스캔` : '스컹크 스캔 — 내 보관함';
  if (doc) {
    media((imageURL) => { app.innerHTML = frame(documentView(doc, page, imageURL), false); });
    applyPageZoom();
  } else {
    app.innerHTML = frame(libraryView(query, sort, storageStatus, storageMessage), true);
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
  if (moved) storageMessage = '';
  setRoute(doc?.id, replace);
  render();
  if (moved) window.scrollTo(0, 0);
}

async function openDocument(docId, replace = false, page) {
  const request = ++navigation;
  const doc = !summaries.has(docId) ? null : activeDoc?.id === docId ? activeDoc : await library.get(docId);
  const selected = page && doc?.pages.some((item) => item.id === page) ? page : undefined;
  if (request === navigation) go(doc ?? null, selected, replace);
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
  const filename = blob.name?.replace(/\.[^.]+$/, '').trim().slice(0, 120);
  return filename || `스캔 ${dateFormat.format(Date.now())}`;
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
  openScanner({ importOnly, storageStatus, initialSavedKeys: (doc?.pages ?? []).map((page) => page.importedFileKey).filter(Boolean), async append(blob, { mode, pixels, corners, fileKey }) {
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
      storageMessage = '';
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
    if (count) void refreshStorageStatus();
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
  openDialog('action-dialog', `${dialogHeader('설치 및 사용 방법')}
    <div class="action-body usage">
      <p>${icon('camera')}<span><strong>1. 문서나 책을 스캔</strong>카메라를 켜거나 사진을 가져오세요. 펼친 책은 책 모드에서 왼쪽, 오른쪽 순으로 저장됩니다.</span></p>
      <p>${icon('crop')}<span><strong>2. 확인하고 내보내기</strong>페이지를 보정하고 글자를 인식한 뒤 PDF, JPG, TXT로 저장하세요. 문자 인식 모델과 검색 가능한 PDF 글꼴은 필요할 때 각 창에서 오프라인으로 준비할 수 있어요. 내 보관함 위쪽에서 이 출처의 예상 사용량과 자동 삭제 방지 상태를 확인하고 지속 저장을 요청할 수 있어요. 오프라인으로 다시 열 수 있는 것과 오래 보관되는 것은 달라요. 브라우저 데이터를 지우기 전 필요한 문서를 내보내세요.</span></p>
      <p>${icon('shield')}<span><strong>3. 홈 화면에 추가</strong>iPhone은 Safari의 공유 메뉴에서 ‘홈 화면에 추가’를 선택하세요. Chrome과 Edge에서는 주소창이나 브라우저 메뉴에서 설치할 수 있습니다. 설치와 카메라에는 HTTPS 또는 localhost가 필요합니다.</span></p>
    </div>`);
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
        await refreshStorageStatus('저장 상태를 다시 확인했어요.');
        if (swRegistration) await syncSwState(swRegistration);
        break;
      }
      case 'request-persist': {
        const nav = navigation;
        button.disabled = true;
        button.textContent = '요청하는 중…';
        const result = await requestPersistentStorage(undefined, storageStatus.offlineReady);
        storageStatus = summarizeStorage({ ...result.status, offlineReady: storageStatus.offlineReady, swState: storageStatus.swState });
        if (nav === navigation) storageMessage = persistRequestMessage(result.granted);
        updateStoragePanel(true);
        break;
      }
      case 'retry-sw': {
        button.disabled = true;
        const generation = ++swSyncGeneration;
        setSwStatus('installing', false);
        if (swRegistration?.active) {
          const repaired = await repairPrecache(swRegistration.active);
          if (generation !== swSyncGeneration) break;
          if (repaired === true) {
            setSwStatus(swRegistration.waiting ? 'waiting' : 'ready', true);
          } else {
            await registerServiceWorker();
          }
        } else {
          await registerServiceWorker();
        }
        break;
      }
      case 'apply-sw-update': {
        if (swRegistration?.waiting) {
          applyingSwUpdate = true;
          button.disabled = true;
          swRegistration.waiting.postMessage({ type: 'SKIP_WAITING' });
        }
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
      case 'zoom-in': setPageZoom(nextZoom(pageZoom.scale, 1)); break;
      case 'zoom-out': setPageZoom(nextZoom(pageZoom.scale, -1)); break;
      case 'zoom-fit': setPageZoom(1); break;
      case 'pan-up': panPageZoom(0, -pagePanStep); break;
      case 'pan-down': panPageZoom(0, pagePanStep); break;
      case 'pan-left': panPageZoom(-pagePanStep, 0); break;
      case 'pan-right': panPageZoom(pagePanStep, 0); break;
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
app.addEventListener('keydown', (event) => {
  const viewport = event.target.closest?.('[data-page-viewport]');
  if (!viewport || event.target !== viewport) return;
  const directions = { ArrowUp: [0, -pagePanStep], ArrowDown: [0, pagePanStep], ArrowLeft: [-pagePanStep, 0], ArrowRight: [pagePanStep, 0] };
  const direction = directions[event.key];
  if (direction) {
    event.preventDefault();
    panPageZoom(direction[0], direction[1]);
  } else if (event.key === '+' || event.key === '=') {
    event.preventDefault();
    setPageZoom(nextZoom(pageZoom.scale, 1));
  } else if (event.key === '-' || event.key === '_') {
    event.preventDefault();
    setPageZoom(nextZoom(pageZoom.scale, -1));
  } else if (event.key === '0') {
    event.preventDefault();
    setPageZoom(1);
  }
});
app.addEventListener('wheel', (event) => {
  if (!event.target.closest?.('[data-page-viewport]') || !(event.ctrlKey || event.metaKey)) return;
  event.preventDefault();
  const deltaY = normalizeWheelDelta(event.deltaY, event.deltaMode, window.innerHeight || 400);
  setPageZoom(pageZoom.scale * Math.exp(-deltaY * 0.0015));
}, { passive: false });
app.addEventListener('pointerdown', (event) => {
  const viewport = event.target.closest?.('[data-page-viewport]');
  if (!viewport || event.target.closest('button')) return;
  if (pagePinch.down(event)) {
    if (pagePanDrag) {
      pagePanDrag.viewport.classList.remove('dragging');
      pagePanDrag = null;
    }
    return;
  }
  if (pagePinch.active() || pageZoom.scale <= 1 || event.button !== 0) return;
  pagePanDrag = { pointerId: event.pointerId, viewport, startX: event.clientX, startY: event.clientY, originX: pageZoom.x, originY: pageZoom.y };
  viewport.setPointerCapture?.(event.pointerId);
  viewport.classList.add('dragging');
});
app.addEventListener('pointermove', (event) => {
  if (pagePinch.move(event)) return;
  if (!pagePanDrag || event.pointerId !== pagePanDrag.pointerId) return;
  pageZoom.x = pagePanDrag.originX + event.clientX - pagePanDrag.startX;
  pageZoom.y = pagePanDrag.originY + event.clientY - pagePanDrag.startY;
  applyPageZoom();
});
function endPagePan(event) {
  pagePinch.up(event);
  if (!pagePanDrag || event.pointerId !== pagePanDrag.pointerId) return;
  pagePanDrag.viewport.classList.remove('dragging');
  pagePanDrag = null;
}
app.addEventListener('pointerup', endPagePan);
app.addEventListener('pointercancel', endPagePan);
window.addEventListener('resize', () => {
  if (app.querySelector('[data-page-viewport]')) applyPageZoom();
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
    const nextStorage = await readStorageStatus(undefined, storageStatus.offlineReady);
    storageStatus = summarizeStorage({ ...nextStorage, offlineReady: storageStatus.offlineReady, swState: storageStatus.swState });
    await openDocument(routeId(), true);
  } catch {
    showStartupError();
  }
}

await boot();

function setSwStatus(swState, offlineReady) {
  storageStatus = summarizeStorage({ ...storageStatus, swState, offlineReady });
  updateStoragePanel();
}

function sendSwMessage(worker, type, timeoutMs = 8000) {
  if (!worker || typeof MessageChannel === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(null), timeoutMs);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      resolve(Boolean(event.data?.complete));
    };
    try {
      worker.postMessage({ type }, [channel.port2]);
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

function verifyPrecache(worker) {
  return sendSwMessage(worker, 'skunk:precache-status');
}

function repairPrecache(worker) {
  return sendSwMessage(worker, 'skunk:repair-precache', 15000);
}

async function applyPrecacheVerification(worker, generation) {
  const complete = await verifyPrecache(worker);
  if (generation !== swSyncGeneration) return;
  if (complete === null) {
    setSwStatus('unknown', null);
  } else {
    setSwStatus(complete ? 'ready' : 'failed', complete);
  }
}

async function syncSwState(registration) {
  if (!registration) return;
  const generation = ++swSyncGeneration;
  if (registration.waiting) {
    const complete = registration.active ? await verifyPrecache(registration.active) : false;
    if (generation !== swSyncGeneration) return;
    setSwStatus('waiting', complete === null ? null : complete);
    return;
  }
  if (registration.installing) {
    const previousOfflineReady = registration.active ? storageStatus.offlineReady : false;
    setSwStatus('installing', previousOfflineReady);
    const worker = registration.installing;
    const handleWorkerState = async () => {
      if (generation !== swSyncGeneration) return;
      if (worker.state === 'installed') {
        if (navigator.serviceWorker.controller) {
          setSwStatus('waiting', previousOfflineReady);
        } else {
          await applyPrecacheVerification(registration.active ?? worker, generation);
        }
      } else if (worker.state === 'redundant') {
        if (registration.active) {
          await applyPrecacheVerification(registration.active, generation);
        } else {
          setSwStatus('failed', false);
        }
      }
    };
    worker.addEventListener('statechange', handleWorkerState);
    if (worker.state === 'installed' || worker.state === 'redundant') {
      await handleWorkerState();
    }
    return;
  }
  if (registration.active) {
    await applyPrecacheVerification(registration.active, generation);
  }
}

async function registerServiceWorker() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator) || !window.isSecureContext) return;
  const generation = ++swSyncGeneration;
  setSwStatus('installing', false);
  try {
    const registration = await navigator.serviceWorker.register(new URL('./sw.js', document.baseURI));
    swRegistration = registration;
    if (!registration._skunkUpdateBound) {
      registration._skunkUpdateBound = true;
      registration.addEventListener('updatefound', () => {
        void syncSwState(registration);
      });
    }
    await syncSwState(registration);
  } catch {
    if (generation === swSyncGeneration) {
      setSwStatus('failed', false);
    }
  }
}

if (import.meta.env.PROD && 'serviceWorker' in navigator && window.isSecureContext) {
  let hadSwController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (applyingSwUpdate) {
      window.location.reload();
      return;
    }
    if (!hadSwController) {
      hadSwController = Boolean(navigator.serviceWorker.controller);
      if (swRegistration) void syncSwState(swRegistration);
      return;
    }
    hadSwController = Boolean(navigator.serviceWorker.controller);
    storageMessage = '다른 탭에서 새 버전이 적용되었어요. 현재 작업을 마친 뒤 새로고침하면 새 버전으로 전환돼요.';
    updateStoragePanel();
    if (swRegistration) void syncSwState(swRegistration);
  });
  void registerServiceWorker();
}
