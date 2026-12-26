import { isLibraryConflict } from './store.js';
import { dialogHeader, openDialog } from './ui.js';

const recentFailures = [];
let deploymentRevision = 'unknown';

const offlineCodes = new Set(['connection', 'quota', 'integrity', 'unavailable', 'unknown']);
const storageWriteSteps = new Set(['save', 'append', 'rename', 'update-texts', 'reorder', 'restore', 'remove']);
const backupCodes = new Set(['corrupt', 'unsupported-version', 'too-large', 'quota', 'connection', 'unknown']);
const backupSteps = new Set(['create', 'restore']);
const failureLabels = {
  'storage/open': '보관함 열기',
  'storage/list': '보관함 목록 조회',
  'storage/save': '보관함 저장',
  'storage/append': '보관함 페이지 추가',
  'storage/rename': '보관함 이름 변경',
  'storage/update-texts': '보관함 텍스트 저장',
  'storage/reorder': '보관함 페이지 순서 변경',
  'storage/restore': '보관함 복원',
  'storage/remove': '보관함 문서 삭제',
  'offline/prepare': '오프라인 준비',
  'export/create-file': '내보내기 파일 만들기',
  'ocr/recognize': '문자 인식',
  'backup/create': '백업 파일 만들기',
  'backup/restore': '백업 복원',
};
const operationLabels = {
  storage: '보관함',
  offline: '오프라인 준비',
  export: '내보내기 파일 만들기',
  ocr: '문자 인식',
  backup: '백업',
};
const codeGuidance = {
  blocked: '스컹크 스캔이 열려 있는 다른 탭이나 창을 닫아 주세요.',
  permission: '브라우저에서 이 사이트의 데이터 저장을 허용한 뒤 다시 시도해 주세요.',
  version: '앱을 새로고침해 최신 버전에서 다시 시도해 주세요.',
  quota: '필요한 문서를 먼저 백업한 뒤 기기나 브라우저의 저장 공간을 확보해 주세요.',
  connection: '네트워크 연결을 확인한 뒤 다시 시도해 주세요.',
  unavailable: '네트워크에 연결하거나 필요한 리소스를 오프라인으로 준비한 뒤 다시 시도해 주세요.',
  integrity: '파일을 확인하지 못했어요. 연결이 안정적인 곳에서 오프라인 준비를 다시 시도해 주세요.',
  timeout: '작업 시간이 초과됐어요. 다시 시도해 주세요.',
  corrupt: '백업 파일이 손상됐어요. 다른 백업 파일을 선택해 주세요.',
  'unsupported-version': '지원하지 않는 백업 버전이에요. 최신 앱에서 만든 백업 파일을 사용해 주세요.',
  'too-large': '백업 파일이 너무 커요. 문서를 나누어 백업한 뒤 문서별로 복원해 주세요.',
};
const operationGuidance = {
  storage: '브라우저에서 이 사이트의 데이터 저장을 허용한 뒤 다시 시도해 주세요.',
  offline: '연결을 확인하고 보관함에서 오프라인 준비를 다시 시도해 주세요.',
  export: '선택한 페이지를 나누거나 다른 형식으로 내보내 보세요.',
  ocr: '다시 시도해 주세요. 계속 실패하면 사진이 선명한지 확인해 주세요.',
  backup: '백업 파일을 확인한 뒤 다시 시도해 주세요.',
};
const maxRecords = 12;

export function isOfflineCode(code) {
  return offlineCodes.has(code);
}

export function validRevision(revision) {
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

function isAbortError(error) {
  return error?.name === 'AbortError';
}

export function classifyError(error) {
  let current = error;
  for (let depth = 0; current && depth < 4; depth += 1) {
    if (current.name === 'QuotaExceededError' || current.name === 'NS_ERROR_DOM_QUOTA_REACHED' || current.code === 22) return 'quota';
    if (current.code === 'timeout') return 'timeout';
    if (current.code === 'connection' || current.name === 'NetworkError') return 'connection';
    if (current.name === 'TypeError' && /fetch/i.test(current.message ?? '')) return 'connection';
    current = current.cause;
  }
  if (/quota/i.test(error?.message ?? '')) return 'quota';
  if (/시간이 초과/.test(error?.message ?? '')) return 'timeout';
  return 'unknown';
}

export function storageCode(error) {
  if (error?.name === 'SecurityError' || error?.name === 'NotAllowedError') return 'permission';
  if (error?.name === 'VersionError') return 'version';
  return classifyError(error);
}

export function recordStorageBlocked() {
  addFailure('storage', 'open', 'blocked');
}

export function recordStorageVersionChange() {
  addFailure('storage', 'versionchange', 'version');
}

export function recordStorageOpenFailure(error) {
  if (isAbortError(error)) return;
  addFailure('storage', 'open', storageCode(error));
}

export function recordStorageListFailure(error) {
  if (isAbortError(error)) return;
  addFailure('storage', 'list', storageCode(error));
}

export function recordStorageWriteFailure(step, error) {
  if (!storageWriteSteps.has(step) || isAbortError(error) || isLibraryConflict(error)) return;
  addFailure('storage', step, storageCode(error));
}

export function recordOfflineFailure(code, revision, replaced) {
  if (replaced) {
    const index = recentFailures.indexOf(replaced);
    if (index !== -1 && --replaced.occurrences === 0) recentFailures.splice(index, 1);
  }
  return addFailure('offline', 'prepare', offlineCodes.has(code) ? code : 'unknown', validRevision(revision) ?? deploymentRevision);
}

export function recordExportFailure(error) {
  if (isAbortError(error)) return 'unknown';
  const code = error?.code === 'pdf-engine-unavailable' || error?.code === 'pdf-font-unavailable'
    ? 'unavailable' : classifyError(error);
  addFailure('export', 'create-file', code);
  return code;
}

export function recordOcrFailure(error) {
  if (isAbortError(error) || isLibraryConflict(error)) return;
  addFailure('ocr', 'recognize', classifyError(error));
}

export function recordBackupFailure(error, step) {
  if (!backupSteps.has(step) || isAbortError(error)) return;
  const code = backupCodes.has(error?.backupKind) ? error.backupKind : classifyError(error);
  addFailure('backup', step, code);
}

function failureLabel(record) {
  return failureLabels[`${record.operation}/${record.step}`] ?? operationLabels[record.operation] ?? record.operation;
}

export function openDiagnostics() {
  const records = recentFailures.map(({ operation, step, code, revision, occurrences }) => ({ operation, step, code, revision, occurrences }));
  const dialog = openDialog('action-dialog', `${dialogHeader('로컬 진단 정보')}
    <div class="action-body">
      <p>실패한 작업의 종류, 단계, 오류 코드, 배포 리비전만 보여 드려요. 정보는 이 탭에만 남고 자동으로 전송되지 않아요.</p>
      ${records.length ? `<ul>${records.map((record) => `<li><strong>${failureLabel(record)}</strong>: ${codeGuidance[record.code] ?? operationGuidance[record.operation]}${record.occurrences > 1 ? ` (${record.occurrences}번 반복됐어요)` : ''}</li>`).join('')}</ul>
        <label class="field">복사할 진단 정보<textarea readonly rows="6" spellcheck="false"></textarea></label>
        <button type="button" class="button secondary" data-copy-diagnostics>진단 정보 복사</button>
        <p class="inline-message" role="status"></p>` : '<p>이 탭에 기록된 실패가 없어요.</p>'}
    </div>`);
  if (!records.length) return;
  const payload = JSON.stringify(records.map(({ operation, step, code, revision }) => ({ operation, step, code, revision })), null, 2);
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
