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
const GENERATION = Number(new URL(self.location.href).searchParams.get('generation') ?? 0);
const STORAGE_POLICY_KEY = 'storage-policy';
const RUNTIME_ADMISSION = 'hnefatafl-analysis-runtime-admission-v1';
const RUNTIME_LEASE = 'hnefatafl-analysis-active-runtime-v1:';
const shellReader = { match: (request) => caches.match(request, { cacheName: SHELL_CACHE }) };
let policyDatabase;
let retiredHere = false;
let inactivePolicy;
let retirement;
let cleanup;
let cleanupAttempt = 0;
let transientPins;

// This classic worker and storage.ts share the analysis database and policy record.
function openPolicyDatabase() {
  policyDatabase ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('hnefatafl-browser-analysis', 2);
    request.onupgradeneeded = () => {
      for (const name of ['artifacts', 'metadata', 'contexts', 'grants']) {
        if (!request.result.objectStoreNames.contains(name)) {
          request.result.createObjectStore(name, { keyPath: 'key' });
        }
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => {
        database.close();
        policyDatabase = undefined;
      };
      resolve(database);
    };
    request.onerror = request.onblocked = () => reject(new Error('Analysis storage unavailable'));
  }).catch((error) => {
    policyDatabase = undefined;
    throw error;
  });
  return policyDatabase;
}

async function storagePolicy(change) {
  try {
    const database = await openPolicyDatabase();
    return await new Promise((resolve, reject) => {
      const tx = database.transaction('metadata', change ? 'readwrite' : 'readonly');
      const store = tx.objectStore('metadata');
      const request = store.get(STORAGE_POLICY_KEY);
      let policy;
      request.onsuccess = () => {
        const stored = request.result ?? { generation: 0, retired: false };
        if (
          !Number.isSafeInteger(stored.generation) ||
          stored.generation < 0 ||
          typeof stored.retired !== 'boolean'
        ) {
          tx.abort();
          return;
        }
        const updated = change?.(stored);
        if (updated) store.put({ key: STORAGE_POLICY_KEY, ...updated });
        policy = updated ?? stored;
      };
      tx.oncomplete = () => resolve(policy);
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  } catch {
    return null;
  }
}

async function workerPolicy() {
  if (retiredHere) return 'retired';
  if (inactivePolicy) return inactivePolicy;
  const policy = await storagePolicy();
  if (retiredHere) return 'retired';
  if (!policy) return 'unavailable';
  if (policy.generation !== GENERATION) inactivePolicy = 'superseded';
  else if (policy.retired) inactivePolicy = 'retired';
  return inactivePolicy ?? 'active';
}

async function isCurrentWorker() {
  return (await workerPolicy()) === 'active';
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

async function readPins() {
  try {
    const value = await readJson(shellReader, PINS);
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
      const response = await fetch(SHELL, { credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok || response.headers.get(WORKER_POLICY) !== '1') {
        throw new Error('The deployment does not support offline analysis');
      }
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
      const urls = new Set(
        Array.from(body.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g), (match) => match[1]),
      );
      const assets = await Promise.all(
        Array.from(urls, async (url) => {
          const asset = await fetch(url, { credentials: 'same-origin' });
          if (!asset.ok) throw new Error(`Mandatory shell asset failed: ${url}`);
          return [url, asset, (await asset.clone().arrayBuffer()).byteLength];
        }),
      );
      let reactivated = false;
      const installed = await withShellLock(async () => {
        const policy = await storagePolicy();
        if (!policy) return false;
        const reactivating = policy.retired && policy.generation + 1 === GENERATION;
        if (!reactivating && (policy.retired || policy.generation !== GENERATION)) return false;
        if (reactivating) await caches.delete(SHELL_CACHE);
        const cache = await caches.open(SHELL_CACHE);
        const shellBytes = (await response.clone().arrayBuffer()).byteLength;
        if (!(await admitAndStoreLocked(cache, SHELL_CACHE, SHELL, response, shellBytes))) {
          return false;
        }
        if (
          !(await writeShellInventory(cache, SHELL_META, {
            schema: 1,
            headers,
            savedAt: Date.now(),
          }))
        ) {
          return false;
        }
        for (const [url, asset, bytes] of assets) {
          if (!(await admitAndStoreLocked(cache, SHELL_CACHE, url, asset, bytes))) return false;
        }
        if (reactivating) {
          const updated = await storagePolicy((current) =>
            current.retired && current.generation === policy.generation
              ? { generation: GENERATION, retired: false }
              : null,
          );
          reactivated = updated?.generation === GENERATION && !updated.retired;
          return reactivated;
        }
        return isCurrentWorker();
      });
      if (!installed) throw new Error('Mandatory application shell was not admitted');
      // An active, authorized build still follows the normal waiting-worker lifecycle.
      if (reactivated) await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const current = await withShellLock(async () => {
        if (!(await isCurrentWorker())) return false;
        const shells = (await caches.keys().catch(() => [])).filter((name) =>
          name.startsWith('hnefatafl-analysis-shell-'),
        );
        // Retain recent shell inventories for old, still controlled documents.
        const stale = shells
          .filter((name) => name !== SHELL_CACHE)
          .slice(0, Math.max(0, shells.length - 3));
        await Promise.allSettled(stale.map((name) => caches.delete(name)));
        return isCurrentWorker();
      });
      if (current) await self.clients.claim();
    })(),
  );
});

