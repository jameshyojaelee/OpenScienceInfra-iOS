/* Open Science Infra PWA Service Worker (app.openscienceinfra.com)
 * - R2-decoupled lightweight shell precache (Hub shell + /registry.json only; no static studio monolith)
 * - Runtime caching for lazy-loaded Tier-0 bundles on both same-origin `/studios/*`
 *   AND Cloudflare R2 (`https://bundles.openscienceinfra.com/*`)
 * - iOS WebKit / Standalone PWA safe: strips Cloudflare Pages 308 `/index.html`
 *   canonicalization redirects and NEVER serves `response.redirected === true` or
 *   `opaqueredirect` responses to FetchEvent.respondWith.
 * - Backward-compatible chunk reassembly only when `/chunk-manifest.json` is non-empty.
 */

const CACHE_NAME = 'osi-pwa-v10';
const STATE_CACHE_NAME = 'osi-internal-state-v1';
const R2_BUNDLE_CACHE_NAME = 'osi-r2-bundles-v1';
const CHUNK_CACHE_NAME = 'osi-chunks-v1';
const R2_BUNDLES_ORIGIN = 'https://bundles.openscienceinfra.com';
const STRICT_OFFLINE_STATE_PATH = '/__osi_state__/strict-offline';

let strictOfflineMemo = null;

function isAuthenticatedHubClient(source) {
  try {
    const rawUrl = source && typeof source.url === 'string' ? source.url : '';
    if (!rawUrl) return false;
    const u = new URL(rawUrl);
    if (u.origin !== self.location.origin) return false;
    const p = decodeURIComponent(u.pathname || '/');
    return p === '/' || p.toLowerCase() === '/index.html';
  } catch {
    return false;
  }
}

async function isStrictOffline() {
  if (typeof strictOfflineMemo === 'boolean') return strictOfflineMemo;
  try {
    const stateCache = await caches.open(STATE_CACHE_NAME);
    let res = await stateCache.match(STRICT_OFFLINE_STATE_PATH);
    if (!res) {
      const legacyCache = await caches.open(CACHE_NAME);
      res = await legacyCache.match(STRICT_OFFLINE_STATE_PATH);
    }
    if (res) {
      const txt = await res.text();
      strictOfflineMemo = txt.trim() === '1';
      return strictOfflineMemo;
    }
  } catch {
    // ignore cache open errors
  }
  strictOfflineMemo = false;
  return false;
}

async function setStrictOfflineState(enabled) {
  strictOfflineMemo = Boolean(enabled);
  try {
    const cache = await caches.open(STATE_CACHE_NAME);
    await cache.put(
      STRICT_OFFLINE_STATE_PATH,
      new Response(strictOfflineMemo ? '1' : '0', {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      }),
    );
  } catch {
    // ignore persistence errors
  }
}

