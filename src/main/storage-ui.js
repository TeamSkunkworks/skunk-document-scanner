import { isOfflineCode, recordOfflineFailure, setDiagnosticRevision, validRevision } from '../diagnostics.js';
import { persistRequestMessage, readStorageStatus, requestPersistentStorage, storageStatusCopy, summarizeStorage } from '../storage.js';
import { announce, captureFocusDescriptor, preserveBusyFocus, resolveFocusDescriptor } from '../ui.js';
import { storagePanel } from '../views.js';

const SW_CONTROLLER_CHANGE_TIMEOUT_MS = 6000;

function registrationFailureCode(error) {
  if (error?.name === 'NetworkError') return 'connection';
  if (error?.name === 'QuotaExceededError' || error?.name === 'NS_ERROR_DOM_QUOTA_REACHED' || error?.code === 22) return 'quota';
  if (error?.name === 'NotSupportedError' || error?.name === 'SecurityError' || error?.name === 'InvalidStateError') return 'unavailable';
  return 'unknown';
}

export function createStorageUI({ app, getNavigation }) {
  let storageStatus = summarizeStorage({ offlineReady: null, swState: 'unknown' });
  let storageMessage = '';
  let lastOfflineAnnouncement = '';
  let swRegistration = null;
  let applyingSwGeneration = null;
  let swApplyTimer = null;
  let swSyncGeneration = 0;
  let swInstallAttempt = null;

  function clearSwApplyTimer() {
    if (swApplyTimer === null) return;
    clearTimeout(swApplyTimer);
    swApplyTimer = null;
  }

  function resolvePanelFocusTarget(descriptor, preferMessage = false) {
    const panel = app.querySelector('[data-storage-panel]');
    if (!panel) return null;
    if (descriptor?.elementId === 'storage-summary') {
      return panel.querySelector('#storage-summary');
    }
    const messageEl = storageMessage.trim() ? panel.querySelector('[data-storage-message]') : null;
    if (preferMessage && messageEl) return messageEl;
    const restored = resolveFocusDescriptor(descriptor);
    if (restored && panel.contains(restored)) return restored;
    if (messageEl) return messageEl;
    return panel.querySelector('.storage-panel-actions button:not([disabled])')
      ?? panel.querySelector('#storage-summary');
  }

  function trackStorageActionFocus(button) {
    if (!button) return null;
    const descriptor = captureFocusDescriptor(button);
    const finishFocus = preserveBusyFocus(app, button);
    if (!finishFocus) return null;
    return {
      restore: (preferMessage = false) => finishFocus(() => resolvePanelFocusTarget(descriptor, preferMessage), { preventScroll: true }),
      cancel: () => finishFocus.cancel(),
    };
  }

  function updatePanel(focusMessage = false, { manageFocus = true } = {}) {
    const panel = app.querySelector('[data-storage-panel]');
    if (!panel) return;
    const active = document.activeElement;
    const hadFocus = manageFocus && panel.contains(active) && !active?.disabled;
    const descriptor = hadFocus ? captureFocusDescriptor(active) : null;
    const focusSummary = hadFocus && active?.id === 'storage-summary';
    const wasOpen = panel.querySelector('[data-storage-details]')?.open ?? false;
    panel.outerHTML = storagePanel(storageStatus, storageMessage, { open: wasOpen });
    if (!manageFocus) return;
    if (focusSummary) {
      app.querySelector('#storage-summary')?.focus({ preventScroll: true });
      return;
    }
    if (!hadFocus && !focusMessage) return;
    resolvePanelFocusTarget(descriptor, focusMessage)?.focus({ preventScroll: true });
  }

  async function refreshStatus(messageText = '', button = null) {
    const nav = getNavigation();
    const actionFocus = trackStorageActionFocus(button);
    const panel = app.querySelector('[data-storage-panel]');
    const hadFocus = panel?.contains(document.activeElement) ?? false;
    if (button) {
      button.disabled = true;
      button.textContent = '확인하는 중…';
    }
    if (!messageText) storageMessage = '';
    try {
      const next = await readStorageStatus(undefined, storageStatus.offlineReady);
      storageStatus = summarizeStorage({ ...next, offlineReady: storageStatus.offlineReady, swState: storageStatus.swState });
      if (nav === getNavigation()) storageMessage = messageText;
      updatePanel(actionFocus ? false : hadFocus, { manageFocus: !actionFocus });
      if (nav === getNavigation()) actionFocus?.restore(true);
      else actionFocus?.cancel();
    } catch (error) {
      if (nav === getNavigation()) {
        updatePanel(false, { manageFocus: !actionFocus });
        actionFocus?.restore(false);
      } else {
        actionFocus?.cancel();
      }
      throw error;
    }
  }

  async function requestPersist(button) {
    const nav = getNavigation();
    const actionFocus = trackStorageActionFocus(button);
    button.disabled = true;
    button.textContent = '요청하는 중…';
    try {
      const result = await requestPersistentStorage(undefined, storageStatus.offlineReady);
      storageStatus = summarizeStorage({ ...result.status, offlineReady: storageStatus.offlineReady, swState: storageStatus.swState });
      if (nav === getNavigation()) storageMessage = persistRequestMessage(result.granted);
      updatePanel(actionFocus ? false : nav === getNavigation(), { manageFocus: !actionFocus });
      if (nav === getNavigation()) actionFocus?.restore(true);
      else actionFocus?.cancel();
    } catch (error) {
      if (nav === getNavigation()) {
        updatePanel(false, { manageFocus: !actionFocus });
        actionFocus?.restore(false);
      } else {
        actionFocus?.cancel();
      }
      throw error;
    }
  }

  async function initStatus() {
    const nextStorage = await readStorageStatus(undefined, storageStatus.offlineReady);
    storageStatus = summarizeStorage({ ...nextStorage, offlineReady: storageStatus.offlineReady, swState: storageStatus.swState });
  }

  function setSwStatus(swState, offlineReady) {
    storageStatus = summarizeStorage({ ...storageStatus, swState, offlineReady });
    const copy = storageStatusCopy(storageStatus);
    // The startup screen replaces the library, so an offline-install status would
    // talk over the assertive startup error and name the wrong problem.
    if (!app.querySelector('.startup') && copy.offlineLabel !== lastOfflineAnnouncement) {
      lastOfflineAnnouncement = copy.offlineLabel;
      announce(copy.offlineLabel);
    }
    updatePanel();
  }

  function sendSwMessage(worker, type, statusKey = 'complete', timeoutMs = 8000) {
    if (!worker || typeof MessageChannel === 'undefined') return Promise.resolve(null);
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      const finish = (result) => {
        clearTimeout(timer);
        channel.port1.close();
        resolve(result);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      channel.port1.onmessage = ({ data }) => {
        if (data?.type !== undefined && data.type !== type) return;
        finish({
          complete: data?.[statusKey] === true,
          revision: validRevision(data?.revision),
          code: isOfflineCode(data?.code) ? data.code : undefined,
        });
      };
      try {
        worker.postMessage({ type }, [channel.port2]);
      } catch {
        channel.port2.close();
        finish(null);
      }
    });
  }

  function verifyPrecache(worker) {
    return sendSwMessage(worker, 'skunk:precache-status');
  }

  function repairPrecache(worker) {
    return sendSwMessage(worker, 'skunk:repair-precache', 'complete', 15000);
  }

  function observePrecache(worker, reply) {
    if (!worker) return false;
    if (reply?.revision && worker === swRegistration?.active
      && !validRevision(document.querySelector('meta[name="skunk-release"]')?.content)) {
      setDiagnosticRevision(reply.revision);
    }
    if (!reply?.complete) recordOfflineFailure(reply ? reply.code ?? 'unknown' : 'unavailable', reply?.revision);
    return reply?.complete ?? null;
  }

  function recordInstallFallback(generation, code) {
    const attempt = swInstallAttempt;
    if (attempt?.generation !== generation || attempt.installed) {
      recordOfflineFailure(code);
    } else if (!attempt.reported && !attempt.fallback) {
      attempt.fallback = recordOfflineFailure(code);
    }
  }

  async function applyPrecacheVerification(worker, generation) {
    const reply = await verifyPrecache(worker);
    if (generation !== swSyncGeneration) return;
    const complete = observePrecache(worker, reply);
    if (complete === null) {
      setSwStatus('unknown', null);
    } else {
      setSwStatus(complete ? 'ready' : 'failed', complete);
    }
  }

  async function settleWaitingWorker(registration, generation, { activeReady, waitingWorker } = {}) {
    const waiting = waitingWorker ?? registration.waiting ?? null;
    if (!waiting) return;
    const active = registration.active;
    const [waitingReply, activeReply] = await Promise.all([
      verifyPrecache(waiting),
      activeReady === undefined ? verifyPrecache(active) : null,
    ]);
    if (generation !== swSyncGeneration || (registration.waiting ?? waitingWorker) !== waiting || registration.active !== active) return;
    const offlineReady = activeReady === undefined ? observePrecache(active, activeReply) : activeReady;
    const waitingComplete = observePrecache(waiting, waitingReply);
    setSwStatus(waitingComplete === false ? 'failed' : 'waiting', offlineReady);
  }

  async function syncSwState(registration, { preserveUpdateFailed = false } = {}) {
    if (!registration) return;
    const generation = ++swSyncGeneration;
    if (registration.waiting) {
      await settleWaitingWorker(registration, generation);
      return;
    }
    if (registration.installing) {
      const previousOfflineReady = registration.active ? storageStatus.offlineReady : false;
      setSwStatus('installing', previousOfflineReady);
      const worker = registration.installing;
      const attempt = swInstallAttempt?.worker === worker ? swInstallAttempt : { worker, reported: false };
      attempt.generation = generation;
      swInstallAttempt = attempt;
      let handled = false;
      const handleWorkerState = async () => {
        if (handled || generation !== swSyncGeneration) return;
        if (worker.state === 'installed') {
          handled = true;
          attempt.installed = true;
          if (navigator.serviceWorker.controller) {
            await settleWaitingWorker(registration, generation, { waitingWorker: registration.waiting ?? worker });
          } else {
            await applyPrecacheVerification(registration.active ?? worker, generation);
          }
        } else if (worker.state === 'redundant' && !attempt.installed) {
          handled = true;
          recordInstallFallback(generation, 'unknown');
          const active = registration.active;
          if (active) {
            const knownReady = storageStatus.offlineReady;
            const reply = await verifyPrecache(active);
            if (generation !== swSyncGeneration) return;
            const complete = reply ? observePrecache(active, reply) : null;
            if (complete === false) {
              setSwStatus('failed', false);
            } else {
              setSwStatus('update-failed', complete === true ? true : knownReady);
            }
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
      if (preserveUpdateFailed && storageStatus.swState === 'update-failed') {
        const knownReady = storageStatus.offlineReady;
        const active = registration.active;
        const reply = await verifyPrecache(active);
        if (generation !== swSyncGeneration) return;
        const complete = reply ? observePrecache(active, reply) : null;
        if (complete === false) {
          setSwStatus('failed', false);
        } else {
          setSwStatus('update-failed', complete === true ? true : knownReady);
        }
        return;
      }
      await applyPrecacheVerification(registration.active, generation);
    }
  }

  async function registerServiceWorker() {
    if (!import.meta.env.PROD || !('serviceWorker' in navigator) || !window.isSecureContext) return;
    const generation = ++swSyncGeneration;
    setSwStatus('installing', false);
    try {
      const registration = await navigator.serviceWorker.register(new URL('./sw.js', document.baseURI));
      if (generation !== swSyncGeneration) return;
      swRegistration = registration;
      if (!registration._skunkUpdateBound) {
        registration._skunkUpdateBound = true;
        registration.addEventListener('updatefound', () => {
          if (registration === swRegistration) void syncSwState(registration);
        });
      }
      await syncSwState(registration);
    } catch (error) {
      if (generation === swSyncGeneration) {
        recordInstallFallback(generation, registrationFailureCode(error));
        setSwStatus('failed', false);
      }
    }
  }

  async function retryServiceWorker(button) {
    const actionFocus = trackStorageActionFocus(button);
    button.disabled = true;
    const generation = ++swSyncGeneration;
    const previousOfflineReady = swRegistration?.active ? storageStatus.offlineReady : false;
    let superseded = false;
    setSwStatus('installing', previousOfflineReady);
    try {
      if (swRegistration?.waiting) {
        const registration = swRegistration;
        const { active, waiting } = registration;
        const [waitingReply, activeReply] = await Promise.all([
          repairPrecache(waiting),
          verifyPrecache(active),
        ]);
        const isCurrent = () => generation === swSyncGeneration && registration.waiting === waiting && registration.active === active;
        if (!isCurrent()) { superseded = true; return; }
        let offlineReady;
        if (active && activeReply?.complete === false) {
          const repaired = await repairPrecache(active);
          if (!isCurrent()) { superseded = true; return; }
          offlineReady = observePrecache(active, repaired);
        } else {
          offlineReady = observePrecache(active, activeReply);
        }
        const waitingRepaired = observePrecache(waiting, waitingReply);
        if (waitingRepaired === true) {
          setSwStatus('waiting', offlineReady);
        } else {
          setSwStatus('failed', offlineReady);
        }
        return;
      }
      if (swRegistration?.active) {
        const active = swRegistration.active;
        const reply = await repairPrecache(active);
        if (generation !== swSyncGeneration) { superseded = true; return; }
        const repaired = observePrecache(active, reply);
        if (repaired === true) {
          if (swRegistration.waiting) {
            await settleWaitingWorker(swRegistration, generation, { activeReady: true });
          } else {
            setSwStatus('ready', true);
          }
        } else {
          await registerServiceWorker();
        }
      } else {
        await registerServiceWorker();
      }
    } finally {
      if (!superseded) actionFocus?.restore(true);
      else actionFocus?.cancel();
    }
  }

  async function retryServiceWorkerUpdate(button) {
    const actionFocus = trackStorageActionFocus(button);
    button.disabled = true;
    let superseded = false;
    try {
      if (!swRegistration || typeof swRegistration.update !== 'function') {
        await registerServiceWorker();
        return;
      }
      const generation = ++swSyncGeneration;
      const previousOfflineReady = storageStatus.offlineReady;
      storageMessage = '';
      setSwStatus('installing', previousOfflineReady);
      try {
        await swRegistration.update();
        if (generation !== swSyncGeneration) { superseded = true; return; }
        if (swRegistration.waiting || swRegistration.installing) {
          await syncSwState(swRegistration);
          return;
        }
        const active = swRegistration.active;
        const reply = await verifyPrecache(active);
        if (generation !== swSyncGeneration) { superseded = true; return; }
        const complete = observePrecache(active, reply);
        if (complete === false) {
          setSwStatus('failed', false);
        } else {
          storageMessage = '업데이트를 다시 확인했지만 새 버전은 아직 없어요.';
          setSwStatus('update-failed', complete === true ? true : previousOfflineReady);
        }
      } catch (error) {
        if (generation !== swSyncGeneration) { superseded = true; return; }
        recordInstallFallback(generation, registrationFailureCode(error));
        const active = swRegistration.active;
        const reply = await verifyPrecache(active);
        if (generation !== swSyncGeneration) { superseded = true; return; }
        const complete = reply || !active ? observePrecache(active, reply) : null;
        if (complete === false) {
          setSwStatus('failed', false);
        } else {
          setSwStatus('update-failed', complete === true ? true : previousOfflineReady);
        }
      }
    } finally {
      if (!superseded) actionFocus?.restore(true);
      else actionFocus?.cancel();
    }
  }

  async function applyServiceWorkerUpdate(button) {
    const waiting = swRegistration?.waiting;
    if (!waiting) return;
    const actionFocus = trackStorageActionFocus(button);
    button.disabled = true;
    const generation = ++swSyncGeneration;
    let handedToTimer = false;
    let superseded = false;
    try {
      const verification = await verifyPrecache(waiting);
      if (generation !== swSyncGeneration) { superseded = true; return; }
      const sameWaiting = swRegistration?.waiting === waiting;
      let reply = verification;
      let applyAttempted = false;
      if (verification?.complete && sameWaiting) {
        clearSwApplyTimer();
        applyingSwGeneration = generation;
        reply = await sendSwMessage(waiting, 'SKIP_WAITING', 'applied');
        if (reply?.complete) {
          if (applyingSwGeneration !== generation) { superseded = true; return; }
          handedToTimer = true;
          swApplyTimer = setTimeout(() => {
            if (applyingSwGeneration !== generation) {
              actionFocus?.cancel();
              return;
            }
            swApplyTimer = null;
            applyingSwGeneration = null;
            storageMessage = '새 버전으로 전환하지 못했어요. 잠시 후 다시 시도하거나 페이지를 새로고침해 주세요.';
            updatePanel(!actionFocus);
            actionFocus?.restore(true);
            if (swRegistration) void syncSwState(swRegistration);
          }, SW_CONTROLLER_CHANGE_TIMEOUT_MS);
          return;
        }
        if (applyingSwGeneration === generation) {
          clearSwApplyTimer();
          applyingSwGeneration = null;
        }
        if (generation !== swSyncGeneration) { superseded = true; return; }
        applyAttempted = true;
      }
      const active = swRegistration?.active;
      const activeReply = await verifyPrecache(active);
      if (generation !== swSyncGeneration) { superseded = true; return; }
      const activeComplete = observePrecache(active, activeReply);
      if (swRegistration?.waiting === waiting) observePrecache(waiting, reply);
      storageMessage = reply === null
        ? applyAttempted
          ? '새 버전 적용 응답이 시간 내에 오지 않아 적용하지 않았어요. 잠시 후 다시 시도해 주세요.'
          : '새 버전의 오프라인 파일 상태를 확인하지 못해 적용하지 않았어요. 잠시 후 다시 시도해 주세요.'
        : '새 버전의 오프라인 파일이 완전하지 않아 적용하지 않았어요. 현재 버전으로 계속 사용할 수 있어요.';
      setSwStatus('failed', activeComplete);
      updatePanel(!actionFocus);
    } finally {
      if (!handedToTimer) {
        if (!superseded) actionFocus?.restore(true);
        else actionFocus?.cancel();
      }
    }
  }

  function registerCurrentClient() {
    const controller = navigator.serviceWorker?.controller;
    const revision = document.querySelector('meta[name="skunk-release"]')?.content;
    if (!revision || !controller || typeof controller.postMessage !== 'function') return;
    try {
      controller.postMessage({ type: 'skunk:client-register', revision });
    } catch {}
  }

  function startServiceWorkerLifecycle() {
    if (!import.meta.env.PROD || !('serviceWorker' in navigator) || !window.isSecureContext) return;
    const scriptUrl = new URL('./sw.js', document.baseURI);
    navigator.serviceWorker.addEventListener('message', (event) => {
      const attempt = swInstallAttempt;
      if (!attempt || attempt.installed || attempt.reported || attempt.generation !== swSyncGeneration
        || !event.isTrusted || event.origin !== scriptUrl.origin
        || event.source !== attempt.worker || event.source.scriptURL !== scriptUrl.href) return;
      const { data } = event;
      if (data?.type !== 'skunk:install-failed' || !isOfflineCode(data.code)) return;
      const revision = validRevision(data.revision);
      if (!revision) return;
      attempt.reported = true;
      recordOfflineFailure(data.code, revision, attempt.fallback);
      attempt.fallback = null;
    });
    navigator.serviceWorker.startMessages?.();
    let hadSwController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (applyingSwGeneration !== null) {
        clearSwApplyTimer();
        applyingSwGeneration = null;
        window.location.reload();
        return;
      }
      registerCurrentClient();
      if (!hadSwController) {
        hadSwController = Boolean(navigator.serviceWorker.controller);
        if (swRegistration) void syncSwState(swRegistration);
        return;
      }
      hadSwController = Boolean(navigator.serviceWorker.controller);
      storageMessage = '다른 탭에서 새 버전이 적용되었어요. 현재 작업을 마친 뒤 새로고침하면 새 버전으로 전환돼요.';
      updatePanel();
      if (swRegistration) void syncSwState(swRegistration);
    });
    registerCurrentClient();
    window.addEventListener('focus', registerCurrentClient);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') registerCurrentClient();
    });
    void registerServiceWorker();
  }

  return {
    getStatus: () => storageStatus,
    getMessage: () => storageMessage,
    clearMessage: () => { storageMessage = ''; },
    updatePanel,
    refreshStatus,
    requestPersist,
    initStatus,
    syncServiceWorker: () => (swRegistration ? syncSwState(swRegistration, { preserveUpdateFailed: true }) : Promise.resolve()),
    retryServiceWorker,
    retryServiceWorkerUpdate,
    applyServiceWorkerUpdate,
    startServiceWorkerLifecycle,
  };
}
