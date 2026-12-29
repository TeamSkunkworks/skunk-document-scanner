import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import * as nodeModule from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as pdfLib from 'pdf-lib';
import { extractText, getDocumentProxy } from 'unpdf';
import { describeExportFormats, validateExportPassword } from '../src/actions/export.js';
import { createPdfEncryptor, encodePasswordBytes } from '../src/output/pdf-encrypt.js';
import { savePdfToBlob } from '../src/output/pdf-stream-writer.js';
import { downloadBytes, launchChromium } from './launch-chromium.js';
import { resolve as resolveAsset } from './partial-export-asset-loader.js';
import { preview } from './test-vite.js';

if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({ resolve: resolveAsset });
} else {
  nodeModule.register(new URL('./partial-export-asset-loader.js', import.meta.url));
}

const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input?.url ?? '';
  if (url.startsWith('file:')) {
    const data = await readFile(fileURLToPath(url));
    return new Response(data, { status: 200 });
  }
  return nativeFetch(input, init);
};

const { exportDocument } = await import('../src/output.js');

const JPEG_BASE64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGf/9k=';
const BASE_JPEG = Uint8Array.from(Buffer.from(JPEG_BASE64, 'base64'));

function makePaddedJpeg(paddingBytes) {
  const result = new Uint8Array(BASE_JPEG.length + paddingBytes);
  result.set(BASE_JPEG, 0);
  for (let i = BASE_JPEG.length; i < result.length; i += 1) {
    result[i] = i & 0xff;
  }
  return result;
}

function makeDoc(title, pages) {
  return {
    title,
    pages: pages.map((entry, idx) => ({
      id: `p${idx + 1}`,
      width: entry.width ?? 1000,
      height: entry.height ?? 1400,
      image: new Blob([BASE_JPEG], { type: 'image/jpeg' }),
      ocr: entry.text
        ? {
          text: entry.text,
          lines: [{ text: entry.text, box: { x: 40, y: 80, width: 400, height: 48 } }],
        }
        : null,
    })),
  };
}

test('validateExportPassword validates unchecked, empty, mismatched, and matching inputs', () => {
  assert.deepEqual(validateExportPassword(false, '', ''), { valid: true, password: '', field: null, error: '' });
  const emptyPw = validateExportPassword(true, '', '');
  assert.equal(emptyPw.valid, false);
  assert.equal(emptyPw.field, 'password');
  assert.match(emptyPw.error, /비밀번호를 입력/);

  const emptyConfirm = validateExportPassword(true, 'secret123', '');
  assert.equal(emptyConfirm.valid, false);
  assert.equal(emptyConfirm.field, 'confirm');
  assert.match(emptyConfirm.error, /한 번 더 입력/);

  const mismatch = validateExportPassword(true, 'secret123', 'secret456');
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.field, 'confirm');
  assert.match(mismatch.error, /일치하지 않아요/);

  assert.deepEqual(validateExportPassword(true, '한글비번!2026', '한글비번!2026'), {
    valid: true,
    password: '한글비번!2026',
    field: null,
    error: '',
  });
});

test('describeExportFormats marks PDF rows when password protection is enabled without changing JPG or TXT', () => {
  const doc = makeDoc('계약서', [{ text: '본문 1' }, { text: '본문 2' }]);
  const plain = describeExportFormats(doc);
  const locked = describeExportFormats(doc, undefined, { passwordProtected: true });

  assert.doesNotMatch(plain.pdfA4, /비밀번호 보호/);
  assert.doesNotMatch(plain.pdfOriginal, /비밀번호 보호/);
  assert.match(locked.pdfA4, /비밀번호 보호/);
  assert.match(locked.pdfOriginal, /비밀번호 보호/);
  assert.equal(locked.jpg, plain.jpg);
  assert.equal(locked.txt, plain.txt);
});

