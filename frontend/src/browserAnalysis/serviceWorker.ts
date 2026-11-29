/**
 * Narrow lifecycle for the offline-analysis service worker.
 *
 * Registration happens only when the deployment policy permits browser
 * execution and a local analysis request actually needs the runtime. The worker
 * itself is deliberately restricted to same-origin analysis/runtime assets and
 * a cached application shell; it never intercepts API responses, credentials or
 * gameplay mutations. When the policy no longer permits browser execution the
 * worker and its caches are retired.
 */
export const ANALYSIS_SW_URL = '/analysis-sw.js';
export const ANALYSIS_SHELL_CACHE = 'hnefatafl-analysis-shell-v1';
export const ANALYSIS_RUNTIME_CACHE_NAME = 'hnefatafl-analysis-runtime-v1';

let registration: Promise<boolean> | null = null;

function available(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof window !== 'undefined' &&
    (window.isSecureContext || location.hostname === 'localhost')
  );
}

export function ensureAnalysisServiceWorker(): Promise<boolean> {
  if (!available()) return Promise.resolve(false);
  if (registration) return registration;
  const request = (async () => {
    try {
      const existing = await navigator.serviceWorker.getRegistration('/');
      const worker =
        existing ?? (await navigator.serviceWorker.register(ANALYSIS_SW_URL, { scope: '/' }));
      if (worker.waiting) worker.waiting.postMessage({ type: 'SKIP_WAITING' });
      await navigator.serviceWorker.ready;
      return true;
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

export async function retireAnalysisServiceWorker(): Promise<void> {
  registration = null;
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
    const worker = await navigator.serviceWorker.getRegistration('/');
    await worker?.unregister();
  } catch {
    // A failed retirement must not break the application; the worker only serves
    // allowlisted analysis resources and a cached shell.
  }
}
