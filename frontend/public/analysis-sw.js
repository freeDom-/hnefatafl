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
// Cache names are bound to the application build identity supplied by the
// registering chunk (`?build=<content-hashed chunk>`), not a manually bumped
// constant. A new build gets a fresh shell/pin cache; the previous one is
// retired only after the new worker activates.
const BUILD = (() => {
  try {
    const value = new URL(self.location.href).searchParams.get('build') || '';
    return /^[A-Za-z0-9._-]{1,120}$/.test(value) ? value : 'unversioned';
  } catch {
    return 'unversioned';
  }
})();
const SHELL_CACHE = `hnefatafl-analysis-shell-${BUILD}`;
const RUNTIME_CACHE = 'hnefatafl-analysis-runtime-v1';
const SHELL = '/index.html';
const SHELL_META = '/__analysis_shell_policy__';
const PINS = '/__analysis_runtime_pins__';
const MANDATORY = '/__analysis_mandatory__';
const WORKER_POLICY = 'x-hnefatafl-analysis-worker';
let pinQueue = Promise.resolve();
let retirement;

/** Serialize pin read-modify-write so concurrent acknowledgments cannot overwrite. */
function withPinLock(task) {
  const run = pinQueue.then(task, task);
  pinQueue = run.catch(() => undefined);
  return run;
}
const APP_ROUTE =
  /^\/(?:games\/|history\/|play|watch\/|online\/games\/|dashboard|offline-recovery)/;
const ACCOUNT_ROUTE = /^\/(?:login|register|verify-email|forgot-password|reset-password)?\/?$/;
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
    return value && value.schema === 2 && value.runtimes && typeof value.runtimes === 'object'
      ? value
      : null;
  } catch {
    return null;
  }
}

