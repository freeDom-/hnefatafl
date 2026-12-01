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
import { ApiError } from '../api';

const CHANNEL = 'hnefatafl-analysis-invalidation-v1';
export const ANALYSIS_INVALIDATION_KEY = 'hnefatafl-analysis-invalidation-v1';
const STORAGE_KEY = ANALYSIS_INVALIDATION_KEY;
const STORAGE_SCHEMA = 1;
const DENIAL_PREFIX = 'hnefatafl-analysis-denial-v1:';

function denialKey(account: string): string {
  return `${DENIAL_PREFIX}${account}`;
}

/** Durable, account-bound fail-closed gate for a known authorization denial. */
export function denyOfflineRecovery(account: string): void {
  try {
    globalThis.localStorage?.setItem(
      denialKey(account),
      JSON.stringify({ schema: 1, account, deniedAt: Date.now() }),
    );
  } catch {
    // If no durable storage exists, recovery itself cannot read a surviving
    // grant; the limitation is documented.
  }
}

export function offlineRecoveryDenied(account: string): boolean {
  try {
    const raw = globalThis.localStorage?.getItem(denialKey(account));
    if (!raw) return false;
    const value = JSON.parse(raw) as { schema?: unknown; account?: unknown } | null;
    return value?.schema === 1 && value.account === account;
  } catch {
    // Inaccessible storage cannot prove the absence of a denial marker.
    return true;
  }
}

/** Clear the gate only after genuine successful online authorization. */
export function clearOfflineDenial(account: string): void {
  try {
    globalThis.localStorage?.removeItem(denialKey(account));
  } catch {
    // A later genuine online authorization can retry.
  }
}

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
const pendingOrigins = new Map<string, Promise<number>>();
const subscribers = new Set<(account: string, epoch: number) => void>();
const seenNonces = new Set<string>();
const nonceOrder: string[] = [];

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
  const inFlight = pendingOrigins.get(account);
  if (inFlight) return inFlight;
  // Only genuinely concurrent cleanup paths for the same logical invalidation
  // share this promise. A later revocation after this one settles advances the
  // epoch again instead of being coalesced by an arbitrary time window.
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
  pendingOrigins.set(account, promise);
  void promise.finally(() => {
    if (pendingOrigins.get(account) === promise) pendingOrigins.delete(account);
  });
  return promise;
}

function acceptInvalidation(message: Partial<Invalidation> | null): void {
  if (
    !message ||
    message.schema !== STORAGE_SCHEMA ||
    typeof message.account !== 'string' ||
    !message.account ||
    message.origin === TAB_ID ||
    typeof message.nonce !== 'string'
  ) {
    return;
  }
  if (seenNonces.has(message.nonce)) return;
  seenNonces.add(message.nonce);
  nonceOrder.push(message.nonce);
  while (nonceOrder.length > 128) seenNonces.delete(nonceOrder.shift()!);
  const epoch = typeof message.epoch === 'number' ? message.epoch : -1;
  const previous = latestApplied.get(message.account);
  if (epoch >= 0 && previous !== undefined && epoch <= previous) return;
  if (epoch >= 0) latestApplied.set(message.account, epoch);
  // Deliver one accepted event to every subscriber. A subscriber that registers
  // later cannot consume the event before another subscriber sees it.
  for (const subscriber of [...subscribers]) subscriber(message.account, epoch);
}

let ingestionInstalled = false;
function installIngestion(): void {
  if (ingestionInstalled) return;
  ingestionInstalled = true;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(CHANNEL);
      channel.addEventListener('message', (event) => {
        acceptInvalidation(event.data as Partial<Invalidation> | null);
      });
    }
  } catch {
    // Storage events remain available.
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', (event) => {
      if (event.key !== STORAGE_KEY || !event.newValue) return;
      try {
        acceptInvalidation(JSON.parse(event.newValue) as Partial<Invalidation>);
      } catch {
        // Ignore malformed coordination records.
      }
    });
  }
}

/** A genuine transport failure may enter the narrow recovery surface once. */
/** Resolve one startup failure without applying state from an obsolete session. */
export async function resolveStartupFailure(
  error: unknown,
  isCurrent: () => boolean,
): Promise<import('./recovery').RecoverySession | null> {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) {
      await handleAuthenticationFailure(error);
      return null;
    }
    if (error.status !== 0) return null;
  }
  const transport =
    error instanceof ApiError ||
    error instanceof TypeError ||
    (error instanceof DOMException && error.name === 'AbortError');
  if (!transport || !isCurrent()) return null;
  try {
    const module = await import('./recovery');
    const session = await module.loadOfflineRecovery({ online: false });
    return session && isCurrent() ? session : null;
  } catch {
    return null;
  }
}

/** Startup authentication rejection invalidates the cached offline identity. */
export async function handleAuthenticationFailure(error: unknown): Promise<void> {
  if (!(error instanceof ApiError) || (error.status !== 401 && error.status !== 403)) return;
  try {
    const cached = globalThis.localStorage?.getItem('hnefatafl-account-cache');
    // Commit the fail-closed gate before touching IndexedDB. Even if the deletion
    // transaction later fails, recovery refuses this account until genuine login.
    if (cached) denyOfflineRecovery(cached);
    // Complete the epoch advance and storage deletion before startup can show
    // the login form. Failures remain conservative: nothing is renewed here.
    if (cached) await invalidateOfflineSession(cached);
  } catch {
    // Inaccessible storage cannot manufacture authorization; ordinary login
    // remains available and any surviving grant still needs online validation.
  }
}

/** Subscribe to invalidations from other tabs; returns an unsubscribe hook. */
export function onOfflineInvalidation(
  handler: (account: string, epoch: number) => void,
): () => void {
  installIngestion();
  subscribers.add(handler);
  return () => {
    subscribers.delete(handler);
  };
}
