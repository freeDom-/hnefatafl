/* Hnefatafl offline-analysis service worker (Phase 6).
 *
 * Scope is deliberately narrow:
 *  - `/browser-analysis/runtime/` is served cache-first from the verified
 *    runtime bucket populated by the application after size/SHA-256 checks.
 *    Every delivery is hashed again against the admitted digest (and, when the
 *    application posted one, the signed-manifest pin), so bytes substituted
 *    between application verification and module/worker/WASM execution are
 *    rejected. Correct MIME types are enforced.
 *  - navigations are network-first with a cached application shell fallback.
 *    The fallback re-attaches the original security headers, including the
 *    application CSP; without a captured policy it refuses to serve HTML.
 *  - same-origin build assets are network-first with a cache fallback;
 *  - `/api/` is never intercepted, cached, queued or replayed, so credentials,
 *    CSRF tokens, private HTML and gameplay mutations never pass through here.
 *
 * The worker never invents a successful online response. A cached shell or
 * asset is only used when the network request genuinely fails, and the
 * application still classifies further API failures at its own boundary.
 */
const VERSION = 'v2';
const SHELL_CACHE = `hnefatafl-analysis-shell-${VERSION}`;
const RUNTIME_CACHE = 'hnefatafl-analysis-runtime-v1';
const SHELL = '/index.html';
const SHELL_META = '/__analysis_shell_policy__';
const PINS = '/__analysis_runtime_pins__';
const APP_ROUTE =
  /^\/(?:games\/|history\/|play|watch\/|online\/games\/|dashboard|offline-recovery)/;
const ASSET = /^\/assets\//;
const RUNTIME_URL = /^\/browser-analysis\/runtime\/[0-9a-f]{16}\/[A-Za-z0-9._/-]+$/;
const SECURITY_HEADERS = [
  'content-security-policy',
  'content-security-policy-report-only',
  'x-content-type-options',
  'x-frame-options',
  'referrer-policy',
  'permissions-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
];

