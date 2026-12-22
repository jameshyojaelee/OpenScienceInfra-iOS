/* Open Science Infra PWA Service Worker (app.openscienceinfra.com)
 * - Offline caching for Hub + all 6 mounted studios
 * - Transparent reassembly of Cloudflare-Pages-chunked large assets (>20 MiB)
 *   such as FigSmith's pack-core-hero.fspack inside both Window and Web Workers
 */

const CACHE_NAME = 'osi-pwa-v2';
const CHUNK_CACHE_NAME = 'osi-chunks-v1';
const CORE_PRECACHE = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/osi-pwa-shim.js',
  '/chunk-manifest.json',
  '/favicon.svg',
  '/icons/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

let chunkManifestPromise = null;

async function getChunkManifest() {
  if (!chunkManifestPromise) {
    chunkManifestPromise = fetch('/chunk-manifest.json', { cache: 'no-cache' })
      .then((res) => (res.ok ? res.json() : {}))
      .catch(() => ({}));
  }
  return chunkManifestPromise;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(CORE_PRECACHE).catch(() => {}))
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
      const res = await fetch(partUrl);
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
        try {
          const fresh = await fetch(request);
          if (fresh.ok) cache.put(request, fresh.clone()).catch(() => {});
          return fresh;
        } catch {
          const fallback = await cache.match(request);
          if (fallback) return fallback;
          return (await cache.match('/index.html')) || Response.error();
        }
      }

      const cached = await cache.match(request);
      if (cached) return cached;

      try {
        const fresh = await fetch(request);
        if (fresh.ok && !url.pathname.endsWith('/chunk-manifest.json')) {
          cache.put(request, fresh.clone()).catch(() => {});
        }
        return fresh;
      } catch {
        return Response.error();
      }
    })(),
  );
});
