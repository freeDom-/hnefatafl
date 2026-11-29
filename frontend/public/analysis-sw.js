/* Hnefatafl offline-analysis service worker (Phase 6).
 *
 * Scope is deliberately narrow:
 *  - `/browser-analysis/runtime/` is served cache-first from the verified
 *    runtime bucket populated by the application after size/SHA-256 checks.
 *  - navigations are network-first with a cached application shell fallback;
 *  - same-origin build assets are network-first with a cache fallback;
 *  - `/api/` is never intercepted, cached, queued or replayed, so credentials,
 *    CSRF tokens, private HTML and gameplay mutations never pass through here.
 *
 * The worker never invents a successful online response. A cached shell or
 * asset is only used when the network request genuinely fails, and the
 * application still classifies further API failures at its own boundary.
 */
const VERSION = 'v1';
const SHELL_CACHE = `hnefatafl-analysis-shell-${VERSION}`;
const RUNTIME_CACHE = 'hnefatafl-analysis-runtime-v1';
const SHELL = '/index.html';
const APP_ROUTE = /^\/(?:games\/|history\/|play|watch\/|online\/games\/|dashboard)/;
const ASSET = /^\/assets\//;

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const cache = await caches.open(SHELL_CACHE);
        const response = await fetch(SHELL, { credentials: 'same-origin', cache: 'no-store' });
        if (!response.ok) return;
        const body = await response.clone().text();
        await cache.put(SHELL, response);
        const urls = new Set();
        const pattern = /(?:src|href)="(\/assets\/[^"]+)"/g;
        let match;
        while ((match = pattern.exec(body)) !== null) urls.add(match[1]);
        await Promise.all(
          [...urls].map(async (url) => {
            try {
              const asset = await fetch(url, { credentials: 'same-origin' });
              if (asset.ok) await cache.put(url, asset);
            } catch {
              /* Optional shell asset. */
            }
          }),
        );
      } catch {
        /* Offline installation is retried by the browser. */
      }
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter(
            (name) =>
              name.startsWith('hnefatafl-analysis-shell-') &&
              name !== SHELL_CACHE &&
              name !== RUNTIME_CACHE,
          )
          .map((name) => caches.delete(name)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  const type = event.data && event.data.type;
  if (type === 'SKIP_WAITING') self.skipWaiting();
  if (type === 'CLEAR_ANALYSIS_CACHES') {
    event.waitUntil(
      (async () => {
        await caches.delete(SHELL_CACHE);
        await caches.delete(RUNTIME_CACHE);
      })(),
    );
  }
});

async function runtimeResponse(request) {
  try {
    const cache = await caches.open(RUNTIME_CACHE);
    const cached = await cache.match(request);
    if (cached) return cached;
  } catch {
    /* Storage unavailable: fall through to the network. */
  }
  return fetch(request);
}

async function networkFirst(request, cacheName) {
  try {
    const response = await fetch(request);
    if (response.ok && response.status === 200) {
      try {
        const cache = await caches.open(cacheName);
        await cache.put(request, response.clone());
      } catch {
        /* Optional storage. */
      }
    }
    return response;
  } catch (error) {
    try {
      const cache = await caches.open(cacheName);
      const cached = await cache.match(request);
      if (cached) return cached;
    } catch {
      /* Storage unavailable. */
    }
    throw error;
  }
}

async function navigationResponse(request) {
  try {
    return await fetch(request);
  } catch (error) {
    try {
      const url = new URL(request.url);
      if (APP_ROUTE.test(url.pathname)) {
        const cache = await caches.open(SHELL_CACHE);
        const cached = await cache.match(SHELL);
        if (cached) {
          return new Response(await cached.text(), {
            status: 200,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'X-Hnefatafl-Offline-Recovery': '1',
            },
          });
        }
      }
    } catch {
      /* Fall through to the genuine network failure. */
    }
    throw error;
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  if (url.pathname.startsWith('/browser-analysis/runtime/')) {
    event.respondWith(runtimeResponse(request));
    return;
  }
  if (request.mode === 'navigate') {
    event.respondWith(navigationResponse(request));
    return;
  }
  if (ASSET.test(url.pathname)) {
    event.respondWith(networkFirst(request, SHELL_CACHE));
  }
});