test('encodePasswordBytes truncates at UTF-8 codepoint boundaries within 127 bytes', () => {
  const decoder = new TextDecoder('utf-8', { fatal: true });

  const asciiLong = encodePasswordBytes('a'.repeat(128));
  assert.equal(asciiLong.byteLength, 127);
  assert.equal(decoder.decode(asciiLong), 'a'.repeat(127));

  const koreanLong = encodePasswordBytes(`${'가'.repeat(50)}extra-tail-beyond-127-bytes`);
  assert.equal(koreanLong.byteLength, 126);
  assert.equal(decoder.decode(koreanLong), '가'.repeat(42));

  const emojiLong = encodePasswordBytes('😀'.repeat(40));
  assert.equal(emojiLong.byteLength, 124);
  assert.equal(decoder.decode(emojiLong), '😀'.repeat(31));
});

test('createPdfEncryptor rejects empty or non-string passwords', async () => {
  for (const invalid of ['', null, undefined, 1234]) {
    await assert.rejects(
      () => createPdfEncryptor(invalid),
      /PDF 비밀번호를 입력해 주세요/,
    );
  }
});

function deriveAlgorithm2BKey(passwordBytes, salt) {
  let k = createHash('sha256').update(Buffer.concat([passwordBytes, salt])).digest();
  let round = 0;
  while (true) {
    const unit = Buffer.concat([passwordBytes, k]);
    const k1 = Buffer.alloc(unit.length * 64);
    for (let i = 0; i < 64; i += 1) unit.copy(k1, i * unit.length);
    const cipher = createCipheriv('aes-128-cbc', k.subarray(0, 16), k.subarray(16, 32));
    cipher.setAutoPadding(false);
    const encrypted = Buffer.concat([cipher.update(k1), cipher.final()]);
    let sum = 0;
    for (let i = 0; i < 16; i += 1) sum += encrypted[i];
    const rem = sum % 3;
    const alg = rem === 0 ? 'sha256' : rem === 1 ? 'sha384' : 'sha512';
    k = createHash(alg).update(encrypted).digest();
    const roundNumber = round + 1;
    if (roundNumber >= 64 && encrypted[encrypted.length - 1] <= roundNumber - 32) {
      return k.subarray(0, 32);
    }
    round += 1;
  }
}

test('encrypted PDF /Perms decrypts to ISO 32000-2 Algorithm 10 plaintext (P=-4, 0xff*4, Tadb)', async () => {
  const password = 'perms-verify-password';
  const doc = makeDoc('권한검증', [{ text: '권한 테스트' }]);
  const exported = await exportDocument(doc, 'pdf', undefined, { password });
  const rawLatin1 = Buffer.from(await exported.blob.arrayBuffer()).toString('latin1');

  const uHex = rawLatin1.match(/\/U\s*<([0-9a-fA-F]{96})>/)?.[1];
  const ueHex = rawLatin1.match(/\/UE\s*<([0-9a-fA-F]{64})>/)?.[1];
  const permsHex = rawLatin1.match(/\/Perms\s*<([0-9a-fA-F]{32})>/)?.[1];
  assert.ok(uHex, 'missing /U hex string');
  assert.ok(ueHex, 'missing /UE hex string');
  assert.ok(permsHex, 'missing /Perms hex string');

  const uBytes = Buffer.from(uHex, 'hex');
  const ueBytes = Buffer.from(ueHex, 'hex');
  const permsBytes = Buffer.from(permsHex, 'hex');
  const userKeySalt = uBytes.subarray(40, 48);
  const userEncryptionKey = deriveAlgorithm2BKey(Buffer.from(encodePasswordBytes(password)), userKeySalt);

  const ueDecipher = createDecipheriv('aes-256-cbc', userEncryptionKey, Buffer.alloc(16));
  ueDecipher.setAutoPadding(false);
  const fileKey = Buffer.concat([ueDecipher.update(ueBytes), ueDecipher.final()]);

  const permsDecipher = createDecipheriv('aes-256-ecb', fileKey, null);
  permsDecipher.setAutoPadding(false);
  const permsPlain = Buffer.concat([permsDecipher.update(permsBytes), permsDecipher.final()]);

  assert.equal(permsPlain.readInt32LE(0), -4);
  assert.deepEqual([...permsPlain.subarray(4, 8)], [0xff, 0xff, 0xff, 0xff]);
  assert.equal(permsPlain.subarray(8, 12).toString('ascii'), 'Tadb');
});

