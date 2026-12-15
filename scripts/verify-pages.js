import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const javascriptTypes = ['text/javascript', 'application/javascript'];
const maxAttempts = 6;
const retryDelayMs = 10_000;
const requestTimeoutMs = 10_000;

function getPageUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('PAGE_URL must be a valid Pages start URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('PAGE_URL must be an HTTP(S) URL without credentials, query, or fragment.');
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

function revision(source) {
  return source.match(/^\s*const REVISION = "([^"\r\n]+)";/m)?.[1];
}

function requiredAssets(html, pageUrl) {
  const assets = new Map();
  const markup = html.replace(/<!--[\s\S]*?-->/g, '');
  for (const [, tag, attributes] of markup.matchAll(/<(script|link)\b([^>]*)>/gi)) {
    const attrs = new Map(
      [...attributes.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
        .map(([, name, doubleQuoted, singleQuoted]) => [name.toLowerCase(), doubleQuoted ?? singleQuoted]),
    );
    const rel = attrs.get('rel')?.toLowerCase();
    const script = tag.toLowerCase() === 'script';
    const path = attrs.get(script ? 'src' : 'href');
    if (!path) continue;

    const type = script || rel === 'modulepreload' ? 'JS' : rel === 'stylesheet' ? 'CSS' : rel === 'manifest' ? 'manifest' : null;
    if (!type) continue;

    let url;
    try {
      url = new URL(path, pageUrl);
    } catch {
      throw new Error(type + ' reference in HTML is invalid. Check the deployed index.html.');
    }
    if (url.origin !== pageUrl.origin || !url.pathname.startsWith(pageUrl.pathname) || url.username || url.password) {
      throw new Error(type + ' reference is outside the Pages subpath. Check the build base and index.html.');
    }
    assets.set(url.href, type);
  }
  return assets;
}

async function request(url, label, types, headers, readBody = false) {
  let response;
  try {
    response = await fetch(url, {
      headers,
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch {
    throw new Error(label + ' request failed. Check the Pages URL, network and request timeout.');
  }

  const mime = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (response.status !== 200 || !types.includes(mime) || !readBody) {
    await response.body?.cancel().catch(() => {});
  }
  if (response.status !== 200) {
    throw new Error(label + ' returned HTTP ' + response.status + ' (expected 200). Check the deployment path and Pages access or authorization.');
  }
  if (!types.includes(mime)) {
    throw new Error(label + ' MIME mismatch (expected ' + types.join(' or ') + '). Check the deployed file and Content-Type.');
  }
  if (readBody) {
    try {
      return await response.text();
    } catch {
      throw new Error(label + ' body could not be read. Check the Pages response and network.');
    }
  }
}

async function verify() {
  const pageUrl = getPageUrl(process.env.PAGE_URL);
  const distDir = process.env.DIST_DIR || 'dist';
  const attempts = Number(process.env.PAGES_VERIFY_ATTEMPTS ?? maxAttempts);
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > maxAttempts) {
    throw new Error('PAGES_VERIFY_ATTEMPTS must be an integer between 1 and ' + maxAttempts + '.');
  }

  const headers = {};
  if (process.env.PAGES_AUTHORIZATION) {
    if (pageUrl.protocol !== 'https:') throw new Error('PAGES_AUTHORIZATION requires an HTTPS PAGE_URL.');
    headers.Authorization = process.env.PAGES_AUTHORIZATION;
  }

  const [localHtml, localWorker] = await Promise.all([
    readFile(join(distDir, 'index.html'), 'utf8'),
    readFile(join(distDir, 'sw.js'), 'utf8'),
  ]).catch(() => {
    throw new Error('Could not read index.html and sw.js. Check DIST_DIR and the downloaded build artifact.');
  });
  const localRevision = revision(localWorker);
  if (!localRevision) throw new Error('Local sw.js has no REVISION. Check the build artifact.');

  const expectedAssets = requiredAssets(localHtml, pageUrl);
  const manifestUrl = new URL('manifest.webmanifest', pageUrl).href;
  const assetTypes = [...expectedAssets.values()];
  if (!assetTypes.includes('JS') || !assetTypes.includes('CSS') || expectedAssets.get(manifestUrl) !== 'manifest') {
    throw new Error('Local index.html must reference JS, CSS and the Pages subpath manifest.webmanifest.');
  }
  const mimeTypes = {
    JS: javascriptTypes,
    CSS: ['text/css'],
    manifest: ['application/manifest+json', 'application/json'],
  };

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const html = await request(pageUrl, 'Start HTML', ['text/html'], headers, true);
      const actualAssets = requiredAssets(html, pageUrl);
      if (actualAssets.size !== expectedAssets.size ||
          [...expectedAssets].some(([url, type]) => actualAssets.get(url) !== type)) {
        throw new Error('Start HTML asset references differ from dist/index.html. Check the deployed version and Pages subpath.');
      }
      const worker = await request(new URL('sw.js', pageUrl), 'sw.js', javascriptTypes, headers, true);
      const remoteRevision = revision(worker);
      if (!remoteRevision) throw new Error('Remote sw.js has no REVISION. Check the deployed worker.');
      if (remoteRevision !== localRevision) {
        throw new Error('sw.js REVISION mismatch. Check Pages propagation and the deployed build artifact.');
      }
      for (const [url, type] of actualAssets) {
        await request(url, type === 'manifest' ? 'manifest.webmanifest' : type + ' asset', mimeTypes[type], headers);
      }
      console.log('Pages verified: start HTML, sw.js REVISION, JS/CSS and manifest.webmanifest.');
      return;
    } catch (error) {
      console.error('Pages check ' + attempt + '/' + attempts + ': ' + error.message);
      if (attempt === attempts) {
        process.exitCode = 1;
        return;
      }
      await setTimeout(retryDelayMs);
    }
  }
}

verify().catch((error) => {
  console.error('Pages verification failed: ' + error.message);
  process.exitCode = 1;
});
