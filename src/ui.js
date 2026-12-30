import { isQuotaError, quotaFailureGuidance } from './storage.js';

const icons = {
  scan: '<path d="M8 3H5a2 2 0 0 0-2 2v3m13-5h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3m13-5v3a2 2 0 0 1-2 2h-3M3 12h18"/>',
  library: '<rect x="3" y="3" width="7" height="7" rx="1.4"/><rect x="14" y="3" width="7" height="7" rx="1.4"/><rect x="3" y="14" width="7" height="7" rx="1.4"/><rect x="14" y="14" width="7" height="7" rx="1.4"/>',
  upload: '<path d="M12 16V3m-5 5 5-5 5 5m5 8v3a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-3"/>',
  images: '<rect x="6" y="3" width="15" height="15" rx="2"/><path d="M3 7v12a2 2 0 0 0 2 2h12m-11-8 4-4 4 4 2-2 5 5"/><circle cx="16" cy="7" r=".9"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  shield: '<path d="M12 22s7-3 7-9V5l-7-3-7 3v8c0 6 7 9 7 9Z"/><path d="m9 12 2 2 4-4"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
  back: '<path d="m12 5-7 7 7 7M5 12h14"/>',
  file: '<path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10zM13 3v7h7M8 14h8m-8 3h6"/>',
  up: '<path d="m6 11 6-6 6 6m-6-6v14"/>',
  down: '<path d="m6 13 6 6 6-6m-6 6V5"/>',
  'page-before': '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="m9 10 3-3 3 3M12 7v7"/>',
  'page-after': '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="m9 14 3 3 3-3M12 10v7"/>',
  left: '<path d="M19 12H5m6 6-6-6 6-6"/>',
  right: '<path d="M5 12h14m-6 6 6-6-6-6"/>',
  'zoom-in': '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5M10.5 8v5M8 10.5h5"/>',
  'zoom-out': '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5M8 10.5h5"/>',
  fit: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  crop: '<path d="M6 2v14a2 2 0 0 0 2 2h14M2 6h14a2 2 0 0 1 2 2v14"/>',
  'rotate-left': '<path d="M3 11a9 9 0 1 1 2 7M3 4v7h7"/>',
  rotate: '<path d="M21 11a9 9 0 1 0-2 7M21 4v7h-7"/>',
  pencil: '<path d="m14 6 4 4M4 20l4.5-1L20 7.5 16.5 4 5 15.5z"/>',
  trash: '<path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7"/>',
  text: '<path d="M8 3H5a2 2 0 0 0-2 2v3m13-5h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3m13-5v3a2 2 0 0 1-2 2h-3M7 16l4-8h2l4 8m-8.5-3h7"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5m4 6v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3"/>',
  x: '<path d="m6 6 12 12M18 6 6 18"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  book: '<path d="M12 6C9 3 5 3 3 4v15c3-1 6-1 9 1 3-2 6-2 9-1V4c-2-1-6-1-9 2v14"/>',
  camera: '<path d="M4 6h4l2-3h4l2 3h4a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z"/><circle cx="12" cy="13" r="4"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  erase: '<path d="m4 13 9-9a2 2 0 0 1 3 0l4 4a2 2 0 0 1 0 3l-9 9H8l-4-4a2 2 0 0 1 0-3Zm5-5 7 7m-5 5h10"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v.1"/>',
  share: '<path d="M12 15V3m-4 4 4-4 4 4M8 10H5a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7a2 2 0 0 0-2-2h-3"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  grip: '<circle cx="9" cy="6" r="1.25" fill="currentColor" stroke="none"/><circle cx="15" cy="6" r="1.25" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.25" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.25" fill="currentColor" stroke="none"/><circle cx="9" cy="18" r="1.25" fill="currentColor" stroke="none"/><circle cx="15" cy="18" r="1.25" fill="currentColor" stroke="none"/>',
  sparkle: '<path d="M5 3v4M3 5h4M6 17v4m-2-2h4m5-16 2.2 6.6L21 12l-5.8 2.4L13 21l-2.2-6.6L5 12l5.8-2.4L13 3Z"/>',
};

export const icon = (name) => `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${icons[name]}</svg>`;