test('encrypted PDF emits /Encrypt and /ID trailer entries, hides plaintext, and decrypts UTF-8 passwords via unpdf', async (t) => {
  const cases = [
    { password: 'SimplePass123!', openPasswords: ['SimplePass123!'] },
    { password: '건강검진_비밀번호_2026!@#', openPasswords: ['건강검진_비밀번호_2026!@#'] },
    { password: 'a'.repeat(128), openPasswords: ['a'.repeat(128), 'a'.repeat(127)] },
    {
      password: `${'가'.repeat(50)}extra-tail-beyond-127-bytes`,
      openPasswords: ['가'.repeat(42)],
    },
  ];

  for (const { password, openPasswords } of cases) {
    const doc = makeDoc('민감한 계약서', [
      { text: '비밀 계약서 첫 페이지 SECRET_TOKEN_ALPHA' },
      { text: '두 번째 페이지 한글 검색어 SECRET_TOKEN_BETA' },
    ]);
    const exported = await exportDocument(doc, 'pdf', undefined, { password });
    assert.equal(exported.filename, '민감한 계약서.pdf');
    assert.equal(exported.textReport.passwordProtected, true);
    assert.equal(exported.textReport.hasSearchableText, true);

    const bytes = new Uint8Array(await exported.blob.arrayBuffer());
    const rawLatin1 = Buffer.from(bytes).toString('latin1');
    assert.match(rawLatin1, /\/Encrypt\s+\d+\s+0\s+R/);
    assert.match(rawLatin1, /\/ID\s*\[\s*<[0-9a-fA-F]{32}>\s*<[0-9a-fA-F]{32}>\s*\]/);
    assert.match(rawLatin1, /\/V\s+5\b/);
    assert.match(rawLatin1, /\/R\s+6\b/);
    assert.match(rawLatin1, /\/CFM\s*\/AESV3\b/);
    assert.equal(rawLatin1.includes('SECRET_TOKEN_ALPHA'), false);
    assert.equal(rawLatin1.includes('SECRET_TOKEN_BETA'), false);

    await assert.rejects(
      () => getDocumentProxy(bytes.slice()),
      (error) => error?.name === 'PasswordException',
    );
    await assert.rejects(
      () => getDocumentProxy(bytes.slice(), { password: `wrong-${password}` }),
      (error) => error?.name === 'PasswordException',
    );

    for (const openPassword of openPasswords) {
      const proxy = await getDocumentProxy(bytes.slice(), { password: openPassword });
      t.after(() => proxy.loadingTask.destroy());
      assert.equal(proxy.numPages, 2);
      const extracted = await extractText(proxy, { mergePages: false });
      const pageTexts = Array.isArray(extracted.text) ? extracted.text : [extracted.text];
      assert.equal(pageTexts.length, 2);
      assert.match(pageTexts[0], /SECRET_TOKEN_ALPHA/);
      assert.match(pageTexts[0], /비밀/);
      assert.match(pageTexts[1], /SECRET_TOKEN_BETA/);
      assert.match(pageTexts[1], /한글/);
      const meta = await proxy.getMetadata();
      assert.equal(meta.info?.Title, '민감한 계약서');
    }
  }
});

test('encrypted pdf-original and image-only PDFs decrypt cleanly and preserve expected content', async (t) => {
  const doc = makeDoc('원본크기문서', [{ text: 'IMAGE_ONLY_HIDDEN_TEXT', width: 800, height: 600 }]);
  const originalEncrypted = await exportDocument(doc, 'pdf-original', undefined, {
    password: 'orig-password-99',
    imageOnly: true,
  });
  assert.equal(originalEncrypted.textReport.imageOnly, true);
  assert.equal(originalEncrypted.textReport.omittedSearchText, true);
  assert.equal(originalEncrypted.textReport.passwordProtected, true);

  const bytes = new Uint8Array(await originalEncrypted.blob.arrayBuffer());
  await assert.rejects(
    () => getDocumentProxy(bytes.slice()),
    (error) => error?.name === 'PasswordException',
  );
  const proxy = await getDocumentProxy(bytes.slice(), { password: 'orig-password-99' });
  t.after(() => proxy.loadingTask.destroy());
  assert.equal(proxy.numPages, 1);
  const extracted = await extractText(proxy, { mergePages: false });
  assert.equal((extracted.text[0] ?? '').replace(/\s/g, ''), '');
});

