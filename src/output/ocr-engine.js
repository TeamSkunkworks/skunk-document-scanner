import workerUrl from 'tesseract.js/dist/worker.min.js?url';
import coreUrl from 'tesseract.js-core/tesseract-core-lstm.wasm.js?url';
import koreanUrl from '@tesseract.js-data/kor/4.0.0_best_int/kor.traineddata.gz?url';
import englishUrl from '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz?url';

const modelUrls = { kor: koreanUrl, eng: englishUrl };
const startupProgress = {
  'loading tesseract core': [0, 0.04],
  'initializing tesseract': [0.04, 0.04],
  'loading language traineddata': [0.08, 0.08],
  'initializing api': [0.16, 0.04],
};

function ocrAbortError() {
  return new DOMException('문자 인식을 중단했어요.', 'AbortError');
}

function isAbortError(error) {
  return error?.name === 'AbortError';
}

export async function readAsset(url, label, signal) {
  if (signal?.aborted) throw ocrAbortError();
  let response;
  try {
    response = await fetch(url, signal ? { signal } : undefined);
    if (signal?.aborted) throw ocrAbortError();
    if (response.ok) {
      const buffer = await response.arrayBuffer();
      if (signal?.aborted) throw ocrAbortError();
      return buffer;
    }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw ocrAbortError();
    throw new Error(`${label} 파일을 불러올 수 없습니다. 네트워크 연결을 확인한 뒤 다시 시도해 주세요. 미리 준비한 기능은 오프라인에서도 사용할 수 있어요.`, { cause: error });
  }
  const error = new Error(`${label} 파일을 불러올 수 없습니다 (HTTP ${response.status}). 네트워크 연결을 확인한 뒤 다시 시도해 주세요. 미리 준비한 기능은 오프라인에서도 사용할 수 있어요.`);
  error.code = 'connection';
  throw error;
}

function createOcrWorker() {
  const worker = new Worker(workerUrl);
  let jobId = 0;

  function run(action, payload, onProgress, transfers = [], timeout = 0, signal = undefined) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(ocrAbortError());
        return;
      }
      const id = ++jobId;
      let settled = false;
      const timer = timeout ? setTimeout(() => {
        const timeoutMessage = action === 'recognize'
          ? '문자 인식 시간이 초과되었습니다. 다시 시도해 주세요.'
          : '문자 인식 엔진 초기화 시간이 초과되었습니다. 다시 시도해 주세요.';
        finish(reject, new Error(timeoutMessage));
      }, timeout) : undefined;
      function onAbort() {
        finish(reject, ocrAbortError());
      }
      function finish(settle, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
        settle(value);
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.onerror = (event) => {
        event.preventDefault();
        finish(reject, new Error(event.message || '문자 인식 엔진이 중단되었습니다.'));
      };
      worker.onmessageerror = () => finish(reject, new Error('문자 인식 엔진의 응답을 읽을 수 없습니다.'));
      worker.onmessage = ({ data }) => {
        if (data.jobId !== id) return;
        if (data.status === 'resolve') finish(resolve, data.data);
        if (data.status === 'reject') finish(reject, new Error(data.data));
        if (data.status === 'progress') {
          try {
            onProgress(data.data);
          } catch (error) {
            finish(reject, error);
          }
        }
      };
      try {
        worker.postMessage({ workerId: 'scanner', jobId: id, action, payload }, transfers);
      } catch (error) {
        finish(reject, error);
      }
    });
  }
  return { run, terminate: () => worker.terminate() };
}

const OCR_IDLE_MS = 30_000;
const OCR_PAGE_TIMEOUT_MS = 60_000;
const OCR_DOWNLOAD_TIMEOUT_MS = 180_000;
let cachedOcrEngine = null;

export function releaseOcrWorker() {
  if (!cachedOcrEngine) return;
  clearTimeout(cachedOcrEngine.timer);
  cachedOcrEngine.worker.terminate();
  cachedOcrEngine = null;
}

if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('pagehide', releaseOcrWorker);
}

