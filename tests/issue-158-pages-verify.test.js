import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const verifier = fileURLToPath(new URL('../scripts/verify-pages.js', import.meta.url));
const subpath = '/scanner/';
const html = [
  '<meta name="skunk-release" content="current">',
  '<link rel="manifest" href="./manifest.webmanifest">',
  '<script type="module" src="./assets/index.js"></script>',
  '<link rel="stylesheet" href="./assets/index.css">',
].join('\n');
const worker = 'const REVISION = "current";';

async function servePages(t, override = {}, options = {}) {
  const distDir = await mkdtemp(join(tmpdir(), 'issue-158-pages-'));
  t.after(() => rm(distDir, { recursive: true, force: true }));
  await Promise.all([
    writeFile(join(distDir, 'index.html'), html),
    writeFile(join(distDir, 'sw.js'), worker),
  ]);

  const responses = {
    [subpath]: [200, 'text/html; charset=utf-8', html],
    [subpath + 'sw.js']: [200, 'application/javascript', worker],
    [subpath + 'assets/index.js']: [200, 'text/javascript', 'export {};'],
    [subpath + 'assets/index.css']: [200, 'text/css', 'body {}'],
    [subpath + 'manifest.webmanifest']: [200, 'application/manifest+json', '{}'],
    ...override,
  };
  const requests = [];
  let startHtmlRequests = 0;
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (req.url === subpath) {
      startHtmlRequests += 1;
      if (startHtmlRequests <= (options.transientHtmlFailures ?? 0)) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('Unavailable');
        return;
      }
    }
    const [status, mime, body] = responses[req.url] ?? [404, 'text/plain', 'Not found'];
    res.writeHead(status, { 'Content-Type': mime });
    res.end(body);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    requests,
    verify: (overrides = {}) => run(process.execPath, [verifier], {
      env: {
        ...process.env,
        PAGE_URL: 'http://127.0.0.1:' + server.address().port + subpath.slice(0, -1),
        DIST_DIR: distDir,
        PAGES_VERIFY_ATTEMPTS: '1',
        PAGES_AUTHORIZATION: '',
        ...overrides,
      },
      timeout: 15_000,
    }),
  };
}

test('verifies the expected files under the Pages subpath', async (t) => {
  const { verify, requests } = await servePages(t);
  const { stdout } = await verify();
  assert.match(stdout, /Pages verified/);
  assert.deepEqual(requests, [
    subpath, subpath + 'sw.js', subpath + 'manifest.webmanifest',
    subpath + 'assets/index.js', subpath + 'assets/index.css',
  ]);
});

test('fails when a required file returns 404', async (t) => {
  const { verify } = await servePages(t, {
    [subpath + 'manifest.webmanifest']: [404, 'text/html', 'Not found'],
  });
  await assert.rejects(verify, { code: 1, stderr: /manifest\.webmanifest returned HTTP 404/ });
});

test('fails when the remote worker has an old revision', async (t) => {
  const { verify } = await servePages(t, {
    [subpath + 'sw.js']: [200, 'application/javascript', 'const REVISION = "old";'],
  });
  await assert.rejects(verify, { code: 1, stderr: /sw\.js REVISION mismatch/ });
});

test('fails when a required asset has the wrong MIME type', async (t) => {
  const { verify } = await servePages(t, {
    [subpath + 'assets/index.css']: [200, 'text/html', 'Not CSS'],
  });
  await assert.rejects(verify, { code: 1, stderr: /CSS asset MIME mismatch/ });
});

test('fails when the start HTML references an asset outside the Pages subpath', async (t) => {
  const { verify, requests } = await servePages(t, {
    [subpath]: [200, 'text/html', html.replace('./assets/index.js', '/assets/index.js')],
  });
  await assert.rejects(verify, { code: 1, stderr: /JS reference is outside the Pages subpath/ });
  assert.deepEqual(requests, [subpath]);
});

test('fails when the start HTML has an old release', async (t) => {
  const { verify, requests } = await servePages(t, {
    [subpath]: [200, 'text/html; charset=utf-8', html.replace('content="current"', 'content="old"')],
  });
  await assert.rejects(verify, { code: 1, stderr: /Start HTML release mismatch/ });
  assert.deepEqual(requests, [subpath]);
});

test('rejects PAGES_AUTHORIZATION over HTTP without sending requests', async (t) => {
  const { verify, requests } = await servePages(t);
  await assert.rejects(() => verify({ PAGES_AUTHORIZATION: 'Bearer secret-token' }), {
    code: 1,
    stderr: /PAGES_AUTHORIZATION requires an HTTPS PAGE_URL/,
  });
  assert.deepEqual(requests, []);
});

test('succeeds after a transient failure when the retry delay is injected', async (t) => {
  const { verify, requests } = await servePages(t, {}, { transientHtmlFailures: 1 });
  const { stdout } = await verify({ PAGES_VERIFY_ATTEMPTS: '2', PAGES_VERIFY_DELAY_MS: '0' });
  assert.match(stdout, /Pages verified/);
  assert.deepEqual(requests, [
    subpath, subpath, subpath + 'sw.js', subpath + 'manifest.webmanifest',
    subpath + 'assets/index.js', subpath + 'assets/index.css',
  ]);
});
