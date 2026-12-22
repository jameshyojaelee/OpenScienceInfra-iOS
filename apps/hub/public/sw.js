/* Open Science Infra PWA Service Worker (app.openscienceinfra.com)
 * - Offline caching for Hub + all 6 mounted studios
 * - iOS WebKit / Standalone PWA safe: strips Cloudflare Pages 308 `/index.html`
 *   canonicalization redirects and NEVER serves `response.redirected === true` or
 *   `opaqueredirect` responses to FetchEvent.respondWith (which triggers
 *   "Safari can't open the page because the address is invalid." on iOS).
 * - Transparent reassembly of Cloudflare-Pages-chunked large assets (>20 MiB)
 *   such as FigSmith's pack-core-hero.fspack inside both Window and Web Workers.
 */

const CACHE_NAME = 'osi-pwa-v3';
const CHUNK_CACHE_NAME = 'osi-chunks-v1';
const CORE_PRECACHE = [
  '/',
  '/manifest.webmanifest',
  '/osi-pwa-shim.js',
  '/chunk-manifest.json',
  '/favicon.svg',
  '/icons/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

let chunkManifestPromise = null;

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
  if (!response) return response;
  if (!response.redirected && response.type !== 'opaqueredirect') {
    return response;
  }
  const body = await response.arrayBuffer();
  const headers = new Headers(response.headers);
  return new Response(body, {
    status: response.status || 200,
    statusText: response.statusText || 'OK',
    headers,
  });
}

async function getChunkManifest() {
  if (!chunkManifestPromise) {
    chunkManifestPromise = fetch('/chunk-manifest.json', { cache: 'no-cache', redirect: 'follow' })
      .then((res) => (res.ok ? res.json() : {}))
      .catch(() => ({}));
  }
  return chunkManifestPromise;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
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
        ),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  chunkManifestPromise = null;
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== CACHE_NAME && k !== CHUNK_CACHE_NAME)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

async function respondFromChunks(request, entry) {
  const chunkCache = await caches.open(CHUNK_CACHE_NAME);
  const cached = await chunkCache.match(request.url);
  if (cached) return cached;

  const buffers = await Promise.all(
    entry.parts.map(async (partUrl) => {
      const res = await fetch(partUrl, { redirect: 'follow' });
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

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Let Cloudflare Pages canonicalize bare `/studios/<slug>` (without trailing slash)
  // natively so relative `./assets/*` URLs resolve against `/studios/<slug>/`.
  if (/^\/studios\/[^/]+$/i.test(url.pathname)) return;

  event.respondWith(
    (async () => {
      const manifest = await getChunkManifest();
      const chunkEntry = manifest[url.pathname];
      if (chunkEntry && Array.isArray(chunkEntry.parts) && chunkEntry.parts.length > 0) {
        return respondFromChunks(request, chunkEntry);
      }

      const isNav = request.mode === 'navigate' || url.pathname.endsWith('.html');
      const cache = await caches.open(CACHE_NAME);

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
            (await cache.match('/'));
          if (fallback) return cleanResponse(fallback);
          return Response.error();
        }
      }

      const cached = await cache.match(request);
      if (cached) return cleanResponse(cached);

      try {
        const fresh = await fetch(request, { redirect: 'follow' });
        const clean = await cleanResponse(fresh);
        if (clean.status === 200 && !url.pathname.endsWith('/chunk-manifest.json')) {
          cache.put(request, clean.clone()).catch(() => {});
        }
        return clean;
      } catch {
        return Response.error();
      }
    })(),
  );
});