export async function recognizePages(images, language, onProgress, onPageOrOptions, ...rest) {
  if (!['kor+eng', 'kor', 'eng'].includes(language)) throw new Error('지원하지 않는 인식 언어입니다.');
  const options = typeof onPageOrOptions === 'function' ? (rest[0] ?? {}) : (onPageOrOptions ?? {});
  const onPage = typeof onPageOrOptions === 'function' ? onPageOrOptions : options.onPage;
  const signal = options.signal;
  const pageTimeoutMs = options.pageTimeoutMs ?? OCR_PAGE_TIMEOUT_MS;
  const startupTimeoutMs = options.startupTimeoutMs ?? OCR_PAGE_TIMEOUT_MS;
  const downloadTimeoutMs = options.downloadTimeoutMs ?? OCR_DOWNLOAD_TIMEOUT_MS;
  if (signal?.aborted) throw ocrAbortError();
  if (images.length === 0) {
    onProgress?.(1);
    return [];
  }
  let progress = 0;
  function report(value) {
    value = Math.min(1, value);
    if (value > progress) {
      progress = value;
      onProgress?.(value);
    }
  }
  onProgress?.(0);

  let worker;
  let reused = false;
  if (cachedOcrEngine && cachedOcrEngine.language === language) {
    clearTimeout(cachedOcrEngine.timer);
    worker = cachedOcrEngine.worker;
    cachedOcrEngine = null;
    reused = true;
  } else {
    releaseOcrWorker();
    const startupController = new AbortController();
    const downloadController = new AbortController();
    const onAbort = () => {
      startupController.abort();
      downloadController.abort();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    let downloadTimedOut = false;
    let downloadTimer;
    try {
      if (signal?.aborted) throw ocrAbortError();
      function reportStartup({ status, progress }) {
        const range = startupProgress[status];
        if (range) report(range[0] + range[1] * progress);
      }
      const corePath = coreUrl.endsWith('js') ? coreUrl : `${coreUrl}#core.js`;
      worker = createOcrWorker();
      if (downloadTimeoutMs > 0) {
        downloadTimer = setTimeout(() => {
          downloadTimedOut = true;
          downloadController.abort();
        }, downloadTimeoutMs);
        downloadTimer.unref?.();
      }
      const [langs] = await Promise.all([
        Promise.all(language.split('+').map(async (code) => ({
          code,
          data: new Uint8Array(await readAsset(modelUrls[code], code === 'kor' ? '한국어 인식 모델' : '영어 인식 모델', downloadController.signal)),
        }))),
        worker.run('load', { options: { lstmOnly: true, corePath } }, reportStartup, [], startupTimeoutMs, startupController.signal),
      ]);
      clearTimeout(downloadTimer);
      if (signal?.aborted) throw ocrAbortError();
      await worker.run('loadLanguage', { langs, options: { cacheMethod: 'none' } }, reportStartup,
        langs.map(({ data }) => data.buffer), startupTimeoutMs, signal);
      await worker.run('initialize', { langs: language, oem: 1 }, reportStartup, [], startupTimeoutMs, signal);
    } catch (error) {
      clearTimeout(downloadTimer);
      downloadController.abort();
      startupController.abort();
      worker?.terminate();
      if (downloadTimedOut && !signal?.aborted) {
        throw new Error('문자 인식 엔진 초기화 시간이 초과되었습니다. 네트워크 연결과 모델 다운로드를 확인한 뒤 다시 시도해 주세요.');
      }
      throw error;
    } finally {
      clearTimeout(downloadTimer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  let succeeded = false;
  const results = [];
  try {
    if (reused) report(0.2);
    for (let i = 0; i < images.length; i++) {
      if (signal?.aborted) throw ocrAbortError();
      const buffer = await images[i].arrayBuffer();
      if (signal?.aborted) throw ocrAbortError();
      const result = await worker.run('recognize', {
        image: new Uint8Array(buffer),
        options: { tessedit_pageseg_mode: '3' },
        output: { text: true, blocks: true },
      }, ({ status, progress }) => {
        if (status === 'recognizing text') report(0.2 + 0.8 * (i + 0.95 * progress) / images.length);
      }, [buffer], pageTimeoutMs, signal);
      const lines = [];
      for (const block of result.blocks ?? []) {
        for (const paragraph of block.paragraphs ?? []) {
          for (const { text, bbox } of paragraph.lines ?? []) {
            if (text.trim()) lines.push({ text: text.trim(), box: bbox });
          }
        }
      }
      const page = { text: result.text.trim(), lines };
      results.push(page);
      await onPage?.(i, page);
      report(0.2 + 0.8 * (i + 1) / images.length);
    }
    if (signal?.aborted) throw ocrAbortError();
    succeeded = true;
    const timer = setTimeout(releaseOcrWorker, OCR_IDLE_MS);
    timer.unref?.();
    cachedOcrEngine = { worker, language, timer };
    return results;
  } catch (error) {
    try {
      error.partialResults = results;
    } catch {}
    throw error;
  } finally {
    if (!succeeded) worker.terminate();
  }
}
