/**
 * Account-scoped invalidation of persistent offline authorization.
 *
 * Logout, account transitions and known server denials must clear persisted
 * grants even when no browser-analysis runtime was ever created, and the same
 * invalidation must reach other tabs. This module is deliberately small and
 * loaded lazily from the authentication lifecycle; it does not import the
 * integration runtime or the engine.
 *
 * The persisted authorization epoch is the authority: an invalidation advances
 * it in IndexedDB, so an in-flight obsolete write fails its transactional guard.
 * The broadcast is coordination only; losing it cannot resurrect authorization.
 */
import { AnalysisPersistence } from './persistence';

const CHANNEL = 'hnefatafl-analysis-invalidation-v1';
export const ANALYSIS_INVALIDATION_KEY = 'hnefatafl-analysis-invalidation-v1';
const STORAGE_KEY = ANALYSIS_INVALIDATION_KEY;
const STORAGE_SCHEMA = 1;

export interface Invalidation {
  schema: number;
  account: string;
  nonce: string;
  origin: string;
  epoch: number;
  at: number;
}

/** Stable identity for this tab, so a tab ignores its own coordination message. */
function tabId(): string {
  try {
    const stored = globalThis.sessionStorage?.getItem('hnefatafl-analysis-tab');
    if (stored) return stored;
    const created =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random()}`;
    globalThis.sessionStorage?.setItem('hnefatafl-analysis-tab', created);
    return created;
  } catch {
    return `${Date.now()}-${Math.random()}`;
  }
}

const TAB_ID = tabId();
const latestApplied = new Map<string, number>();
const pendingOrigins = new Map<string, { at: number; epoch: number; promise: Promise<number> }>();
const COALESCE_MS = 1000;

function persistAndBroadcast(account: string, epoch: number): void {
  const message: Invalidation = {
    schema: STORAGE_SCHEMA,
    account,
    nonce:
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random()}`,
    origin: TAB_ID,
    epoch,
    at: Date.now(),
  };
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(CHANNEL);
      channel.postMessage(message);
      channel.close();
    }
  } catch {
    // Coordination is best effort; the persisted epoch still fails closed.
  }
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(message));
  } catch {
    // Optional fallback transport.
  }
}

/**
 * Invalidate one account's persisted grants/contexts and notify other tabs.
 * Resolves after the transactional epoch bump and deletes complete.
 */
export async function invalidateOfflineSession(account: string): Promise<number> {
  if (!account) return 0;
  const now = Date.now();
  const pending = pendingOrigins.get(account);
  if (pending && now - pending.at < COALESCE_MS) return pending.promise;
  // One logical invalidation advances the persisted epoch and broadcasts once.
  // Concurrent cleanup paths (logout plus a known denial, two components) share
  // this promise instead of each advancing the epoch.
  const promise = (async () => {
    let epoch = -1;
    try {
      const persistence = new AnalysisPersistence();
      epoch = await persistence.invalidateAccount(account);
    } catch {
      // Storage unavailable is an optional-readiness failure, not a reason to
      // break logout. No grant can be restored from an unavailable store.
    }
    persistAndBroadcast(account, epoch);
    return epoch;
  })();
  pendingOrigins.set(account, { at: now, epoch: -1, promise });
  void promise.finally(() => {
    globalThis.setTimeout(() => {
      const current = pendingOrigins.get(account);
      if (current?.promise === promise) pendingOrigins.delete(account);
    }, COALESCE_MS);
  });
  return promise;
}

/** Subscribe to invalidations from other tabs; returns an unsubscribe hook. */
export function onOfflineInvalidation(
  handler: (account: string, epoch: number) => void,
): () => void {
  const deliver = (message: Partial<Invalidation> | null) => {
    if (
      !message ||
      message.schema !== STORAGE_SCHEMA ||
      typeof message.account !== 'string' ||
      !message.account ||
      message.origin === TAB_ID
    ) {
      return;
    }
    const epoch = typeof message.epoch === 'number' ? message.epoch : -1;
    const previous = latestApplied.get(message.account);
    // A delayed duplicate or an older invalidation must not clear a lease that
    // a newer authorized session established after it was sent.
    if (epoch >= 0 && previous !== undefined && epoch <= previous) return;
    if (epoch >= 0) latestApplied.set(message.account, epoch);
    handler(message.account, epoch);
  };
  const cleanups: Array<() => void> = [];
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(CHANNEL);
      const listener = (event: MessageEvent) => {
        deliver(event.data as Partial<Invalidation> | null);
      };
      channel.addEventListener('message', listener);
      cleanups.push(() => {
        channel.removeEventListener('message', listener);
        channel.close();
      });
    }
  } catch {
    // Fall back to the storage event.
  }
  if (typeof window !== 'undefined') {
    const listener = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY || !event.newValue) return;
      try {
        deliver(JSON.parse(event.newValue) as Partial<Invalidation>);
      } catch {
        // Ignore malformed coordination records.
      }
    };
    window.addEventListener('storage', listener);
    cleanups.push(() => window.removeEventListener('storage', listener));
  }
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
