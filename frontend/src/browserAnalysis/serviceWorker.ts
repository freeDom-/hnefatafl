/**
 * Narrow lifecycle for the offline-analysis service worker.
 *
 * Registration happens only when the deployment policy permits browser
 * execution and a local analysis request actually needs the runtime. The worker
 * itself is deliberately restricted to same-origin analysis/runtime assets and
 * a cached application shell; it never intercepts API responses, credentials or
 * gameplay mutations. When the policy no longer permits browser execution the
 * worker and its caches are retired.
 *
 * Ownership is explicit: only a registration whose script URL is this worker is
 * adopted, and retirement unregisters only that registration. A newly installed
 * worker is activated automatically only when it is the first controller;
 * updates wait instead of replacing resources an older tab may still be using.
 */
export const ANALYSIS_SW_URL = '/analysis-sw.js';
export const ANALYSIS_SHELL_CACHE = 'hnefatafl-analysis-shell-v2';
export const ANALYSIS_RUNTIME_CACHE_NAME = 'hnefatafl-analysis-runtime-v1';
export const ANALYSIS_SW_SCOPE = '/';

const READY_TIMEOUT_MS = 10_000;
const CONTROLLER_TIMEOUT_MS = 10_000;
const SHELL_TIMEOUT_MS = 15_000;

let registration: Promise<boolean> | null = null;
let shellReady: Promise<boolean> | null = null;

/** Immutable application build identity from the content-hashed entry script. */
export const ANALYSIS_BUILD_ID = (() => {
  try {
    const script = document.querySelector<HTMLScriptElement>('script[type="module"][src]');
    const fromDocument = script
      ? new URL(script.src, location.href).pathname.split('/').pop()
      : null;
    if (fromDocument) return fromDocument;
  } catch {
    // Fall back to this chunk's own hashed URL.
  }
  try {
    return new URL(import.meta.url).pathname.split('/').pop() || 'unknown';
  } catch {
    return 'unknown';
  }
})();
const BUILD_ID = ANALYSIS_BUILD_ID;

export function analysisShellCacheName(buildId: string = BUILD_ID): string {
  return `hnefatafl-analysis-shell-${buildId}`;
}

function available(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof window !== 'undefined' &&
    (window.isSecureContext || location.hostname === 'localhost')
  );
}

if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // A controller/build change invalidates previously confirmed readiness.
    registration = null;
    shellReady = null;
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

/** Only our own script is treated as the analysis worker. */
function owned(worker: ServiceWorkerRegistration | null): ServiceWorkerRegistration | null {
  if (!worker) return null;
  const urls = [worker.active, worker.installing, worker.waiting]
    .filter((candidate): candidate is ServiceWorker => Boolean(candidate))
    .map((candidate) => new URL(candidate.scriptURL, location.href).pathname);
  return urls.includes(ANALYSIS_SW_URL) ? worker : null;
}

async function rootRegistration(): Promise<ServiceWorkerRegistration | null> {
  return (await navigator.serviceWorker.getRegistration(ANALYSIS_SW_SCOPE)) ?? null;
}

async function ownRegistration(): Promise<ServiceWorkerRegistration | null> {
  return owned(await rootRegistration());
}

function controlled(): boolean {
  const controller = navigator.serviceWorker.controller;
  if (!controller) return false;
  try {
    const url = new URL(controller.scriptURL, location.href);
    if (url.pathname !== ANALYSIS_SW_URL) return false;
    // An older build's worker must not be treated as the current build's
    // delivery boundary. Older tabs keep using it; this page waits/reloads.
    return url.searchParams.get('build') === BUILD_ID;
  } catch {
    return false;
  }
}

async function waitForController(ms = CONTROLLER_TIMEOUT_MS): Promise<boolean> {
  if (controlled()) return true;
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      navigator.serviceWorker.removeEventListener('controllerchange', changed);
      resolve(false);
    }, ms);
    const changed = () => {
      if (!controlled()) return;
      clearTimeout(timer);
      navigator.serviceWorker.removeEventListener('controllerchange', changed);
      resolve(true);
    };
    navigator.serviceWorker.addEventListener('controllerchange', changed);
    // The worker calls `clients.claim()` on activation, which fires
    // controllerchange for this page. A worker that is still installing may
    // finish after activation, so also poll the bounded readiness promise.
    void navigator.serviceWorker.ready.then(changed, () => undefined);
  });
}

/**
 * Register and wait until the worker actually controls this page. Registration
 * alone, or a resolved `ready` promise, is not proof that cached delivery is in
 * effect.
 */
