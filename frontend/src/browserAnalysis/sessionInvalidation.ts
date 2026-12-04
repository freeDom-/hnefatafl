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

function legacyDenialKey(account: string): string {
  return `${DENIAL_PREFIX}${account}`;
}

function globalDenialKey(account: string, denialId?: string): string {
  return denialId
    ? `${legacyDenialKey(account)}:global:${denialId}`
    : `${legacyDenialKey(account)}:global`;
}

function scopePrefix(account: string): string {
  return `${legacyDenialKey(account)}:scope:`;
}

function scopeDenialKey(account: string, scope: string, denialId?: string): string {
  const base = `${scopePrefix(account)}${encodeURIComponent(scope)}`;
  return denialId ? `${base}:${denialId}` : base;
}

type DenialEntry = {
  key: string;
  token: string;
  global: boolean;
  scope: string | null;
  malformed: boolean;
};

function denialEntry(account: string, key: string): DenialEntry | null {
  const base = legacyDenialKey(account);
  let global = false;
  let scope: string | null = null;
  if (key === base || key.startsWith(`${base}:global`)) global = true;
  else if (key.startsWith(scopePrefix(account))) {
    const rest = key.slice(scopePrefix(account).length);
    const marker = rest.indexOf(':');
    try {
      scope = decodeURIComponent(marker === -1 ? rest : rest.slice(0, marker));
    } catch {
      return { key, token: 'malformed', global: false, scope: null, malformed: true };
    }
  } else return null;
  const raw = globalThis.localStorage?.getItem(key);
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as {
      account?: unknown;
      denialId?: unknown;
      deniedAt?: unknown;
    } | null;
    if (!value || value.account !== account) {
      return { key, token: 'malformed', global, scope, malformed: true };
    }
    return {
      key,
      token:
        typeof value.denialId === 'string'
          ? value.denialId
          : `legacy:${key}:${String(value.deniedAt ?? '')}`,
      global,
      scope,
      malformed: false,
    };
  } catch {
    return { key, token: 'malformed', global, scope, malformed: true };
  }
}

function accountDenialEntries(account: string): DenialEntry[] {
  const prefix = legacyDenialKey(account);
  const result: DenialEntry[] = [];
  for (let index = 0; index < (globalThis.localStorage?.length ?? 0); index += 1) {
    const key = globalThis.localStorage?.key(index);
    if (!key || (key !== prefix && !key.startsWith(`${prefix}:`))) continue;
    const entry = denialEntry(account, key);
    if (entry) result.push(entry);
  }
  return result;
}

