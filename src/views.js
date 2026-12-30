import { SEARCH_EXCERPT_LIMIT, pageThumbnail, summaryThumbnail } from './store.js';
import { selectionOrderMap } from './main/library-selection.js';
import { contextualLabel, escape, icon } from './ui.js';
import { storageStatusCopy } from './storage.js';

const day = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'medium' });
const date = (value) => day.format(new Date(value));
const brand = `<button type="button" class="brand" data-action="home" aria-label="${escape(contextualLabel('스컹크 스캔', '보관함', ' '))}">
  <img src="./scan.svg" width="42" height="42" alt=""><span><strong>스컹크 스캔</strong><small aria-hidden="true">SKUNK SCAN</small></span></button>`;
const originNote = '앱은 스캔과 OCR을 올리지 않습니다. 데이터는 이 브라우저 출처에 있으며 같은 출처와 격리되지 않습니다. 신뢰하는 HTTPS 전용 주소가 안전하고, 브라우저 데이터 삭제는 막지 않습니다.';
const footerNote = '스캔과 OCR은 올리지 않습니다. 저장은 이 브라우저 출처이며 전용 금고가 아닙니다. 신뢰하는 HTTPS 전용 주소가 안전합니다.';
const local = `<span class="local-badge">${icon('lock')}<span data-local>이 브라우저에 저장</span></span>`;

export function storagePanel(status, messageText = '', options = {}) {
  const copy = storageStatusCopy(status);
  const open = copy.needsAttention || options.open === true;
  return `<section class="storage-panel${copy.warning ? ' warning' : ''}" aria-labelledby="storage-heading" data-storage-panel>
    <div class="storage-bar">
      <details class="storage-disclosure" data-storage-details${open ? ' open' : ''}>
        <summary class="storage-summary" id="storage-summary">${icon(copy.warning ? 'info' : 'shield')}<h2 id="storage-heading">브라우저 저장 상태</h2><span class="storage-summary-line">${escape(copy.summaryLine)}</span><span class="storage-summary-toggle" aria-hidden="true">${icon('chevron')}</span></summary>
        <div class="storage-panel-copy">
          <p><strong>예상 사용량</strong> ${escape(copy.usageLabel)}</p>
          <p><strong>${escape(copy.persistedLabel)}</strong> ${escape(copy.persistedDetail)}</p>
          <p><strong>오프라인</strong> ${escape(copy.offlineLabel)} 오프라인으로 다시 열 수 있는 것과 문서가 오래 보관되는 것은 별개예요.</p>
          ${copy.warningText ? `<p class="storage-warning">${escape(copy.warningText)}</p>` : ''}
          <p>${escape(copy.exportGuidance)}</p>
        </div>
      </details>
      <div class="storage-panel-actions">
        ${copy.swUpdateWaiting ? '<button type="button" class="button primary" data-action="apply-sw-update">새 버전 적용하기</button>' : ''}
        ${copy.canRetrySw ? '<button type="button" class="button secondary" data-action="retry-sw">오프라인 설치 다시 시도</button>' : ''}
        ${copy.canRetrySwUpdate ? '<button type="button" class="button secondary" data-action="retry-sw-update">업데이트 다시 시도</button>' : ''}
        ${copy.canRequestPersist ? '<button type="button" class="button secondary" data-action="request-persist">지속 저장 요청하기</button>' : ''}
        <button type="button" class="button quiet" data-action="refresh-storage">저장 상태 다시 확인</button>
        <p class="inline-message" role="status" tabindex="-1" data-storage-message>${escape(messageText)}</p>
      </div>
    </div>
  </section>`;
}

