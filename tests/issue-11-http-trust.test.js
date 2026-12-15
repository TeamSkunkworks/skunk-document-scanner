import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { deploymentTrust } from '../src/scanner.js';
import { frame, libraryView } from '../src/views.js';

test('secure context does not warn before the file picker', () => {
  const trust = deploymentTrust(true);
  assert.equal(trust.warnBeforePick, false);
  assert.equal(/카메라|사용할 수 없|미리보기|불안정|신뢰할 수 없/.test(trust.message), false);
});

test('insecure context warns in Korean and keeps the file picker', () => {
  const trust = deploymentTrust(false);
  assert.equal(trust.warnBeforePick, true);
  assert.match(trust.message, /[가-힣]/);
  assert.match(trust.message, /HTTPS/);
  assert.match(trust.message, /배포 신뢰/);
  assert.match(trust.message, /파일 선택/);
  assert.equal(/업로드|전송합니다|외부로 보냅니다/.test(trust.message), false);
});

test('rail and library footer name origin scope', () => {
  const rail = frame('', true);
  const footer = libraryView('', 'newest');
  assert.equal(rail.includes('외부로 전송하지 않습니다'), false);
  assert.equal(footer.includes('외부로 전송하지 않습니다'), false);
  assert.match(rail, /이 브라우저 출처/);
  assert.match(rail, /같은 출처/);
  assert.match(footer, /이 브라우저 출처/);
  assert.match(footer, /전용 금고가 아닙니다/);
});

test('scanner asks for deployment trust before opening a picker', async () => {
  const source = await readFile(new URL('../src/scanner.js', import.meta.url), 'utf8');
  const openAt = source.indexOf('export function openScanner');
  const body = source.slice(openAt);
  const trustAt = body.indexOf('deploymentTrust(');
  assert.ok(trustAt >= 0);
  for (const site of [
    'acknowledgeTrust(() => pickFiles(files))',
    'acknowledgeTrust(() => pickFiles(capture))',
    "addEventListener('drop'",
  ]) {
    assert.ok(trustAt < body.indexOf(site), site);
  }
  const dropAt = body.indexOf("addEventListener('drop'");
  const dropBody = body.slice(dropAt, body.indexOf('});', dropAt));
  const gateAt = dropBody.indexOf('if (!trustSeen)');
  const filesAt = dropBody.indexOf('dataTransfer.files');
  assert.ok(gateAt >= 0 && filesAt > gateAt);
  assert.equal(dropBody.includes('const picked'), false);
  assert.match(body, /if \(importOnly && trust\.warnBeforePick\) acknowledgeTrust\(\)/);
});
