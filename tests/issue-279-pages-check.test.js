import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkPages } from '../scripts/check-pages.js';
import { publishRelease } from '../scripts/publish-release.js';

const runFile = promisify(execFile);
const deploy = readFileSync(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8');
const checkScript = new URL('../scripts/check-pages.js', import.meta.url);
const repo = 'TeamSkunkworks/skunk-document-scanner';

function pagesResponse(status, body = {}) {
  return { status, json: async () => body };
}

test('Pages가 workflow 빌드 타입으로 활성화되어 있으면 배포 가능으로 판정한다', async () => {
  const calls = [];
  const result = await checkPages({
    repo,
    token: 'test-token',
    fetchImpl: async (url, init) => {
      calls.push([url, init]);
      return pagesResponse(200, { build_type: 'workflow' });
    },
  });
  assert.deepEqual(result, { enabled: true, status: 200, buildType: 'workflow' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], `https://api.github.com/repos/${repo}/pages`);
  assert.equal(calls[0][1].headers.Authorization, 'Bearer test-token');
  assert.equal(calls[0][1].headers.Accept, 'application/vnd.github+json');
});

for (const buildType of ['legacy', null]) {
  test(`Pages 빌드 타입이 workflow가 아니면 배포 불가로 판정한다 (${buildType})`, async () => {
    const result = await checkPages({
      repo,
      token: 'test-token',
      fetchImpl: async () => pagesResponse(200, { build_type: buildType }),
    });
    assert.deepEqual(result, { enabled: false, status: 200, buildType });
  });
}

test('Pages 사이트가 없으면 404를 배포 불가로 판정한다', async () => {
  const result = await checkPages({
    repo,
    token: 'test-token',
    fetchImpl: async () => pagesResponse(404, { message: 'Not Found' }),
  });
  assert.deepEqual(result, { enabled: false, status: 404, buildType: null });
});

for (const status of [401, 403, 500]) {
  test(`Pages가 아닌 HTTP ${status} 응답은 빌드 전에 명확히 실패한다`, async () => {
    await assert.rejects(
      checkPages({ repo, token: 'test-token', fetchImpl: async () => pagesResponse(status) }),
      (error) => {
        assert.match(error.message, new RegExp(`HTTP ${status}`));
        assert.match(error.message, /빌드 전에 중단합니다/);
        assert.match(error.message, /pages 읽기 권한/);
        assert.match(error.message, /settings\/pages/);
        return true;
      },
    );
  });
}

test('Pages 조회 네트워크 오류는 빌드 전에 명확히 실패한다', async () => {
  await assert.rejects(
    checkPages({
      repo,
      token: 'test-token',
      fetchImpl: async () => {
        throw new Error('network unavailable');
      },
    }),
    /GitHub Pages를 조회하지 못했습니다.*네트워크/,
  );
});

test('Pages 응답 본문을 읽을 수 없으면 빌드 전에 명확히 실패한다', async () => {
  await assert.rejects(
    checkPages({
      repo,
      token: 'test-token',
      fetchImpl: async () => ({
        status: 200,
        json: async () => {
          throw new Error('invalid json');
        },
      }),
    }),
    /GitHub Pages를 조회하지 못했습니다 \(HTTP 200\)/,
  );
});

test('저장소나 토큰이 없으면 Pages를 조회하지 않고 실패한다', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return pagesResponse(404);
  };
  await assert.rejects(checkPages({ repo: '', token: 'test-token', fetchImpl }), /owner\/repo/);
  await assert.rejects(checkPages({ repo: 'owner', token: 'test-token', fetchImpl }), /owner\/repo/);
  await assert.rejects(checkPages({ repo, token: '', fetchImpl }), /워크플로 토큰/);
  assert.equal(calls, 0);
});