test('encrypted savePdfToBlob yields on large streams and aborts cleanly with AbortError', async () => {
  const { PDFDocument, PageSizes } = pdfLib;
  const pdf = await PDFDocument.create();
  const padded = makePaddedJpeg(600 * 1024);
  for (let i = 0; i < 3; i += 1) {
    const img = await pdf.embedJpg(padded);
    const page = pdf.addPage(PageSizes.A4);
    page.drawImage(img, { x: 0, y: 0, width: 100, height: 100 });
  }

  const controller = new AbortController();
  let yieldCount = 0;
  await assert.rejects(
    savePdfToBlob(pdf, pdfLib, {
      password: 'abort-test-password',
      signal: controller.signal,
      yieldStep: async () => {
        yieldCount += 1;
        controller.abort();
      },
    }),
    (error) => error?.name === 'AbortError',
  );
  assert.ok(yieldCount >= 1);
});

test('encrypted savePdfToBlob aborts cleanly during encryption key derivation', async () => {
  const { PDFDocument } = pdfLib;
  const pdf = await PDFDocument.create();
  pdf.addPage();

  const controller = new AbortController();
  let checks = 0;
  await assert.rejects(
    savePdfToBlob(pdf, pdfLib, {
      password: 'abort-during-kdf',
      signal: controller.signal,
      onAbortCheck: () => {
        checks += 1;
        if (checks >= 6) controller.abort();
        if (controller.signal.aborted) throw new DOMException('파일 만들기를 중단했어요.', 'AbortError');
      },
    }),
    (error) => error?.name === 'AbortError',
  );
  assert.ok(checks >= 6);
});

