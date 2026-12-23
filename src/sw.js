const scope = self.registration.scope;
const prefix = `skunk-scan:${scope}:`;
const cacheName = prefix + REVISION;
const optionalCacheName = `${prefix}optional`;
const clientStateCacheName = `${prefix}clients`;
const clientStateUrl = new URL('.skunk-clients', scope).href;
const optionalFiles = typeof OPTIONAL_FILES !== 'undefined' ? OPTIONAL_FILES : [];
const optionalGroups = typeof OPTIONAL_GROUPS !== 'undefined' ? OPTIONAL_GROUPS : {};
const decodedHashes = typeof DECODED_HASHES !== 'undefined' ? DECODED_HASHES : {};
const allHashes = typeof HASHES !== 'undefined' ? HASHES : {};
const urls = new Set(FILES.map((file) => new URL(file, scope).href));
const optionalUrls = new Set(optionalFiles.map((file) => new URL(file, scope).href));
const entry = new URL('index.html', scope).href;
const scopeUrl = new URL(scope);
const entryUrl = new URL('index.html', scope);
const expectedHashes = new Map([...FILES, ...optionalFiles].map((file) => [new URL(file, scope).href, allHashes[file]]));
const fileByUrl = new Map([...FILES, ...optionalFiles].map((file) => [new URL(file, scope).href, file]));
const CACHE_CONCURRENCY = 4;
const registeredClients = new Set();
const clientCaches = new Map();
let clientStateLoaded = null;
let lastSavedClientState = null;
let clientStateSaveQueue = Promise.resolve();
let legacyCleanupDone = false;

function serializeClientState() {
  const entries = [];
  for (const [clientId, key] of clientCaches.entries()) {
    if (!registeredClients.has(clientId)) entries.push([clientId, key]);
  }
  for (const clientId of registeredClients) entries.push([clientId, cacheName]);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(Object.fromEntries(entries));
}

async function mapWithConcurrency(items, concurrency, worker) {
  const list = [...items];
  const results = new Array(list.length);
  if (!list.length) return results;
  let nextIndex = 0;
  let failed = false;
  let firstError;
  const workerCount = Math.min(concurrency, list.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (!failed && nextIndex < list.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await worker(list[index], index);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  }));
  if (failed) throw firstError;
  return results;
}

async function loadClientState() {
  if (clientStateLoaded) return clientStateLoaded;
  clientStateLoaded = (async () => {
    if (typeof caches.open !== 'function') return;
    const cache = await caches.open(clientStateCacheName);
    const cached = await cacheMatch(cache, clientStateUrl);
    if (!cached || typeof cached.json !== 'function') {
      lastSavedClientState = serializeClientState();
      return;
    }
    const data = await cached.json();
    if (!data || typeof data !== 'object') {
      lastSavedClientState = serializeClientState();
      return;
    }
    for (const [clientId, key] of Object.entries(data)) {
      if (typeof key !== 'string' || !key.startsWith(prefix) || key === optionalCacheName || key === clientStateCacheName) continue;
      if (key === cacheName) {
        if (!clientCaches.has(clientId)) registeredClients.add(clientId);
      } else if (!registeredClients.has(clientId) && !clientCaches.has(clientId)) {
        clientCaches.set(clientId, key);
      }
    }
    lastSavedClientState = serializeClientState();
  })().catch(() => {});
  return clientStateLoaded;
}

function saveClientState() {
  if (typeof caches.open !== 'function' || typeof Response !== 'function') return Promise.resolve();
  const task = clientStateSaveQueue.then(async () => {
    const serialized = serializeClientState();
    if (serialized === lastSavedClientState) return;
    const cache = await caches.open(clientStateCacheName);
    await cachePut(cache, clientStateUrl, new Response(serialized, {
      headers: { 'content-type': 'application/json' },
    }));
    lastSavedClientState = serialized;
  });
  clientStateSaveQueue = task.catch(() => {});
  return task;
}