export function escape(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

export function contextualLabel(visibleLabel, context = '', separator = ', ') {
  const label = String(visibleLabel ?? '').trim();
  const suffix = String(context ?? '').trim();
  if (!suffix) return label;
  if (!label) return suffix;
  return `${label}${separator}${suffix}`;
}

export function dialogHeader(title, subtitle = '') {
  return `<header class="dialog-header"><div><h2 id="dialog-title">${escape(title)}</h2>${subtitle ? `<p>${escape(subtitle)}</p>` : ''}</div>
    <button type="button" class="icon-button" data-close aria-label="닫기">${icon('x')}</button></header>`;
}

export function requestDialogClose(dialog) {
  if (!dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) return false;
  dialog.close();
  return true;
}

let dialogTitleSerial = 0;

function focusCandidates({ action, targetId, elementId, label, viewport }) {
  const pool = action
    ? document.querySelectorAll('[data-action]')
    : viewport
      ? document.querySelectorAll('[data-page-viewport]')
      : document.querySelectorAll('*');
  return [...pool].filter((element) =>
    (element.dataset?.action ?? '') === action
    && (element.dataset?.id ?? '') === targetId
    && (element.id ?? '') === elementId
    && (element.getAttribute?.('aria-label') ?? '') === label
    && element.hasAttribute?.('data-page-viewport') === viewport);
}

export function captureFocusDescriptor(element = document.activeElement) {
  if (!element || element === document.body || !element.isConnected || typeof element.getAttribute !== 'function') return null;
  const descriptor = {
    action: element.dataset?.action ?? '',
    targetId: element.dataset?.id ?? '',
    elementId: element.id ?? '',
    label: element.getAttribute('aria-label') ?? '',
    viewport: element.hasAttribute('data-page-viewport'),
  };
  if (!descriptor.action && !descriptor.targetId && !descriptor.elementId && !descriptor.label && !descriptor.viewport) return null;
  const index = focusCandidates(descriptor).indexOf(element);
  return index < 0 ? null : { ...descriptor, index };
}

function isFocusableTarget(target) {
  if (!target || !target.isConnected || target.disabled) return false;
  if (target.hidden || target.closest?.('[hidden]')) return false;
  if (target.inert || target.closest?.('[inert]')) return false;
  return typeof target.focus === 'function';
}

export function resolveFocusDescriptor(descriptor) {
  if (!descriptor) return null;
  const candidates = focusCandidates(descriptor);
  const target = candidates[descriptor.index] ?? candidates[0];
  return isFocusableTarget(target) ? target : null;
}

export function restoreFocusDescriptor(descriptor) {
  const target = resolveFocusDescriptor(descriptor);
  if (!target) return false;
  target.focus({ preventScroll: true });
  return document.activeElement === target;
}

export function handoffFocusOnDisable(element, resolveFallback) {
  if (!element || typeof document === 'undefined') return false;
  const active = document.activeElement;
  if (!active || (active !== element && !element.contains?.(active))) return false;
  const fallback = typeof resolveFallback === 'function' ? resolveFallback(element) : resolveFallback;
  if (!isFocusableTarget(fallback) || fallback === element || element.contains?.(fallback)) return false;
  fallback.focus({ preventScroll: true });
  return document.activeElement === fallback;
}

export function openDialog(className, content, onClose) {
  const previous = document.activeElement;
  const previousDescriptor = captureFocusDescriptor(previous);
  const dialog = document.createElement('dialog');
  const titleId = document.getElementById('dialog-title') ? `dialog-title-${dialogTitleSerial += 1}` : 'dialog-title';
  dialog.className = className;
  dialog.setAttribute('aria-labelledby', titleId);
  dialog.innerHTML = content;
  if (titleId !== 'dialog-title') dialog.querySelector('#dialog-title')?.setAttribute('id', titleId);
  dialog.addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) requestDialogClose(dialog);
  });
  dialog.addEventListener('cancel', (event) => {
    if (isBusy(dialog)) event.preventDefault();
  });
  dialog.addEventListener('close', () => {
    dialog.remove();
    onClose?.();
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    if (previous?.isConnected) previous.focus({ preventScroll: true });
    else restoreFocusDescriptor(previousDescriptor);
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

export function preserveBusyFocus(container, source = typeof document === 'undefined' ? null : document.activeElement) {
  if (!container || !source || typeof document === 'undefined') return null;
  const active = document.activeElement;
  if (!active || active === document.body || !container.contains?.(active)) return null;
  if (active !== source && !source.contains?.(active)) return null;

  let pending = true;
  const isDialog = container.tagName === 'DIALOG';
  function cancel() {
    pending = false;
    document.removeEventListener('focusin', cancel, true);
    if (isDialog) container.removeEventListener('close', cancel);
  }

  document.addEventListener('focusin', cancel, true);
  if (isDialog) container.addEventListener('close', cancel);

  const finish = (resolveTarget, options) => {
    if (!pending) return false;
    cancel();
    if (isDialog ? !container.open : !container.isConnected) return false;
    const target = typeof resolveTarget === 'function' ? resolveTarget() : resolveTarget;
    if (!isFocusableTarget(target)) return false;
    target.focus(options);
    return document.activeElement === target;
  };
  finish.cancel = cancel;
  return finish;
}

export function handoffDialogFocus(dialog, source = typeof document === 'undefined' ? null : document.activeElement) {
  return preserveBusyFocus(dialog, source) ?? undefined;
}

let politeAnnouncer = null;
let assertiveAnnouncer = null;
const announcementStates = new WeakMap();
const repeatInterval = 1000;

function announcerRegion(assertive) {
  if (typeof document === 'undefined') return null;
  if (assertive) {
    assertiveAnnouncer ??= document.querySelector('#live-assertive') ?? document.body.appendChild(Object.assign(document.createElement('div'), { id: 'live-assertive', className: 'sr-only' }));
    if (!assertiveAnnouncer.hasAttribute('role')) assertiveAnnouncer.setAttribute('role', 'alert');
    if (!assertiveAnnouncer.hasAttribute('aria-live')) assertiveAnnouncer.setAttribute('aria-live', 'assertive');
    if (!assertiveAnnouncer.hasAttribute('aria-atomic')) assertiveAnnouncer.setAttribute('aria-atomic', 'true');
    return assertiveAnnouncer;
  }
  politeAnnouncer ??= document.querySelector('#live-polite') ?? document.body.appendChild(Object.assign(document.createElement('div'), { id: 'live-polite', className: 'sr-only' }));
  if (!politeAnnouncer.hasAttribute('role')) politeAnnouncer.setAttribute('role', 'status');
  if (!politeAnnouncer.hasAttribute('aria-live')) politeAnnouncer.setAttribute('aria-live', 'polite');
  if (!politeAnnouncer.hasAttribute('aria-atomic')) politeAnnouncer.setAttribute('aria-atomic', 'true');
  return politeAnnouncer;
}

function writeAnnouncer(region, text) {
  const previous = announcementStates.get(region);
  const now = Date.now();
  if (previous?.text === text) {
    if (now < previous.repeatAfter) return;
    previous.repeatAfter = now + repeatInterval;
    region.textContent = '';
    previous.timer = setTimeout(() => {
      if (region.isConnected) region.textContent = text;
    }, 60);
    return;
  }
  clearTimeout(previous?.timer);
  announcementStates.set(region, { text, repeatAfter: now });
  region.textContent = text;
}

export function announce(text, options = {}) {
  const messageText = String(text ?? '');
  if (!messageText) return;
  const region = announcerRegion(Boolean(options.assertive));
  if (!region) return;
  writeAnnouncer(region, messageText);
}

function describedByTokens(element) {
  return (element?.getAttribute?.('aria-describedby') ?? '').trim().split(/\s+/).filter(Boolean);
}

function errorReferencedElsewhere(errorEl, excludedInput) {
  const errorId = errorEl?.id;
  const root = errorEl?.getRootNode?.();
  if (!errorId || typeof root?.querySelectorAll !== 'function') return false;
  for (const field of root.querySelectorAll('[aria-invalid="true"]')) {
    if (field !== excludedInput && describedByTokens(field).includes(errorId)) return true;
  }
  return false;
}

export function setFieldError(input, errorEl, errorMessage = '') {
  const text = String(errorMessage ?? '');
  const errorId = errorEl?.id ?? '';
  if (text) {
    if (input) {
      input.setAttribute('aria-invalid', 'true');
      if (errorId) {
        const tokens = describedByTokens(input);
        if (!tokens.includes(errorId)) tokens.push(errorId);
        input.setAttribute('aria-describedby', tokens.join(' '));
      }
    }
    if (errorEl && errorEl.textContent !== text) errorEl.textContent = text;
    return;
  }
  if (input) {
    input.removeAttribute('aria-invalid');
    if (errorId) {
      const tokens = describedByTokens(input).filter((token) => token !== errorId);
      if (tokens.length) input.setAttribute('aria-describedby', tokens.join(' '));
      else input.removeAttribute('aria-describedby');
    }
  }
  if (errorEl && errorEl.textContent !== '' && !errorReferencedElsewhere(errorEl, input)) {
    errorEl.textContent = '';
  }
}

export function isBusy(dialog) {
  return dialog?.hasAttribute('data-busy') ?? false;
}

export function setBusy(dialog, busy) {
  if (busy) dialog.setAttribute('data-busy', 'true');
  else dialog.removeAttribute('data-busy');
  dialog.querySelector('[data-close]').disabled = busy;
}

export function message(error, fallback = '작업을 완료하지 못했어요.') {
  if (isQuotaError(error)) return quotaFailureGuidance('save');
  return /[가-힣]/.test(error?.message ?? '') ? error.message : fallback;
}

export function conflictPanelMarkup({
  className = 'ocr-guard',
  messageAttr = 'data-conflict-message',
  messageId = '',
  role = '',
  labelledBy = '',
  reapplyClass = 'button primary',
  preserveClass = 'button secondary',
  cancelClass = 'button quiet',
} = {}) {
  if (typeof messageAttr !== 'string' || !/^[a-z][a-z0-9-]*$/.test(messageAttr)) {
    throw new TypeError(`Invalid conflict message attribute: ${messageAttr}`);
  }
  const panelAttrs = [
    `class="${escape(className)}"`,
    'data-conflict-panel',
    role ? `role="${escape(role)}"` : '',
    labelledBy ? `aria-labelledby="${escape(labelledBy)}"` : '',
    'hidden',
  ].filter(Boolean).join(' ');
  const messageAttrs = [
    messageId ? `id="${escape(messageId)}"` : '',
    messageAttr,
  ].filter(Boolean).join(' ');
  return `<div ${panelAttrs}>
      <p ${messageAttrs}></p>
      <div class="actions-row">
        <button type="button" class="${escape(reapplyClass)}" data-conflict-reapply>최신 버전에 다시 적용</button>
        <button type="button" class="${escape(preserveClass)}" data-conflict-preserve>새 문서로 따로 보관</button>
        <button type="button" class="${escape(cancelClass)}" data-conflict-cancel>계속 편집</button>
      </div>
    </div>`;
}

export function createConflictController(dialog, {
  reload,
  saveAsNew,
  fallbackMessage = '다른 탭에서 문서가 변경됐어요.',
  onShow,
  onClear,
} = {}) {
  const panel = dialog.querySelector('[data-conflict-panel]');
  const messageElement = panel.querySelector('[data-conflict-message], [data-conflict-text]');
  const reapplyButton = panel.querySelector('[data-conflict-reapply]');
  const preserveButton = panel.querySelector('[data-conflict-preserve]');
  const cancelButton = panel.querySelector('[data-conflict-cancel]');
  let active = null;

  function primaryAction() {
    return !reapplyButton.hidden
      ? reapplyButton
      : !preserveButton.hidden
        ? preserveButton
        : cancelButton;
  }

  function focusAction() {
    primaryAction().focus({ preventScroll: true });
  }

  function show(error, payload = error) {
    active = payload;
    messageElement.textContent = message(error, fallbackMessage);
    panel.hidden = false;
    reapplyButton.hidden = error.code !== 'changed' || typeof reload !== 'function';
    preserveButton.hidden = typeof saveAsNew !== 'function';
    onShow?.(error, active);
    focusAction();
  }

  function clear(...args) {
    active = null;
    panel.hidden = true;
    messageElement.textContent = '';
    onClear?.(...args);
  }

  return {
    reapplyButton,
    preserveButton,
    cancelButton,
    show,
    clear,
    primaryAction,
    focusAction,
    isOpen: () => !panel.hidden,
    current: () => active,
  };
}
