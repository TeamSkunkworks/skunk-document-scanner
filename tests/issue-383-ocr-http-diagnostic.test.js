import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';

register('./partial-export-asset-loader.js', import.meta.url);

const { readAsset } = await import('../src/output/ocr-engine.js');

function withFakeDocument(run) {
  const originalDocument = globalThis.document;
  const dialogs = [];
  const makeDialog = () => {
    const preview = { value: '', focus() {}, select() {} };
    const status = { textContent: '' };
    const copyButton = { addEventListener() {} };
    return {
      className: '',
      innerHTML: '',
      open: false,
      setAttribute() {},
      addEventListener() {},
      showModal() { this.open = true; },
      remove() { this.open = false; },
      querySelector(selector) {
        if (selector === 'textarea') return preview;
        if (selector === '[role="status"]') return status;
        if (selector === '[data-copy-diagnostics]') return copyButton;
        return null;
      },
    };
  };
  globalThis.document = {
    activeElement: null,
    body: {
      append(dialog) { dialogs.push(dialog); },
    },
    getElementById() { return null; },
    createElement() { return makeDialog(); },
  };
  try {
    return run(dialogs);
  } finally {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
}

for (const status of [404, 503]) {
  test(`readAsset classifies HTTP ${status} responses as connection without leaking sensitive data`, async () => {
    const originalFetch = globalThis.fetch;
    const secretUrl = 'https://internal.example.test/models/kor.traineddata.gz?token=secret-383';
    const secretBody = 'sensitive-body-secret-383';
    globalThis.fetch = async () => new Response(secretBody, { status });
    try {
      const error = await readAsset(secretUrl, '한국어 인식 모델').then(
        () => null,
        (caught) => caught,
      );
      assert.ok(error instanceof Error);
      assert.equal(error.code, 'connection');
      assert.match(error.message, new RegExp(`HTTP ${status}`));
      assert.doesNotMatch(error.message, /secret-383|internal\.example\.test/);

      const { openDiagnostics, recordOcrFailure, setDiagnosticRevision } = await import(`../src/diagnostics.js?status=${status}&t=${Date.now()}`);
      const revision = '0123456789abcdef';
      setDiagnosticRevision(revision);
      recordOcrFailure(error);

      withFakeDocument((dialogs) => {
        openDiagnostics();
        const dialog = dialogs.at(-1);
        const raw = dialog.querySelector('textarea').value;
        assert.match(dialog.innerHTML, /네트워크 연결을 확인한 뒤 다시 시도해 주세요\./);
        assert.doesNotMatch(dialog.innerHTML, /secret-383|internal\.example\.test/);
        assert.doesNotMatch(raw, /secret-383|internal\.example\.test/);
        assert.deepEqual(JSON.parse(raw), [
          { operation: 'ocr', step: 'recognize', code: 'connection', revision },
        ]);
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}
