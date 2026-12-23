import { parseBackupBlob, summarizeBackup } from '../backup.js';
import { openDiagnostics, recordBackupFailure } from '../diagnostics.js';
import { formatStorageBytes } from '../storage.js';
import { dialogHeader, escape, handoffDialogFocus, icon, isBusy, message, openDialog, setBusy } from '../ui.js';

const backupDateFormat = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'medium', timeStyle: 'short' });

export function openBackupDialog({ heading, description, createBackup }) {
  let url;
  let activeBackupController = null;
  const dialog = openDialog('action-dialog', `
    ${dialogHeader(heading)}
    <div class="action-body">
      <p class="confirmation">${escape(description)}</p>
      <p class="confirmation">백업 파일에는 편집 전 원본 사진이 포함돼요. 믿을 수 있는 곳에만 보관하세요.</p>
      <div class="actions-row"><button type="button" class="button primary" data-create-backup>${icon('download')}백업 파일 만들기</button></div>
      <p class="inline-message" role="status"></p>
      <button type="button" class="button secondary" data-backup-diagnostics hidden>로컬 진단 정보</button>
      <p class="export-progress" aria-live="off"></p>
      <button type="button" class="button secondary export-cancel" data-backup-cancel hidden>백업 만들기 중단</button>
      <div class="export-ready" hidden><p class="filename"></p><p class="confirmation" data-file-size></p><div class="actions-row"><a class="button primary" download>${icon('download')}파일 저장</a></div></div>
    </div>`, () => {
    if (activeBackupController && !activeBackupController.signal.aborted) {
      activeBackupController.abort();
    }
    if (url) URL.revokeObjectURL(url);
  });
  const createButton = dialog.querySelector('[data-create-backup]');
  const backupDiagnosticsButton = dialog.querySelector('[data-backup-diagnostics]');
  backupDiagnosticsButton.addEventListener('click', openDiagnostics);
  const cancelButton = dialog.querySelector('[data-backup-cancel]');
  const status = dialog.querySelector('.inline-message');
  const progress = dialog.querySelector('.export-progress');
  const ready = dialog.querySelector('.export-ready');
  const fileSize = ready.querySelector('[data-file-size]');
  const anchor = ready.querySelector('a');

  function syncBackupCancelButton() {
    const running = Boolean(activeBackupController);
    cancelButton.hidden = !running;
    cancelButton.disabled = !running || activeBackupController.signal.aborted;
  }

  function abortActiveBackup() {
    if (!activeBackupController || activeBackupController.signal.aborted) return;
    activeBackupController.abort();
    cancelButton.disabled = true;
    status.textContent = '백업 파일 만들기를 중단하는 중…';
  }

  cancelButton.addEventListener('click', abortActiveBackup);
  dialog.addEventListener('cancel', (event) => {
    if (!activeBackupController) return;
    event.preventDefault();
    abortActiveBackup();
  });

  createButton.addEventListener('click', async () => {
    if (isBusy(dialog)) return;
    backupDiagnosticsButton.hidden = true;
    let focusTarget = createButton;
    const controller = new AbortController();
    activeBackupController = controller;
    if (url) {
      URL.revokeObjectURL(url);
      url = undefined;
    }
    anchor.removeAttribute('href');
    anchor.removeAttribute('download');
    fileSize.textContent = '';
    ready.hidden = true;
    setBusy(dialog, true);
    createButton.disabled = true;
    syncBackupCancelButton();
    cancelButton.focus({ preventScroll: true });
    const finishFocus = handoffDialogFocus(dialog, cancelButton);
    status.textContent = '이 기기에서 백업 파일을 만드는 중…';
    progress.textContent = '';
    try {
      const result = await createBackup(({ completed, total, completedDocuments, totalDocuments }) => {
        if (!dialog.open) return;
        if (Number.isInteger(total) && total > 0) {
          progress.textContent = `${completed}/${total}개 파일`;
        } else if (Number.isInteger(totalDocuments) && totalDocuments > 0) {
          const safeCompletedDocuments = Number.isInteger(completedDocuments)
            ? Math.min(Math.max(completedDocuments, 0), totalDocuments)
            : 0;
          progress.textContent = `문서 ${safeCompletedDocuments}/${totalDocuments}개 · ${completed}개 파일`;
        } else {
          progress.textContent = `${completed}개 파일 처리 중`;
        }
      }, { signal: controller.signal });
      if (!dialog.open) return;
      if (controller.signal.aborted) throw new DOMException('백업 파일 만들기를 중단했어요.', 'AbortError');
      url = URL.createObjectURL(result.blob);
      anchor.href = url;
      anchor.download = result.filename;
      ready.querySelector('.filename').textContent = result.filename;
      fileSize.textContent = `파일 크기: ${formatStorageBytes(result.blob.size)}`;
      ready.hidden = false;
      status.textContent = '백업 파일을 준비했어요. 편집 전 원본 사진이 포함돼 있으므로 안전한 곳에 보관하세요.';
      focusTarget = anchor;
    } catch (error) {
      if (!dialog.open) return;
      if (error?.name === 'AbortError' || controller.signal.aborted) {
        status.textContent = '백업 파일 만들기를 중단했어요. 다시 시도할 수 있어요.';
      } else {
        recordBackupFailure(error, 'create');
        backupDiagnosticsButton.hidden = false;
        status.textContent = message(error, '백업 파일을 만들지 못했어요. 기존 문서는 그대로 있어요.');
      }
    } finally {
      activeBackupController = null;
      progress.textContent = '';
      setBusy(dialog, false);
      createButton.disabled = false;
      finishFocus?.(focusTarget);
      syncBackupCancelButton();
    }
  });
}

