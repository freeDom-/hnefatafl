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

function available(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof window !== 'undefined' &&
    (window.isSecureContext || location.hostname === 'localhost')
  );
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

async function ownRegistration(): Promise<ServiceWorkerRegistration | null> {
  const existing = await navigator.serviceWorker.getRegistration(ANALYSIS_SW_SCOPE);
  return owned(existing ?? null);
}

function controlled(): boolean {
  return Boolean(navigator.serviceWorker.controller);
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
      if (!worker) {
        worker = await navigator.serviceWorker.register(ANALYSIS_SW_URL, {
          scope: ANALYSIS_SW_SCOPE,
          updateViaCache: 'none',
        });
      }
      // A first installation has no previous controller, so immediate
      // activation is safe. An update while this page is already controlled is
      // left waiting so an older tab can finish with its resources.
      if (!controlled() && worker.waiting) worker.waiting.postMessage({ type: 'SKIP_WAITING' });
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
export function pinRuntimeAssets(
  runtimeId: string,
  files: Array<{ path: string; sha256: string; bytes: number }>,
): boolean {
  if (!available()) return false;
  const controller = navigator.serviceWorker.controller;
  if (!controller) return false;
  try {
    controller.postMessage({
      type: 'PIN_RUNTIME',
      runtimeId,
      files: files
        .filter(
          (file) =>
            typeof file.path === 'string' &&
            typeof file.sha256 === 'string' &&
            Number.isSafeInteger(file.bytes) &&
            file.bytes >= 0,
        )
        .map((file) => ({ path: file.path, sha256: file.sha256, bytes: file.bytes })),
    });
    return true;
  } catch {
    return false;
  }
}

/** Apply a waiting update only when no active search depends on the old worker. */
export async function applyAnalysisServiceWorkerUpdate(): Promise<boolean> {
  if (!available()) return false;
  try {
    const worker = await ownRegistration();
    if (!worker?.waiting) return false;
    worker.waiting.postMessage({ type: 'SKIP_WAITING' });
    await waitForController(5_000);
    return true;
  } catch {
    return false;
  }
}

export async function retireAnalysisServiceWorker(): Promise<void> {
  registration = null;
  shellReady = null;
  try {
    if (typeof caches !== 'undefined') {
      await caches.delete(ANALYSIS_SHELL_CACHE);
      await caches.delete(ANALYSIS_RUNTIME_CACHE_NAME);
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