/** Persist a new marker under an identity-unique key; no whole-record update. */
export function denyOfflineRecovery(account: string, scope?: string): boolean {
  try {
    const denialId =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random()}`;
    const key = scope
      ? scopeDenialKey(account, scope, denialId)
      : globalDenialKey(account, denialId);
    globalThis.localStorage?.setItem(
      key,
      JSON.stringify({
        schema: 2,
        account,
        scope: scope ?? null,
        denialId,
        deniedAt: Date.now(),
      }),
    );
    return true;
  } catch {
    // The caller still performs persistent invalidation. If no durable storage
    // exists, recovery cannot read a grant from that storage either.
    return false;
  }
}

export function offlineRecoveryDenied(account: string, scope?: string): boolean {
  try {
    const entries = accountDenialEntries(account);
    if (entries.some((entry) => entry.malformed)) return true;
    if (entries.some((entry) => entry.global)) return true;
    return scope !== undefined && entries.some((entry) => entry.scope === scope);
  } catch {
    // Malformed or inaccessible denial evidence is conservative.
    return true;
  }
}

/**
 * True only when account-wide or malformed evidence blocks *every* scope.
 * A scoped denial for one exact grant does not block online reauthorization of
 * that scope; the fresh grant supersedes it after verified persistence.
 */
export function offlineGlobalDenied(account: string): boolean {
  try {
    const entries = accountDenialEntries(account);
    return entries.some((entry) => entry.malformed || entry.global);
  } catch {
    return true;
  }
}

export function offlineDenialVersion(account: string, scope?: string): string {
  try {
    const entries = accountDenialEntries(account).filter(
      (entry) => !scope || entry.global || entry.scope === scope,
    );
    if (entries.some((entry) => entry.malformed)) return 'malformed';
    return entries
      .map((entry) => entry.token)
      .sort()
      .join('|');
  } catch {
    return 'unavailable';
  }
}

/**
 * Remove only keys whose denial identity was present in the captured snapshot.
 * New denials use new keys, so a concurrent write cannot be deleted by an older
 * clearance even between reading and removing an entry.
 */
export function clearOfflineDenial(
  account: string,
  scope?: string,
  expectedVersion?: string,
): void {
  try {
    if (expectedVersion === 'malformed' || expectedVersion === 'unavailable') return;
    if (scope && expectedVersion !== undefined) {
      if (offlineDenialVersion(account, scope) !== expectedVersion) return;
    }
    const allowed =
      expectedVersion === undefined ? null : new Set(expectedVersion.split('|').filter(Boolean));
    for (const entry of accountDenialEntries(account)) {
      if (entry.malformed) continue;
      if (scope && entry.scope !== scope) continue;
      // Empty snapshot authorizes no deletion. New identity keys are not in it.
      if (allowed !== null && !allowed.has(entry.token)) continue;
      globalThis.localStorage?.removeItem(entry.key);
    }
  } catch {
    // Conservative failure leaves the gate in place.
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
/**
 * One committed persisted invalidation per pass. `version` is the denial snapshot
 * the pass is responsible for clearing; callers whose snapshot is already covered
 * coalesce, while genuinely newer denial identities are serialized into a
 * follow-up pass so no marker can outlive a successful invalidation unnoticed.
 */
type InvalidationPass = { version: string; promise: Promise<number> };
const pendingOrigins = new Map<string, InvalidationPass>();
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
 * Merge two denial snapshots (sorted identity tokens) conservatively.
 * `malformed`/`unavailable` snapshots can never authorize a clear.
 */
function mergeDenialVersions(first: string, second: string): string {
  if (first === 'malformed' || second === 'malformed') return 'malformed';
  if (first === 'unavailable' || second === 'unavailable') return 'unavailable';
  const tokens = new Set(
    [...first.split('|'), ...second.split('|')].filter((token) => token.length > 0),
  );
  return [...tokens].sort().join('|');
}

function startInvalidationPass(
  account: string,
  previous: InvalidationPass | null,
  version: string,
): InvalidationPass {
  const pass: InvalidationPass = { version, promise: Promise.resolve(0) };
  pass.promise = (async () => {
    if (previous) await previous.promise.catch(() => 0);
    // Cover every marker that exists before this transaction commits. A marker
    // created after this capture belongs to a newer event and is handled by its
    // own serialized pass, never erased by this older success.
    const captured = mergeDenialVersions(pass.version, offlineDenialVersion(account));
    pass.version = captured;
    let epoch = -1;
    try {
      const persistence = new AnalysisPersistence();
      epoch = await persistence.invalidateAccount(account);
    } catch {
      // Storage unavailable is an optional-readiness failure, not a reason to
      // break logout. No grant can be restored from an unavailable store.
    }
    if (epoch > 0) clearOfflineDenial(account, undefined, captured);
    persistAndBroadcast(account, epoch);
    return epoch;
  })();
  pendingOrigins.set(account, pass);
  void pass.promise.finally(() => {
    if (pendingOrigins.get(account) === pass) pendingOrigins.delete(account);
  });
  return pass;
}

function enqueueInvalidation(account: string, version: string): Promise<number> {
  const existing = pendingOrigins.get(account);
  if (existing && existing.version === version) return existing.promise;
  // A different snapshot is either a genuinely newer denial or a caller that
  // observed markers the running pass did not capture. Serialize it after the
  // current pass instead of coalescing it, and never let the older pass clear it.
  return startInvalidationPass(account, existing ?? null, version).promise;
}

/**
 * Invalidate one account's persisted grants/contexts and notify other tabs.
 * Resolves after the transactional epoch bump and deletes complete. A caller
 * whose denial snapshot is already covered by a running pass joins it; a newer
 * snapshot is serialized so its markers are covered by a committed pass.
 */
export async function invalidateOfflineSession(
  account: string,
  options: { denialVersion?: string } = {},
): Promise<number> {
  if (!account) return 0;
  return enqueueInvalidation(account, options.denialVersion ?? offlineDenialVersion(account));
}

/**
 * Retry a previously failed authentication invalidation before a fresh grant is
 * prepared. Only retained global evidence triggers the retry; a successful
 * logout leaves none. The retry advances the epoch and deletes any surviving
 * grants before clearing exactly the captured markers, so obsolete grants cannot
 * become eligible again while a fresh applicable authorization remains possible.
 */
export async function reconcileAccountAuthorization(
  account: string,
  options: { force?: boolean } = {},
): Promise<number> {
  if (!account) return 0;
  const retained = accountDenialEntries(account).some((entry) => !entry.malformed && entry.global);
  if (!retained && options.force !== true) return 0;
  return invalidateAuth(account);
}

/**
 * Wait until every queued invalidation pass for this account has settled.
 *
 * Fresh offline-grant issuance must not race an unresolved invalidation: a grant
 * committed with a stale epoch could otherwise be deleted immediately after it
 * was reported as prepared. Bounded so a pathological producer cannot stall
 * ordinary authentication.
 */
const INVALIDATION_WAIT_MS = 10_000;

export type InvalidationWait = 'settled' | 'cancelled' | 'timeout';

export async function awaitOfflineInvalidation(
  account: string,
  signal?: AbortSignal,
  deadlineMs = INVALIDATION_WAIT_MS,
): Promise<InvalidationWait> {
  // Caller-facing waiting is bounded and cancellable, but neither cancellation
  // nor a deadline is ever reported as settlement. The pending pass remains
  // owned by the registry and settles on its own.
  const deadline = Date.now() + deadlineMs;
  while (true) {
    if (signal?.aborted) return 'cancelled';
    const pass = pendingOrigins.get(account);
    if (!pass) return 'settled';
    const remaining = deadline - Date.now();
    if (remaining <= 0) return 'timeout';
    const outcome = await new Promise<'settled' | 'cancelled' | 'timeout'>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: 'settled' | 'cancelled' | 'timeout') => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const onAbort = () => finish('cancelled');
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => finish('timeout'), remaining);
      pass.promise.then(
        () => finish('settled'),
        () => finish('settled'),
      );
    });
    if (outcome !== 'settled') return outcome;
  }
}

/**
 * Authentication lifecycle invalidation (logout, account switch, session
 * expiry, startup rejection).
 *
 * The fail-closed denial marker is written synchronously *before* the
 * asynchronous persisted deletion. If IndexedDB is unavailable or the
 * transaction fails, the marker survives and recovery stays denied even when
 * the same account authenticates again. A successful epoch advance makes every
 * surviving grant unusable, so only then is this exact captured marker cleared.
 */
export async function invalidateAuth(account: string): Promise<number> {
  if (!account) return 0;
  // Local denial evidence is best effort; the account-scoped epoch advance and
  // deletion are the durable invalidation and never touch unrelated accounts,
  // public runtime metadata or reusable artifacts. A database-wide deletion is
  // deliberately not requested: an unawaited delete can be blocked by other
  // connections and stall subsequent opens. If both local evidence and the
  // transaction are unavailable, no durable guarantee is claimed; the caller
  // removes the account cache and the next fresh preparation reconciles.
  denyOfflineRecovery(account);
  // Passing the post-write snapshot lets a running pass that captured an older
  // snapshot serialize a follow-up instead of leaving this identity uncleared.
  return enqueueInvalidation(account, offlineDenialVersion(account));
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
    // Complete the epoch advance and storage deletion before startup can show
    // the login form. Failures remain conservative: nothing is renewed here.
    if (cached) await invalidateAuth(cached);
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