export function openRestoreDialog({ restore, onRestored }) {
  let parsed = null;
  let restored = false;
  const dialog = openDialog('action-dialog', `
    ${dialogHeader('백업 복원')}
    <div class="action-body">
      <p class="confirmation">백업 파일에는 편집 전 원본 사진이 포함돼요. 복원하면 보관함에 새 문서로 추가되고, 같은 문서가 이미 있으면 덮어쓰지 않고 중단해요.</p>
      <label class="field">백업 파일 선택<input type="file" accept=".zip,application/zip" data-backup-file></label>
      <section class="export-selection-summary" data-backup-summary hidden aria-live="polite">
        <p><strong>백업 내용</strong><span data-backup-summary-text></span></p>
        <p><strong>포함된 자료</strong><span>편집 전 원본 사진, 보정 설정, 문자 인식 텍스트</span></p>
      </section>
      <div class="actions-row"><button type="button" class="button primary" data-restore-backup disabled>${icon('upload')}복원하기</button></div>
      <p class="inline-message" role="status"></p>
      <button type="button" class="button secondary" data-restore-diagnostics hidden>로컬 진단 정보</button>
    </div>`, () => { if (restored) onRestored?.(); });
  const input = dialog.querySelector('[data-backup-file]');
  const summary = dialog.querySelector('[data-backup-summary]');
  const summaryText = dialog.querySelector('[data-backup-summary-text]');
  const restoreButton = dialog.querySelector('[data-restore-backup]');
  const restoreDiagnosticsButton = dialog.querySelector('[data-restore-diagnostics]');
  restoreDiagnosticsButton.addEventListener('click', openDiagnostics);
  const status = dialog.querySelector('.inline-message');
  function syncControls() {
    const busy = isBusy(dialog);
    input.disabled = busy;
    restoreButton.disabled = busy || !parsed;
  }
  input.addEventListener('change', async () => {
    parsed = null;
    restoreDiagnosticsButton.hidden = true;
    summary.hidden = true;
    syncControls();
    const file = input.files?.[0];
    if (!file) return;
    setBusy(dialog, true);
    syncControls();
    status.textContent = '백업 파일을 확인하는 중…';
    const finishFocus = handoffDialogFocus(dialog, input);
    let focusTarget = input;
    try {
      parsed = await parseBackupBlob(file);
      if (!dialog.open) return;
      const info = summarizeBackup(parsed);
      const titlePart = info.documentCount === 1 && info.titles[0] ? `‘${info.titles[0]}’ · ` : '';
      summaryText.textContent = `${titlePart}문서 ${info.documentCount}개 · 페이지 ${info.pageCount}장 · 원본 사진 ${info.sourceCount}장 · ${backupDateFormat.format(new Date(info.exportedAt))}에 만든 백업`;
      summary.hidden = false;
      status.textContent = '백업 파일을 확인했어요. 복원하면 보관함에 새 문서로 추가돼요.';
      focusTarget = restoreButton;
    } catch (error) {
      parsed = null;
      if (!dialog.open) return;
      recordBackupFailure(error, 'restore');
      restoreDiagnosticsButton.hidden = false;
      status.textContent = message(error, '백업 파일을 읽지 못했어요. 기존 문서는 그대로 있어요.');
    } finally {
      setBusy(dialog, false);
      syncControls();
      if (dialog.open) finishFocus?.(focusTarget);
    }
  });
  restoreButton.addEventListener('click', async () => {
    if (!parsed || isBusy(dialog)) return;
    restoreDiagnosticsButton.hidden = true;
    const finishFocus = handoffDialogFocus(dialog, restoreButton);
    setBusy(dialog, true);
    syncControls();
    status.textContent = '백업 문서를 보관함에 저장하는 중…';
    try {
      await restore(parsed);
      restored = true;
      dialog.close();
    } catch (error) {
      if (!dialog.open) return;
      if (error?.backupKind) recordBackupFailure(error, 'restore');
      restoreDiagnosticsButton.hidden = false;
      status.textContent = message(error, '복원하지 못했어요. 기존 문서는 그대로 있어요.');
    } finally {
      if (dialog.isConnected) {
        setBusy(dialog, false);
        syncControls();
        if (dialog.open) finishFocus?.(restoreButton);
      }
    }
  });
}