export function ensureAnalysisServiceWorker(
  options: { timeoutMs?: number } = {},
): Promise<boolean> {
  if (!available()) return Promise.resolve(false);
  if (registration) return registration;
  const request = (async () => {
    try {
      let worker = await ownRegistration();
      if (!worker && (await rootRegistration())) {
        // A different service worker owns this scope. Never replace it with the
        // analysis worker; ordinary online analysis remains available without
        // offline preparation.
        return false;
      }
      const desired = `${ANALYSIS_SW_URL}?build=${encodeURIComponent(BUILD_ID)}`;
      const activeBuild = (() => {
        try {
          return new URL(worker?.active?.scriptURL ?? '', location.href).searchParams.get('build');
        } catch {
          return null;
        }
      })();
      if (!worker || activeBuild !== BUILD_ID) {
        // Ownership of the feature is separate from ownership of this exact
        // build. Register the desired build so an old active worker is updated;
        // the waiting worker is not forced to activate while older tabs exist.
        worker = await navigator.serviceWorker.register(desired, {
          scope: ANALYSIS_SW_SCOPE,
          updateViaCache: 'none',
        });
      }
      // Only a genuine first installation (no active worker at all) may activate
      // immediately. An update is left waiting even in a new tab, because other
      // tabs may still be running the previous build/resources.
      if (!worker.active && worker.waiting) worker.waiting.postMessage({ type: 'SKIP_WAITING' });
      if (
        !(await withTimeout(
          navigator.serviceWorker.ready.then(() => true),
          READY_TIMEOUT_MS,
          false,
        ))
      ) {
        return false;
      }
      return await waitForController(options.timeoutMs ?? CONTROLLER_TIMEOUT_MS);
    } catch {
      return false;
    }
  })();
  registration = request;
  request.then((ok) => {
    if (!ok && registration === request) registration = null;
  });
  return request;
}

/** Ask the controlling worker to confirm the mandatory application shell. */
export function prepareAnalysisShell(options: { timeoutMs?: number } = {}): Promise<boolean> {
  if (!available()) return Promise.resolve(false);
  if (shellReady) return shellReady;
  const request = (async () => {
    if (!(await ensureAnalysisServiceWorker())) return false;
    const controller = navigator.serviceWorker.controller;
    if (!controller) return false;
    return new Promise<boolean>((resolve) => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => resolve(false), options.timeoutMs ?? SHELL_TIMEOUT_MS);
      channel.port1.onmessage = (event) => {
        const ready = event.data?.type === 'SHELL_STATUS' && event.data?.ready === true;
        clearTimeout(timer);
        channel.port1.close();
        resolve(ready);
      };
      controller.postMessage({ type: 'SHELL_STATUS_REQUEST' }, [channel.port2]);
    });
  })();
  shellReady = request;
  request.then((ok) => {
    if (!ok && shellReady === request) shellReady = null;
  });
  return request;
}

/**
 * Tell the worker which runtime bytes the application just verified against the
 * signed manifest. The worker hashes bytes again before serving them, so an
 * entry substituted between verification and execution is rejected. A failed
 * post is not fatal: the worker still verifies a cached entry against the digest
 * recorded when it was admitted.
 */
const PIN_TIMEOUT_MS = 5_000;

export type PinPublication = 'published' | 'online-only' | 'failed';

/**
 * Publish the verified manifest identity to the controlling worker and wait for
 * its acknowledgment before dependent module/worker/WASM execution. A worker
 * from a different build may receive pins so ordinary online analysis survives
 * an upgrade, but that is reported as `online-only` and never as offline
 * readiness for the current build. The worker merges inventories.
 */