function expectedHashValues(url) {
  const file = fileByUrl.get(url);
  if (!file) return [];
  return [allHashes[file], decodedHashes[file]].filter(Boolean);
}

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hasExpectedHash(response, expected) {
  const expectedValues = (Array.isArray(expected) ? expected : [expected]).filter(Boolean);
  if (!expectedValues.length || !response || typeof response.clone !== 'function' || typeof response.arrayBuffer !== 'function') return false;
  if (!globalThis.crypto?.subtle) return false;
  const actual = await sha256Hex(await response.clone().arrayBuffer());
  return expectedValues.includes(actual);
}

async function cacheMatch(cache, url) {
  if (!cache || typeof cache.match !== 'function') return null;
  return (await cache.match(url)) ?? null;
}

async function cachePut(cache, url, response) {
  if (!cache || typeof cache.put !== 'function') throw new Error(`Cache storage is unavailable for ${url}`);
  await cache.put(url, typeof response.clone === 'function' ? response.clone() : response);
}

async function cachePutBestEffort(cache, url, response) {
  try {
    await cachePut(cache, url, response);
  } catch {}
}

async function cleanupLegacyCaches() {
  await loadClientState();
  let clients;
  try {
    clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  } catch (error) {
    await saveClientState();
    throw error;
  }
  const ids = new Set(clients.map((client) => client.id));
  for (const clientId of registeredClients) if (!ids.has(clientId)) registeredClients.delete(clientId);
  for (const clientId of clientCaches.keys()) if (!ids.has(clientId)) clientCaches.delete(clientId);
  await saveClientState();
  for (const clientId of ids) if (!registeredClients.has(clientId)) return false;
  if (legacyCleanupDone && clientCaches.size === 0) return true;
  if (typeof caches.keys === 'function') {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith(prefix) && key !== cacheName && key !== optionalCacheName && key !== clientStateCacheName).map((key) => caches.delete(key)));
  }
  if (typeof caches.open === 'function') {
    const optionalCache = await caches.open(optionalCacheName);
    if (optionalCache && typeof optionalCache.keys === 'function') {
      for (const cachedRequest of await optionalCache.keys()) {
        const cachedUrl = typeof cachedRequest === 'string' ? cachedRequest : cachedRequest?.url;
        if (cachedUrl && !optionalUrls.has(cachedUrl.split('#')[0]) && typeof optionalCache.delete === 'function') {
          await optionalCache.delete(cachedRequest);
        }
      }
    }
  }
  legacyCleanupDone = true;
  return true;
}

async function findLegacyCached(url, clientId) {
  const pinned = clientCaches.get(clientId);
  if (pinned) return cacheMatch(await caches.open(pinned), url);

  let response;
  let revision;
  let digest;
  for (const key of await caches.keys()) {
    if (!key.startsWith(prefix) || key === cacheName || key === optionalCacheName || key === clientStateCacheName) continue;
    const cached = await cacheMatch(await caches.open(key), url);
    if (!cached) continue;
    if (!response) {
      response = cached;
      revision = key;
      continue;
    }
    digest ??= await sha256Hex(await response.clone().arrayBuffer());
    if (!await hasExpectedHash(cached, digest)) throw new Error(`Ambiguous legacy resource: ${url}`);
    revision = null;
  }
  if (revision && !urls.has(url) && !optionalUrls.has(url)) {
    clientCaches.set(clientId, revision);
    legacyCleanupDone = false;
    await saveClientState();
  }
  return response;
}

async function findVerifiedOptional(url) {
  if (typeof caches.keys !== 'function') return null;
  const expected = expectedHashValues(url);
  for (const key of await caches.keys()) {
    if (!key.startsWith(prefix) || key === optionalCacheName || key === clientStateCacheName) continue;
    let cache;
    try {
      cache = await caches.open(key);
    } catch {
      continue;
    }
    const cached = await cacheMatch(cache, url);
    if (cached && await hasExpectedHash(cached, expected)) return cached;
  }
  return null;
}

async function fetchOptional(url, request, optionalCache) {
  const response = await fetch(request ?? new Request(url, { cache: 'reload' }));
  if (!response.ok) throw new Error(`Failed to fetch ${url}: ${response.status}`);
  if (!await hasExpectedHash(response, expectedHashValues(url))) throw new Error(`Integrity mismatch for ${url}`);
  await cachePut(optionalCache, url, response);
  return response;
}

