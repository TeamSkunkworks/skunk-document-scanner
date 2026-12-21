import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

function runGh(...args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
}

export function publishRelease({ repo, tag, archive, sha, pageUrl }, gh = runGh) {
  const name = basename(archive);
  const size = statSync(archive).size;
  if (size === 0) throw new Error(`Release archive ${name} is empty.`);

  const releases = `repos/${repo}/releases`;
  const api = (...args) => JSON.parse(gh('api', ...args));
  const list = (endpoint) => api('--paginate', '--slurp', endpoint).flat();
  const findRelease = () => {
    const filter = `.[] | select(.tag_name == ${JSON.stringify(tag)}) | {id, draft}`;
    const output = gh('api', '--paginate', '--jq', filter, releases).trim();
    if (!output) return undefined;
    const matches = output.split('\n');
    if (matches.length > 1) throw new Error(`Multiple releases match ${tag}.`);
    return JSON.parse(matches[0]);
  };

  let release = findRelease();
  if (!release) {
    const notes = pageUrl ? `GitHub Pages: ${pageUrl}` : 'GitHub Pages 배포 없음 — 릴리스 ZIP만 발행됐습니다.';
    gh('release', 'create', tag, '--repo', repo, '--target', sha, '--title', tag,
      '--generate-notes', '--notes', notes, '--draft');
    release = findRelease();
    if (!release) throw new Error(`Created release ${tag} was not found.`);
  }

  const endpoint = `${releases}/${release.id}`;
  const matchesArchive = () => {
    const matches = list(`${endpoint}/assets`).filter((asset) => asset.name === name);
    if (matches.length === 0) return false;
    if (matches.length !== 1 || matches[0].state !== 'uploaded' || matches[0].size !== size) {
      throw new Error(`Release ${tag} has an incomplete or conflicting asset ${name}; no asset was removed.`);
    }
    return true;
  };
  const verifyArchive = () => {
    if (!matchesArchive()) throw new Error(`Release ${tag} is missing ${name}.`);
  };

  if (!matchesArchive()) {
    gh('release', 'upload', tag, archive, '--repo', repo);
    verifyArchive();
  }
  if (release.draft === true) {
    gh('api', '--method', 'PATCH', endpoint, '-F', 'draft=false');
  }

  const published = api(endpoint);
  if (published.id !== release.id || published.tag_name !== tag || published.draft !== false || !published.published_at) {
    throw new Error(`Release ${tag} is not published.`);
  }
  verifyArchive();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , tag, archive] = process.argv;
  publishRelease({ repo: process.env.GITHUB_REPOSITORY, tag, archive,
    sha: process.env.GITHUB_SHA, pageUrl: process.env.PAGE_URL });
}