export function frame(content, atHome) {
  return `<a class="skip-link" href="#workspace">본문으로 건너뛰기</a>
  <aside class="desktop-rail" aria-label="보관함 도구">
    ${brand}
    <div class="rail-section"><p>작업 공간</p>
      <nav aria-label="작업 공간"><button type="button" data-action="home" class="rail-button${atHome ? ' active' : ''}"${atHome ? ' aria-current="page"' : ''}>${icon('library')}내 보관함</button>
      <button type="button" data-action="scan" class="rail-button">${icon('scan')}카메라 스캔</button>
      <button type="button" data-action="import" class="rail-button">${icon('images')}사진·PDF 가져오기</button></nav>
    </div>
    <div class="rail-bottom"><div class="rail-local">${icon('shield')}<div><strong>이 출처에 보관</strong><p>${escape(originNote)}</p></div></div>
      <button type="button" data-action="help" class="rail-button">${icon('info')}사용 방법</button></div>
  </aside>
  <header class="mobile-header">${brand}${local}</header>
  <main class="workspace" id="workspace" tabindex="-1">${content}</main>
  <nav class="mobile-nav" aria-label="빠른 스캔">
    <button type="button" data-action="home"${atHome ? ' aria-current="page"' : ''}>${icon('library')}보관함</button>
    <button type="button" data-action="scan" class="mobile-scan" aria-label="카메라 스캔">${icon('scan')}<span>스캔</span></button>
    <button type="button" data-action="import" aria-label="사진·PDF 가져오기">${icon('images')}사진·PDF</button>
  </nav>`;
}

const heroArt = `<svg class="hero-art" viewBox="0 0 400 288" aria-hidden="true">
  <defs>
    <pattern id="hero-grid" width="23" height="23" patternUnits="userSpaceOnUse"><path d="M23 0H0v23" fill="none" stroke="#8db49e" stroke-opacity=".25"/></pattern>
    <linearGradient id="hero-grid-fade"><stop stop-color="white" stop-opacity="0"/><stop offset=".36" stop-color="white"/></linearGradient>
    <mask id="hero-mask"><rect width="400" height="288" fill="url(#hero-grid-fade)"/></mask>
    <linearGradient id="scan-line"><stop stop-color="#98e397" stop-opacity="0"/><stop offset=".25" stop-color="#79ba82"/><stop offset=".83" stop-color="#79ba82"/><stop offset="1" stop-color="#98e397" stop-opacity="0"/></linearGradient>
  </defs>
  <rect width="400" height="288" fill="url(#hero-grid)" mask="url(#hero-mask)"/>
  <g transform="translate(146 50) rotate(-12 79 100)">
    <rect x="2" y="6" width="138" height="185" rx="8" fill="#305747" opacity=".1"/>
    <rect width="138" height="185" rx="8" fill="#c7e1ce" stroke="#a3c2aa"/>
    <path d="M17 39h76M17 55h94M17 70h80M17 104h98M17 120h86M17 136h65" stroke="#84ac91" stroke-width="3" stroke-linecap="round"/>
  </g>
  <g transform="translate(185 39) rotate(10 71 101)">
    <rect x="4" y="8" width="140" height="200" rx="8" fill="#164533" opacity=".11"/>
    <path d="M9 0h94l37 36v155a9 9 0 0 1-9 9H9a9 9 0 0 1-9-9V9a9 9 0 0 1 9-9Z" fill="#fbfdf9" stroke="#a3bba8"/>
    <path d="M103 0v28a8 8 0 0 0 8 8h29" fill="#e2eee1" stroke="#a3bba8"/>
    <rect x="17" y="21" width="24" height="23" rx="5" fill="#d3ebd3"/>
    <path d="M24 32h10m-5-5v10" stroke="#447359" stroke-width="1.6" stroke-linecap="round"/>
    <path d="M17 64h77" stroke="#315b48" stroke-width="4" stroke-linecap="round"/>
    <path d="M17 77h104M17 88h92M17 99h104m-104 11h75m-75 68h65" stroke="#9db0a2" stroke-width="2.4" stroke-linecap="round"/>
    <rect x="17" y="125" width="106" height="35" rx="3" fill="#edf3eb"/>
    <path d="m29 151 13-11 13 5 11-8 15 7 22-10" fill="none" stroke="#80ab87" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>
  </g>
  <path d="M144 37h-17a7 7 0 0 0-7 7v22m191-29h17a7 7 0 0 1 7 7v22M120 223v21a7 7 0 0 0 7 7h17m167 0h17a7 7 0 0 0 7-7v-21" fill="none" stroke="#427c5b" stroke-width="2.5" stroke-linecap="round"/>
  <path d="M102 141h253" stroke="url(#scan-line)" stroke-width="2"/>
  <circle cx="351" cy="141" r="3" fill="#4f8b64"/>
  <text x="352" y="257" fill="#547762" font-size="9" font-family="monospace" letter-spacing="1.4">01</text>
</svg>`;

