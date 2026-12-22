import { recordOfflineFailure } from '../diagnostics.js';
import { isBusy } from '../ui.js';

export const OCR_RESOURCE_LABELS = { kor: '한국어', eng: '영어', 'kor+eng': '한국어 + 영어' };

export function ocrResourceGroups(language) {
  return ['kor', 'eng', 'kor+eng'].includes(language) ? language.split('+').map((code) => `ocr-${code}`) : [];
}

export function describeOcrResourceStatus(language, state, online = typeof navigator === 'undefined' || navigator.onLine) {
  const label = OCR_RESOURCE_LABELS[language] ?? '선택한 언어';
  if (state === 'ready') return `${label} 인식 모델을 오프라인으로 사용할 수 있어요.`;
  if (state === 'preparing') return `${label} 인식 모델을 내려받는 중이에요. 창을 닫지 마세요.`;
  if (state === 'unavailable') return `${label} 인식 모델의 오프라인 준비를 이 환경에서 사용할 수 없어요.`;
  if (state === 'error') return `${label} 인식 모델을 준비하지 못했어요. 네트워크 연결과 저장 공간을 확인한 뒤 다시 시도해 주세요.`;
  if (!online) return `${label} 인식 모델이 아직 없어요. 네트워크에 연결한 뒤 오프라인으로 준비해 주세요.`;
  return `${label} 인식 모델을 아직 내려받지 않았어요.`;
}

export const PDF_ENGINE_RESOURCE_GROUPS = ['pdf'];

export const PDF_FONT_RESOURCE_GROUPS = ['pdf-font'];

export const PDF_SEARCHABLE_RESOURCE_GROUPS = ['pdf', 'pdf-font'];

export function describePdfEngineResourceStatus(state, online = typeof navigator === 'undefined' || navigator.onLine) {
  if (state === 'ready') return '이미지 PDF를 만들 엔진을 오프라인으로 사용할 수 있어요.';
  if (state === 'preparing') return '이미지 PDF 엔진을 내려받는 중이에요. 창을 닫지 마세요.';
  if (state === 'unavailable') return '이미지 PDF 엔진의 오프라인 준비를 이 환경에서 사용할 수 없어요.';
  if (state === 'error') return '이미지 PDF 엔진을 준비하지 못했어요. 네트워크 연결과 저장 공간을 확인한 뒤 다시 시도해 주세요.';
  if (!online) return '이미지 PDF 엔진이 아직 없어요. 네트워크에 연결한 뒤 오프라인으로 준비해 주세요.';
  return '이미지 PDF 엔진을 아직 내려받지 않았어요.';
}

export function describePdfResourceStatus(state, online = typeof navigator === 'undefined' || navigator.onLine, hasSearchableText = true) {
  let status;
  if (state === 'ready') status = '검색 가능한 PDF를 만들 글꼴을 오프라인으로 사용할 수 있어요.';
  else if (state === 'preparing') status = '검색 가능한 PDF 글꼴을 내려받는 중이에요. 창을 닫지 마세요.';
  else if (state === 'unavailable') status = '검색 가능한 PDF 글꼴의 오프라인 준비를 이 환경에서 사용할 수 없어요.';
  else if (state === 'error') status = '검색 가능한 PDF 글꼴을 준비하지 못했어요. 네트워크 연결과 저장 공간을 확인한 뒤 다시 시도해 주세요.';
  else if (!online) status = '검색 가능한 PDF 글꼴이 아직 없어요. 네트워크에 연결한 뒤 오프라인으로 준비해 주세요.';
  else status = '검색 가능한 PDF 글꼴을 아직 내려받지 않았어요.';
  return hasSearchableText ? status : `${status} 이 문서에는 아직 인식된 텍스트가 없어요.`;
}

function expectedServiceWorkerScope() {
  if (typeof document === 'undefined' || typeof document.baseURI !== 'string' || !document.baseURI) return '';
  try {
    return new URL('./', new URL('./sw.js', document.baseURI)).href;
  } catch {
    return '';
  }
}

function registrationMatchesScope(registration, expectedScope) {
  if (typeof registration?.scope !== 'string' || !registration.scope) return false;
  try {
    return new URL(registration.scope).href === expectedScope;
  } catch {
    return false;
  }
}

async function optionalResourceWorker() {
  const serviceWorker = typeof navigator === 'undefined' ? null : navigator.serviceWorker;
  if (!serviceWorker) return null;
  const expectedScope = expectedServiceWorkerScope();
  if (!expectedScope) return null;
  if (typeof serviceWorker.getRegistrations === 'function') {
    for (const registration of await serviceWorker.getRegistrations()) {
      if (registration.active && registrationMatchesScope(registration, expectedScope)) return registration.active;
    }
  }
  if (typeof serviceWorker.getRegistration === 'function') {
    const registration = await serviceWorker.getRegistration(expectedScope);
    if (registrationMatchesScope(registration, expectedScope)) return registration.active ?? null;
  }
  return null;
}

export function focusOptionalResourceStatus(status, source) {
  if (!status || typeof document === 'undefined' || document.activeElement !== source) return false;
  status.focus({ preventScroll: true });
  return true;
}

export function restoreOptionalResourceFocus(owned, status, target) {
  if (!owned || !target || typeof document === 'undefined') return;
  if (document.activeElement !== status && document.activeElement !== document.body) return;
  target.focus({ preventScroll: true });
}

function requestOptionalResources(type, groups, onProgress) {
  return (async () => {
    const worker = await optionalResourceWorker().catch(() => null);
    if (!worker || typeof MessageChannel === 'undefined') return { state: 'unavailable' };
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      let settled = false;
      let timer;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        channel.port1.onmessage = null;
        try {
          channel.port1.close();
        } catch {}
        resolve(value);
      };
      const armTimer = (milliseconds) => {
        clearTimeout(timer);
        timer = setTimeout(() => finish({ state: 'error' }), milliseconds);
      };
      armTimer(type === 'skunk:prepare-optional-resources' ? 30_000 : 5_000);
      channel.port1.onmessage = ({ data }) => {
        if (!data || typeof data !== 'object') return;
        if (data.type === 'skunk:optional-resources-progress') {
          onProgress?.(data);
          armTimer(120_000);
          return;
        }
        if (data.type === 'skunk:optional-resources-status') finish(data);
      };
      try {
        worker.postMessage({ type, groups }, [channel.port2]);
      } catch {
        finish({ state: 'unavailable' });
      }
    });
  })();
}

export function watchOptionalResourceConnection(dialog, update) {
  const controller = new AbortController();
  function onConnectionChange() {
    if (dialog.open && !isBusy(dialog)) update();
  }

  const options = { signal: controller.signal };
  window.addEventListener('online', onConnectionChange, options);
  window.addEventListener('offline', onConnectionChange, options);
  dialog.addEventListener('close', () => controller.abort(), { once: true });
}

export function queryOptionalResources(groups) {
  return requestOptionalResources('skunk:optional-resources-status', groups);
}

export async function prepareOptionalResources(groups, onProgress) {
  const result = await requestOptionalResources('skunk:prepare-optional-resources', groups, onProgress);
  if (result?.state === 'error') recordOfflineFailure(result.code, result.revision);
  return result;
}
