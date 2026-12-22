import { dialogHeader, openDialog } from './ui.js';

const recentFailures = [];
let deploymentRevision = 'unknown';

const offlineCodes = new Set(['connection', 'quota', 'integrity', 'unavailable', 'unknown']);
const operationLabels = {
  storage: '보관함 열기',
  offline: '오프라인 준비',
  export: '내보내기 파일 만들기',
};
const codeGuidance = {
  blocked: '스컹크 스캔이 열려 있는 다른 탭이나 창을 닫아 주세요.',
  permission: '브라우저에서 이 사이트의 데이터 저장을 허용한 뒤 다시 시도해 주세요.',
  version: '앱을 새로고침해 최신 버전에서 다시 시도해 주세요.',
  quota: '필요한 문서를 먼저 백업한 뒤 기기나 브라우저의 저장 공간을 확보해 주세요.',
  connection: '네트워크 연결을 확인한 뒤 다시 시도해 주세요.',
  unavailable: '네트워크에 연결하거나 필요한 리소스를 오프라인으로 준비한 뒤 다시 시도해 주세요.',
  integrity: '파일을 확인하지 못했어요. 연결이 안정적인 곳에서 오프라인 준비를 다시 시도해 주세요.',
};
const operationGuidance = {
  storage: '브라우저에서 이 사이트의 데이터 저장을 허용한 뒤 다시 시도해 주세요.',
  offline: '연결을 확인하고 보관함에서 오프라인 준비를 다시 시도해 주세요.',
  export: '선택한 페이지를 나누거나 다른 형식으로 내보내 보세요.',
};
const maxRecords = 12;

function validRevision(revision) {
  return typeof revision === 'string' && revision.length === 16 && /^[a-f0-9]+$/i.test(revision) ? revision.toLowerCase() : undefined;
}

export function setDiagnosticRevision(revision) {
  deploymentRevision = validRevision(revision) ?? deploymentRevision;
}

function addFailure(operation, step, code, revision = deploymentRevision) {
  const previousIndex = recentFailures.findIndex((record) =>
    record.operation === operation && record.step === step && record.code === code && record.revision === revision);
  const record = recentFailures[previousIndex] ?? { operation, step, code, revision, occurrences: 0 };
  if (previousIndex !== -1) recentFailures.splice(previousIndex, 1);
  record.occurrences += 1;
  recentFailures.unshift(record);
  if (recentFailures.length > maxRecords) recentFailures.pop();
  return record;
}

function classifyError(error) {
  if (error?.name === 'QuotaExceededError' || error?.name === 'NS_ERROR_DOM_QUOTA_REACHED' || error?.code === 22) return 'quota';
  if (error?.name === 'NetworkError') return 'connection';
  return 'unknown';
}

export function recordStorageBlocked() {
  addFailure('storage', 'open', 'blocked');
}

export function recordStorageVersionChange() {
  addFailure('storage', 'versionchange', 'version');
}

export function recordStorageOpenFailure(error) {
  const code = error?.name === 'SecurityError' || error?.name === 'NotAllowedError' ? 'permission'
    : error?.name === 'VersionError' ? 'version' : classifyError(error);
  addFailure('storage', 'open', code);
}

export function recordOfflineFailure(code, revision, replaced) {
  if (replaced) {
    const index = recentFailures.indexOf(replaced);
    if (index !== -1 && --replaced.occurrences === 0) recentFailures.splice(index, 1);
  }
  return addFailure('offline', 'prepare', offlineCodes.has(code) ? code : 'unknown', validRevision(revision) ?? 'unknown');
}

export function recordExportFailure(error) {
  const code = error?.code === 'pdf-engine-unavailable' || error?.code === 'pdf-font-unavailable'
    ? 'unavailable' : classifyError(error);
  addFailure('export', 'create-file', code);
  return code;
}

export function openDiagnostics() {
  const records = recentFailures.map(({ operation, step, code, revision }) => ({ operation, step, code, revision }));
  const dialog = openDialog('action-dialog', `${dialogHeader('로컬 진단 정보')}
    <div class="action-body">
      <p>실패한 작업의 종류, 단계, 오류 코드, 배포 리비전만 보여 드려요. 정보는 이 탭에만 남고 자동으로 전송되지 않아요.</p>
      ${records.length ? `<ul>${records.map(({ operation, code }) => `<li><strong>${operationLabels[operation]}</strong>: ${codeGuidance[code] ?? operationGuidance[operation]}</li>`).join('')}</ul>
        <label class="field">복사할 진단 정보<textarea readonly rows="6" spellcheck="false"></textarea></label>
        <button type="button" class="button secondary" data-copy-diagnostics>진단 정보 복사</button>
        <p class="inline-message" role="status"></p>` : '<p>이 탭에 기록된 실패가 없어요.</p>'}
    </div>`);
  if (!records.length) return;
  const payload = JSON.stringify(records, null, 2);
  const preview = dialog.querySelector('textarea');
  const status = dialog.querySelector('[role="status"]');
  preview.value = payload;
  dialog.querySelector('[data-copy-diagnostics]').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(payload);
      if (dialog.open) status.textContent = '진단 정보를 복사했어요.';
    } catch {
      if (!dialog.open) return;
      status.textContent = '자동으로 복사할 수 없어요. 선택된 정보를 직접 복사해 주세요.';
      preview.focus();
      preview.select();
    }
  });
}