function pinFor(pins, runtimeId, path) {
  const entry = pins && pins.runtimes ? pins.runtimes[runtimeId] : null;
  return entry && entry.files ? entry.files[path] || null : null;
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
        const response = await fetch(SHELL, { credentials: 'same-origin', cache: 'no-store' });
        if (!response.ok) throw new Error('Mandatory application shell response failed');
        if (response.headers.get(WORKER_POLICY) !== '1')
          throw new Error('The deployment does not support offline analysis');
        // A shell without a security policy must not become an offline HTML
        // response; installation fails closed and is retried by the browser.
        const headers = {};
        for (const name of SECURITY_HEADERS) {
          const value = response.headers.get(name);
          if (value) headers[name] = value;
        }
        if (!headers['content-security-policy'])
          throw new Error('Mandatory application shell has no CSP');
        const body = await response.clone().text();
        if (!body.includes(`src="/assets/${BUILD}"`))
          throw new Error('The application shell belongs to another build');
        const cache = await caches.open(SHELL_CACHE);
        const shellCopy = response.clone();
        const shellBytes = (await shellCopy.arrayBuffer()).byteLength;
        if (!(await storeShellResponse(cache, SHELL_CACHE, SHELL, response, shellBytes))) {
          throw new Error('Mandatory shell exceeds the cache budget');
        }
        await writeJsonAdmitted(cache, SHELL_META, { schema: 1, headers, savedAt: Date.now() });
        const urls = new Set();
        const pattern = /(?:src|href)="(\/assets\/[^"]+)"/g;
        let match;
        while ((match = pattern.exec(body)) !== null) urls.add(match[1]);
        await Promise.all(
          [...urls].map(async (url) => {
            const asset = await fetch(url, { credentials: 'same-origin' });
            if (!asset.ok) throw new Error(`Mandatory shell asset failed: ${url}`);
            const copy = asset.clone();
            const bytes = (await copy.arrayBuffer()).byteLength;
            if (!(await storeShellResponse(cache, SHELL_CACHE, url, asset, bytes))) {
              throw new Error(`Mandatory shell asset exceeded the cache budget: ${url}`);
            }
          }),
        );
      } catch (error) {
        // A missing shell, CSP or metadata is an unresolved mandatory
        // preparation failure. Fail installation so the browser retries instead
        // of publishing a worker that cannot meet the offline contract.
        throw error;
      }
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      const shells = names.filter((name) => name.startsWith('hnefatafl-analysis-shell-'));
      // Keep a bounded number of recent shell inventories so older tabs that are
      // still controlled by a previous build can finish. Never delete the active
      // runtime cache here.
      const stale = shells
        .filter((name) => name !== SHELL_CACHE)
        .slice(0, Math.max(0, shells.length - 3));
      await Promise.all(stale.map((name) => caches.delete(name)));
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
  if (retirement) return;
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
  if (data.type === 'PIN_RUNTIME') {
    const port = event.ports && event.ports[0];
    event.waitUntil(
      withPinLock(async () => {
        let ok = false;
        try {
          if (
            typeof data.runtimeId !== 'string' ||
            !/^[0-9a-f]{16}$/.test(data.runtimeId) ||
            data.build !== BUILD
          ) {
            throw new Error('Pin publication identity is invalid');
          }
          const cache = await caches.open(SHELL_CACHE);
          const existing = await readPins();
          const runtimes = existing && existing.runtimes ? { ...existing.runtimes } : {};
          const files = { ...(runtimes[data.runtimeId]?.files || {}) };
          const requested = Array.isArray(data.files) ? data.files : [];
          if (requested.length < 1 || requested.length > 512)
            throw new Error('Pin request is empty or oversized');
          let changed = false;
          for (const file of requested) {
            if (
              typeof file.path !== 'string' ||
              !/^[A-Za-z0-9._/-]+$/.test(file.path) ||
              file.path.includes('..') ||
              typeof file.sha256 !== 'string' ||
              !/^[0-9a-f]{64}$/.test(file.sha256) ||
              !Number.isSafeInteger(file.bytes) ||
              file.bytes < 0 ||
              file.bytes > 256 * 1024 * 1024
            ) {
              // A malformed entry rejects the whole publication; never accept a
              // silently partial inventory.
              throw new Error('Invalid runtime pin entry');
            }
            const previous = files[file.path];
            if (previous && (previous.sha256 !== file.sha256 || previous.bytes !== file.bytes)) {
              // An immutable runtime/path identity cannot change in place.
              throw new Error('Conflicting immutable runtime pin');
            }
            if (!previous) {
              files[file.path] = { sha256: file.sha256, bytes: file.bytes };
              changed = true;
            }
          }
          if (Object.keys(files).length > 0 && Object.keys(files).length <= 512) {
            runtimes[data.runtimeId] = { files, updatedAt: Date.now() };
            const retained = Object.entries(runtimes)
              .sort((left, right) => (right[1].updatedAt || 0) - (left[1].updatedAt || 0))
              .slice(0, 4);
            const bounded = {};
            for (const [identity, entry] of retained) bounded[identity] = entry;
            if (changed || !existing) {
              await writeJsonAdmitted(cache, PINS, {
                schema: 2,
                runtimes: bounded,
                savedAt: Date.now(),
              });
            }
            // Acknowledge only after every requested immutable entry is durably
            // present and identical in the merged inventory.
            const confirmed = await readPins();
            const confirmedFiles = confirmed?.runtimes?.[data.runtimeId]?.files ?? null;
            ok =
              Boolean(confirmedFiles) &&
              requested.every((file) => {
                const pin = confirmedFiles[file.path];
                return Boolean(pin && pin.sha256 === file.sha256 && pin.bytes === file.bytes);
              });
          }
        } catch {
          ok = false;
        }
        if (port) port.postMessage({ type: 'PIN_RUNTIME_ACK', requestId: data.requestId, ok });
      }),
    );
  }
  if (data.type === 'SET_MANDATORY' && data.build === BUILD) {
    const port = event.ports && event.ports[0];
    event.waitUntil(
      (async () => {
        let ok = false;
        try {
          const requested = Array.isArray(data.urls) ? data.urls : [];
          if (
            requested.length < 1 ||
            requested.length > 256 ||
            requested.some(
              (url) => typeof url !== 'string' || !url.startsWith('/assets/') || url.includes('..'),
            )
          ) {
            throw new Error('Mandatory inventory is empty, oversized or invalid');
          }
          const cache = await caches.open(SHELL_CACHE);
          await withShellLock(async () => {
            let total = 0;
            for (const url of requested) {
              const response = await cache.match(url);
              if (!response) throw new Error('Mandatory resource is missing from the shell cache');
              total += (await response.arrayBuffer()).byteLength;
            }
            if (requested.length > SHELL_MAX_ENTRIES || total > SHELL_MAX_BYTES) {
              throw new Error('Mandatory inventory exceeds the shell budget');
            }
            const value = {
              schema: 1,
              build: BUILD,
              urls: requested,
              savedAt: Date.now(),
            };
            const body = JSON.stringify(value);
            const bytes = new TextEncoder().encode(body).byteLength;
            const response = new Response(body, {
              status: 200,
              headers: {
                'content-type': 'application/json',
                'x-hnefatafl-bytes': String(bytes),
              },
            });
            if (!(await admitAndStoreLocked(cache, SHELL_CACHE, MANDATORY, response, bytes))) {
              throw new Error('Mandatory metadata exceeds the shell budget');
            }
          });
          const saved = await readJson(cache, MANDATORY);
          ok =
            saved?.build === BUILD &&
            Array.isArray(saved.urls) &&
            saved.urls.length === requested.length &&
            requested.every((url) => saved.urls.includes(url));
        } catch {
          ok = false;
        }
        if (port) port.postMessage({ type: 'SET_MANDATORY_ACK', requestId: data.requestId, ok });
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
  const relative = url.pathname.slice('/browser-analysis/runtime/'.length);
  const runtime = relative.split('/')[0];
  const path = relative.slice(runtime.length + 1);
  // Delivery identity comes from the trusted manifest inventory published by the
  // application. A digest stored in the cached response is not an independent
  // trust anchor, so a missing or wrong pin is rejected even if the bytes match
  // their own self-described digest.
  const pin = pinFor(pins, runtime, path);
  if (!pin) return null;
  const bytes = await cached.clone().arrayBuffer();
  if (bytes.byteLength !== pin.bytes) {
    await (await caches.open(RUNTIME_CACHE)).delete(request);
    return null;
  }
  if ((await sha256Hex(bytes)) !== pin.sha256) {
    await (await caches.open(RUNTIME_CACHE)).delete(request);
    return null;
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
  const url = new URL(request.url);
  const relative = url.pathname.slice('/browser-analysis/runtime/'.length);
  const runtimeId = relative.split('/')[0];
  const path = relative.slice(runtimeId.length + 1);
  let pins = null;
  try {
    pins = await readPins();
  } catch {
    pins = null;
  }
  const pin = pinFor(pins, runtimeId, path);
  // No trusted manifest identity: never deliver executable bytes, even if the
  // origin network or HTTP cache still has them.
  if (!pin) {
    return new Response('Runtime asset is not authorized for delivery', { status: 503 });
  }
  try {
    const cache = await caches.open(RUNTIME_CACHE);
    const cached = await cache.match(request);
    if (cached) {
      const verified = await verifiedRuntimeResponse(request, cached, pins);
      if (verified) return verified;
    }
  } catch {
    /* Storage unavailable: fall through to a verified network transfer. */
  }
  const response = await fetch(request);
  if (!response.ok) return response;
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== pin.bytes || (await sha256Hex(bytes)) !== pin.sha256) {
    throw new Error('Runtime network response does not match its trusted manifest pin');
  }
  const headers = new Headers(response.headers);
  headers.set('content-type', runtimeType(url.pathname));
  headers.set('x-hnefatafl-integrity', 'verified');
  return new Response(bytes, { status: response.status, headers });
}

const SHELL_MAX_ENTRIES = 96;
const SHELL_MAX_BYTES = 16 * 1024 * 1024;
const shellSizeMetadata = new Map();

function canonicalShellUrl(value) {
  try {
    return new URL(value instanceof Request ? value.url : String(value), self.location.origin).href;
  } catch {
    return null;
  }
}

async function withShellLock(task) {
  const locks = self.navigator && self.navigator.locks;
  if (locks && typeof locks.request === 'function') {
    return locks.request('hnefatafl-analysis-shell-admission-v1', {}, (lock) =>
      lock ? task() : false,
    );
  }
  // Persistent shell admission cannot be bounded without shared coordination.
  return false;
}

async function protectedShellKeys(cache) {
  const keys = new Set([
    new URL(SHELL, self.location.origin).href,
    new URL(SHELL_META, self.location.origin).href,
    new URL(PINS, self.location.origin).href,
    new URL(MANDATORY, self.location.origin).href,
  ]);
  try {
    const mandatory = await readJson(cache, MANDATORY);
    for (const url of mandatory?.urls ?? []) {
      if (typeof url === 'string') keys.add(new URL(url, self.location.origin).href);
    }
  } catch {
    /* No mandatory inventory. */
  }
  return keys;
}

async function admitShellInsertionLocked(cache, cacheName, url, bytes) {
  const requests = await cache.keys();
  const sizes = shellSizeMetadata.get(cacheName) ?? new Map();
  const protectedKeys = await protectedShellKeys(cache);
  const present = new Set(requests.map((request) => request.url));
  for (const key of sizes.keys()) if (!present.has(key)) sizes.delete(key);
  let total = 0;
  for (const request of requests) {
    let size = sizes.get(request.url);
    if (size === undefined) {
      const response = await cache.match(request);
      size = response ? (await response.arrayBuffer()).byteLength : 0;
      sizes.set(request.url, size);
    }
    total += size;
  }
  const existing = requests.find((request) => request.url === url);
  let previous = 0;
  if (existing) {
    const response = await cache.match(existing);
    if (response) {
      const metadata = Number(response.headers.get('x-hnefatafl-bytes'));
      previous = Number.isSafeInteger(metadata)
        ? metadata
        : (await response.arrayBuffer()).byteLength;
      sizes.set(url, previous);
    } else {
      sizes.delete(url);
    }
  }
  let count = requests.length + (existing ? 0 : 1);
  const evictable = requests
    .filter((request) => !protectedKeys.has(request.url) && request.url !== url)
    .map((request) => ({ url: request.url, bytes: sizes.get(request.url) ?? 0 }))
    .sort((left, right) => right.bytes - left.bytes);
  while (
    evictable.length &&
    (count > SHELL_MAX_ENTRIES || total - previous + bytes > SHELL_MAX_BYTES)
  ) {
    const victim = evictable.shift();
    if (await cache.delete(victim.url)) {
      total -= victim.bytes;
      count -= 1;
      sizes.delete(victim.url);
    }
  }
  if (count > SHELL_MAX_ENTRIES || total - previous + bytes > SHELL_MAX_BYTES) {
    shellSizeMetadata.set(cacheName, sizes);
    return { ok: false, before: null };
  }
  sizes.set(url, bytes);
  shellSizeMetadata.set(cacheName, sizes);
  return { ok: true, before: existing ? previous : null };
}

async function admitAndStoreLocked(cache, cacheName, request, response, bytes) {
  const identity = canonicalShellUrl(request);
  if (!identity) return false;
  const reservation = await admitShellInsertionLocked(cache, cacheName, identity, bytes);
  if (!reservation.ok) return false;
  try {
    await cache.put(request, response);
    return true;
  } catch {
    const sizes = shellSizeMetadata.get(cacheName) ?? new Map();
    if (reservation.before === null) sizes.delete(identity);
    else sizes.set(identity, reservation.before);
    shellSizeMetadata.set(cacheName, sizes);
    return false;
  }
}

async function storeShellResponse(cache, cacheName, request, response, bytes) {
  return withShellLock(() => admitAndStoreLocked(cache, cacheName, request, response, bytes));
}

async function writeJsonAdmitted(cache, key, value) {
  const body = JSON.stringify(value);
  const response = new Response(body, {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'x-hnefatafl-bytes': String(new TextEncoder().encode(body).byteLength),
    },
  });
  const bytes = new TextEncoder().encode(body).byteLength;
  return storeShellResponse(cache, SHELL_CACHE, key, response, bytes);
}

async function trimShellCache(cache, cacheName) {
  try {
    const requests = await cache.keys();
    const sizes = shellSizeMetadata.get(cacheName) ?? new Map();
    const protectedKeys = new Set([
      new URL(SHELL, self.location.origin).href,
      new URL(SHELL_META, self.location.origin).href,
      new URL(PINS, self.location.origin).href,
      new URL(MANDATORY, self.location.origin).href,
    ]);
    try {
      const mandatory = await readJson(cache, MANDATORY);
      for (const url of mandatory?.urls ?? []) {
        if (typeof url === 'string') protectedKeys.add(new URL(url, self.location.origin).href);
      }
    } catch {
      /* Optional inventory. */
    }
    const evictable = requests.filter((request) => !protectedKeys.has(request.url));
    let total = 0;
    for (const request of requests) {
      let bytes = sizes.get(request.url);
      if (bytes === undefined) {
        const response = await cache.match(request.url);
        // Once per worker lifetime, reconcile legacy entries from the actual
        // stored body; subsequent inserts use the retained size metadata.
        bytes = response ? (await response.arrayBuffer()).byteLength : 0;
        sizes.set(request.url, bytes);
      }
      total += bytes;
    }
    shellSizeMetadata.set(cacheName, sizes);
    while (
      evictable.length > 0 &&
      (evictable.length > SHELL_MAX_ENTRIES || total > SHELL_MAX_BYTES)
    ) {
      const victim = evictable.shift();
      await cache.delete(victim).catch(() => undefined);
      total -= sizes.get(victim.url) ?? 0;
      sizes.delete(victim.url);
    }
  } catch {
    /* Optional storage. */
  }
}

async function networkFirst(request, cacheName) {
  try {
    const response = await fetch(request);
    if (!retirement && response.ok && response.status === 200) {
      try {
        const cache = await caches.open(cacheName);
        const copy = response.clone();
        const bytes = (await copy.arrayBuffer()).byteLength;
        await storeShellResponse(cache, cacheName, request, response.clone(), bytes);
      } catch {
        /* Optional storage. */
      }
    }
    return response;
  } catch (error) {
    if (retirement) throw error;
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

function retireOfflineAnalysis() {
  retirement ??= (async () => {
    await self.registration.unregister().catch(() => undefined);
    const names = await caches.keys();
    await Promise.all(
      names
        .filter((name) => name.startsWith('hnefatafl-analysis-shell-') || name === RUNTIME_CACHE)
        .map((name) => caches.delete(name)),
    );
  })().catch(() => undefined);
}

async function navigationResponse(request) {
  try {
    const response = await fetch(request);
    const path = new URL(request.url).pathname;
    if (
      response.ok &&
      response.headers.get('content-type')?.startsWith('text/html') &&
      (APP_ROUTE.test(path) || ACCOUNT_ROUTE.test(path)) &&
      response.headers.get(WORKER_POLICY) !== '1'
    ) {
      // An online shell from a legacy or retired deployment cannot use this
      // worker's recovery graph or pin protocol. Hand subsequent requests back
      // to the origin even if this document retains its controller until reload.
      retireOfflineAnalysis();
    }
    return response;
  } catch (error) {
    if (retirement) throw error;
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
  if (retirement) return;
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
    const response = navigationResponse(request);
    event.respondWith(response);
    event.waitUntil(
      response.then(
        () => retirement,
        () => undefined,
      ),
    );
    return;
  }
  if (ASSET.test(url.pathname)) {
    event.respondWith(networkFirst(request, SHELL_CACHE));
  }
});

// Test-only surface for the executable accounting regression suite. It does not
// alter production registration, caching or message handling.
self.__analysisSwAccountingTest = {
  admitAndStoreLocked,
  storeShellResponse,
  writeJsonAdmitted,
  canonicalShellUrl,
  shellSizeMetadata,
  SHELL_CACHE,
  SHELL_META,
  PINS,
  MANDATORY,
  maxima: { entries: SHELL_MAX_ENTRIES, bytes: SHELL_MAX_BYTES },
};
