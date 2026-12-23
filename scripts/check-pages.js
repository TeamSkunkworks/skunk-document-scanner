import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const requestTimeoutMs = 10_000;

function pagesSettingsUrl(repo) {
  return `https://github.com/${repo}/settings/pages`;
}

function unexpectedStatusError(repo, status) {
  return new Error(
    `GitHub Pages를 조회하지 못했습니다 (HTTP ${status}). 빌드 전에 중단합니다. 워크플로 토큰의 pages 읽기 권한과 저장소 설정을 확인하세요: ${pagesSettingsUrl(repo)}`,
  );
}

export async function checkPages({ repo, token, fetchImpl = fetch, apiBase = 'https://api.github.com' }) {
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error('GitHub Pages를 조회하려면 owner/repo 형식의 저장소가 필요합니다.');
  }
  if (!token) {
    throw new Error('GitHub Pages를 조회하려면 워크플로 토큰이 필요합니다.');
  }

  const [owner, name] = repo.split('/');
  let response;
  try {
    response = await fetchImpl(`${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pages`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch {
    throw new Error(
      `GitHub Pages를 조회하지 못했습니다. 빌드 전에 중단합니다. 네트워크 연결과 저장소 설정을 확인하세요: ${pagesSettingsUrl(repo)}`,
    );
  }

  if (response.status === 404) {
    return { enabled: false, status: response.status, buildType: null };
  }
  if (response.status !== 200) {
    throw unexpectedStatusError(repo, response.status);
  }

  let site;
  try {
    site = await response.json();
  } catch {
    throw unexpectedStatusError(repo, response.status);
  }
  const buildType = typeof site?.build_type === 'string' ? site.build_type : null;
  return { enabled: buildType === 'workflow', status: response.status, buildType };
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  let result;
  try {
    result = await checkPages({ repo, token, apiBase: process.env.GITHUB_API_URL || undefined });
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
    return;
  }

  if (result.enabled) {
    console.log('GitHub Pages가 GitHub Actions 빌드 타입으로 활성화되어 있어 Pages 배포와 검증을 계속합니다.');
  } else if (result.status === 404) {
    console.log(
      `::warning::GitHub Pages가 활성화되지 않았습니다 (HTTP 404). Pages 배포와 검증을 건너뛰고 릴리스 ZIP 발행만 계속합니다. Pages 사이트를 복구하려면 저장소를 공개할 수 있는 경우 공개하거나 비공개 저장소 배포 정책을 확정하고, Settings > Pages에서 빌드 및 배포 원본을 GitHub Actions로 설정하세요: ${pagesSettingsUrl(repo)}`,
    );
  } else {
    console.log(
      `::warning::GitHub Pages가 GitHub Actions 배포에 맞지 않습니다 (build_type=${result.buildType ?? '없음'}). Pages 배포와 검증을 건너뛰고 릴리스 ZIP 발행만 계속합니다. Settings > Pages에서 빌드 및 배포 원본을 GitHub Actions로 설정하세요: ${pagesSettingsUrl(repo)}`,
    );
  }

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `enabled=${result.enabled ? 'true' : 'false'}\n`, 'utf8');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