function strictOfflineBlockedResponse() {
  return new Response('Offline (Strict Offline Mode enforced)', {
    status: 503,
    statusText: 'Strict Offline Mode',
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

self.addEventListener('message', (event) => {
  const data = event.data;
  if (data && data.type === 'OSI_SET_STRICT_OFFLINE') {
    if (!isAuthenticatedHubClient(event.source)) return;
    event.waitUntil(setStrictOfflineState(Boolean(data.enabled)));
  }
});

const CORE_PRECACHE = [
  '/',
  '/manifest.webmanifest',
  '/registry.json',
  '/osi-pwa-shim.js',
  '/favicon.svg',
  '/icons/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

let chunkManifestPromise = null;
let chunkManifestHasEntries = null;

/**
 * Cloudflare Pages issues `308 Permanent Redirect` from `/index.html` -> `/` and
 * `/studios/<slug>/index.html` -> `/studios/<slug>/`. Normalize before fetching so
 * every navigation hits a direct `200 OK` without a redirect chain.
 */
function canonicalizeHtmlUrl(rawUrl) {
  const u = new URL(rawUrl);
  if (u.pathname === '/index.html') {
    u.pathname = '/';
  } else if (/^\/studios\/[^/]+\/index\.html$/i.test(u.pathname)) {
    u.pathname = u.pathname.replace(/index\.html$/i, '');
  }
  return u.href;
}

/**
 * WebKit (iOS Safari + Home Screen standalone WebApp) aborts navigation if a
 * Service Worker returns a Response with `redirected === true` or `type === 'opaqueredirect'`.
 * Reconstruct a clean, non-redirected Response before returning or caching.
 */
async function cleanResponse(response) {
  if (!response) return Response.error();
  if (response.type === 'opaqueredirect' || response.type === 'opaque' || response.status === 0) {
    return Response.error();
  }
  if (!response.redirected) {
    return response;
  }
  const body = await response.arrayBuffer();
  const headers = new Headers(response.headers);
  return new Response(body, {
    status: response.status,
    statusText: response.statusText || 'OK',
    headers,
  });
}

async function getChunkManifestIfNeeded() {
  if (chunkManifestHasEntries === false) {
    return null;
  }
  if (!chunkManifestPromise) {
    if (await isStrictOffline()) {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match('/chunk-manifest.json');
      if (!cached) return null;
      const manifest = await cached.json().catch(() => ({}));
      const hasEntries =
        manifest && typeof manifest === 'object' && Object.keys(manifest).length > 0;
      chunkManifestHasEntries = hasEntries;
      return hasEntries ? manifest : null;
    }
    chunkManifestPromise = fetch('/chunk-manifest.json', { cache: 'no-cache', redirect: 'follow' })
      .then(async (res) => {
        if (!res.ok) return {};
        const clean = await cleanResponse(res.clone());
        if (clean.status === 200) {
          caches
            .open(CACHE_NAME)
            .then((c) => c.put('/chunk-manifest.json', clean))
            .catch(() => {});
        }
        return res.json();
      })
      .then((manifest) => {
        const hasEntries =
          manifest && typeof manifest === 'object' && Object.keys(manifest).length > 0;
        chunkManifestHasEntries = hasEntries;
        return hasEntries ? manifest : null;
      })
      .catch(() => {
        chunkManifestHasEntries = false;
        return null;
      });
  }
  return chunkManifestPromise;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      if (await isStrictOffline()) {
        await self.skipWaiting();
        return;
      }
      const cache = await caches.open(CACHE_NAME);
      await Promise.all(
        CORE_PRECACHE.map(async (path) => {
          try {
            const res = await fetch(path, { cache: 'reload', redirect: 'follow' });
            if (!res.ok) return;
            const clean = await cleanResponse(res);
            await cache.put(path, clean);
          } catch {
            // Ignore individual precache failures; runtime caching will fill them.
          }
        }),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  chunkManifestPromise = null;
  chunkManifestHasEntries = null;
  const keepCaches = new Set([
    CACHE_NAME,
    STATE_CACHE_NAME,
    R2_BUNDLE_CACHE_NAME,
    CHUNK_CACHE_NAME,
  ]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => !keepCaches.has(k)).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

async function respondFromChunks(request, entry) {
  const chunkCache = await caches.open(CHUNK_CACHE_NAME);
  const cached = await chunkCache.match(request.url);
  if (cached) return cached;
  if (await isStrictOffline()) {
    return strictOfflineBlockedResponse();
  }

  const buffers = await Promise.all(
    entry.parts.map(async (partUrl) => {
      const resolvedPart = new URL(String(partUrl), self.location.origin);
      if (resolvedPart.origin !== self.location.origin) {
        throw new Error(`Refused cross-origin chunk part: ${partUrl}`);
      }
      const res = await fetch(resolvedPart.href, { redirect: 'follow' });
      if (!res.ok) {
        throw new Error(`Failed to fetch chunk ${partUrl}: ${res.status}`);
      }
      return res.arrayBuffer();
    }),
  );

  const totalLength = buffers.reduce((sum, buf) => sum + buf.byteLength, 0);
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const buf of buffers) {
    merged.set(new Uint8Array(buf), offset);
    offset += buf.byteLength;
  }

  const response = new Response(merged, {
    status: 200,
    headers: {
      'Content-Type': entry.contentType || 'application/octet-stream',
      'Content-Length': String(totalLength),
      'Cache-Control': 'public, max-age=31536000, immutable',
    },
  });

  chunkCache.put(request.url, response.clone()).catch(() => {});
  return response;
}

/**
 * Only versioned immutable bundle assets (`/<slug>/<version>/...`) and versioned TUF snapshots
 * (`/tuf/<N>.(root|targets|snapshot).json`) are safe for cache-first serving.
 * Mutable R2 metadata (`/registry.json`, `/registry.json.sig`, `/tuf/timestamp.json`,
 * `/tuf/snapshot.json`, `/tuf/targets.json`, `/tuf/root.json`) MUST use network-first so
 * revocations and metadata updates propagate immediately instead of freezing in cache.
 */
function isImmutableR2Path(pathname) {
  if (/^\/tuf\/\d+\.(?:root|targets|snapshot)\.json$/i.test(pathname)) return true;
  if (pathname.startsWith('/tuf/')) return false;
  return /^\/[a-z0-9][a-z0-9-]*\/[0-9A-Za-z._+-]+\/.+/.test(pathname);
}

async function handleR2BundleFetch(request) {
  const url = new URL(request.url);
  const cache = await caches.open(R2_BUNDLE_CACHE_NAME);
  const immutable = isImmutableR2Path(url.pathname);
  const offline = await isStrictOffline();

  if (immutable) {
    const cached = await cache.match(request);
    if (cached) return cleanResponse(cached);
    if (offline) return strictOfflineBlockedResponse();

    try {
      const fresh = await fetch(request, { redirect: 'follow', mode: 'cors' });
      const clean = await cleanResponse(fresh);
      if (clean.status === 200 && clean.type !== 'opaque') {
        cache.put(request, clean.clone()).catch(() => {});
      }
      return clean;
    } catch {
      return Response.error();
    }
  }

  // Mutable R2 metadata (registry.json, registry.json.sig, unversioned tuf/*.json): network-first
  if (offline) {
    const cached = await cache.match(request);
    return cached ? cleanResponse(cached) : strictOfflineBlockedResponse();
  }

  try {
    const fresh = await fetch(request, { cache: 'no-cache', redirect: 'follow', mode: 'cors' });
    const clean = await cleanResponse(fresh);
    if (clean.status === 200 && clean.type !== 'opaque') {
      cache.put(request, clean.clone()).catch(() => {});
    }
    return clean;
  } catch {
    const cached = await cache.match(request);
    if (cached) return cleanResponse(cached);
    return Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  if (url.origin === self.location.origin && url.pathname.startsWith('/__osi_state__/')) {
    event.respondWith(new Response('Forbidden', { status: 403 }));
    return;
  }

  if (request.method !== 'GET') {
    event.respondWith(
      (async () => ((await isStrictOffline()) ? strictOfflineBlockedResponse() : fetch(request)))(),
    );
    return;
  }

  // Runtime cache lazy-loaded Tier-0 bundles served from Cloudflare R2
  if (url.origin === R2_BUNDLES_ORIGIN) {
    event.respondWith(handleR2BundleFetch(request));
    return;
  }

  if (url.origin !== self.location.origin) {
    event.respondWith(
      (async () => ((await isStrictOffline()) ? strictOfflineBlockedResponse() : fetch(request)))(),
    );
    return;
  }

  // Let Cloudflare Pages canonicalize bare `/studios/<slug>` (without trailing slash)
  // natively when online so relative `./assets/*` URLs resolve against `/studios/<slug>/`,
  // while refusing live network calls under Strict Offline Mode.
  if (/^\/studios\/[^/]+$/i.test(url.pathname)) {
    event.respondWith(
      (async () => {
        if (await isStrictOffline()) {
          const cache = await caches.open(CACHE_NAME);
          const cachedStudio = await cache.match(`${url.pathname}/`);
          return cachedStudio ? cleanResponse(cachedStudio) : strictOfflineBlockedResponse();
        }
        return fetch(request);
      })(),
    );
    return;
  }

  event.respondWith(
    (async () => {
      // Only check chunk-manifest for studio assets when chunked entries exist
      if (url.pathname.startsWith('/studios/')) {
        const manifest = await getChunkManifestIfNeeded();
        const chunkEntry = manifest ? manifest[url.pathname] : null;
        if (chunkEntry && Array.isArray(chunkEntry.parts) && chunkEntry.parts.length > 0) {
          return respondFromChunks(request, chunkEntry);
        }
      }

      const isNav = request.mode === 'navigate' || url.pathname.endsWith('.html');
      const isStudioPath = url.pathname.toLowerCase().startsWith('/studios/');
      const cache = await caches.open(CACHE_NAME);
      const offline = await isStrictOffline();

      if (offline) {
        if (url.pathname === '/registry.json') {
          const cachedReg = await cache.match('/registry.json');
          return cachedReg ? cleanResponse(cachedReg) : strictOfflineBlockedResponse();
        }
        if (isNav) {
          const canonical = canonicalizeHtmlUrl(request.url);
          const canonicalPathKey = new URL(canonical).pathname;
          const fallback =
            (await cache.match(canonicalPathKey)) ||
            (await cache.match(canonical)) ||
            (!isStudioPath ? await cache.match('/') : null);
          return fallback ? cleanResponse(fallback) : strictOfflineBlockedResponse();
        }
        const cachedAsset = await cache.match(request);
        return cachedAsset ? cleanResponse(cachedAsset) : strictOfflineBlockedResponse();
      }

      // Network-first for `/registry.json` so fresh signed catalogs land immediately
      if (url.pathname === '/registry.json') {
        try {
          const fresh = await fetch(request, { cache: 'no-cache', redirect: 'follow' });
          const clean = await cleanResponse(fresh);
          if (clean.status === 200) {
            cache.put('/registry.json', clean.clone()).catch(() => {});
          }
          return clean;
        } catch {
          const fallback = await cache.match('/registry.json');
          if (fallback) return cleanResponse(fallback);
          return Response.error();
        }
      }

      if (isNav) {
        const canonical = canonicalizeHtmlUrl(request.url);
        const canonicalPathKey = new URL(canonical).pathname;
        try {
          const fresh = await fetch(canonical, {
            method: 'GET',
            credentials: 'same-origin',
            redirect: 'follow',
          });
          const clean = await cleanResponse(fresh);
          if (clean.status === 200) {
            cache.put(canonicalPathKey, clean.clone()).catch(() => {});
          }
          return clean;
        } catch {
          const fallback =
            (await cache.match(canonicalPathKey)) ||
            (await cache.match(canonical)) ||
            (!isStudioPath ? await cache.match('/') : null);
          if (fallback) return cleanResponse(fallback);
          return Response.error();
        }
      }

      // Runtime cache lazy same-origin `/studios/*` bundles + static assets
      const cached = await cache.match(request);
      if (cached) return cleanResponse(cached);

      try {
        const fresh = await fetch(request, { redirect: 'follow' });
        const clean = await cleanResponse(fresh);
        if (clean.status === 200) {
          cache.put(request, clean.clone()).catch(() => {});
        }
        return clean;
      } catch {
        return Response.error();
      }
    })(),
  );
});