export function libraryView(query, sort, storageStatus, storageMessage = '', hasDocuments = true, selection = {}) {
  const selectionMode = Boolean(selection?.mode);
  const selectedCount = selection?.selectedCount ?? 0;
  const hero = `<section class="hero${hasDocuments ? ' hero-compact' : ''}" aria-label="스캔 시작">
      ${heroArt}
      <div class="hero-copy"><p class="hero-kicker"><span></span> 문서 · 책 스캐너</p>
        <h2>종이 위의 기록,<br>한 장씩 선명하게.</h2>
        <p class="hero-detail">촬영부터 곡면 보정, 문자 인식까지.</p>
        <div class="hero-actions">
          <button type="button" class="button primary" data-action="scan">${icon('camera')}새 스캔</button>
          <button type="button" class="button secondary" data-action="import">${icon('upload')}사진·PDF 가져오기</button>
        </div>
      </div>
    </section>`;
  return `<header class="workspace-header">
      <div><p class="eyebrow">${icon('library')} 문서 작업 공간</p><h1 tabindex="-1" data-library-title>내 보관함</h1><p>스캔한 책과 문서를 한 곳에서 관리하세요.</p></div>
      ${local}
    </header>
    <div class="library-manage">
    ${storagePanel(storageStatus, storageMessage)}
    <section class="storage-panel" aria-labelledby="backup-heading">
      <div class="storage-bar">
        <details class="storage-disclosure" data-backup-details>
          <summary class="storage-summary" id="backup-summary">${icon('shield')}<h2 id="backup-heading">백업과 복원</h2><span class="storage-summary-line">편집 전 원본 사진을 담은 백업</span><span class="storage-summary-toggle" aria-hidden="true">${icon('chevron')}</span></summary>
          <div class="storage-panel-copy">
            <p>편집 전 원본 사진, 보정 설정, 문자 인식 텍스트와 페이지 순서를 담은 백업 파일을 만들면 새 브라우저에서도 문서를 다시 편집할 수 있어요.</p>
            <p><strong>주의</strong> 백업 파일에는 편집 전 원본 사진이 포함돼요. 믿을 수 있는 곳에만 보관하세요.</p>
          </div>
        </details>
        <div class="storage-panel-actions">
          <button type="button" class="button primary" data-action="backup-library"${hasDocuments ? '' : ' disabled'}>${icon('download')}전체 백업 만들기</button>
          <button type="button" class="button secondary" data-action="restore-backup">${icon('upload')}백업 복원하기</button>
        </div>
      </div>
    </section>
    </div>
    ${hasDocuments ? '' : hero}
    <section class="library-section" aria-labelledby="library-heading">
      <div class="library-tools"><div class="section-title"><h2 id="library-heading">스캔 문서</h2><span id="doc-count" class="count" aria-live="polite"></span></div>
        <div class="library-filters"><label class="search-field">${icon('search')}<input type="search" id="document-search" value="${escape(query)}" placeholder="제목 또는 텍스트 검색" aria-label="제목 또는 텍스트 검색"></label>
          <select id="document-sort" aria-label="정렬 순서"><option value="newest"${sort === 'newest' ? ' selected' : ''}>최근 수정순</option><option value="oldest"${sort === 'oldest' ? ' selected' : ''}>오래된순</option><option value="title"${sort === 'title' ? ' selected' : ''}>이름순</option></select>
          <button type="button" class="button secondary" data-action="toggle-selection" aria-pressed="${selectionMode ? 'true' : 'false'}"${hasDocuments ? '' : ' disabled'}>문서 선택</button></div>
      </div>
      <div class="library-selection-bar" data-selection-bar role="group" aria-label="선택한 문서 작업"${selectionMode ? '' : ' hidden'}>
        <p class="selection-count" role="status" aria-live="polite" tabindex="-1" data-selection-count>${selectedCount}개 선택됨</p>
        <div class="library-selection-actions">
          <button type="button" class="button secondary" data-action="select-all-visible">${icon('check')}전체 선택</button>
          <button type="button" class="button secondary" data-action="clear-selection">${icon('x')}전체 해제</button>
          <button type="button" class="button primary" data-action="merge-selected"${selectedCount < 2 ? ' disabled' : ''}>${icon('merge')}문서 합치기</button>
          <button type="button" class="button secondary" data-action="backup-selected"${selectedCount ? '' : ' disabled'}>${icon('download')}선택 백업 만들기</button>
          <button type="button" class="button danger" data-action="delete-selected"${selectedCount ? '' : ' disabled'}>${icon('trash')}선택 문서 삭제</button>
        </div>
        <p class="selection-help">전체 선택은 현재 보이는 문서만 선택해요. 검색 결과가 바뀌어도 선택은 유지돼요.</p>
      </div>
      <div id="library-results"></div>
    </section>
    ${hasDocuments ? hero : ''}
    <footer class="workspace-footer"><span>${icon('shield')}${escape(footerNote)}</span><div class="footer-links"><a href="./licenses/third-party-notices.txt" target="_blank" rel="noopener" class="text-button">타사 고지</a><button type="button" class="text-button" data-action="help">설치 및 사용 방법 ${icon('chevron')}</button></div></footer>`;
}