async function shellStatus() {
  if (!(await isCurrentWorker())) return false;
  try {
    const shell = await shellReader.match(SHELL);
    const meta = await readJson(shellReader, SHELL_META);
    return Boolean(
      shell &&
        meta?.schema === 1 &&
        meta.headers?.['content-security-policy'] &&
        (await isCurrentWorker()),
    );
  } catch {
    return false;
  }
}

/** Confirm network-only delivery directly with the current deployment. */
async function confirmOnlinePins(data) {
  try {
    const options = { credentials: 'same-origin', cache: 'no-store' };
    const [shell, availability] = await Promise.all([
      fetch(SHELL, options),
      fetch('/api/browser-analysis/availability', options),
    ]);
    if (!shell.ok || !availability.ok) return 'unavailable';
    if (isRetiredResponse(shell)) {
      retireOfflineAnalysis();
      return 'retired';
    }
    if (
      shell.headers.get(WORKER_POLICY) !== '1' ||
      !(await shell.text()).includes(`src="/assets/${BUILD}"`)
    ) {
      return 'unavailable';
    }
    const live = await availability.json();
    const runtime = live.runtime;
    if (
      live.schema !== 1 ||
      live.enabled !== true ||
      live.runtime_available !== true ||
      live.execution?.browser_execution !== true ||
      runtime?.runtime_id !== data.runtimeId ||
      !Array.isArray(runtime.files)
    ) {
      return 'unavailable';
    }
    const manifest = new Map(runtime.files.map((file) => [file.path, file]));
    return data.files.every(({ path, sha256, bytes }) => {
      const file = manifest.get(path);
      return file?.sha256 === sha256 && file.bytes === bytes;
    })
      ? 'online-only'
      : 'failed';
  } catch {
    return 'unavailable';
  }
}