test('배포 워크플로는 Pages 사전 점검을 빌드보다 먼저 실행하고 결과를 빌드에 전달한다', () => {
  const checkIndex = deploy.indexOf('  pages-check:');
  const buildIndex = deploy.indexOf('  build:', checkIndex);
  assert.ok(checkIndex >= 0);
  assert.ok(buildIndex > checkIndex);
  const checkSection = deploy.slice(checkIndex, buildIndex);
  assert.match(checkSection, /pages: read/);
  assert.match(checkSection, /enabled: \$\{\{ steps\.check\.outputs\.enabled \}\}/);
  assert.match(checkSection, /id: check/);
  assert.match(checkSection, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(checkSection, /run: node scripts\/check-pages\.js/);
  assert.doesNotMatch(checkSection, /echo[^\n]*GH_TOKEN/);

  const buildSection = deploy.slice(buildIndex, deploy.indexOf('  deploy:', buildIndex));
  assert.match(buildSection, /needs: pages-check/);
  assert.match(buildSection, /pages_enabled: \$\{\{ needs\.pages-check\.outputs\.enabled \}\}/);
  const pagesArtifactIndex = buildSection.indexOf('- name: Upload artifact');
  const distArtifactIndex = buildSection.indexOf('- name: Upload dist artifact');
  assert.ok(pagesArtifactIndex >= 0);
  assert.ok(distArtifactIndex > pagesArtifactIndex);
  assert.match(
    buildSection.slice(pagesArtifactIndex, distArtifactIndex),
    /if: needs\.pages-check\.outputs\.enabled == 'true'/,
  );
  assert.match(buildSection.slice(distArtifactIndex), /uses: actions\/upload-artifact@v6/);
});

test('Pages가 비활성화되어 있으면 배포와 검증은 건너뛰지만 릴리스는 계속 발행한다', () => {
  const deploySection = deploy.slice(deploy.indexOf('  deploy:'), deploy.indexOf('  verify:'));
  assert.match(deploySection, /if: needs\.build\.outputs\.pages_enabled == 'true'/);
  assert.match(deploySection, /needs: build/);

  const verifySection = deploy.slice(deploy.indexOf('  verify:'), deploy.indexOf('  release:'));
  assert.match(verifySection, /needs: deploy/);

  const releaseSection = deploy.slice(deploy.indexOf('  release:'));
  assert.match(releaseSection, /needs: \[build, deploy, verify\]/);
  assert.match(releaseSection, /!cancelled\(\)/);
  assert.match(releaseSection, /github\.ref == 'refs\/heads\/master'/);
  assert.match(releaseSection, /needs\.build\.result == 'success'/);
  assert.match(releaseSection, /needs\.build\.outputs\.pages_enabled == 'true' && needs\.deploy\.result == 'success' && needs\.verify\.result == 'success'/);
  assert.match(releaseSection, /needs\.build\.outputs\.pages_enabled == 'false' && needs\.deploy\.result == 'skipped' && needs\.verify\.result == 'skipped'/);
});

test('점검 스크립트 실행 결과는 워크플로 출력 파일에 배포 가능 여부를 기록한다', async (t) => {
  const responses = new Map([
    [`/repos/${repo}/pages`, [404, { message: 'Not Found' }]],
  ]);
  const server = createServer((req, res) => {
    const [status, body] = responses.get(req.url) ?? [404, { message: 'Not Found' }];
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const apiBase = `http://127.0.0.1:${server.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), 'scanner-pages-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const runCheck = async (name) => {
    const output = join(dir, name);
    const result = await runFile(process.execPath, [fileURLToPath(checkScript)], {
      env: {
        ...process.env,
        GITHUB_REPOSITORY: repo,
        GH_TOKEN: 'test-token',
        GITHUB_API_URL: apiBase,
        GITHUB_OUTPUT: output,
      },
      timeout: 15_000,
    });
    return { stdout: result.stdout, stderr: result.stderr, output: readFileSync(output, 'utf8') };
  };

  const missing = await runCheck('missing.txt');
  assert.match(missing.stdout, /::warning::GitHub Pages가 활성화되지 않았습니다 \(HTTP 404\)/);
  assert.match(missing.stdout, /Pages 배포와 검증을 건너뛰고 릴리스 ZIP 발행만 계속합니다/);
  assert.equal(missing.output, 'enabled=false\n');

  responses.set(`/repos/${repo}/pages`, [200, { build_type: 'workflow' }]);
  const enabled = await runCheck('enabled.txt');
  assert.match(enabled.stdout, /GitHub Pages가 GitHub Actions 빌드 타입으로 활성화되어 있어/);
  assert.equal(enabled.output, 'enabled=true\n');
});

test('Pages 주소가 없을 때 릴리스 초안은 Pages 주소 대신 배포 없음을 기록한다', (t) => {
  const tag = 'v1.0.0-279';
  const name = `skunk-document-scanner-${tag}.zip`;
  const listing = `repos/${repo}/releases`;
  const endpoint = `${listing}/42`;
  const asset = { name, state: 'uploaded', size: 3 };
  const published = { id: 42, tag_name: tag, draft: false, published_at: '2026-01-01T00:00:00Z' };
  const draft = { ...published, draft: true, published_at: null };
  const dir = mkdtempSync(join(tmpdir(), 'scanner-release-279-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archive = join(dir, name);
  writeFileSync(archive, 'ZIP');

  const releaseLookup = (result) => [['api', '--paginate', '--jq',
    `.[] | select(.tag_name == "${tag}") | {id, draft}`, listing], result];
  const list = (path, result) => [['api', '--paginate', '--slurp', path], result];
  const steps = [
    releaseLookup(''),
    [['release', 'create', tag, '--repo', repo, '--target', 'commit', '--title', tag,
      '--generate-notes', '--notes', 'GitHub Pages 배포 없음 — 릴리스 ZIP만 발행됐습니다.', '--draft'], ''],
    releaseLookup(`${JSON.stringify(draft)}\n`),
    list(`${endpoint}/assets`, [[], []]),
    [['release', 'upload', tag, archive, '--repo', repo], ''],
    list(`${endpoint}/assets`, [[], [asset]]),
    [['api', '--method', 'PATCH', endpoint, '-F', 'draft=false'], published],
    [['api', endpoint], published],
    list(`${endpoint}/assets`, [[], [asset]]),
  ];

  publishRelease({ repo, tag, archive, sha: 'commit', pageUrl: '' }, (...args) => {
    const next = steps.shift();
    assert.ok(next, `Unexpected GitHub call: ${args.join(' ')}`);
    assert.deepEqual(args, next[0]);
    return typeof next[1] === 'string' ? next[1] : JSON.stringify(next[1]);
  });
  assert.deepEqual(steps, []);
});
