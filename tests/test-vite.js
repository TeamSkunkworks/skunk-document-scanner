import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build as viteBuild, preview as vitePreview } from 'vite';

const rootDir = fileURLToPath(new URL('../', import.meta.url));
const distDir = join(rootDir, 'dist');
const sharedOrigin = process.env.SKUNK_TEST_ORIGIN || '';
const realBuildOutDirs = new Set();
const localPreviewServers = new Map();
let builtChunkSequence = 0;

function newestMtime(path) {
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let newest = stat.mtimeMs;
  for (const entry of readdirSync(path)) {
    newest = Math.max(newest, newestMtime(join(path, entry)));
  }
  return newest;
}

function distIsReusable() {
  if (sharedOrigin) return true;
  if (!existsSync(join(distDir, 'index.html')) || !existsSync(join(distDir, 'sw.js'))) return false;
  const builtAt = statSync(join(distDir, 'index.html')).mtimeMs;
  const inputs = [
    join(rootDir, 'index.html'),
    join(rootDir, 'vite.config.js'),
    join(rootDir, 'package.json'),
    join(rootDir, 'package-lock.json'),
    join(rootDir, 'src'),
    join(rootDir, 'public'),
    join(rootDir, 'third-party'),
  ];
  return inputs.every((path) => !existsSync(path) || newestMtime(path) <= builtAt);
}

function hasOnlyDefinedKeys(value, allowedKeys) {
  return Object.entries(value ?? {}).every(([key, entry]) => entry === undefined || allowedKeys.includes(key));
}

function isStandardBuildOptions(options) {
  if (!options || !hasOnlyDefinedKeys(options, ['logLevel', 'build', 'plugins'])) return false;
  if (options.plugins?.length) return false;
  if (!hasOnlyDefinedKeys(options.build, ['outDir', 'emptyOutDir'])) return false;
  return !options.build?.rolldownOptions;
}

function isLocalHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function isStandardPreviewOptions(options) {
  if (options?.plugins?.length || options?.base) return false;
  if (!hasOnlyDefinedKeys(options, ['logLevel', 'build', 'preview', 'plugins'])) return false;
  const previewOptions = options?.preview ?? {};
  if (!hasOnlyDefinedKeys(previewOptions, ['host', 'port', 'strictPort', 'allowedHosts'])) return false;
  if (previewOptions.port !== undefined && previewOptions.port !== 0) return false;
  return previewOptions.host === undefined || isLocalHost(previewOptions.host);
}

function customAllowedHosts(options) {
  const allowedHosts = options?.preview?.allowedHosts;
  if (!allowedHosts) return null;
  if (allowedHosts === true) return allowedHosts;
  const hosts = Array.isArray(allowedHosts) ? allowedHosts : [allowedHosts];
  return hosts.every((host) => isLocalHost(host)) ? null : hosts;
}

function reusablePreviewServer(port) {
  return {
    httpServer: {
      address: () => ({ port, address: '127.0.0.1', family: 'IPv4' }),
      close(callback) {
        callback?.();
      },
      closeAllConnections() {},
    },
  };
}

function localPreviewServerFor(entry, cacheKey) {
  let closed = false;
  return {
    httpServer: {
      address: () => entry.server.httpServer.address(),
      close(callback) {
        if (!closed) {
          closed = true;
          entry.refs -= 1;
          if (entry.refs === 0) {
            localPreviewServers.delete(cacheKey);
            entry.server.httpServer.close();
            entry.server.httpServer.closeAllConnections();
          }
        }
        callback?.();
      },
      closeAllConnections() {},
    },
  };
}

export async function build(options) {
  const outDir = options?.build?.outDir;
  if (isStandardBuildOptions(options) && distIsReusable()) return undefined;
  const result = await viteBuild(options);
  if (outDir) realBuildOutDirs.add(outDir);
  return result;
}

export async function preview(options) {
  const outDir = options?.build?.outDir;
  if (outDir && realBuildOutDirs.has(outDir)) return vitePreview(options);
  if (!isStandardPreviewOptions(options) || !distIsReusable()) return vitePreview(options);
  const allowedHosts = customAllowedHosts(options);
  if (!allowedHosts && sharedOrigin) {
    return reusablePreviewServer(Number(new URL(sharedOrigin).port));
  }
  const cacheKey = JSON.stringify(allowedHosts ?? []);
  if (!localPreviewServers.has(cacheKey)) {
    localPreviewServers.set(cacheKey, {
      refs: 0,
      server: await vitePreview({
        logLevel: 'error',
        build: { outDir: distDir },
        preview: { host: '127.0.0.1', port: 0, ...(allowedHosts ? { allowedHosts } : {}) },
      }),
    });
  }
  const entry = localPreviewServers.get(cacheKey);
  entry.refs += 1;
  return localPreviewServerFor(entry, cacheKey);
}

export async function loadBuiltChunk(t, pattern) {
  if (distIsReusable()) {
    const assetsDir = join(distDir, 'assets');
    if (existsSync(assetsDir)) {
      const file = readdirSync(assetsDir).find((name) => pattern.test(name));
      if (file) {
        builtChunkSequence += 1;
        return `${pathToFileURL(join(assetsDir, file)).href}?built-chunk=${builtChunkSequence}`;
      }
    }
  }
  const work = await mkdtemp(join(tmpdir(), 'skunk-built-chunk-'));
  t?.after(() => rm(work, { recursive: true, force: true }));
  await viteBuild({ logLevel: 'silent', build: { outDir: work, emptyOutDir: true } });
  if (!existsSync(join(work, 'assets'))) return null;
  const file = readdirSync(join(work, 'assets')).find((name) => pattern.test(name));
  return file ? pathToFileURL(join(work, 'assets', file)).href : null;
}