function eagerExtraHitsCount(allHits) {
  const descriptor = Object.getOwnPropertyDescriptor(allHits, 'extraHits');
  return descriptor && !descriptor.get && Array.isArray(descriptor.value) ? descriptor.value.length : 0;
}

function resolvedExtraHits(allHits) {
  if (allHits.length > SEARCH_EXCERPT_LIMIT) return allHits.slice(SEARCH_EXCERPT_LIMIT);
  const candidate = allHits.extraHits;
  return Array.isArray(candidate) ? candidate : [];
}

export function searchHitsKey(doc, expandedIds = new Set()) {
  const hits = Array.isArray(doc.matches) ? doc.matches : [];
  const expanded = expandedIds?.has?.(doc.id) ?? false;
  if (!expanded) {
    return JSON.stringify([false, hits, hits.omittedCount ?? 0, eagerExtraHitsCount(hits)]);
  }
  return JSON.stringify([true, hits, resolvedExtraHits(hits), hits.omittedCount ?? 0]);
}

export function searchHitsMarkup(doc, expandedIds = new Set()) {
  const allHits = Array.isArray(doc.matches) ? doc.matches : [];
  const initialHits = allHits.slice(0, SEARCH_EXCERPT_LIMIT);
  const expanded = expandedIds?.has?.(doc.id) ?? false;
  const inlineExtraCount = Math.max(0, allHits.length - SEARCH_EXCERPT_LIMIT);
  const extraHits = expanded ? resolvedExtraHits(allHits) : null;
  const omitted = Math.max(
    0,
    allHits.omittedCount ?? 0,
    expanded ? extraHits.length : Math.max(inlineExtraCount, eagerExtraHitsCount(allHits)),
  );
  const shownHits = expanded ? [...initialHits, ...extraHits] : initialHits;
  if (!shownHits.length) return '';
  const toggleText = expanded ? `접기 (${omitted}페이지)` : `외 ${omitted}페이지`;
  const toggleLabel = contextualLabel(
    toggleText,
    expanded ? `${doc.title} 검색 결과` : `${doc.title} 검색 결과 더 보기`,
  );
  return `<ul class="search-hits">${shownHits.map((hit) => `<li><button type="button" data-action="open" data-id="${escape(doc.id)}" data-page="${escape(hit.pageId)}">${escape(hit.pageNumber)}페이지 · ${escape(hit.excerpt)}</button></li>`).join('')}${omitted ? `<li class="search-hits-more"><button type="button" class="search-hits-toggle" data-action="toggle-search-hits" data-id="${escape(doc.id)}" aria-expanded="${expanded ? 'true' : 'false'}" aria-label="${escape(toggleLabel)}">${toggleText}</button></li>` : ''}</ul>`;
}

