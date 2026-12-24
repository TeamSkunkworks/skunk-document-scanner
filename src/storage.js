const units = ['바이트', 'KB', 'MB', 'GB', 'TB', 'PB'];

function nonNegativeFinite(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export function formatStorageBytes(bytes) {
  const value = nonNegativeFinite(bytes);
  if (value === null) return '알 수 없음';
  if (value < 1024) return `${Math.round(value)}바이트`;
  let unitIndex = Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)));
  let amount = value / 1024 ** unitIndex;
  while (amount >= 1024 && unitIndex < units.length - 1) {
    unitIndex += 1;
    amount /= 1024;
  }
  return `${new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 1 }).format(amount)}${units[unitIndex]}`;
}

export function isQuotaError(error) {
  if (!error) return false;
  if (error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED') return true;
  if (error.code === 22) return true;
  return /quota/i.test(`${error.name ?? ''} ${error.message ?? ''}`);
}

const SW_STATES = new Set(['unknown', 'installing', 'failed', 'update-failed', 'waiting', 'ready']);

export function summarizeStorage(input = {}) {
  const estimate = input.estimate ?? null;
  const usage = nonNegativeFinite(input.usage ?? estimate?.usage);
  const quota = nonNegativeFinite(input.quota ?? estimate?.quota);
  const persisted = typeof input.persisted === 'boolean' ? input.persisted : null;
  const persistSupported = Boolean(input.persistSupported ?? input.canRequestPersist);
  const remaining = usage !== null && quota !== null ? Math.max(0, quota - usage) : null;
  const percentUsed = usage !== null && quota > 0 ? Math.min(100, usage / quota * 100) : null;
  const offlineReady = typeof input.offlineReady === 'boolean' ? input.offlineReady : null;
  const swState = typeof input.swState === 'string' && SW_STATES.has(input.swState) ? input.swState : 'unknown';
  const loading = input.loading === true;
  return {
    usage,
    quota,
    remaining,
    percentUsed,
    persisted,
    persistSupported,
    canRequestPersist: persistSupported && persisted !== true && !loading,
    loading,
    offlineReady,
    swState,
    supported: Boolean(estimate || usage !== null || quota !== null || persisted !== null || persistSupported),
    nearFull: percentUsed !== null && Math.round(percentUsed) >= 90,
  };
}

function offlineCopy(status) {
  if (status.swState === 'waiting') {
    return {
      label: '새 버전이 준비됐어요. 현재 작업을 마친 뒤 원하는 시점에 적용할 수 있어요.',
      summary: '새 버전 준비됨',
    };
  }
  if (status.swState === 'installing') {
    return {
      label: '오프라인 앱 파일을 설치하는 중이에요…',
      summary: '오프라인 설치 중…',
    };
  }
  if (status.swState === 'failed') {
    return status.offlineReady === true
      ? {
          label: '새 버전의 오프라인 파일 확인에 실패했어요. 현재 버전은 오프라인으로 계속 사용할 수 있어요. 네트워크 연결을 확인한 뒤 다시 시도해 주세요.',
          summary: '오프라인 파일 확인 실패',
        }
      : {
          label: '오프라인 앱 파일 설치에 실패했어요. 네트워크 연결을 확인한 뒤 다시 시도해 주세요.',
          summary: '오프라인 설치 실패',
        };
  }
  if (status.swState === 'update-failed') {
    const label = status.offlineReady === true
      ? '앱 파일을 오프라인으로 다시 열 준비가 됐어요. 다만 새 버전 설치에 실패했어요. 네트워크 연결을 확인한 뒤 업데이트를 다시 시도해 주세요.'
      : status.offlineReady === false
        ? '앱 파일을 오프라인으로 다시 열 준비가 아직 되지 않았어요. 새 버전 설치에도 실패했어요. 네트워크 연결을 확인한 뒤 업데이트를 다시 시도해 주세요.'
        : '새 버전 설치에 실패했어요. 현재 버전을 오프라인으로 다시 열 준비가 됐는지는 확인하지 못했어요. 네트워크 연결을 확인한 뒤 업데이트를 다시 시도해 주세요.';
    return { label, summary: '업데이트 실패' };
  }
  if (status.offlineReady === true) {
    return {
      label: '앱 파일을 오프라인으로 다시 열 준비가 됐어요.',
      summary: '오프라인 준비됨',
    };
  }
  if (status.offlineReady === false) {
    return {
      label: '앱 파일을 오프라인으로 다시 열 준비가 아직 되지 않았어요.',
      summary: '오프라인 준비 아직 안 됨',
    };
  }
  return {
    label: '앱 파일을 오프라인으로 다시 열 준비가 됐는지 알 수 없어요.',
    summary: '오프라인 상태 알 수 없음',
  };
}

export function storageStatusCopy(input = {}) {
  const status = summarizeStorage(input);
  let usageLabel;
  if (status.usage !== null && status.quota !== null) {
    const percent = status.percentUsed !== null ? `${Math.round(status.percentUsed)}% 사용, ` : '';
    usageLabel = `이 출처 전체 약 ${formatStorageBytes(status.usage)} 사용 중 / 예상 한도 약 ${formatStorageBytes(status.quota)} (${percent}남은 공간 약 ${formatStorageBytes(status.remaining)})`;
  } else if (status.usage !== null) {
    usageLabel = `이 출처 전체 약 ${formatStorageBytes(status.usage)} 사용 중이에요. 한도는 브라우저가 알려주지 않았어요.`;
  } else if (status.quota !== null) {
    usageLabel = `이 출처의 예상 한도는 약 ${formatStorageBytes(status.quota)}예요. 현재 사용량은 브라우저가 알려주지 않았어요.`;
  } else {
    usageLabel = '이 브라우저는 이 출처의 사용량과 한도를 알려주지 않아요.';
  }
  let persistedLabel = status.persisted === true
    ? '자동 삭제 방지 켜짐'
    : status.persisted === false
      ? '자동 삭제 방지 꺼짐'
      : '자동 삭제 방지 상태 알 수 없음';
  let persistedDetail = status.persisted === true
    ? '브라우저가 이 출처의 데이터를 자동으로 지우지 않기로 했어요. 그래도 브라우저에서 사이트 데이터를 직접 지우면 문서가 사라질 수 있어요.'
    : status.persisted === false
      ? '브라우저가 오래 쓰지 않은 데이터를 자동으로 지울 수 있어요.'
      : '자동으로 지워질 수 있다고 보고 중요한 문서는 파일로 내보내 백업하세요.';
  const { label: offlineLabel, summary: offlineSummary } = offlineCopy(status);
  let compactUsage = status.remaining !== null
    ? `남은 공간 약 ${formatStorageBytes(status.remaining)}`
    : status.quota !== null
      ? `예상 한도 약 ${formatStorageBytes(status.quota)}`
      : status.usage !== null
        ? `사용량 약 ${formatStorageBytes(status.usage)}`
        : '저장 사용량 알 수 없음';
  if (status.loading) {
    usageLabel = '저장 상태를 확인하는 중이에요.';
    persistedLabel = '자동 삭제 방지 상태 확인 중…';
    persistedDetail = '브라우저가 알려주면 자동 삭제 방지 상태를 표시해요. 중요한 문서는 파일로 내보내 백업하세요.';
    compactUsage = '저장 상태 확인 중…';
  }
  const summaryLine = status.loading
    ? compactUsage
    : [compactUsage, status.percentUsed !== null ? `${Math.round(status.percentUsed)}% 사용` : '', offlineSummary].filter(Boolean).join(' · ');
  return {
    status,
    usageLabel,
    compactUsage,
    offlineSummary,
    summaryLine,
    needsAttention: status.nearFull || status.swState === 'waiting' || status.swState === 'failed' || status.swState === 'update-failed',
    persistedLabel,
    persistedDetail,
    offlineLabel,
    warning: status.nearFull,
    warningText: status.nearFull
      ? '공간이 부족해지면 새 사진이 저장되지 않을 수 있어요. 중요한 문서는 먼저 내보내 백업하고, 백업이 끝난 문서만 삭제하세요.'
      : '',
    canRequestPersist: status.canRequestPersist,
    canRetrySw: status.swState === 'failed',
    canRetrySwUpdate: status.swState === 'update-failed',
    swUpdateWaiting: status.swState === 'waiting',
    exportGuidance: '중요한 문서는 문서마다 내보내기로 PDF나 JPG 파일로 백업하세요. 편집을 이어가려면 아래 백업으로 편집 전 원본 사진과 보정·텍스트를 담은 파일을 만드세요. 브라우저에서 사이트 데이터를 직접 지우면 백업한 파일이 없으면 문서가 사라질 수 있어요.',
  };
}

export function storageScannerNote(input = {}) {
  const copy = storageStatusCopy(input);
  const backup = copy.status.persisted === true
    ? '직접 지우면 사라질 수 있어요.'
    : '중요한 문서는 내보내 백업하세요.';
  return `${copy.compactUsage} · ${copy.persistedLabel} · ${backup}`;
}

export async function readStorageStatus(storage = globalThis.navigator?.storage, offlineReady = null) {
  if (!storage || (typeof storage.estimate !== 'function' && typeof storage.persisted !== 'function' && typeof storage.persist !== 'function')) {
    return summarizeStorage({ offlineReady });
  }
  const readEstimate = async () => {
    try {
      return typeof storage.estimate === 'function' ? await storage.estimate() : null;
    } catch {
      return null;
    }
  };
  const readPersisted = async () => {
    try {
      return typeof storage.persisted === 'function' ? await storage.persisted() : null;
    } catch {
      return null;
    }
  };
  const [estimate, persisted] = await Promise.all([readEstimate(), readPersisted()]);
  return summarizeStorage({
    estimate,
    persisted,
    persistSupported: typeof storage.persist === 'function',
    offlineReady,
  });
}

export async function requestPersistentStorage(storage = globalThis.navigator?.storage, offlineReady = null) {
  if (typeof storage?.persist !== 'function') {
    return { granted: null, status: await readStorageStatus(storage, offlineReady) };
  }
  let granted = null;
  try {
    granted = await storage.persist() === true;
  } catch {
    granted = null;
  }
  const status = await readStorageStatus(storage, offlineReady);
  if (granted === null) return { granted, status };
  return {
    granted,
    status: summarizeStorage({
      usage: status.usage,
      quota: status.quota,
      persisted: granted,
      persistSupported: status.persistSupported,
      offlineReady: status.offlineReady,
    }),
  };
}

export function persistRequestMessage(granted) {
  if (granted === true) {
    return '브라우저가 자동 삭제 방지를 켰어요. 그래도 사이트 데이터를 직접 지우면 문서가 사라질 수 있으니 중요한 문서는 내보내 백업하세요.';
  }
  if (granted === false) {
    return '브라우저가 지속 저장을 허용하지 않았어요. 스캔과 저장은 계속할 수 있지만 브라우저가 데이터를 자동으로 지울 수 있으니 중요한 문서는 내보내 백업하세요.';
  }
  return '브라우저가 지속 저장 요청을 완료하지 못했어요. 스캔과 저장은 계속할 수 있지만 중요한 문서는 내보내 백업하세요.';
}

export function quotaFailureGuidance(kind = 'save') {
  if (kind === 'capture') {
    return '저장 공간이 부족해 촬영한 사진이 보관함에 저장되지 않았어요. 이미 저장된 문서는 그대로 있어요. 이 창을 닫으면 촬영한 사진이 사라질 수 있어요. 공간을 확보한 뒤 “실패한 사진 다시 저장”을 눌러 주세요. 중요한 기존 문서는 먼저 내보내 백업하세요.';
  }
  if (kind === 'import') {
    return '저장 공간이 부족해 실패한 사진은 보관함에 저장되지 않았어요. 이미 저장된 문서는 그대로 있어요. 공간을 확보한 뒤 이 창에서 “실패한 파일만 다시 시도”를 눌러 주세요. 필요한 기존 문서는 먼저 내보내 백업하세요. 원본 사진 파일이 기기에 있으면 다시 선택해도 돼요.';
  }
  return '저장 공간이 부족해 이 작업 결과가 보관함에 저장되지 않았어요. 이미 저장된 문서는 그대로 있어요. 공간을 확보한 뒤 이 화면에서 다시 시도해 주세요. 먼저 중요한 문서를 내보내 백업하고 백업이 끝난 문서만 삭제하세요. 내 보관함 위쪽에서 남은 공간을 확인할 수 있어요.';
}