export async function pinRuntimeAssets(
  runtimeId: string,
  files: Array<{ path: string; sha256: string; bytes: number }>,
): Promise<PinPublication> {
  if (!available())
    return typeof navigator === 'undefined' || navigator.onLine !== false
      ? 'online-only'
      : 'failed';
  const controller = navigator.serviceWorker.controller;
  if (!controller) return navigator.onLine !== false ? 'online-only' : 'failed';
  let ownedController = false;
  try {
    ownedController = new URL(controller.scriptURL, location.href).pathname === ANALYSIS_SW_URL;
  } catch {
    ownedController = false;
  }
  if (!ownedController) return navigator.onLine !== false ? 'online-only' : 'failed';
  let controllerBuild: string | null = null;
  try {
    controllerBuild = new URL(controller.scriptURL, location.href).searchParams.get('build');
  } catch {
    controllerBuild = null;
  }
  if (!controllerBuild) return navigator.onLine !== false ? 'online-only' : 'failed';
  const bounded = files
    .filter(
      (file) =>
        typeof file.path === 'string' &&
        typeof file.sha256 === 'string' &&
        /^[0-9a-f]{64}$/.test(file.sha256) &&
        Number.isSafeInteger(file.bytes) &&
        file.bytes >= 0,
    )
    .map((file) => ({ path: file.path, sha256: file.sha256, bytes: file.bytes }));
  if (!bounded.length) return 'failed';
  const requestId =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}`;
  return new Promise<PinPublication>((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      channel.port1.close();
      resolve('failed');
    }, PIN_TIMEOUT_MS);
    channel.port1.onmessage = (event) => {
      if (event.data?.type !== 'PIN_RUNTIME_ACK' || event.data?.requestId !== requestId) return;
      clearTimeout(timer);
      channel.port1.close();
      resolve(
        event.data.ok === true
          ? controllerBuild === BUILD_ID
            ? 'published'
            : 'online-only'
          : 'failed',
      );
    };
    try {
      controller.postMessage(
        { type: 'PIN_RUNTIME', runtimeId, files: bounded, requestId, build: controllerBuild },
        [channel.port2],
      );
    } catch {
      clearTimeout(timer);
      channel.port1.close();
      resolve('failed');
    }
  });
}

/** Apply a waiting update only when no active search depends on the old worker. */
export async function applyAnalysisServiceWorkerUpdate(): Promise<boolean> {
  if (!available()) return false;
  try {
    const worker = await ownRegistration();
    if (!worker?.waiting) return false;
    let waitingBuild: string | null = null;
    try {
      waitingBuild = new URL(worker.waiting.scriptURL, location.href).searchParams.get('build');
    } catch {
      waitingBuild = null;
    }
    if (waitingBuild !== BUILD_ID) return false;
    worker.waiting.postMessage({ type: 'SKIP_WAITING' });
    // Success means the expected worker actually controls this page, not merely
    // that an activation message was posted.
    const controlledNow = await waitForController(5_000);
    registration = null;
    shellReady = null;
    return controlledNow && controlled();
  } catch {
    return false;
  }
}

/** Build identity of the analysis worker currently controlling this page. */
export function analysisControllerBuild(): string | null {
  if (!available()) return null;
  const controller = navigator.serviceWorker.controller;
  if (!controller) return null;
  try {
    const url = new URL(controller.scriptURL, location.href);
    if (url.pathname !== ANALYSIS_SW_URL) return null;
    return url.searchParams.get('build');
  } catch {
    return null;
  }
}

/** Publish mandatory recovery assets and wait for durable acknowledgment. */
export function setMandatoryRecoveryAssets(buildId: string, urls: string[]): Promise<boolean> {
  if (!available() || buildId !== BUILD_ID) return Promise.resolve(false);
  const controller = navigator.serviceWorker.controller;
  if (!controller || urls.length < 1 || urls.length > 256) return Promise.resolve(false);
  if (
    urls.some((url) => typeof url !== 'string' || !url.startsWith('/assets/') || url.includes('..'))
  ) {
    return Promise.resolve(false);
  }
  try {
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => resolve(false), 5000);
      channel.port1.onmessage = (event) => {
        clearTimeout(timer);
        resolve(event.data?.type === 'SET_MANDATORY_ACK' && event.data?.ok === true);
      };
      controller.postMessage(
        { type: 'SET_MANDATORY', build: BUILD_ID, urls, requestId: crypto.randomUUID() },
        [channel.port2],
      );
    });
  } catch {
    return Promise.resolve(false);
  }
}

export async function retireAnalysisServiceWorker(): Promise<void> {
  registration = null;
  shellReady = null;
  try {
    if (typeof caches !== 'undefined') {
      // Policy retirement removes this feature's shell inventories and verified
      // runtime bytes so a disabled/server-only deployment cannot retain
      // obsolete offline execution infrastructure indefinitely.
      const names = await caches.keys();
      await Promise.all(
        names
          .filter(
            (name) =>
              name.startsWith('hnefatafl-analysis-shell-') || name === ANALYSIS_RUNTIME_CACHE_NAME,
          )
          .map((name) => caches.delete(name)),
      );
    }
  } catch {
    // Optional browser storage.
  }
  if (!available()) return;
  try {
    // Never unregister an unrelated root registration.
    const worker = await ownRegistration();
    await worker?.unregister();
  } catch {
    // A failed retirement must not break the application; the worker only serves
    // allowlisted analysis resources and a cached shell.
  }
}

/** Test-only view without touching production registrations. */
export function __resetServiceWorkerState(): void {
  registration = null;
  shellReady = null;
}