async function ensureOptional(url) {
  const optionalCache = await caches.open(optionalCacheName);
  const expected = expectedHashValues(url);
  const cached = await cacheMatch(optionalCache, url);
  if (cached && await hasExpectedHash(cached, expected)) return cached;
  if (cached && typeof optionalCache.delete === 'function') await optionalCache.delete(url);
  const existing = await findVerifiedOptional(url);
  if (existing) {
    await cachePut(optionalCache, url, existing);
    return existing;
  }
  return fetchOptional(url, null, optionalCache);
}

function optionalUrlsForGroups(groups) {
  const files = new Set();
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const file of optionalGroups[group] ?? []) files.add(file);
  }
  return [...files].map((file) => new URL(file, scope).href);
}

class PrecacheError extends Error {
  constructor(code) {
    super({
      connection: 'Failed to fetch offline files',
      quota: 'Offline storage quota exceeded',
      integrity: 'Integrity mismatch in offline files',
      unavailable: 'Offline files are unavailable',
      unknown: 'Offline preparation failed',
    }[code]);
    this.code = code;
  }
}

function precacheErrorCode(error) {
  if (error instanceof PrecacheError) return error.code;
  if (error?.name === 'QuotaExceededError' || error?.name === 'NS_ERROR_DOM_QUOTA_REACHED' || error?.code === 22 || /quota/i.test(error?.message ?? '')) return 'quota';
  if (error?.name === 'SecurityError' || error?.name === 'NotSupportedError' || error?.name === 'InvalidStateError') return 'unavailable';
  if (/integrity/i.test(error?.message ?? '')) return 'integrity';
  if (error?.name === 'NetworkError' || /failed to fetch/i.test(error?.message ?? '') || (error?.name === 'TypeError' && /fetch/i.test(error?.message ?? ''))) return 'connection';
  return 'unknown';
}

async function matchesPrecacheHash(response, expected, fromNetwork = false) {
  let buffer;
  try {
    buffer = await response.clone().arrayBuffer();
  } catch (error) {
    if (fromNetwork) throw new PrecacheError('connection');
    throw error;
  }
  const actual = await sha256Hex(buffer);
  return typeof expected === 'string' ? expected === actual : expected.includes(actual);
}

async function fetchPrecacheFile(url, cache, expected) {
  let response;
  try {
    response = await fetch(new Request(url, { cache }));
  } catch {
    throw new PrecacheError('connection');
  }
  if (!response.ok) throw new PrecacheError('connection');
  if (expected) {
    if (!globalThis.crypto?.subtle) throw new PrecacheError('unavailable');
    if (!await matchesPrecacheHash(response, expected, true)) throw new PrecacheError('integrity');
  }
  return response;
}

