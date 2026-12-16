import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const unitOnly = process.argv.includes('--unit');
const standaloneTests = new Set(['issue-167-firefox-webkit-compat.test.js']);
const testsDir = join(fileURLToPath(root), 'tests');
const files = [];
for (const entry of readdirSync(testsDir, { withFileTypes: true })) {
  if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.endsWith('.test.js')) continue;
  if (standaloneTests.has(entry.name)) continue;
  if (unitOnly && readFileSync(join(testsDir, entry.name), 'utf8').includes("from './launch-chromium.js'")) continue;
  files.push(join('tests', entry.name));
}

function closePreviewServer(server) {
  return new Promise((resolve) => {
    server.httpServer.close(() => resolve());
    server.httpServer.closeAllConnections();
  });
}

async function startSharedServices() {
  const empty = { env: {}, stop: async () => {} };
  const distDir = join(fileURLToPath(root), 'dist');
  if (!existsSync(join(distDir, 'index.html'))) return empty;
  let previewServer;
  let browserServer;
  try {
    const { preview } = await import('vite');
    previewServer = await preview({
      logLevel: 'error',
      build: { outDir: distDir },
      preview: { host: '127.0.0.1', port: 0 },
    });
    const { chromium } = await import('playwright-core');
    browserServer = await chromium.launchServer({
      headless: true,
      executablePath: process.env.BROWSER_PATH || undefined,
    });
    const { port } = previewServer.httpServer.address();
    return {
      env: {
        SKUNK_TEST_ORIGIN: `http://127.0.0.1:${port}`,
        SKUNK_TEST_CHROMIUM_ENDPOINT: browserServer.wsEndpoint(),
        SKUNK_TEST_BROWSER_PATH: process.env.BROWSER_PATH || '',
      },
      stop: async () => {
        await browserServer.close();
        await closePreviewServer(previewServer);
      },
    };
  } catch (error) {
    console.error(`공용 테스트 서버를 시작하지 못해 개별 실행으로 대체합니다: ${error.message}`);
    await browserServer?.close().catch(() => {});
    if (previewServer) await closePreviewServer(previewServer).catch(() => {});
    return empty;
  }
}

function runTestFiles(extraEnv) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['--test', '--test-concurrency=4', ...files.sort()],
      { cwd: root, stdio: 'inherit', env: { ...process.env, ...extraEnv } },
    );
    child.once('error', (error) => {
      console.error(error);
      resolve(1);
    });
    child.once('exit', (code) => resolve(code ?? 1));
    process.once('SIGINT', () => child.kill('SIGINT'));
    process.once('SIGTERM', () => child.kill('SIGTERM'));
  });
}

if (files.length === 0) {
  console.error('tests/에 실행할 .test.js 파일이 없습니다.');
  process.exitCode = 1;
} else {
  const shared = unitOnly ? { env: {}, stop: async () => {} } : await startSharedServices();
  try {
    process.exitCode = await runTestFiles(shared.env);
  } finally {
    await shared.stop();
  }
}
