import { isEditedOcr, preservedEditedOcr, preservedOcrWithoutLines } from './actions/ocr-state.js';
import { normalizePageOrder } from './page-order.js';

function pageList(numbers) {
  return numbers.map((number) => `${number}페이지`).join(', ');
}

function sideLabel(side) {
  return side === 1 ? '오른쪽 페이지' : '왼쪽 페이지';
}

function mergePreservedEntries(entries, savedAt) {
  if (entries.length === 0) return null;
  if (entries.length === 1) {
    const [only] = entries;
    return only.isCurrent
      ? preservedOcrWithoutLines(preservedEditedOcr(only.ocr, 'edit', savedAt))
      : preservedOcrWithoutLines(only.preserved);
  }
  const hasCurrent = entries.some((entry) => entry.isCurrent);
  const reasons = new Set(entries.map((entry) => entry.reason).filter(Boolean));
  const reason = hasCurrent ? 'edit' : (reasons.size === 1 ? [...reasons][0] : 'mixed');
  return {
    text: entries.map((entry) => `${entry.label}\n${entry.text}`).join('\n\n'),
    reason,
    savedAt,
  };
}

function combinedPreserved(bySide, savedAt) {
  const entries = [];
  for (const page of bySide) {
    if (isEditedOcr(page.ocr)) {
      entries.push({
        label: `${sideLabel(page.side)} 교정본`,
        text: page.ocr?.text ?? '',
        reason: 'edit',
        ocr: page.ocr,
        isCurrent: true,
      });
    }
    if (page.preservedOcr) {
      entries.push({
        label: `${sideLabel(page.side)} 이전 보관본`,
        text: page.preservedOcr.text ?? '',
        reason: page.preservedOcr.reason,
        preserved: page.preservedOcr,
        isCurrent: false,
      });
    }
  }
  return mergePreservedEntries(entries, savedAt);
}

function splitPreserved(sourcePage, savedAt) {
  if (!sourcePage) return null;
  const entries = [];
  if (isEditedOcr(sourcePage.ocr)) {
    entries.push({
      label: '현재 교정본',
      text: sourcePage.ocr?.text ?? '',
      reason: 'edit',
      ocr: sourcePage.ocr,
      isCurrent: true,
    });
  }
  if (sourcePage.preservedOcr) {
    entries.push({
      label: '이전 보관본',
      text: sourcePage.preservedOcr.text ?? '',
      reason: sourcePage.preservedOcr.reason,
      preserved: sourcePage.preservedOcr,
      isCurrent: false,
    });
  }
  return mergePreservedEntries(entries, savedAt);
}

