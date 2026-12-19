import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const deploy = readFileSync(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8');
const gateIndex = deploy.indexOf('- name: Wait for PR Verification for this commit');
const checkoutIndex = deploy.indexOf('- name: Checkout', gateIndex);
const gate = deploy.slice(gateIndex, checkoutIndex);

test('the deploy gate runs before checkout and build for the same commit', () => {
  assert.ok(gateIndex >= 0);
  assert.ok(checkoutIndex > gateIndex);
  assert.ok(deploy.indexOf('- name: Build') > checkoutIndex);
  assert.match(gate, /^\s+shell: bash\s*$/m);
  assert.match(gate, /gh run list/);
  assert.match(gate, /--repo "\$GITHUB_REPOSITORY"/);
  assert.match(gate, /--workflow ci\.yml/);
  assert.match(gate, /--commit "\$GITHUB_SHA"/);
  assert.match(gate, /--event push/);
  assert.match(gate, /headSha/);
  assert.match(gate, /\[ "\$head_sha" != "\$GITHUB_SHA" \]/);
  assert.match(gate, /if \(\.conclusion \/\/ ""\) == "" then "-" else \.conclusion end/);
  assert.match(gate, /latest=\$\{latest\/\/\$'\\r'\/\}/);
  assert.match(deploy, /ref: \$\{\{ github\.sha \}\}/);
});

test('the deploy gate waits for completion and fails without a same-commit success', () => {
  assert.match(gate, /1800/);
  assert.match(gate, /sleep 30/);
  assert.match(gate, /\[ "\$status" = "completed" \] && \[ "\$conclusion" = "success" \]/);
  assert.match(gate, /exit 0/);
  assert.match(gate, /exit 1/);
  assert.match(gate, /30분 안에/);
});

test('the deploy gate uses only the actions read permission and does not log the token', () => {
  assert.match(deploy, /actions: read/);
  assert.match(gate, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.doesNotMatch(gate, /echo[^\n]*GH_TOKEN/);
});

test('pages deploy and release remain downstream of the gated build', () => {
  assert.match(deploy, /needs: build/);
  assert.match(deploy, /needs: deploy/);
  const releaseIndex = deploy.indexOf('  release:');
  assert.ok(releaseIndex >= 0);
  const releaseSection = deploy.slice(releaseIndex);
  const releaseCheckoutIndex = releaseSection.indexOf('- name: Checkout');
  const releaseDownloadIndex = releaseSection.indexOf('- name: Download dist artifact');
  assert.ok(releaseCheckoutIndex >= 0);
  assert.ok(releaseDownloadIndex > releaseCheckoutIndex);
  assert.match(
    releaseSection.slice(releaseCheckoutIndex, releaseDownloadIndex),
    /ref: \$\{\{ github\.sha \}\}/,
  );
});

test('the deploy gate handles empty conclusion strings and CRLF without collapsing tabs', () => {
  const jqExpr = gate.match(/--jq '([^']+)'/)?.[1];
  assert.ok(jqExpr, 'expected --jq expression in deploy gate');
  assert.doesNotMatch(jqExpr, /\(\.conclusion \/\/ "-"\)/);
  assert.match(jqExpr, /if \(\.conclusion \/\/ ""\) == "" then "-" else \.conclusion end/);
  assert.match(gate, /latest=\$\{latest\/\/\$'\\r'\/\}/);
  assert.match(gate, /IFS=\$'\\t' read -r run_id status conclusion head_sha <<< "\$latest"/);
});