function runtimeType(path) {
  const clean = path.split('?')[0].toLowerCase();
  if (clean.endsWith('.mjs') || clean.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (clean.endsWith('.wasm')) return 'application/wasm';
  if (clean.endsWith('.json')) return 'application/json';
  if (clean.endsWith('.html')) return 'text/html; charset=utf-8';
  if (clean.endsWith('.css')) return 'text/css; charset=utf-8';
  if (clean.endsWith('.py') || clean.endsWith('.pyi')) return 'text/x-python; charset=utf-8';
  if (clean.endsWith('.zip') || clean.endsWith('.whl')) return 'application/zip';
  if (clean.endsWith('.txt') || clean.endsWith('.md')) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

function isExecutable(path) {
  return /\.(?:mjs|js|wasm)$/i.test(path.split('?')[0]);
}

async function readJson(cache, key) {
  try {
    const response = await cache.match(key);
    return response ? await response.json() : null;
  } catch {
    return null;
  }
}

async function writeJson(cache, key, value) {
  await cache.put(
    key,
    new Response(JSON.stringify(value), {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    }),
  );
}

async function readPins() {
  try {
    const cache = await caches.open(SHELL_CACHE);
    const value = await readJson(cache, PINS);
    return value && value.schema === 1 && value.files ? value : null;
  } catch {
    return null;
  }
}

function b64url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256Base64Url(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return b64url(new Uint8Array(digest));
}

function hex(bytes) {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(bytes) {
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const cache = await caches.open(SHELL_CACHE);
        const response = await fetch(SHELL, { credentials: 'same-origin', cache: 'no-store' });
        if (!response.ok) return;
        // A shell without a security policy must not become an offline HTML
        // response; installation fails closed and is retried by the browser.
        const headers = {};
        for (const name of SECURITY_HEADERS) {
          const value = response.headers.get(name);
          if (value) headers[name] = value;
        }
        if (!headers['content-security-policy']) return;
        const body = await response.clone().text();
        await cache.put(SHELL, response);
        await writeJson(cache, SHELL_META, { schema: 1, headers, savedAt: Date.now() });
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

async function shellStatus() {
  try {
    const cache = await caches.open(SHELL_CACHE);
    const shell = await cache.match(SHELL);
    const meta = await readJson(cache, SHELL_META);
    return Boolean(
      shell && meta && meta.schema === 1 && meta.headers && meta.headers['content-security-policy'],
    );
  } catch {
    return false;
  }
}

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') self.skipWaiting();
  if (data.type === 'SHELL_STATUS_REQUEST') {
    const port = event.ports && event.ports[0];
    event.waitUntil(
      shellStatus().then((ready) => {
        if (port) port.postMessage({ type: 'SHELL_STATUS', ready });
      }),
    );
  }
  if (data.type === 'PIN_RUNTIME' && typeof data.runtimeId === 'string') {
    event.waitUntil(
      (async () => {
        try {
          const cache = await caches.open(SHELL_CACHE);
          const files = {};
          for (const file of Array.isArray(data.files) ? data.files : []) {
            if (
              typeof file.path === 'string' &&
              typeof file.sha256 === 'string' &&
              /^[0-9a-f]{64}$/.test(file.sha256) &&
              Number.isSafeInteger(file.bytes)
            ) {
              files[file.path] = { sha256: file.sha256, bytes: file.bytes };
            }
          }
          await writeJson(cache, PINS, {
            schema: 1,
            runtimeId: data.runtimeId,
            files,
            savedAt: Date.now(),
          });
        } catch {
          /* Pins are an additional check; delivery still hashes the entry. */
        }
      })(),
    );
  }
  if (data.type === 'CLEAR_ANALYSIS_CACHES') {
    event.waitUntil(
      (async () => {
        await caches.delete(SHELL_CACHE);
        await caches.delete(RUNTIME_CACHE);
      })(),
    );
  }
});

/** Verify bytes before handing them to a parser, worker or WebAssembly loader. */
async function verifiedRuntimeResponse(request, cached, pins) {
  const url = new URL(request.url);
  if (!RUNTIME_URL.test(url.pathname) || url.pathname.includes('..')) return null;
  const bytes = await cached.clone().arrayBuffer();
  const declared = cached.headers.get('content-length');
  if (declared !== null && Number(declared) !== bytes.byteLength) {
    await (await caches.open(RUNTIME_CACHE)).delete(request);
    return null;
  }
  const recorded = (cached.headers.get('x-content-sha256') || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(recorded) || (await sha256Hex(bytes)) !== recorded) {
    await (await caches.open(RUNTIME_CACHE)).delete(request);
    return null;
  }
  if (pins && pins.files) {
    const relative = url.pathname.slice('/browser-analysis/runtime/'.length);
    const runtime = relative.split('/')[0];
    const path = relative.slice(runtime.length + 1);
    if (pins.runtimeId === runtime) {
      const pin = pins.files[path];
      if (pin && (pin.sha256 !== recorded || pin.bytes !== bytes.byteLength)) {
        await (await caches.open(RUNTIME_CACHE)).delete(request);
        return null;
      }
    }
  }
  const expectedType = runtimeType(url.pathname);
  const storedType = cached.headers.get('content-type') || '';
  const headers = new Headers(cached.headers);
  headers.set('content-type', expectedType);
  // A cached executable resource must have passed the checks above; never
  // deliver it as an opaque download type or with an HTML sniffing type.
  if (isExecutable(url.pathname) && storedType !== expectedType) {
    if (storedType && storedType !== 'application/octet-stream') {
      headers.set('x-hnefatafl-mime-repaired', '1');
    }
  }
  headers.set('x-hnefatafl-integrity', 'verified');
  return new Response(bytes, { status: 200, headers });
}

async function runtimeResponse(request) {
  try {
    const cache = await caches.open(RUNTIME_CACHE);
    const cached = await cache.match(request);
    if (cached) {
      const pins = await readPins();
      const verified = await verifiedRuntimeResponse(request, cached, pins);
      if (verified) return verified;
    }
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
        const meta = await readJson(cache, SHELL_META);
        if (cached && meta && meta.schema === 1 && meta.headers) {
          const headers = new Headers();
          for (const name of SECURITY_HEADERS) {
            if (typeof meta.headers[name] === 'string') headers.set(name, meta.headers[name]);
          }
          headers.set('content-type', 'text/html; charset=utf-8');
          headers.set('cache-control', 'no-store');
          headers.set('x-hnefatafl-offline-recovery', '1');
          return new Response(await cached.text(), { status: 200, headers });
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
