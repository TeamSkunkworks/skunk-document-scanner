import { persistRequestMessage, readStorageStatus, requestPersistentStorage, summarizeStorage } from '../storage.js';
import { storagePanel } from '../views.js';

export function createStorageUI({ app, getNavigation }) {
  let storageStatus = summarizeStorage({ offlineReady: null, swState: 'unknown' });
  let storageMessage = '';
  let swRegistration = null;
  let applyingSwUpdate = false;
  let swSyncGeneration = 0;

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
    storageStatus = summarizeStorage({ ...next, offlineReady: storageStatus.offlineReady, swState: storageStatus.swState });
    if (nav === getNavigation()) storageMessage = messageText;
    updatePanel(hadFocus);
  }

  async function requestPersist(button) {
    const nav = getNavigation();
    button.disabled = true;
    button.textContent = '요청하는 중…';
    const result = await requestPersistentStorage(undefined, storageStatus.offlineReady);
    storageStatus = summarizeStorage({ ...result.status, offlineReady: storageStatus.offlineReady, swState: storageStatus.swState });
    if (nav === getNavigation()) storageMessage = persistRequestMessage(result.granted);
    updatePanel(true);
  }

  async function initStatus() {
    const nextStorage = await readStorageStatus(undefined, storageStatus.offlineReady);
    storageStatus = summarizeStorage({ ...nextStorage, offlineReady: storageStatus.offlineReady, swState: storageStatus.swState });
  }

  function setSwStatus(swState, offlineReady) {
    storageStatus = summarizeStorage({ ...storageStatus, swState, offlineReady });
    updatePanel();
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

  function sendSkipWaiting(worker) {
    if (!worker || typeof MessageChannel === 'undefined') return Promise.resolve(null);
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => resolve(null), 8000);
      channel.port1.onmessage = (event) => {
        clearTimeout(timer);
        resolve(event.data?.applied === true);
      };
      try {
        worker.postMessage({ type: 'SKIP_WAITING' }, [channel.port2]);
      } catch {
        clearTimeout(timer);
        resolve(null);
      }
    });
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

  async function settleWaitingWorker(registration, generation, { activeReady, waitingWorker } = {}) {
    const waiting = waitingWorker ?? registration.waiting ?? null;
    if (!waiting) return;
    let offlineReady = activeReady;
    let waitingComplete;
    if (offlineReady === undefined) {
      // 활성·대기 워커 확인은 서로 독립이라 함께 기다린다.
      const [complete, activeComplete] = await Promise.all([
        verifyPrecache(waiting),
        registration.active ? verifyPrecache(registration.active) : Promise.resolve(false),
      ]);
      waitingComplete = complete;
      offlineReady = activeComplete === null ? null : activeComplete;
    } else {
      waitingComplete = await verifyPrecache(waiting);
    }
    if (generation !== swSyncGeneration) return;
    // 대기 버전의 오프라인 파일이 완전하지 않으면 적용 버튼 대신 다시 시도 경로를 남긴다.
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
      const handleWorkerState = async () => {
        if (generation !== swSyncGeneration) return;
        if (worker.state === 'installed') {
          if (navigator.serviceWorker.controller) {
            await settleWaitingWorker(registration, generation, { waitingWorker: registration.waiting ?? worker });
          } else {
            await applyPrecacheVerification(registration.active ?? worker, generation);
          }
        } else if (worker.state === 'redundant') {
          if (registration.active) {
            const knownReady = storageStatus.offlineReady;
            const complete = await verifyPrecache(registration.active);
            if (generation !== swSyncGeneration) return;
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
        const complete = await verifyPrecache(registration.active);
        if (generation !== swSyncGeneration) return;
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

  async function retryServiceWorker(button) {
    button.disabled = true;
    const generation = ++swSyncGeneration;
    const previousOfflineReady = swRegistration?.active ? storageStatus.offlineReady : false;
    setSwStatus('installing', previousOfflineReady);
    if (swRegistration?.waiting) {
      const [waitingRepaired, activeComplete] = await Promise.all([
        repairPrecache(swRegistration.waiting),
        swRegistration.active ? verifyPrecache(swRegistration.active) : Promise.resolve(false),
      ]);
      if (generation !== swSyncGeneration) return;
      let offlineReady = activeComplete === null ? null : activeComplete;
      if (activeComplete === false && swRegistration.active) {
        const activeRepaired = await repairPrecache(swRegistration.active);
        if (generation !== swSyncGeneration) return;
        offlineReady = activeRepaired === null ? null : activeRepaired;
      }
      if (waitingRepaired === true) {
        setSwStatus('waiting', offlineReady);
      } else {
        setSwStatus('failed', offlineReady);
      }
      return;
    }
    if (swRegistration?.active) {
      const repaired = await repairPrecache(swRegistration.active);
      if (generation !== swSyncGeneration) return;
      if (repaired === true) {
        if (swRegistration.waiting) {
          // 활성 버전을 복구하는 사이 대기 워커가 생겼으면 그 판정을 먼저 따른다.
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
  }

  async function retryServiceWorkerUpdate(button) {
    button.disabled = true;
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
      if (generation !== swSyncGeneration) return;
      if (swRegistration.waiting || swRegistration.installing) {
        await syncSwState(swRegistration);
        return;
      }
      const complete = swRegistration.active ? await verifyPrecache(swRegistration.active) : false;
      if (generation !== swSyncGeneration) return;
      if (complete === false) {
        setSwStatus('failed', false);
      } else {
        storageMessage = '업데이트를 다시 확인했지만 새 버전은 아직 없어요.';
        setSwStatus('update-failed', complete === true ? true : previousOfflineReady);
      }
    } catch {
      if (generation !== swSyncGeneration) return;
      const complete = swRegistration.active ? await verifyPrecache(swRegistration.active) : false;
      if (generation !== swSyncGeneration) return;
      if (complete === false) {
        setSwStatus('failed', false);
      } else {
        setSwStatus('update-failed', complete === true ? true : previousOfflineReady);
      }
    }
  }

  async function applyServiceWorkerUpdate(button) {
    const waiting = swRegistration?.waiting;
    if (!waiting) return;
    button.disabled = true;
    const generation = ++swSyncGeneration;
    const complete = await verifyPrecache(waiting);
    if (generation !== swSyncGeneration) return;
    if (complete !== true || swRegistration?.waiting !== waiting) {
      const activeComplete = swRegistration?.active ? await verifyPrecache(swRegistration.active) : false;
      if (generation !== swSyncGeneration) return;
      storageMessage = complete === null
        ? '새 버전의 오프라인 파일 상태를 확인하지 못해 적용하지 않았어요. 잠시 후 다시 시도해 주세요.'
        : '새 버전의 오프라인 파일이 완전하지 않아 적용하지 않았어요. 현재 버전으로 계속 사용할 수 있어요.';
      setSwStatus('failed', activeComplete === null ? null : activeComplete);
      updatePanel(true);
      return;
    }
    applyingSwUpdate = true;
    const applied = await sendSkipWaiting(waiting);
    if (applied === true) return;
    applyingSwUpdate = false;
    const activeComplete = swRegistration?.active ? await verifyPrecache(swRegistration.active) : false;
    if (generation !== swSyncGeneration) return;
    storageMessage = applied === null
      ? '새 버전 적용 응답이 시간 내에 오지 않아 적용하지 않았어요. 잠시 후 다시 시도해 주세요.'
      : '새 버전의 오프라인 파일이 완전하지 않아 적용하지 않았어요. 현재 버전으로 계속 사용할 수 있어요.';
    setSwStatus('failed', activeComplete === null ? null : activeComplete);
    updatePanel(true);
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
    let hadSwController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (applyingSwUpdate) {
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