async function publishPins(data, policy) {
  if (
    typeof data.runtimeId !== 'string' ||
    !/^[0-9a-f]{16}$/.test(data.runtimeId) ||
    data.build !== BUILD ||
    !Array.isArray(data.files) ||
    data.files.length < 1 ||
    data.files.length > 512
  ) {
    return 'failed';
  }
  const id = data.runtimeId;
  const existing = policy === 'active' ? await readPins() : null;
  const runtimes = { ...existing?.runtimes, ...transientPins?.runtimes };
  const files =
    policy === 'active' ? { ...existing?.runtimes?.[id]?.files, ...runtimes[id]?.files } : {};
  for (const file of data.files) {
    if (
      typeof file?.path !== 'string' ||
      !/^[A-Za-z0-9._/-]+$/.test(file.path) ||
      file.path.includes('..') ||
      typeof file.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(file.sha256) ||
      !Number.isSafeInteger(file.bytes) ||
      file.bytes < 0 ||
      file.bytes > 256 * 1024 * 1024
    ) {
      return 'failed';
    }
    const previous = files[file.path];
    if (previous && (previous.sha256 !== file.sha256 || previous.bytes !== file.bytes)) {
      return 'failed';
    }
    files[file.path] = { sha256: file.sha256, bytes: file.bytes };
  }
  if (Object.keys(files).length > 512) return 'failed';
  const contains = (list) =>
    data.files.every((file) => {
      const pin = pinFor(list, id, file.path);
      return pin?.sha256 === file.sha256 && pin?.bytes === file.bytes;
    });
  if (contains(existing)) return (await isCurrentWorker()) ? 'published' : 'failed';
  const now = Date.now();
  runtimes[id] = { files, updatedAt: now };
  if (policy === 'unavailable') {
    const confirmation = await confirmOnlinePins(data);
    if (confirmation !== 'online-only') return confirmation;
    const current = await workerPolicy();
    if (current === 'retired' || current === 'superseded') return current;
    runtimes[id].networkAuthorized = true;
  }
  const bounded = Object.entries(runtimes)
    .sort((left, right) => (right[1].updatedAt || 0) - (left[1].updatedAt || 0))
    .slice(0, 4);
  const inventory = { schema: 2, runtimes: Object.fromEntries(bounded), savedAt: now };
  if (policy === 'unavailable') {
    transientPins = inventory;
    return 'online-only';
  }
  let saved = false;
  try {
    const cache = await caches.open(SHELL_CACHE);
    saved = await writeShellInventory(cache, PINS, inventory);
  } catch {
    // Verified network delivery is still available while storage is full.
  }
  if (!(await isCurrentWorker())) return 'failed';
  if (saved && contains(await readPins())) {
    transientPins = undefined;
    return (await isCurrentWorker()) ? 'published' : 'failed';
  }
  transientPins = inventory;
  return 'online-only';
}

async function publishMandatory(data) {
  const requested = data.urls;
  if (
    !Array.isArray(requested) ||
    requested.length < 1 ||
    requested.length > SHELL_MAX_ENTRIES ||
    requested.some(
      (url) => typeof url !== 'string' || !url.startsWith('/assets/') || url.includes('..'),
    )
  ) {
    return false;
  }
  let total = 0;
  for (const url of requested) {
    const response = await shellReader.match(url);
    if (!response) return false;
    total += (await response.arrayBuffer()).byteLength;
  }
  if (total > SHELL_MAX_BYTES || !(await isCurrentWorker())) return false;
  const cache = await caches.open(SHELL_CACHE);
  const saved = await writeShellInventory(cache, MANDATORY, {
    schema: 1,
    build: BUILD,
    urls: requested,
    savedAt: Date.now(),
  });
  if (!saved) return false;
  const confirmed = await readJson(shellReader, MANDATORY);
  return (
    confirmed?.build === BUILD &&
    confirmed.urls?.length === requested.length &&
    requested.every((url) => confirmed.urls.includes(url)) &&
    (await isCurrentWorker())
  );
}

self.addEventListener('message', (event) => {
  const data = event.data || {};
  const port = event.ports?.[0];
  if (data.type === 'RETIRE_IF_DISABLED') {
    event.waitUntil(
      (async () => {
        if (retiredHere) retireOfflineAnalysis();
        else if (await isCurrentWorker()) {
          const response = await fetch(SHELL, { credentials: 'same-origin', cache: 'no-store' });
          if (isRetiredResponse(response)) retireOfflineAnalysis();
        }
        await cleanupRetiredStorage();
      })().catch(() => undefined),
    );
  }
  if (data.type === 'REAP_RETIRED_STORAGE') {
    event.waitUntil(cleanupRetiredStorage(true));
  }
  if (data.type === 'SKIP_WAITING') {
    event.waitUntil(isCurrentWorker().then((current) => current && self.skipWaiting()));
  }
  if (data.type === 'SHELL_STATUS_REQUEST') {
    event.waitUntil(
      shellStatus().then((ready) => {
        port?.postMessage({ type: 'SHELL_STATUS', ready });
        if (!ready) return cleanupRetiredStorage();
      }),
    );
  }
  if (data.type === 'PIN_RUNTIME') {
    event.waitUntil(
      withShellLock(async () => {
        const policy = await workerPolicy();
        return policy === 'retired' || policy === 'superseded' ? policy : publishPins(data, policy);
      })
        .catch(() => 'unavailable')
        .then((result) => {
          port?.postMessage({
            type: 'PIN_RUNTIME_ACK',
            requestId: data.requestId,
            ok: result === 'published' || result === 'online-only',
            persistent: result === 'published',
            reason: result,
          });
        }),
    );
  }
  if (data.type === 'SET_MANDATORY' && data.build === BUILD) {
    event.waitUntil(
      withShellLock(async () => (await isCurrentWorker()) && publishMandatory(data))
        .catch(() => false)
        .then((ok) =>
          port?.postMessage({ type: 'SET_MANDATORY_ACK', requestId: data.requestId, ok }),
        ),
    );
  }
});