export function libraryResults(docs, query, imageURL, expandedIds = new Set(), selection = {}) {
  const selectionMode = Boolean(selection?.mode);
  const selectedIds = selection?.selectedIds ?? new Set();
  const orderMap = selection?.orderMap ?? selectionOrderMap(selectedIds, docs.map((doc) => doc.id));
  if (!docs.length) return `<div class="empty-state">
    <div class="empty-illustration">${icon(query ? 'search' : 'file')}</div>
    <h3>${query ? '검색 결과가 없어요' : '아직 스캔한 문서가 없어요'}</h3>
    <p>${query ? '제목이나 인식된 텍스트를 다른 검색어로 찾아 보세요.' : '카메라로 문서를 찍거나 사진을 가져와 시작하세요.'}</p>
    <button type="button" class="text-button" data-action="${query ? 'clear-search' : 'scan'}">${query ? '검색 지우기' : '첫 스캔 시작'} ${icon('chevron')}</button>
  </div>`;
  return `<div class="document-grid">${docs.map((doc) => {
    const cover = summaryThumbnail(doc);
    const hasOcr = (doc.ocrTexts?.length ?? 0) + (doc.ocrPages?.length ?? 0) > 0;
    const isSelected = selectionMode && selectedIds.has(doc.id);
    const order = isSelected ? orderMap.get(doc.id) : undefined;
    return `<div class="document-card${isSelected ? ' selected' : ''}" data-doc-id="${escape(doc.id)}">
    ${selectionMode ? `<label class="document-select"><input type="checkbox" data-select-doc="${escape(doc.id)}" aria-label="${escape(doc.title)} 선택"${isSelected ? ' checked' : ''}><span>선택</span><span class="selection-order-badge" data-selection-order aria-hidden="true"${order ? '' : ' hidden'}>${order ?? ''}</span><span class="sr-only" data-selection-order-sr>${order ? `합치기 순서 ${order}번` : ''}</span></label>` : ''}
    <button type="button" class="document-card-open" data-action="open" data-id="${escape(doc.id)}">
    <span class="card-cover">${cover ? `<img src="${imageURL(cover)}" alt="" loading="lazy" decoding="async">` : icon('file')}
      <span class="page-chip">${doc.pageCount}장</span></span>
    <span class="card-name">${escape(doc.title)}</span>
    <span class="card-date">${date(doc.updatedAt)} ${hasOcr ? '<span class="ocr-chip">OCR</span>' : ''}</span>
    </button>${searchHitsMarkup(doc, expandedIds)}
  </div>`;
  }).join('')}</div>`;
}

const pageTool = (name, label, action) => `<button type="button" class="button secondary" data-action="${action}">${icon(name)}${label}</button>`;

export function documentPageState(index, count, page) {
  const number = index + 1;
  return {
    previewAlt: `스캔 문서 ${number}페이지`,
    counterText: `${number} / ${count}`,
    hasOcrText: Boolean(page?.ocr?.text),
    ocrChipText: '텍스트 있음',
    moveBeforeDisabled: index === 0,
    moveAfterDisabled: index === count - 1,
    moveHintText: `현재 ${number}페이지`,
    hasMultiplePages: count > 1,
    prevPageDisabled: index === 0 || count <= 1,
    nextPageDisabled: index === count - 1 || count <= 1,
  };
}

export function pageOcrChipMarkup(pageState) {
  return pageState.hasOcrText ? `<span class="ocr-chip">${pageState.ocrChipText}</span>` : '';
}

export function syncPageOcrChip(container, pageState) {
  if (!container) return;
  const existing = container.querySelector('.ocr-chip');
  if (pageState.hasOcrText) {
    if (existing) {
      existing.textContent = pageState.ocrChipText;
    } else {
      const chip = (container.ownerDocument ?? document).createElement('span');
      chip.className = 'ocr-chip';
      chip.textContent = pageState.ocrChipText;
      container.append(chip);
    }
  } else if (existing) {
    existing.remove();
  }
}