async function reportInstallFailure(code) {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const payload = { type: 'skunk:install-failed', code, revision: REVISION };
  for (const client of clients) {
    const url = new URL(client.url);
    if (url.origin === scopeUrl.origin && url.pathname.startsWith(scopeUrl.pathname)) {
      try {
        client.postMessage(payload);
      } catch {}
    }
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    let cache;
    try {
      cache = await caches.open(cacheName);
      await Promise.all([...urls].map(async (url) => {
        const response = await fetchPrecacheFile(url, 'reload', expectedHashes.get(url));
        await cache.put(url, response);
      }));
      const optionalCache = await caches.open(optionalCacheName);
      await Promise.all([...optionalUrls].map(async (url) => {
        const cached = await cacheMatch(optionalCache, url);
        if (cached && await hasExpectedHash(cached, expectedHashValues(url))) return;
        const existing = await findVerifiedOptional(url);
        if (existing) await cachePutBestEffort(optionalCache, url, existing);
      }));
    } catch (error) {
      const code = precacheErrorCode(error);
      if (cache) await caches.delete(cacheName).catch(() => {});
      await reportInstallFailure(code).catch(() => {});
      throw new PrecacheError(code);
    }
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    await self.clients.claim();
    await cleanupLegacyCaches().catch(() => {});
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const parsed = new URL(request.url);
  const bareUrl = request.url.split('#')[0].split('?')[0];
  const isEntry = request.mode === 'navigate'
    && parsed.origin === scopeUrl.origin
    && (parsed.pathname === scopeUrl.pathname || parsed.pathname === entryUrl.pathname);
  const clientId = event.clientId ?? request.clientId ?? '';
  const withinScope = parsed.origin === scopeUrl.origin && parsed.pathname.startsWith(scopeUrl.pathname);
  if (!isEntry && !withinScope) return;
  event.respondWith((async () => {
    await loadClientState();
    if (isEntry && event.resultingClientId) {
      registeredClients.add(event.resultingClientId);
      clientCaches.delete(event.resultingClientId);
      await saveClientState();
    }
    const mayBeLegacy = !isEntry && clientId && !registeredClients.has(clientId);
    if (mayBeLegacy && !optionalUrls.has(bareUrl)) {
      const legacy = await findLegacyCached(bareUrl, clientId);
      if (legacy) return legacy;
      if (!urls.has(bareUrl)) {
        const prepared = await cacheMatch(await caches.open(optionalCacheName), bareUrl);
        if (prepared) return prepared;
      }
    }
    if (!isEntry && optionalUrls.has(bareUrl)) {
      const optionalCache = await caches.open(optionalCacheName);
      const cached = await cacheMatch(optionalCache, bareUrl);
      if (cached && await hasExpectedHash(cached, expectedHashValues(bareUrl))) return cached;
      if (cached && typeof optionalCache.delete === 'function') await optionalCache.delete(bareUrl);
      const existing = await findVerifiedOptional(bareUrl);
      if (existing) {
        await cachePutBestEffort(optionalCache, bareUrl, existing);
        return existing;
      }
      const response = await fetch(request, { cache: 'reload' });
      if (!response.ok) return response;
      if (!await hasExpectedHash(response, expectedHashValues(bareUrl))) throw new Error(`Integrity mismatch for ${bareUrl}`);
      await cachePutBestEffort(optionalCache, bareUrl, response);
      return response;
    }
    const cache = await caches.open(cacheName);
    const current = await cache.match(isEntry ? entry : bareUrl);
    if (current) return current;
    return fetch(request);
  })());
});

