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

const READINESS_PREFIX = 'ready:';
const CORRUPTION_PREFIX = 'corrupt:';
const ADMISSION_LOCK = 'hnefatafl-analysis-runtime-admission-v1';

function readinessKey(runtimeId, group) {
  return `${READINESS_PREFIX}${BUILD}:${runtimeId}:${group}`;
}

function corruptionKey(runtimeId, group) {
  return `${CORRUPTION_PREFIX}${BUILD}:${runtimeId}:${group}`;
}

function groupForPath(path) {
  return path.startsWith('ort/') || path.startsWith('neural-') ? 'neural' : 'base';
}

/**
 * Read the storage policy, the durable readiness record and the corruption
 * marker for one runtime group in a single transaction. A corrupt observation
 * cannot race a lookup that already sees the marker, and the marker version is
 * compared without wall-clock timestamps.
 */
async function readinessSnapshot(runtimeId, group) {
  try {
    const database = await openPolicyDatabase();
    return await new Promise((resolve) => {
      const tx = database.transaction('metadata', 'readonly');
      const store = tx.objectStore('metadata');
      const state = { policy: null, record: null, marker: null };
      let reads = 0;
      const settle = () => {
        if (++reads < 3) return;
        resolve(state);
      };
      const policy = store.get(STORAGE_POLICY_KEY);
      policy.onsuccess = () => {
        state.policy = policy.result ?? { generation: 0, retired: false };
        settle();
      };
      const record = store.get(readinessKey(runtimeId, group));
      record.onsuccess = () => {
        state.record = record.result ?? null;
        settle();
      };
      const marker = store.get(corruptionKey(runtimeId, group));
      marker.onsuccess = () => {
        state.marker = marker.result ?? null;
        settle();
      };
      tx.onabort = tx.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

/** A readiness record is authoritative only while no newer corruption marker exists. */
function readinessConfirmed(snapshot) {
  if (!snapshot || !snapshot.policy || snapshot.policy.retired) return false;
  const { record, marker, policy } = snapshot;
  if (!record || record.complete !== true) return false;
  if (!Number.isSafeInteger(record.version) || record.version < 1) return false;
  if (record.storageGeneration !== undefined && record.storageGeneration !== policy.generation) {
    return false;
  }
  if (!marker) return true;
  // Markers are bound to a storage generation; an older generation's marker is
  // obsolete and cannot invalidate a newer authorized generation.
  if (marker.storageGeneration !== policy.generation) return true;
  return record.version > marker.version;
}

/**
 * Durably invalidate one group's readiness for the version that was confirmed
 * when the failure was observed. One bounded marker per runtime group; the
 * readiness version (not wall time) orders observations and repairs.
 */
async function recordRuntimeCorruption({
  runtimeId,
  group,
  version,
  storageGeneration,
  path,
  reason,
  pin,
}) {
  try {
    const database = await openPolicyDatabase();
    return await new Promise((resolve) => {
      const tx = database.transaction('metadata', 'readwrite');
      const store = tx.objectStore('metadata');
      // The outcome is only 'recorded' once the transaction actually commits.
      // A put that is merely scheduled and then aborted must not be reported.
      let scheduled = false;
      let aborted = 'unavailable';
      let policy = null;
      let marker = null;
      let readiness = null;
      let reads = 0;
      const decide = () => {
        if (++reads < 3) return;
        if (!policy || policy.retired || policy.generation !== storageGeneration) {
          // An obsolete worker, or a generation that was retired/replaced, must
          // not write into newer state.
          aborted = 'stale';
          tx.abort();
          return;
        }
        if (marker?.storageGeneration === storageGeneration && marker.version > version) {
          // A marker was written for a later readiness basis than this
          // observation; the observation is obsolete.
          aborted = 'stale';
          tx.abort();
          return;
        }
        if (
          readiness &&
          (readiness.storageGeneration ?? 0) === policy.generation &&
          readiness.version > version
        ) {
          // A verified repair published newer readiness after this observation.
          aborted = 'stale';
          tx.abort();
          return;
        }
        // Every applicable corruption event advances the corruption-state
        // revision, even when the group is already invalid at the same
        // readiness version, so a repeated corruption cannot disappear behind
        // an unchanged readiness version.
        store.put({
          key: corruptionKey(runtimeId, group),
          runtimeId,
          buildId: BUILD,
          group,
          version,
          revision: (Number.isSafeInteger(marker?.revision) ? marker.revision : 0) + 1,
          storageGeneration,
          path,
          reason,
          sha256: typeof pin?.sha256 === 'string' ? pin.sha256 : null,
          bytes: Number.isSafeInteger(pin?.bytes) ? pin.bytes : null,
          observedAt: Date.now(),
        });
        scheduled = true;
      };
      const policyRequest = store.get(STORAGE_POLICY_KEY);
      policyRequest.onsuccess = () => {
        policy = policyRequest.result ?? { generation: 0, retired: false };
        decide();
      };
      const markerRequest = store.get(corruptionKey(runtimeId, group));
      markerRequest.onsuccess = () => {
        marker = markerRequest.result ?? null;
        decide();
      };
      const readinessRequest = store.get(readinessKey(runtimeId, group));
      readinessRequest.onsuccess = () => {
        readiness = readinessRequest.result ?? null;
        decide();
      };
      tx.oncomplete = () => resolve(scheduled ? 'recorded' : 'unavailable');
      tx.onabort = () =>
        resolve(aborted === 'stale' ? 'stale' : scheduled ? 'aborted' : 'unavailable');
      tx.onerror = () => resolve(scheduled ? 'aborted' : 'unavailable');
    });
  } catch {
    return 'unavailable';
  }
}

/**
 * When the marker cannot be committed, the readiness record is the remaining
 * durable authority for that group. Delete it in its own transaction so a
 * transient write failure does not leave a corrupt resource authoritatively
 * ready. The transaction checks the active generation, the exact record
 * identity and the observed readiness version, so an obsolete observation can
 * never delete newer verified readiness or touch a newer generation. Returns
 * 'deleted' only after the deletion commits.
 */
async function deleteReadinessRecord(runtimeId, group, { version, generation }) {
  try {
    const database = await openPolicyDatabase();
    return await new Promise((resolve) => {
      const tx = database.transaction('metadata', 'readwrite');
      const store = tx.objectStore('metadata');
      let scheduled = false;
      let aborted = 'unavailable';
      let policy = null;
      let record = null;
      let marker = null;
      const markerKey = corruptionKey(runtimeId, group);
      let reads = 0;
      const decide = () => {
        if (++reads < 3) return;
        if (!policy || policy.retired || policy.generation !== generation) {
          aborted = 'stale';
          tx.abort();
          return;
        }
        if (
          !record ||
          record.runtimeId !== runtimeId ||
          record.group !== group ||
          record.buildId !== BUILD ||
          (record.storageGeneration ?? 0) !== policy.generation
        ) {
          // Nothing applicable to delete in the active generation.
          aborted = 'stale';
          tx.abort();
          return;
        }
        if (
          !Number.isSafeInteger(version) ||
          record.version > version ||
          (marker?.storageGeneration === generation && marker.version > version)
        ) {
          // A completed repair published newer verified readiness.
          aborted = 'stale';
          tx.abort();
          return;
        }
        store.delete(readinessKey(runtimeId, group));
        // Replace the record and any old marker with one compact tombstone.
        // The deletion must never commit without advancing the publication fence.
        store.delete(markerKey);
        store.add({
          key: markerKey,
          runtimeId,
          buildId: BUILD,
          group,
          version,
          storageGeneration: generation,
          revision: (marker?.revision ?? 0) + 1,
          path: '',
          sha256: null,
          bytes: null,
          reason: 'fallback-deletion',
          observedAt: Date.now(),
        });
        scheduled = true;
      };
      const policyRequest = store.get(STORAGE_POLICY_KEY);
      policyRequest.onsuccess = () => {
        policy = policyRequest.result ?? { generation: 0, retired: false };
        decide();
      };
      const markerRequest = store.get(markerKey);
      markerRequest.onsuccess = () => {
        marker = markerRequest.result ?? null;
        decide();
      };
      const recordRequest = store.get(readinessKey(runtimeId, group));
      recordRequest.onsuccess = () => {
        record = recordRequest.result ?? null;
        decide();
      };
      tx.oncomplete = () => resolve(scheduled ? 'deleted' : 'unavailable');
      tx.onabort = () => resolve(aborted === 'stale' ? 'stale' : 'aborted');
      tx.onerror = () => resolve('unavailable');
    });
  } catch {
    return 'unavailable';
  }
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
/** Resources whose durable invalidation failed; never served from cache again. */
const invalidatedResources = new Set();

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
  while (invalidatedResources.size > DELIVERY_FAILURE_LIMIT) {
    invalidatedResources.delete(invalidatedResources.values().next().value);
  }
}

/**
 * Durably invalidate readiness, then tell controlled documents so they can
 * repair. The durable version-bound marker is the authority; the message is
 * only a prompt and its throttle never suppresses a new readiness version.
 */
async function invalidateRuntimeResource({ runtimeId, path, pin, reason, version, group }) {
  let invalidation = await recordRuntimeCorruption({
    runtimeId,
    group,
    version,
    storageGeneration: GENERATION,
    path,
    reason,
    pin,
  });
  if (invalidation === 'aborted') {
    // Retry once for a transient transaction abort only. A stale observation is
    // a terminal no-op and must never be retried into newer state.
    invalidation = await recordRuntimeCorruption({
      runtimeId,
      group,
      version,
      storageGeneration: GENERATION,
      path,
      reason,
      pin,
    });
  }
  // A stale invalidation means a newer marker or a newer verified readiness
  // already superseded this observation: nothing may be deleted or notified.
  if (invalidation === 'stale') return 'stale';
  let readinessOutcome = 'not-needed';
  if (invalidation === 'aborted' || invalidation === 'unavailable') {
    // A genuine persistence failure: fall back to the version- and
    // generation-guarded deletion of the durable readiness record.
    readinessOutcome = await deleteReadinessRecord(runtimeId, group, {
      version,
      generation: GENERATION,
    });
    if (readinessOutcome === 'stale') return 'stale';
  }
  const readinessDeleted = readinessOutcome === 'deleted';
  if (invalidation === 'recorded' || readinessDeleted) {
    invalidatedResources.delete(runtimeId + ':' + path);
  } else {
    // Session-only guard: never serve this resource from cache in this worker.
    // It does not claim a durable guarantee; every restart re-verifies delivery.
    invalidatedResources.add(runtimeId + ':' + path);
  }
  const key = `${runtimeId}:${path}:${version}:${reason}`;
  const now = Date.now();
  const previous = deliveryFailures.get(key);
  if (previous && now - previous.at < DELIVERY_FAILURE_NOTIFY_MS) return invalidation;
  deliveryFailures.set(key, { at: now, reason });
  boundDeliveryFailures();
  const message = {
    type: 'RUNTIME_RESOURCE_INVALID',
    runtimeId,
    path,
    group,
    reason,
    version,
    invalidation,
    readinessOutcome,
    readinessDeleted,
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
  } catch {
    /* The durable marker already invalidated readiness. */
  }
  return invalidation;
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
  const group = groupForPath(path);
  const snapshot = storedPin ? await readinessSnapshot(runtimeId, group) : null;
  const confirmed = readinessConfirmed(snapshot);
  // Invalid readiness still has a basis. A later delivery can observe new
  // corrupt bytes while another document is verifying that same version.
  const version = Math.max(
    snapshot?.record && (snapshot.record.storageGeneration ?? 0) === GENERATION
      ? snapshot.record.version
      : 0,
    snapshot?.marker?.storageGeneration === GENERATION ? snapshot.marker.version : 0,
  );
  if (storedPin) {
    try {
      const cached = await caches.match(request, { cacheName: RUNTIME_CACHE });
      // CacheStorage.match() returns undefined for an absent entry. A missing
      // entry is only corruption when a previously confirmed resource set
      // existed; ordinary first-time preparation misses are not.
      if (cached !== undefined) {
        const state = await verifyRuntimeCacheEntry(request, cached, storedPin);
        if (state.verified) {
          // A genuine verified repair/temporary-rejection recovery: drop the
          // session guard before serving.
          invalidatedResources.delete(runtimeId + ':' + path);
          if (await isCurrentWorker()) return state.verified;
        } else {
          // Known corruption of an existing entry is mandatory invalidation.
          // It is never suppressed by an unrelated preparation or admission
          // request: readiness is durable state, independent of scheduling.
          await invalidateRuntimeResource({
            runtimeId,
            path,
            pin: storedPin,
            reason: state.reason,
            version,
            group,
          });
        }
      } else if (confirmed) {
        await invalidateRuntimeResource({
          runtimeId,
          path,
          pin: storedPin,
          reason: 'missing-cache-entry',
          version,
          group,
        });
      }
    } catch {
      /* Storage unavailable: fall through to a verified network transfer. */
    }
  }
  let response;
  try {
    response = storedPin ? await fetch(request) : await fetch(request, { cache: 'no-store' });
  } catch (error) {
    // No cache mutation is involved; readiness is only affected when a confirmed
    // resource set exists and the network cannot supply verified bytes.
    if (storedPin && confirmed) {
      await invalidateRuntimeResource({
        runtimeId,
        path,
        pin: storedPin,
        reason: 'network-unavailable',
        version,
        group,
      });
    }
    throw error;
  }
  if (!response.ok) return response;
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== pin.bytes || !(await digestMatches(bytes, pin.sha256))) {
    if (storedPin && confirmed) {
      await invalidateRuntimeResource({
        runtimeId,
        path,
        pin: storedPin,
        reason: 'network-digest-mismatch',
        version,
        group,
      });
    }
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

function appNavigation(url) {
  if (APP_ROUTE.test(url.pathname)) return true;
  if (url.pathname !== '/archive') return false;
  const query = url.searchParams;
  return (
    query.get('view') !== 'list' &&
    ['account-single-player', 'online'].includes(query.get('review')) &&
    /^(?:online-)?[a-f0-9]{32}$/.test(query.get('selected') ?? '')
  );
}

async function navigationResponse(request) {
  const url = new URL(request.url);
  try {
    const response = await fetch(request);
    if ((appNavigation(url) || ACCOUNT_ROUTE.test(url.pathname)) && isRetiredResponse(response)) {
      retireOfflineAnalysis();
    }
    return response;
  } catch (error) {
    if (appNavigation(url) && (await isCurrentWorker())) {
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
  invalidateRuntimeResource,
  readinessConfirmed,
  readinessSnapshot,
  groupForPath,
  recordRuntimeCorruption,
  deleteReadinessRecord,
  invalidatedResources,
  deliveryFailures,
  RUNTIME_CACHE,
  SHELL_CACHE,
  SHELL_META,
  PINS,
  MANDATORY,
  maxima: { entries: SHELL_MAX_ENTRIES, bytes: SHELL_MAX_BYTES },
};