export function documentView(doc, selected, imageURL, pageSelection = {}) {
  const index = doc.pages.indexOf(selected);
  const count = doc.pages.length;
  const pageSelectionMode = Boolean(pageSelection?.mode) && count > 0;
  const selectedPageIds = pageSelection?.selectedIds ?? new Set();
  const selectedPageCount = pageSelectionMode
    ? doc.pages.filter((item) => selectedPageIds.has(item.id)).length
    : 0;
  const hasOtherDocuments = Boolean(pageSelection?.hasOtherDocuments);
  const noSelectedPages = !pageSelectionMode || !selectedPageCount;
  const dis = (value) => (value ? ' disabled' : '');
  const pageState = selected ? documentPageState(index, count, selected) : null;
  const pageCounter = pageState?.hasMultiplePages
    ? `<div class="page-navigation"><button type="button" class="page-nav-button" data-action="prev-page" aria-label="이전 페이지" aria-keyshortcuts="PageUp ["${pageState.prevPageDisabled ? ' disabled' : ''}>${icon('left')}</button><span class="page-counter">${pageState.counterText}</span><button type="button" class="page-nav-button" data-action="next-page" aria-label="다음 페이지" aria-keyshortcuts="PageDown ]"${pageState.nextPageDisabled ? ' disabled' : ''}>${icon('right')}</button></div>`
    : `<span class="page-counter">${pageState?.counterText ?? `${index + 1} / ${count}`}</span>`;
  return `<button type="button" class="text-button back-link" data-action="home">${icon('back')}내 보관함</button>
    <header class="document-header">
      <div><div class="title-row"><h1 tabindex="-1" data-document-title>${escape(doc.title)}</h1><button type="button" class="icon-button" aria-label="문서 이름 변경" data-action="rename">${icon('pencil')}</button></div>
        <p>${count}장 · ${date(doc.updatedAt)}</p></div>
      <div class="document-actions"><button type="button" class="icon-button soft-danger" aria-label="문서 삭제" data-action="delete-doc">${icon('trash')}</button>
        <button type="button" class="button secondary" data-action="backup-doc"${!count ? ' disabled' : ''}>${icon('shield')}백업</button>
        <button type="button" class="button primary" data-action="export"${!count ? ' disabled' : ''}>${icon('download')}내보내기</button></div>
    </header>
    <div class="document-layout">
      <section class="page-view" aria-label="선택한 페이지">
        ${selected ? `<div class="page-preview" tabindex="0" role="group" aria-label="선택한 페이지 확대 보기" aria-describedby="page-zoom-hint" data-page-viewport><img src="${imageURL(selected.image)}" width="${selected.width}" height="${selected.height}" alt="${pageState.previewAlt}" draggable="false">${pageCounter}</div>
          <p class="sr-only" id="page-zoom-hint">확대 버튼이나 더하기 키로 확대하고, 방향키나 끌기로 이동하며, 0 키나 화면 맞춤 버튼으로 원래 크기로 돌아가세요.${pageState.hasMultiplePages ? ' 100% 배율에서 PageUp이나 [ 키로 이전 페이지로, PageDown이나 ] 키로 다음 페이지로 이동할 수 있어요.' : ''}</p>
          <div class="page-toolbar">
            <div>${pageTool('crop', '자르기 · 보정', 'edit')}${pageTool('text', '문자 인식', 'ocr')}${pageOcrChipMarkup(pageState)}</div>
            <div class="zoom-tools" role="group" aria-label="페이지 확대">
              <button type="button" class="icon-button" data-action="zoom-out" aria-label="축소" disabled>${icon('zoom-out')}</button>
              <span class="zoom-level" data-zoom-level aria-live="polite">100%</span>
              <button type="button" class="icon-button" data-action="zoom-in" aria-label="확대">${icon('zoom-in')}</button>
              <button type="button" class="button secondary zoom-fit-button" data-action="zoom-fit" disabled>${icon('fit')}화면 맞춤</button>
            </div>
            <div class="zoom-tools" role="group" aria-label="확대한 페이지 이동" data-pan-tools hidden>
              <button type="button" class="icon-button" data-action="pan-up" aria-label="위로 이동" disabled>${icon('up')}</button>
              <button type="button" class="icon-button" data-action="pan-down" aria-label="아래로 이동" disabled>${icon('down')}</button>
              <button type="button" class="icon-button" data-action="pan-left" aria-label="왼쪽으로 이동" disabled>${icon('left')}</button>
              <button type="button" class="icon-button" data-action="pan-right" aria-label="오른쪽으로 이동" disabled>${icon('right')}</button>
            </div>
            <div><span class="page-order-tools" role="group" aria-label="페이지 순서 이동"><button type="button" class="button secondary page-order-button" data-action="move-before" aria-label="페이지를 앞으로 이동" title="페이지를 앞으로 이동"${pageState.moveBeforeDisabled ? ' disabled' : ''}>${icon('page-before')}<span>앞으로</span></button>
              <button type="button" class="button secondary page-order-button" data-action="move-after" aria-label="페이지를 뒤로 이동" title="페이지를 뒤로 이동"${pageState.moveAfterDisabled ? ' disabled' : ''}>${icon('page-after')}<span>뒤로</span></button></span>
              <button type="button" class="icon-button soft-danger" aria-label="페이지 삭제" data-action="delete-page">${icon('trash')}</button></div>
          </div>
          ${count > 1 ? `<form class="page-toolbar page-move-form" data-page-move novalidate>
            <div><label class="search-field"><span>이동할 페이지 번호</span><input name="position" type="number" inputmode="numeric" min="1" max="${count}" step="1" required aria-describedby="page-move-hint"></label>
              <button type="submit" class="button secondary">이동</button></div>
            <p id="page-move-hint" class="field-hint">${pageState.moveHintText}</p>
            <p id="page-move-error" class="field-error" data-page-move-error role="alert"></p>
          </form>` : ''}` : `<div class="empty-state"><div class="empty-illustration">${icon('file')}</div><h2>페이지가 없어요</h2><p>새로 촬영하거나 사진을 추가할 수 있어요.</p></div>`}
      </section>
      <aside class="page-stack" aria-label="페이지 목록">
        <header class="stack-title">
          <div class="stack-title-main"><h2>페이지</h2><span class="count">${count}</span></div>
          <button type="button" class="button secondary stack-select-toggle" data-action="toggle-page-selection" aria-pressed="${pageSelectionMode}"${dis(!count)}>페이지 선택</button>
        </header>
        <div class="page-selection-bar" data-page-selection-bar role="group" aria-label="선택한 페이지 작업"${pageSelectionMode ? '' : ' hidden'}>
          <div class="page-selection-top">
            <p class="selection-count" role="status" aria-live="polite" tabindex="-1" data-page-selection-count>${selectedPageCount}장 선택됨</p>
            <div class="page-selection-quick">
              <button type="button" class="text-button" data-action="select-all-pages"${dis(!pageSelectionMode || !count || selectedPageCount >= count)}>전체 선택</button>
              <button type="button" class="text-button" data-action="clear-page-selection"${dis(noSelectedPages)}>해제</button>
            </div>
          </div>
          <div class="page-selection-actions">
            <button type="button" class="button secondary" data-action="move-pages"${dis(noSelectedPages || !hasOtherDocuments)}>${icon('move-doc')}다른 문서로 이동</button>
            <button type="button" class="button primary" data-action="split-pages"${dis(noSelectedPages)}>${icon('split')}새 문서로 분리</button>
          </div>
        </div>
        <div class="page-list">${doc.pages.map((page, i) => {
          const rowButton = `<button type="button" class="page-row" data-action="page" data-id="${escape(page.id)}"${selected === page ? ' aria-current="true"' : ''}>
          <span class="page-thumb"><img src="${imageURL(pageThumbnail(page))}" alt="" loading="lazy" decoding="async"></span>
          <span class="page-name"><strong>${i + 1}페이지</strong><small>${page.ocr?.text ? '문자 인식됨' : '스캔 이미지'}</small></span>${icon('chevron')}
        </button>`;
          if (!pageSelectionMode) return rowButton;
          const isChecked = selectedPageIds.has(page.id);
          return `<div class="page-row-item${isChecked ? ' selected' : ''}">
          <label class="page-select"><input type="checkbox" data-select-page="${escape(page.id)}" aria-label="${i + 1}페이지 선택"${isChecked ? ' checked' : ''}></label>
          ${rowButton}
        </div>`;
        }).join('')}</div>
        <div class="stack-buttons"><button type="button" class="button secondary" data-action="scan">${icon('plus')}페이지 촬영</button>
          <button type="button" class="button quiet" data-action="import">${icon('images')}사진 추가</button></div>
      </aside>
    </div>`;
}