/**
 * Verify cached bytes before handing them to a parser, worker or WebAssembly
 * loader. Returns an explicit rejection reason so the caller can invalidate
 * persistent readiness and repair the entry instead of only falling back.
 */
async function verifyRuntimeCacheEntry(request, cached, pin) {
  let bytes;
  try {
    bytes = await cached.arrayBuffer();
  } catch {
    return { reason: 'unreadable' };
  }
  if (bytes.byteLength !== pin.bytes) return { reason: 'size-mismatch' };
  if (!(await digestMatches(bytes, pin.sha256))) return { reason: 'digest-mismatch' };
  const url = new URL(request.url);
  const expectedType = runtimeType(url.pathname);
  const storedType = cached.headers.get('content-type') || '';
  const headers = new Headers(cached.headers);
  headers.set('content-type', expectedType);
  if (isExecutable(url.pathname) && storedType && storedType !== expectedType) {
    if (storedType !== 'application/octet-stream') headers.set('x-hnefatafl-mime-repaired', '1');
  }
  headers.set('x-hnefatafl-integrity', 'verified');
  return { verified: new Response(bytes, { status: 200, headers }) };
}

async function digestMatches(bytes, expected) {
  try {
    return typeof expected === 'string' && (await sha256Hex(bytes)) === expected;
  } catch {
    return false;
  }
}

const DELIVERY_FAILURE_NOTIFY_MS = 10_000;
const DELIVERY_FAILURE_LIMIT = 64;
const deliveryFailures = new Map();

function boundDeliveryFailures() {
  while (deliveryFailures.size > DELIVERY_FAILURE_LIMIT) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [key, value] of deliveryFailures) {
      if (value.at < oldestAt) {
        oldestAt = value.at;
        oldestKey = key;
      }
    }
    if (oldestKey === null) break;
    deliveryFailures.delete(oldestKey);
  }
}

/**
 * Tell controlled documents that a persistent runtime resource failed
 * verification. The document owns readiness and repair; the worker only reports
 * the exact identity, reason and observation time, bounded per resource so a
 * broken entry cannot spam clients.
 */