async function inspectPrecache(repair = false) {
  const cache = await caches.open(cacheName);
  const outcomes = await mapWithConcurrency(urls, CACHE_CONCURRENCY, async (url) => {
    const cached = await cacheMatch(cache, url);
    const expected = expectedHashValues(url);
    const canVerify = expected.length && globalThis.crypto?.subtle;
    if (cached && canVerify && await matchesPrecacheHash(cached, expected)) return null;
    let failure = cached && canVerify ? 'integrity' : 'unavailable';
    if (repair && canVerify) {
      try {
        const response = await fetchPrecacheFile(url, 'no-store', expected);
        await cache.put(url, response);
        return null;
      } catch (error) {
        failure = precacheErrorCode(error);
      }
    }
    return { file: fileByUrl.get(url), failure };
  });
  const missing = [];
  let code;
  for (const outcome of outcomes) {
    if (!outcome) continue;
    missing.push(outcome.file);
    if (!code || code === 'unknown' || (code === 'unavailable' && outcome.failure !== 'unknown')) code = outcome.failure;
  }
  return { missing, code };
}

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data) return;
  if (data.type === 'SKIP_WAITING') {
    const port = event.ports?.[0];
    const reply = (payload) => {
      try {
        port?.postMessage(payload);
      } catch {}
    };
    const task = (async () => {
      let result = await inspectPrecache();
      if (result.missing.length && !port) result = await inspectPrecache(true);
      if (result.missing.length) {
        reply({ type: 'SKIP_WAITING', applied: false, revision: REVISION, ...result });
        return;
      }
      await self.skipWaiting();
      reply({ type: 'SKIP_WAITING', applied: true, missing: [], revision: REVISION });
    })().catch((error) => {
      reply({ type: 'SKIP_WAITING', applied: false, missing: [...FILES], code: precacheErrorCode(error), revision: REVISION });
    });
    if (typeof event.waitUntil === 'function') event.waitUntil(task);
    return;
  }
  if (data.type === 'skunk:client-register') {
    const clientId = event.source?.id ?? event.clientId ?? '';
    if (!clientId || !data.revision) return;
    const task = (async () => {
      await loadClientState();
      if (data.revision !== REVISION) {
        const key = prefix + data.revision;
        if (clientCaches.get(clientId) === key && !registeredClients.has(clientId)) return;
        if (key !== optionalCacheName && key !== clientStateCacheName && (await caches.keys()).includes(key)) {
          clientCaches.set(clientId, key);
          registeredClients.delete(clientId);
          legacyCleanupDone = false;
          await saveClientState();
        }
        return;
      }
      registeredClients.add(clientId);
      clientCaches.delete(clientId);
      await cleanupLegacyCaches();
    })().catch(() => {});
    if (typeof event.waitUntil === 'function') event.waitUntil(task);
    return;
  }
  if (data.type === 'skunk:precache-status' || data.type === 'skunk:repair-precache') {
    const port = event.ports?.[0];
    const reply = (payload) => {
      try {
        port?.postMessage({ type: data.type, revision: REVISION, ...payload });
      } catch {}
    };
    const task = (async () => {
      const result = await inspectPrecache(data.type === 'skunk:repair-precache');
      reply({ complete: result.missing.length === 0, ...result });
    })().catch((error) => {
      reply({ complete: false, missing: [...FILES], code: precacheErrorCode(error) });
    });
    if (typeof event.waitUntil === 'function') event.waitUntil(task);
    return;
  }
  if (data.type !== 'skunk:prepare-optional-resources' && data.type !== 'skunk:optional-resources-status') return;
  const port = event.ports?.[0];
  const reply = (payload) => {
    try {
      port?.postMessage(payload);
    } catch {}
  };
  const task = (async () => {
    const optionalUrlsForRequest = optionalUrlsForGroups(data.groups);
    const relativeFor = (url) => optionalFiles.find((file) => new URL(file, scope).href === url) ?? url;
    if (!optionalUrlsForRequest.length) {
      reply({ type: 'skunk:optional-resources-status', state: 'error', code: 'unknown', revision: REVISION, completed: 0, total: 0, missing: [] });
      return;
    }
    if (data.type === 'skunk:optional-resources-status') {
      const optionalCache = await caches.open(optionalCacheName);
      const outcomes = await mapWithConcurrency(optionalUrlsForRequest, CACHE_CONCURRENCY, async (url) => {
        const cached = await cacheMatch(optionalCache, url);
        return cached && await hasExpectedHash(cached, expectedHashValues(url)) ? null : relativeFor(url);
      });
      const missing = outcomes.filter(Boolean);
      reply({
        type: 'skunk:optional-resources-status',
        state: missing.length ? 'missing' : 'ready',
        completed: optionalUrlsForRequest.length - missing.length,
        total: optionalUrlsForRequest.length,
        missing,
      });
      return;
    }
    reply({
      type: 'skunk:optional-resources-progress',
      state: 'preparing',
      completed: 0,
      total: optionalUrlsForRequest.length,
    });
    let completed = 0;
    const outcomes = await mapWithConcurrency(optionalUrlsForRequest, CACHE_CONCURRENCY, async (url) => {
      try {
        await ensureOptional(url);
      } catch (error) {
        return { file: relativeFor(url), code: precacheErrorCode(error) };
      }
      completed += 1;
      reply({
        type: 'skunk:optional-resources-progress',
        state: 'preparing',
        completed,
        total: optionalUrlsForRequest.length,
      });
      return null;
    });
    const missing = [];
    let failureCode;
    for (const outcome of outcomes) {
      if (!outcome) continue;
      missing.push(outcome.file);
      failureCode ??= outcome.code;
    }
    reply({
      type: 'skunk:optional-resources-status',
      state: missing.length ? 'error' : 'ready',
      ...(missing.length ? { code: failureCode ?? 'unknown' } : {}),
      revision: REVISION,
      completed,
      total: optionalUrlsForRequest.length,
      missing,
    });
  })().catch((error) => {
    reply({ type: 'skunk:optional-resources-status', state: 'error', code: precacheErrorCode(error), revision: REVISION, completed: 0, total: optionalUrlsForGroups(data.groups).length, missing: [] });
  });
  if (typeof event.waitUntil === 'function') event.waitUntil(task);
});
