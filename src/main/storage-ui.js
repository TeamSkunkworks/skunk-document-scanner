import { persistRequestMessage, readStorageStatus, requestPersistentStorage, summarizeStorage } from '../storage.js';
import { storagePanel } from '../views.js';

export function createStorageUI({ app, getNavigation }) {
  let storageStatus = summarizeStorage({ offlineReady: null });
  let storageMessage = '';

  function updatePanel(focusMessage = false) {
    const panel = app.querySelector('[data-storage-panel]');
    if (!panel) return;
    const hadFocus = panel.contains(document.activeElement);
    panel.outerHTML = storagePanel(storageStatus, storageMessage);
    if (hadFocus || focusMessage) app.querySelector('[data-storage-message]')?.focus({ preventScroll: true });
  }

  async function refreshStatus(messageText = '') {
    const nav = getNavigation();
    const panel = app.querySelector('[data-storage-panel]');
    const hadFocus = panel?.contains(document.activeElement) ?? false;
    if (!messageText) storageMessage = '';
    const next = await readStorageStatus(undefined, storageStatus.offlineReady);
    storageStatus = summarizeStorage({ ...next, offlineReady: storageStatus.offlineReady });
    if (nav === getNavigation()) storageMessage = messageText;
    updatePanel(hadFocus);
  }

  async function requestPersist(button) {
    const nav = getNavigation();
    button.disabled = true;
    button.textContent = '요청하는 중…';
    const result = await requestPersistentStorage(undefined, storageStatus.offlineReady);
    storageStatus = summarizeStorage({ ...result.status, offlineReady: storageStatus.offlineReady });
    if (nav === getNavigation()) storageMessage = persistRequestMessage(result.granted);
    updatePanel(true);
  }

  async function initStatus() {
    const nextStorage = await readStorageStatus(undefined, storageStatus.offlineReady);
    storageStatus = summarizeStorage({ ...nextStorage, offlineReady: storageStatus.offlineReady });
  }

  function setOfflineReady({ offlineReady }) {
    storageStatus = summarizeStorage({ ...storageStatus, offlineReady });
    updatePanel();
  }

  return {
    getStatus: () => storageStatus,
    getMessage: () => storageMessage,
    clearMessage: () => { storageMessage = ''; },
    updatePanel,
    refreshStatus,
    requestPersist,
    initStatus,
    setOfflineReady,
  };
}