async function reportRuntimeResourceFailure({ runtimeId, path, pin, reason }) {
  const key = runtimeId + ':' + path;
  const now = Date.now();
  const previous = deliveryFailures.get(key);
  if (previous && previous.reason === reason && now - previous.at < DELIVERY_FAILURE_NOTIFY_MS) {
    return false;
  }
  deliveryFailures.set(key, { at: now, reason });
  boundDeliveryFailures();
  const message = {
    type: 'RUNTIME_RESOURCE_INVALID',
    runtimeId,
    path,
    reason,
    sha256: typeof pin?.sha256 === 'string' ? pin.sha256 : null,
    bytes: Number.isSafeInteger(pin?.bytes) ? pin.bytes : null,
    build: BUILD,
    generation: GENERATION,
    observedAt: now,
  };
  try {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      try {
        client.postMessage(message);
      } catch {
        /* A departing document is not a delivery failure. */
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function runtimeResponse(request) {
  const policy = await workerPolicy();
  if (policy === 'retired' || policy === 'superseded') return fetch(request, { cache: 'no-store' });
  const url = new URL(request.url);
  if (!RUNTIME_URL.test(url.pathname) || url.pathname.includes('..')) {
    return new Response('Invalid runtime asset', { status: 503 });
  }
  const relative = url.pathname.slice('/browser-analysis/runtime/'.length);
  const runtimeId = relative.split('/')[0];
  const path = relative.slice(runtimeId.length + 1);
  // Only a durable pin can authorize delivery from Cache Storage.
  const storedPin = policy === 'active' ? pinFor(await readPins(), runtimeId, path) : null;
  const livePin = transientPins?.runtimes?.[runtimeId]?.networkAuthorized
    ? pinFor(transientPins, runtimeId, path)
    : null;
  const pin =
    policy === 'unavailable' ? livePin : storedPin || pinFor(transientPins, runtimeId, path);
  if (!pin) return new Response('Runtime asset is not authorized for delivery', { status: 503 });
  let staleReason = null;
  if (storedPin) {
    let cached = null;
    try {
      cached = await caches.match(request, { cacheName: RUNTIME_CACHE });
    } catch {
      /* Storage unavailable: fall through to a verified network transfer. */
    }
    if (cached === null) {
      staleReason = 'missing-cache-entry';
    } else {
      const state = await verifyRuntimeCacheEntry(request, cached, storedPin);
      if (state.verified) {
        if (await isCurrentWorker()) return state.verified;
      } else {
        staleReason = state.reason;
        // Never keep bytes that failed verification: the document repairs the
        // entry through its verified preparation and admission path.
        try {
          const bucket = await caches.open(RUNTIME_CACHE);
          await bucket.delete(request);
        } catch {
          /* Storage became unavailable; the network path is still verified. */
        }
      }
    }
  }
  if (staleReason) {
    await reportRuntimeResourceFailure({
      runtimeId,
      path,
      pin: storedPin || pin,
      reason: staleReason,
    });
  }
  let response;
  try {
    response = storedPin ? await fetch(request) : await fetch(request, { cache: 'no-store' });
  } catch (error) {
    await reportRuntimeResourceFailure({ runtimeId, path, pin, reason: 'network-unavailable' });
    throw error;
  }
  if (!response.ok) return response;
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== pin.bytes || !(await digestMatches(bytes, pin.sha256))) {
    await reportRuntimeResourceFailure({
      runtimeId,
      path,
      pin,
      reason: 'network-digest-mismatch',
    });
    throw new Error('Runtime network response does not match its trusted manifest pin');
  }
  const current = await workerPolicy();
  if (current !== 'active' && (current !== 'unavailable' || pin !== livePin)) {
    return new Response('Verified runtime delivery is unavailable', { status: 503 });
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

function writeShellInventory(cache, key, value) {
  const body = JSON.stringify(value);
  const bytes = new TextEncoder().encode(body).byteLength;
  const response = new Response(body, {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'x-hnefatafl-bytes': String(bytes),
    },
  });
  return admitAndStoreLocked(cache, SHELL_CACHE, key, response, bytes);
}

async function writeJsonAdmitted(cache, key, value) {
  return withShellLock(() => writeShellInventory(cache, key, value));
}

async function networkFirst(request) {
  try {
    const response = await fetch(request);
    if (response.status === 200 && (await isCurrentWorker())) {
      try {
        const bytes = (await response.clone().arrayBuffer()).byteLength;
        await withShellLock(async () => {
          if (!(await isCurrentWorker())) return;
          const cache = await caches.open(SHELL_CACHE);
          if (!(await isCurrentWorker())) return;
          await admitAndStoreLocked(cache, SHELL_CACHE, request, response.clone(), bytes);
        });
      } catch {
        /* Optional storage. */
      }
    }
    return response;
  } catch (error) {
    if (await isCurrentWorker()) {
      try {
        const cached = await shellReader.match(request);
        if (cached && (await isCurrentWorker())) return cached;
      } catch {
        /* Storage unavailable. */
      }
    }
    throw error;
  }
}

function isRetiredResponse(response) {
  return (
    response.ok &&
    response.headers.get('content-type')?.startsWith('text/html') &&
    response.headers.get(WORKER_POLICY) !== '1'
  );
}

function retireOfflineAnalysis() {
  if (retirement) return;
  const firstObservation = !retiredHere;
  retiredHere = true;
  transientPins = undefined;
  // Logical retirement commits separately from cache admission and unregistration.
  retirement = storagePolicy((current) =>
    current.generation === GENERATION && !current.retired
      ? { generation: GENERATION, retired: true }
      : null,
  ).then((policy) => {
    if (!policy) retirement = undefined;
    return policy;
  });
  if (firstObservation) {
    void self.clients
      .matchAll({ type: 'window' })
      .then((clients) => {
        for (const client of clients) client.postMessage({ type: 'ANALYSIS_RETIRED' });
      })
      .catch(() => undefined);
  }
}

function cleanupRetiredStorage(force = false) {
  if (cleanup) return force ? cleanup.then(() => cleanupRetiredStorage(true)) : cleanup;
  cleanup = (async () => {
    const policy = (await retirement) ?? (await storagePolicy());
    if (policy?.generation !== GENERATION || !policy.retired) return;
    if (!force && Date.now() - cleanupAttempt < 5000) return;
    cleanupAttempt = Date.now();
    const locks = self.navigator?.locks;
    if (!locks?.query) return;
    // Keep the existing admission order. Runtime transfers can call the worker
    // while holding runtime admission; cache deliveries never acquire these locks.
    await locks.request(RUNTIME_ADMISSION, () =>
      withShellLock(async () => {
        const stored = await storagePolicy();
        if (stored?.generation !== GENERATION || !stored.retired) return;
        const names = await caches.keys();
        const removed = await Promise.allSettled(
          names
            .filter((name) => name.startsWith('hnefatafl-analysis-shell-'))
            .map((name) => caches.delete(name)),
        );
        if (removed.some((result) => result.status !== 'fulfilled' || !result.value)) return;
        if (names.includes(RUNTIME_CACHE)) {
          const state = await locks.query();
          if (state.held?.some(({ name }) => name.startsWith(RUNTIME_LEASE))) return;
          if (!(await caches.delete(RUNTIME_CACHE))) return;
        }
        // A genuine reinstall can already be queued for this scope.
        // Leave that registration to its new worker.
        const otherWorker = [
          self.registration.installing,
          self.registration.waiting,
          self.registration.active,
        ].some((worker) => {
          if (!worker) return false;
          const url = new URL(worker.scriptURL);
          return (
            url.pathname !== '/analysis-sw.js' ||
            Number(url.searchParams.get('generation') ?? 0) > GENERATION
          );
        });
        if (!otherWorker) await self.registration.unregister();
      }),
    );
  })()
    .catch(() => undefined)
    .finally(() => {
      cleanup = undefined;
    });
  return cleanup;
}

async function navigationResponse(request) {
  try {
    const response = await fetch(request);
    const path = new URL(request.url).pathname;
    if ((APP_ROUTE.test(path) || ACCOUNT_ROUTE.test(path)) && isRetiredResponse(response)) {
      retireOfflineAnalysis();
    }
    return response;
  } catch (error) {
    if (APP_ROUTE.test(new URL(request.url).pathname) && (await isCurrentWorker())) {
      try {
        const cached = await shellReader.match(SHELL);
        const meta = await readJson(shellReader, SHELL_META);
        if (cached && meta?.schema === 1 && meta.headers) {
          const headers = new Headers();
          for (const name of SECURITY_HEADERS) {
            if (typeof meta.headers[name] === 'string') headers.set(name, meta.headers[name]);
          }
          headers.set('content-type', 'text/html; charset=utf-8');
          headers.set('cache-control', 'no-store');
          headers.set('x-hnefatafl-offline-recovery', '1');
          const body = await cached.text();
          if (await isCurrentWorker()) return new Response(body, { status: 200, headers });
        }
      } catch {
        /* Fall through to the genuine network failure. */
      }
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
    const response = navigationResponse(request);
    event.respondWith(response);
    event.waitUntil(
      response.then(
        () => cleanupRetiredStorage(),
        () => cleanupRetiredStorage(),
      ),
    );
    return;
  }
  if (ASSET.test(url.pathname)) {
    event.respondWith(networkFirst(request));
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
  verifyRuntimeCacheEntry,
  reportRuntimeResourceFailure,
  deliveryFailures,
  RUNTIME_CACHE,
  SHELL_CACHE,
  SHELL_META,
  PINS,
  MANDATORY,
  maxima: { entries: SHELL_MAX_ENTRIES, bytes: SHELL_MAX_BYTES },
};
