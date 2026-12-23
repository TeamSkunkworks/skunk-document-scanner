import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const rootDir = fileURLToPath(new URL('../', import.meta.url));

async function runProbe(t, source, env) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-shared-infra-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const scriptPath = join(work, 'probe.mjs');
  await writeFile(scriptPath, source);
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd: rootDir,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
}

test('shared origin reuses the built dist without building or serving per test', async (t) => {
  const helperUrl = pathToFileURL(join(rootDir, 'tests', 'test-vite.js')).href;
  const result = await runProbe(t, `
    import { existsSync } from 'node:fs';
    import { mkdtempSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { build, preview } from ${JSON.stringify(helperUrl)};
    const outDir = join(mkdtempSync(join(tmpdir(), 'skunk-shared-origin-')), 'site');
    await build({ logLevel: 'error', build: { outDir, emptyOutDir: true } });
    const server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
    let closed = false;
    await new Promise((resolve) => {
      server.httpServer.close(() => { closed = true; resolve(); });
      server.httpServer.closeAllConnections();
    });
    console.log(JSON.stringify({ built: existsSync(outDir), port: server.httpServer.address().port, closed }));
  `, { SKUNK_TEST_ORIGIN: 'http://127.0.0.1:4317' });
  assert.deepEqual(result, { built: false, port: 4317, closed: true });
});

test('special build options still run a real build and preview', async (t) => {
  const helperUrl = pathToFileURL(join(rootDir, 'tests', 'test-vite.js')).href;
  const result = await runProbe(t, `
    import { existsSync, mkdtempSync, rmSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { build, preview } from ${JSON.stringify(helperUrl)};
    const work = mkdtempSync(join(tmpdir(), 'skunk-special-build-'));
    const outDir = join(work, 'site');
    try {
      await build({ logLevel: 'error', plugins: [{ name: 'shared-infra-probe' }], build: { outDir, emptyOutDir: true } });
      const server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
      const port = server.httpServer.address().port;
      await new Promise((resolve) => {
        server.httpServer.close(() => resolve());
        server.httpServer.closeAllConnections();
      });
      console.log(JSON.stringify({ built: existsSync(join(outDir, 'index.html')), port }));
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  `, { SKUNK_TEST_ORIGIN: 'http://127.0.0.1:4317' });
  assert.equal(result.built, true);
  assert.ok(Number.isInteger(result.port) && result.port > 0 && result.port !== 4317);
});

test('rolldownOptions triggers a real build while undefined rolldownOptions reuses dist', async (t) => {
  const helperUrl = pathToFileURL(join(rootDir, 'tests', 'test-vite.js')).href;
  const indexHtmlPath = join(rootDir, 'index.html');
  const result = await runProbe(t, `
    import { existsSync, mkdtempSync, rmSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { build, preview } from ${JSON.stringify(helperUrl)};
    const work = mkdtempSync(join(tmpdir(), 'skunk-rolldown-options-'));
    const reusedOutDir = join(work, 'reused');
    const customOutDir = join(work, 'custom');
    try {
      await build({ logLevel: 'error', build: { outDir: reusedOutDir, emptyOutDir: true, rolldownOptions: undefined } });
      const reusedServer = await preview({ logLevel: 'error', build: { outDir: reusedOutDir }, preview: { host: '127.0.0.1', port: 0 } });
      const reusedPort = reusedServer.httpServer.address().port;
      await new Promise((resolve) => {
        reusedServer.httpServer.close(() => resolve());
        reusedServer.httpServer.closeAllConnections();
      });

      await build({
        logLevel: 'error',
        build: {
          outDir: customOutDir,
          emptyOutDir: true,
          rolldownOptions: { input: { index: ${JSON.stringify(indexHtmlPath)} } },
        },
      });
      const customServer = await preview({ logLevel: 'error', build: { outDir: customOutDir }, preview: { host: '127.0.0.1', port: 0 } });
      const customPort = customServer.httpServer.address().port;
      await new Promise((resolve) => {
        customServer.httpServer.close(() => resolve());
        customServer.httpServer.closeAllConnections();
      });

      console.log(JSON.stringify({
        reusedBuilt: existsSync(reusedOutDir),
        reusedPort,
        customBuilt: existsSync(join(customOutDir, 'index.html')),
        customPort,
      }));
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  `, { SKUNK_TEST_ORIGIN: 'http://127.0.0.1:4317' });
  assert.equal(result.reusedBuilt, false);
  assert.equal(result.reusedPort, 4317);
  assert.equal(result.customBuilt, true);
  assert.ok(Number.isInteger(result.customPort) && result.customPort > 0 && result.customPort !== 4317);
});

test('a changed BROWSER_PATH bypasses the shared Chromium endpoint', async (t) => {
  const helperUrl = pathToFileURL(join(rootDir, 'tests', 'launch-chromium.js')).href;
  const missingPath = join(tmpdir(), `skunk-missing-chromium-${process.pid}.exe`);
  const result = await runProbe(t, `
    import { launchChromium } from ${JSON.stringify(helperUrl)};
    try {
      const browser = await launchChromium();
      await browser.close();
      console.log(JSON.stringify({ launched: true }));
    } catch (error) {
      console.log(JSON.stringify({ launched: false, message: error.message }));
    }
  `, {
    BROWSER_PATH: missingPath,
    SKUNK_TEST_CHROMIUM_ENDPOINT: 'ws://127.0.0.1:1/shared-infra-probe',
    SKUNK_TEST_BROWSER_PATH: '',
  });
  assert.equal(result.launched, false);
  assert.ok(result.message.includes(`executable doesn't exist at ${missingPath}`), result.message);
});

test('the --unit launcher runs only tests that do not import the browser helper', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-shared-infra-unit-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  await mkdir(join(work, 'scripts'));
  await mkdir(join(work, 'tests'), { recursive: true });
  await copyFile(new URL('../scripts/run-tests.js', import.meta.url), join(work, 'scripts', 'run-tests.js'));
  await writeFile(join(work, 'package.json'), '{"type":"module"}');
  await writeFile(join(work, 'tests', 'unit-probe.test.js'), "import test from 'node:test';\ntest('unit probe', () => console.log('ran: unit probe'));\n");
  await writeFile(join(work, 'tests', 'browser-probe.test.js'), `import { launchChromium } from './launch-${'chromium'}.js';\nthrow new Error('browser probe must not run');\n`);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [join('scripts', 'run-tests.js'), '--unit'], {
    cwd: work,
    env,
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /ran: unit probe/);
  assert.doesNotMatch(result.stdout + result.stderr, /browser probe must not run/);
});