export function describeModeChange(pages, sourceId, toMode, pageOrder = 'ltr') {
  const to = toMode === 'book' ? 'book' : 'document';
  const order = normalizePageOrder(pageOrder);
  const entries = pages
    .map((page, index) => ({ page, number: index + 1 }))
    .filter(({ page }) => page.sourceId === sourceId);
  const pageNumbers = entries.map(({ number }) => number);
  const editedPageNumbers = entries.filter(({ page }) => isEditedOcr(page.ocr)).map(({ number }) => number);
  const hasPreserved = entries.some(({ page }) => page.preservedOcr);
  const hasAutomaticText = entries.some(({ page }) => Boolean(page.ocr?.text?.trim()) && !isEditedOcr(page.ocr));
  const firstPageNumber = pageNumbers[0] ?? pages.length + 1;
  const lastPageNumber = pageNumbers[pageNumbers.length - 1] ?? firstPageNumber;
  const hasFollowing = lastPageNumber < pages.length;
  const sideOrderText = order === 'rtl' ? '오른쪽·왼쪽' : '왼쪽·오른쪽';
  const orderText = to === 'book'
    ? `${firstPageNumber}페이지가 ${sideOrderText} 두 장으로 나뉘어 ${firstPageNumber}페이지와 ${firstPageNumber + 1}페이지 자리에 순서대로 들어가요.${hasFollowing ? ' 뒤의 페이지는 한 장씩 뒤로 밀려요.' : ''}`
    : `${pageList(pageNumbers)}가 ${firstPageNumber}페이지 자리에 한 장으로 합쳐져요.${hasFollowing ? ' 뒤의 페이지는 앞으로 당겨져요.' : ''}`;
  const targetPlace = to === 'book' ? (order === 'rtl' ? '오른쪽 페이지' : '왼쪽 페이지') : '합쳐진 페이지';
  const preservedText = editedPageNumbers.length && hasPreserved
    ? `${pageList(editedPageNumbers)}에 저장한 교정본과 이전에 보관해 둔 교정본은 모두 ${targetPlace}의 보관본으로 합쳐져 남아 문자 인식 창에서 복구할 수 있어요.`
    : editedPageNumbers.length
      ? `${pageList(editedPageNumbers)}에 저장한 교정본은 ${targetPlace}의 보관본으로 남아 문자 인식 창에서 복구할 수 있어요.`
      : hasPreserved
        ? '이전에 보관해 둔 교정본은 새 페이지의 보관본으로 남아 문자 인식 창에서 복구할 수 있어요.'
        : '영향받는 교정본은 없어요.';
  const automaticText = hasAutomaticText
    ? '자동으로 인식한 텍스트는 새 페이지에 맞지 않아 지워지므로, 저장 후 문자 인식을 다시 실행해 주세요.'
    : '';
  const summaryText = [orderText, preservedText, automaticText].filter(Boolean).join(' ');
  return {
    toMode: to,
    pageOrder: order,
    fromCount: entries.length,
    toCount: to === 'book' ? 2 : 1,
    firstPageNumber,
    pageNumbers,
    editedPageNumbers,
    orderText,
    preservedText,
    automaticText,
    summaryText,
    confirmText: `${summaryText} 계속 편집하면 기존 자료는 그대로 남아요.`,
  };
}

export function buildModeChangePages({ pages, sourceId, mode, pageOrder = 'ltr', renders, makeId, savedAt }) {
  const bySide = pages
    .filter((page) => page.sourceId === sourceId)
    .sort((a, b) => (a.side ?? 0) - (b.side ?? 0));
  const importedFileKey = bySide.find((page) => page.importedFileKey)?.importedFileKey;
  if (mode === 'book') {
    const order = normalizePageOrder(pageOrder);
    const sides = order === 'rtl' && renders.length === 2 ? [1, 0] : renders.map((_, side) => side);
    const preserved = splitPreserved(bySide[0], savedAt);
    return sides.map((side, index) => {
      const render = renders[side];
      return {
        id: makeId(),
        sourceId,
        side,
        width: render.width,
        height: render.height,
        image: render.image,
        ...(render.thumbnail ? { thumbnail: render.thumbnail } : {}),
        ocr: null,
        preservedOcr: index === 0 ? preserved : null,
        ...(importedFileKey ? { importedFileKey } : {}),
      };
    });
  }
  const preservedList = [combinedPreserved(bySide, savedAt)];
  return renders.map((render, side) => ({
    id: makeId(),
    sourceId,
    side,
    width: render.width,
    height: render.height,
    image: render.image,
    ...(render.thumbnail ? { thumbnail: render.thumbnail } : {}),
    ocr: null,
    preservedOcr: preservedList[side] ?? null,
    ...(importedFileKey ? { importedFileKey } : {}),
  }));
}

export function restructurePagesForModeChange(pages, sourceId, replacements) {
  const firstIndex = pages.findIndex((page) => page.sourceId === sourceId);
  if (firstIndex < 0) return [...pages, ...replacements];
  const rest = pages.filter((page) => page.sourceId !== sourceId);
  const insertAt = pages.slice(0, firstIndex).filter((page) => page.sourceId !== sourceId).length;
  return [...rest.slice(0, insertAt), ...replacements, ...rest.slice(insertAt)];
}
