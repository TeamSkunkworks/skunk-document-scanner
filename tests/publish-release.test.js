import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { publishRelease } from '../scripts/publish-release.js';

const tag = 'v1.0.0-123';
const name = `skunk-document-scanner-${tag}.zip`;
const repo = 'test/scanner';
const listing = `repos/${repo}/releases`;
const endpoint = `${listing}/42`;
const asset = { name, state: 'uploaded', size: 3 };
const published = { id: 42, tag_name: tag, draft: false, published_at: '2026-01-01T00:00:00Z' };
const draft = { ...published, draft: true, published_at: null };

function scenario(t, steps) {
  const dir = mkdtempSync(join(tmpdir(), 'scanner-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archive = join(dir, name);
  writeFileSync(archive, 'ZIP');
  const remaining = steps(archive);
  const run = () => publishRelease({ repo, tag, archive, sha: 'commit', pageUrl: 'https://pages.example/' }, (...args) => {
    const next = remaining.shift();
    assert.ok(next, `Unexpected GitHub call: ${args.join(' ')}`);
    assert.deepEqual(args, next[0]);
    if (next[1] instanceof Error) throw next[1];
    return typeof next[1] === 'string' ? next[1] : JSON.stringify(next[1]);
  });
  t.after(() => assert.deepEqual(remaining, []));
  return run;
}

const list = (path, result) => [['api', '--paginate', '--slurp', path], result];
const releaseLookup = (result) => [['api', '--paginate', '--jq',
  '.[] | select(.tag_name == "v1.0.0-123") | {id, draft}', listing], result];
const releases = (...values) => releaseLookup(values.map(({ id, draft }) => JSON.stringify({ id, draft }) + '\n').join(''));
const assets = (...values) => list(`${endpoint}/assets`, [[], values]);
const getRelease = (value) => [['api', endpoint], value];
const publish = (value) => [['api', '--method', 'PATCH', endpoint, '-F', 'draft=false'], value];
const upload = (archive, value) => [['release', 'upload', tag, archive, '--repo', repo], value];

for (const existing of [published, draft]) {
  test(`reuses a complete ZIP on a ${existing.draft ? 'draft' : 'published'} release`, (t) => {
    scenario(t, () => [releases(existing), assets(asset), ...(existing.draft ? [publish(published)] : []),
      getRelease(published), assets(asset)])();
  });
}

for (const broken of [{ state: 'starter', size: 0 }, { size: 0 }, { size: 2 }]) {
  test(`rejects a conflicting asset (${JSON.stringify(broken)}) without mutation`, (t) => {
    assert.throws(scenario(t, () => [releases(draft), assets({ ...asset, ...broken })]), /incomplete or conflicting/);
  });
}

test('creates a draft, uploads and verifies the ZIP before publishing', (t) => {
  scenario(t, (archive) => [releases(),
    [['release', 'create', tag, '--repo', repo, '--target', 'commit', '--title', tag,
      '--generate-notes', '--notes', 'GitHub Pages: https://pages.example/', '--draft']],
    releases(draft), assets(), upload(archive), assets(asset), publish(published), getRelease(published), assets(asset)])();
});

test('adds a missing asset to an already published release', (t) => {
  scenario(t, (archive) => [releases(published), assets(), upload(archive), assets(asset), getRelease(published), assets(asset)])();
});

test('rejects duplicate tag matches returned on separate pages without mutation', (t) => {
  assert.throws(scenario(t, () => [releases(draft, { ...draft, id: 43 })]), /Multiple releases match/);
});

const failure = new Error('GitHub request failed');
for (const [operation, steps] of [
  ['release lookup', () => [releaseLookup(failure)]],
  ['asset lookup', () => [releases(draft), list(`${endpoint}/assets`, failure)]],
  ['upload', (archive) => [releases(draft), assets(), upload(archive, failure)]],
  ['publish', () => [releases(draft), assets(asset), publish(failure)]],
  ['final release lookup', () => [releases(draft), assets(asset), publish(published), getRelease(failure)]],
  ['final asset lookup', () => [releases(published), assets(asset), getRelease(published), list(`${endpoint}/assets`, failure)]],
]) {
  test(`propagates ${operation} failure`, (t) => {
    assert.throws(scenario(t, steps), (error) => error === failure);
  });
}

test('does not publish when upload reports success but the asset is absent', (t) => {
  assert.throws(scenario(t, (archive) => [releases(draft), assets(), upload(archive), assets()]), /missing/);
});

test('fails if the final release is still a draft', (t) => {
  assert.throws(scenario(t, () => [releases(draft), assets(asset), publish(published), getRelease(draft)]), /not published/);
});

test('fails if the final published release no longer has the ZIP', (t) => {
  assert.throws(scenario(t, () => [releases(published), assets(asset), getRelease(published), assets()]), /missing/);
});