test('E2E: export dialog validates passwords, exports encrypted PDFs, clarifies non-PDF formats, and clears password state on close', { timeout: 90_000 }, async (t) => {
  const browser = await launchChromium();
  const server = await preview({ preview: { host: '127.0.0.1', port: 0, strictPort: false } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  const context = await browser.newContext({
    acceptDownloads: true,
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    const url = request.url();
    if (!url.startsWith('data:') && !url.startsWith('blob:') && new URL(url).origin !== origin) {
      externalRequests.push(url);
    }
  });
  t.after(async () => {
    await context.close();
    server.httpServer.close();
    await browser.close();
  });

  await page.goto(origin, { waitUntil: 'networkidle' });
  const pngBase64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 560;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 400, 560);
    ctx.fillStyle = '#183629';
    ctx.font = 'bold 28px sans-serif';
    ctx.fillText('ENCRYPTED SCAN', 40, 120);
    return canvas.toDataURL('image/png').split(',')[1];
  });

  await page.getByRole('button', { name: '사진·PDF 가져오기' }).first().click();
  const scanDialog = page.locator('dialog[open]');
  await scanDialog.locator('input[type="file"]').setInputFiles([
    { name: '건강검진.png', mimeType: 'image/png', buffer: Buffer.from(pngBase64, 'base64') },
  ]);
  await scanDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await scanDialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  const ocrDialog = page.locator('dialog[open]');
  await ocrDialog.getByLabel('현재 페이지 텍스트').fill('건강검진 결과 SECRET_E2E_TEXT');
  await ocrDialog.getByRole('button', { name: '텍스트 저장' }).click();
  await ocrDialog.getByRole('button', { name: '닫기' }).click();
  await ocrDialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '내보내기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '내보내기' });
  await dialog.waitFor({ state: 'visible' });

  const pwToggle = dialog.locator('[data-pdf-password-toggle]');
  const pwFields = dialog.locator('[data-pdf-password-fields]');
  const pwInput = dialog.getByLabel('비밀번호', { exact: true });
  const pwConfirm = dialog.getByLabel('비밀번호 확인', { exact: true });
  const pwError = dialog.locator('#export-password-error');
  const ready = dialog.locator('.export-ready');
  const status = dialog.locator('.inline-message');

  assert.equal(await pwToggle.isChecked(), false);
  assert.equal(await pwFields.isHidden(), true);

  await pwToggle.check();
  await pwFields.waitFor({ state: 'visible' });
  assert.match(await dialog.locator('[data-format="pdf"] small').textContent(), /비밀번호 보호/);
  assert.match(await dialog.locator('[data-format="pdf-original"] small').textContent(), /비밀번호 보호/);
  assert.doesNotMatch(await dialog.locator('[data-format="jpg"] small').textContent(), /비밀번호 보호/);

  await dialog.locator('[data-format="pdf"]').click();
  assert.equal(await pwInput.getAttribute('aria-invalid'), 'true');
  assert.equal(await pwInput.getAttribute('aria-describedby'), 'export-password-error');
  assert.match(await pwError.textContent(), /PDF 비밀번호를 입력해 주세요/);
  assert.equal(await ready.isHidden(), true);

  await pwInput.fill('비밀번호123!');
  await pwConfirm.fill('다른비밀번호!');
  await dialog.locator('[data-format="pdf"]').click();
  assert.equal(await pwConfirm.getAttribute('aria-invalid'), 'true');
  assert.equal(await pwConfirm.getAttribute('aria-describedby'), 'export-password-error');
  assert.match(await pwError.textContent(), /일치하지 않아요/);
  assert.equal(await ready.isHidden(), true);

  const toggleVis = dialog.locator('[data-toggle-password]');
  assert.equal(await pwInput.getAttribute('type'), 'password');
  await toggleVis.click();
  assert.equal(await pwInput.getAttribute('type'), 'text');
  assert.equal(await toggleVis.getAttribute('aria-pressed'), 'true');
  await toggleVis.click();
  assert.equal(await pwInput.getAttribute('type'), 'password');
  assert.equal(await toggleVis.getAttribute('aria-pressed'), 'false');

  await pwConfirm.fill('비밀번호123!');
  const pdfDownloadPromise = page.waitForEvent('download');
  await dialog.locator('[data-format="pdf"]').click();
  await ready.waitFor({ state: 'visible' });
  assert.match(await status.textContent(), /비밀번호로 보호된 PDF 파일을 준비했어요/);
  await ready.locator('a[download]').click();
  const pdfBytes = new Uint8Array(await downloadBytes(await pdfDownloadPromise));

  await assert.rejects(
    () => getDocumentProxy(pdfBytes.slice()),
    (error) => error?.name === 'PasswordException',
  );
  const proxy = await getDocumentProxy(pdfBytes.slice(), { password: '비밀번호123!' });
  t.after(() => proxy.loadingTask.destroy());
  const extracted = await extractText(proxy, { mergePages: true });
  assert.match(extracted.text, /SECRET_E2E_TEXT/);
  assert.match(extracted.text, /건강검진/);

  await dialog.locator('[data-format="txt"]').click();
  await ready.waitFor({ state: 'visible' });
  assert.match(await status.textContent(), /비밀번호 보호는 PDF 형식에만 적용돼요/);
  assert.equal(await pwToggle.isChecked(), false);
  assert.equal(await pwFields.isHidden(), true);
  assert.equal(await pwInput.inputValue(), '');
  assert.equal(await pwConfirm.inputValue(), '');
  assert.doesNotMatch(await dialog.locator('[data-format="pdf"] small').textContent(), /비밀번호 보호/);
  assert.doesNotMatch(await dialog.locator('[data-format="pdf-original"] small').textContent(), /비밀번호 보호/);

  await pwToggle.check();
  await pwFields.waitFor({ state: 'visible' });
  await pwInput.fill('임시비번');
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  const storedKeys = await page.evaluate(() => Object.keys(localStorage).map((key) => `${key}=${localStorage.getItem(key)}`));
  assert.equal(storedKeys.some((entry) => entry.includes('비밀번호123!') || entry.includes('임시비번')), false);

  await page.getByRole('button', { name: '내보내기', exact: true }).click();
  const reopened = page.getByRole('dialog', { name: '내보내기' });
  await reopened.waitFor({ state: 'visible' });
  assert.equal(await reopened.locator('[data-pdf-password-toggle]').isChecked(), false);
  assert.equal(await reopened.locator('[data-pdf-password-fields]').isHidden(), true);
  assert.equal(await reopened.locator('[data-pdf-password]').inputValue(), '');
  assert.equal(await reopened.locator('[data-pdf-password-confirm]').inputValue(), '');

  assert.deepEqual(errors, []);
  assert.deepEqual(externalRequests, []);
});
