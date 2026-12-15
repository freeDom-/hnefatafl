/**
 * Bounded persistent storage for offline browser analysis.
 *
 * Four records are persisted, each with an explicit budget:
 *  - the last verified runtime availability/manifest (small, replaced atomically);
 *  - the published-model catalogue needed to resolve an already authorized model;
 *  - canonical analysis contexts (bounded count/bytes, account scoped);
 *  - server-issued offline grants (bounded count/bytes, account scoped).
 *  - the public verification keys pinned during a successful online response.
 *
 * Model bytes and runtime assets live elsewhere (IndexedDB artifacts and Cache
 * Storage respectively). Nothing here is authorization by itself: a context or
 * grant is only usable after its own structural, identity, account and expiry
 * checks, and a cached grant never establishes an online session.
 *
 * Every account has a persisted authorization epoch. A persistent write carries
 * the epoch it observed when the online authorization started and commits only
 * if the epoch is still current, inside the same IndexedDB transaction. Logout,
 * account transitions and known denials bump the epoch, so a delayed obsolete
 * write cannot resurrect authorization in this tab or any other tab sharing the
 * database. Admission (usage check, eviction and insertion) is one transaction.
 */
import type { Availability } from './contracts';
import {
  ANALYSIS_STORAGE_POLICY_KEY,
  openAnalysisDatabase,
  readStoragePolicy,
  requestResult,
  waitForTransaction,
} from './storage';

export const CONTEXT_PERSIST_LIMIT = 64;
export const CONTEXT_PERSIST_BYTES = 8 * 1024 * 1024;
export const GRANT_PERSIST_LIMIT = 64;
export const GRANT_PERSIST_BYTES = 256 * 1024;
export const RECOVERY_INVENTORY_LIMIT = 256;
export const MODEL_CATALOG_PERSIST_LIMIT = 4;
export const GRANT_KEY_PERSIST_LIMIT = 4;

const METADATA = 'metadata';
const CONTEXTS = 'contexts';
const GRANTS = 'grants';
const ALL_STORES = [CONTEXTS, GRANTS, METADATA] as const;

export interface PersistedContext {
  key: string;
  account: string | null;
  gameId: string;
  basePath: string;
  version: number;
  revision: number;
  cursor: number;
  positionKey: string;
  payload: unknown;
  bytes: number;
  epoch: number;
  savedAt: number;
}

export interface PersistedGrant {
  key: string;
  account: string;
  gameId: string;
  basePath: string;
  version: number;
  revision: number;
  runtimeId: string;
  modelPublicationId: string | null;
  modelSha256: string | null;
  grant: unknown;
  issuedAt: number;
  expiresAt: number;
  epoch: number;
  storageGeneration?: number;
  savedAt: number;
}

export interface PersistedAvailability {
  key: string;
  availability: Availability;
  savedAt: number;
}

export interface PersistedModelCatalog {
  key: string;
  account: string;
  models: unknown[];
  savedAt: number;
}

export interface PersistedGrantKey {
  keyId: string;
  jwk: Record<string, unknown>;
}

interface PinnedKeysRecord {
  key: 'grant-keys';
  keys: PersistedGrantKey[];
  savedAt: number;
}

interface ReadinessRecord {
  key: string;
  runtimeId: string;
  buildId: string;
  group: 'base' | 'neural' | 'recovery';
  complete: boolean;
  files: number;
  urls?: string[];
  storageGeneration?: number;
  verifiedAt: number;
  /** Monotonic verification version; a marker at or above it invalidates it. */
  version: number;
  verification: 'verified';
}

interface CorruptionRecord {
  key: string;
  runtimeId: string;
  buildId: string;
  group: 'base' | 'neural' | 'recovery';
  /** Readiness version that was current when the corrupt bytes were rejected. */
  version: number;
  /**
   * Monotonic corruption-state revision for this runtime group. A repeated
   * corruption at the same readiness version still advances the revision so it
   * supersedes verification attempts that started after the previous event.
   * Absent in records written before the revision field existed; treated as 0.
   */
  revision?: number;
  storageGeneration: number;
  path: string;
  reason: string;
  sha256: string | null;
  bytes: number | null;
  observedAt: number;
}

/**
 * Readiness is current only while it is bound to the active storage generation,
 * not retired, and strictly newer than any corruption marker for the same
 * generation. Ordering uses the monotonic readiness version, never wall time.
 */
export function readinessIsCurrent(
  policy: { generation: number; retired: boolean } | null | undefined,
  record: Pick<ReadinessRecord, 'complete' | 'storageGeneration' | 'version'> | null | undefined,
  marker: Pick<CorruptionRecord, 'version' | 'storageGeneration'> | null | undefined,
): boolean {
  if (!policy || policy.retired) return false;
  if (!record || record.complete !== true) return false;
  if (!Number.isSafeInteger(record.version) || record.version < 1) return false;
  if ((record.storageGeneration ?? 0) !== policy.generation) return false;
  if (!marker) return true;
  if (marker.storageGeneration !== policy.generation) return true;
  return record.version > marker.version;
}

/** The next version must exceed both the previous record and any marker. */
export function nextReadinessVersion(
  record: Pick<ReadinessRecord, 'version'> | null | undefined,
  marker: Pick<CorruptionRecord, 'version'> | null | undefined,
): number {
  return Math.max(record?.version ?? 0, marker?.version ?? 0, 0) + 1;
}

/**
 * A verification attempt observed the marker state before it read any bytes.
 * If a newer marker was committed while that attempt was running, the attempt's
 * verification predates the corruption and must not publish readiness. Both the
 * readiness version and the corruption-state revision take part in the
 * comparison: a repeated corruption at the same readiness version advances only
 * the revision, and must still supersede an in-flight attempt.
 */
export function readinessPublicationSuperseded(
  observed: { version: number | undefined; revision?: number | undefined } | number | undefined,
  marker: Pick<CorruptionRecord, 'version' | 'revision'> | null | undefined,
): boolean {
  if (observed === undefined) return false;
  const observedVersion = typeof observed === 'number' ? observed : observed.version;
  const observedRevision = typeof observed === 'number' ? undefined : observed.revision;
  if (observedVersion === undefined) return Boolean(marker);
  if (!marker) return false;
  if (marker.version > observedVersion) return true;
  if (observedRevision === undefined) return false;
  return (marker.revision ?? 0) > observedRevision;
}

interface EpochRecord {
  key: string;
  account: string;
  epoch: number;
  savedAt: number;
}

function bytesOf(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/** Keep a bounded allocation while evicting only records that are not protected. */
function planEviction<T>(
  entries: T[],
  bytes: (entry: T) => number,
  countLimit: number,
  byteLimit: number,
  incomingBytes: number,
  replacedKey: string | null,
  protectedKeys: ReadonlySet<string>,
  keyOf: (entry: T) => string,
): { evict: T[]; admitted: boolean } {
  const candidates = entries
    .filter((entry) => keyOf(entry) !== replacedKey)
    .sort(
      (left, right) =>
        ((left as { savedAt?: number }).savedAt ?? 0) -
        ((right as { savedAt?: number }).savedAt ?? 0),
    );
  let total = candidates.reduce((sum, entry) => sum + bytes(entry), 0);
  let count = candidates.length;
  const evict: T[] = [];
  for (const candidate of candidates) {
    if (total + incomingBytes <= byteLimit && count < countLimit) break;
    if (protectedKeys.has(keyOf(candidate))) continue;
    evict.push(candidate);
    total -= bytes(candidate);
    count -= 1;
  }
  return {
    evict,
    admitted: total + incomingBytes <= byteLimit && count < countLimit,
  };
}

export class AnalysisPersistence {
  private opening: Promise<IDBDatabase | null> | null = null;

  constructor(
    private readonly open: () => Promise<IDBDatabase> = openAnalysisDatabase,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  private async db(): Promise<IDBDatabase | null> {
    if (!this.opening) {
      this.opening = this.open().catch(() => null);
    }
    return this.opening;
  }

  /** True only when a usable persistent database was opened. */
  async available(): Promise<boolean> {
    return (await this.db()) !== null;
  }

  private async get<T>(store: string, key: string): Promise<T | null> {
    const db = await this.db();
    if (!db) return null;
    try {
      const tx = db.transaction(store, 'readonly');
      const value = await requestResult<T | undefined>(tx.objectStore(store).get(key));
      return value ?? null;
    } catch {
      return null;
    }
  }

  private async all<T>(store: string): Promise<T[]> {
    const db = await this.db();
    if (!db) return [];
    try {
      const tx = db.transaction(store, 'readonly');
      return await requestResult<T[]>(tx.objectStore(store).getAll());
    } catch {
      return [];
    }
  }

  private async remove(store: string, key: string): Promise<void> {
    const db = await this.db();
    if (!db) return;
    try {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
      await waitForTransaction(tx);
    } catch {
      // Optional storage.
    }
  }

  private async clear(store: string): Promise<void> {
    const db = await this.db();
    if (!db) return;
    try {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).clear();
      await waitForTransaction(tx);
    } catch {
      // Optional storage.
    }
  }

  // --------------------------------------------------------------- availability
  async saveAvailability(
    availability: Availability,
    observedAt: number = this.clock(),
  ): Promise<boolean> {
    const db = await this.db();
    if (!db) return false;
    try {
      const tx = db.transaction(METADATA, 'readwrite');
      const store = tx.objectStore(METADATA);
      const existing = await requestResult<PersistedAvailability | undefined>(
        store.get('availability'),
      );
      // A delayed older availability response must not overwrite a newer
      // persisted policy/runtime observation.
      if (existing && existing.savedAt > observedAt) {
        tx.abort();
        return false;
      }
      store.put({
        key: 'availability',
        availability,
        savedAt: observedAt,
      } satisfies PersistedAvailability);
      await waitForTransaction(tx);
      return true;
    } catch {
      return false;
    }
  }

  async loadAvailability(): Promise<PersistedAvailability | null> {
    const record = await this.get<PersistedAvailability>(METADATA, 'availability');
    if (!record || !record.availability || record.availability.schema !== 1) return null;
    return record;
  }

  // ------------------------------------------------------------- authorization epoch
  private epochKey(account: string): string {
    return `epoch:${account}`;
  }

  /** Current persisted authorization epoch; missing records start at zero. */
  async accountEpoch(account: string): Promise<number> {
    const record = await this.get<EpochRecord>(METADATA, this.epochKey(account));
    return record && Number.isSafeInteger(record.epoch) && record.epoch >= 0 ? record.epoch : 0;
  }

  /**
   * Advance the account epoch and remove every grant/context the old epoch
   * authorized. The bump and the deletes share one transaction, so a concurrent
   * reader sees either the old complete set or the new empty one.
   */
  async invalidateAccount(account: string | null): Promise<number> {
    const db = await this.db();
    if (!db) return 0;
    try {
      const tx = db.transaction([METADATA, GRANTS, CONTEXTS], 'readwrite');
      const metadata = tx.objectStore(METADATA);
      let epoch = 0;
      if (account) {
        const current = await requestResult<EpochRecord | undefined>(
          metadata.get(this.epochKey(account)),
        );
        epoch = (current?.epoch ?? 0) + 1;
        metadata.put({
          key: this.epochKey(account),
          account,
          epoch,
          savedAt: this.clock(),
        } satisfies EpochRecord);
      }
      for (const store of [tx.objectStore(GRANTS), tx.objectStore(CONTEXTS)]) {
        const records = await requestResult<Array<Record<string, unknown>>>(
          store.getAll() as IDBRequest<Array<Record<string, unknown>>>,
        );
        for (const record of records) {
          if ((record.account ?? null) === account) {
            store.delete(String(record.key));
          }
        }
      }
      if (account) metadata.delete(`models:${account}`);
      await waitForTransaction(tx);
      return epoch;
    } catch {
      return -1;
    }
  }

  // -------------------------------------------------------------- model catalogue
  private catalogKey(account: string): string {
    return `models:${account}`;
  }

  async saveModelCatalog(
    account: string,
    models: unknown[],
    options: { expectedEpoch?: number } = {},
  ): Promise<boolean> {
    if (!account) return false;
    const db = await this.db();
    if (!db) return false;
    try {
      const tx = db.transaction(METADATA, 'readwrite');
      const store = tx.objectStore(METADATA);
      if (options.expectedEpoch !== undefined) {
        const epoch = await this.currentEpoch(tx, account);
        if (epoch !== options.expectedEpoch) {
          tx.abort();
          return false;
        }
      }
      const records = await requestResult<PersistedModelCatalog[]>(
        store.getAll() as IDBRequest<PersistedModelCatalog[]>,
      );
      const catalogues = records.filter((record) => record.key.startsWith('models:'));
      const others = catalogues
        .filter((record) => record.key !== this.catalogKey(account))
        .sort((left, right) => left.savedAt - right.savedAt);
      const excess = Math.max(0, others.length - (MODEL_CATALOG_PERSIST_LIMIT - 1));
      for (const record of others.slice(0, excess)) store.delete(record.key);
      store.put({
        key: this.catalogKey(account),
        account,
        models,
        savedAt: this.clock(),
      } satisfies PersistedModelCatalog);
      await waitForTransaction(tx);
      return true;
    } catch {
      return false;
    }
  }

  async loadModelCatalog(account: string): Promise<unknown[] | null> {
    const record = await this.get<PersistedModelCatalog>(METADATA, this.catalogKey(account));
    return record && Array.isArray(record.models) ? record.models : null;
  }

  // ------------------------------------------------------------- verification keys
  /**
   * Pin public verification keys only from a response whose signature was
   * already verified over the authenticated online request. The persisted grant
   * cannot supply its own trust anchor.
   */
  async saveGrantKeys(
    keys: PersistedGrantKey[],
    options: { expectedEpoch?: number; account?: string } = {},
  ): Promise<boolean> {
    const bounded = keys
      .filter(
        (entry) =>
          typeof entry.keyId === 'string' &&
          entry.keyId.length > 0 &&
          entry.jwk &&
          entry.jwk.kty === 'EC' &&
          entry.jwk.crv === 'P-256' &&
          typeof entry.jwk.x === 'string' &&
          typeof entry.jwk.y === 'string',
      )
      .slice(0, GRANT_KEY_PERSIST_LIMIT);
    if (!bounded.length) return false;
    const db = await this.db();
    if (!db) return false;
    try {
      const tx = db.transaction(METADATA, 'readwrite');
      if (options.expectedEpoch !== undefined && options.account) {
        const epoch = await this.currentEpoch(tx, options.account);
        if (epoch !== options.expectedEpoch) {
          tx.abort();
          return false;
        }
      }
      tx.objectStore(METADATA).put({
        key: 'grant-keys',
        keys: bounded,
        savedAt: this.clock(),
      } satisfies PinnedKeysRecord);
      await waitForTransaction(tx);
      return true;
    } catch {
      return false;
    }
  }

  async loadGrantKeys(): Promise<PersistedGrantKey[]> {
    const record = await this.get<PinnedKeysRecord>(METADATA, 'grant-keys');
    return record && Array.isArray(record.keys) ? record.keys : [];
  }

  // ---------------------------------------------------------- resource readiness
  private readinessKey(
    runtimeId: string,
    group: 'base' | 'neural' | 'recovery',
    buildId: string,
  ): string {
    return `ready:${buildId}:${runtimeId}:${group}`;
  }

  /**
   * Record readiness only after every mandatory resource was verified and
   * stored. The new version exceeds both the previous record and any corruption
   * marker, so a completed repair supersedes an older failure while a failed
   * repair leaves the marker authoritative.
   */
  async saveRuntimeReadiness(
    runtimeId: string,
    group: 'base' | 'neural' | 'recovery',
    files: number,
    complete: boolean,
    urls?: string[],
    buildId = '',
    storageGeneration?: number | null,
    options: { observedMarkerVersion?: number; observedMarkerRevision?: number } = {},
  ): Promise<boolean> {
    const outcome = await this.publishRuntimeReadiness(
      runtimeId,
      group,
      files,
      complete,
      urls,
      buildId,
      storageGeneration,
      options,
    );
    return outcome === 'published';
  }

  /**
   * Publish readiness for a completed verification attempt. The attempt passes
   * the corruption-marker version it observed before reading any bytes; a newer
   * marker committed meanwhile means the verification predates that corruption
   * and publication is rejected without advancing readiness.
   */
  async publishRuntimeReadiness(
    runtimeId: string,
    group: 'base' | 'neural' | 'recovery',
    files: number,
    complete: boolean,
    urls?: string[],
    buildId = '',
    storageGeneration?: number | null,
    options: { observedMarkerVersion?: number; observedMarkerRevision?: number } = {},
  ): Promise<'published' | 'stale' | 'unavailable'> {
    if (!complete || storageGeneration === null) return 'unavailable';
    if (urls && urls.length > RECOVERY_INVENTORY_LIMIT) return 'unavailable';
    const db = await this.db();
    if (!db) return 'unavailable';
    try {
      const tx = db.transaction(METADATA, 'readwrite');
      const store = tx.objectStore(METADATA);
      const policy = await readStoragePolicy(store);
      if (
        policy.retired ||
        (storageGeneration !== undefined && policy.generation !== storageGeneration)
      ) {
        tx.abort();
        return 'unavailable';
      }
      const key = this.readinessKey(runtimeId, group, buildId);
      const [previous, marker] = await Promise.all([
        requestResult<ReadinessRecord | undefined>(store.get(key)),
        requestResult<CorruptionRecord | undefined>(
          store.get(this.corruptionKey(runtimeId, group, buildId)),
        ),
      ]);
      if (
        readinessPublicationSuperseded(
          {
            version: options.observedMarkerVersion,
            revision: options.observedMarkerRevision,
          },
          marker,
        )
      ) {
        tx.abort();
        return 'stale';
      }
      store.put({
        key,
        runtimeId,
        buildId,
        group,
        complete: true,
        files,
        urls,
        storageGeneration: policy.generation,
        verifiedAt: this.clock(),
        version: nextReadinessVersion(previous, marker),
        verification: 'verified',
      } satisfies ReadinessRecord);
      await waitForTransaction(tx);
      return 'published';
    } catch {
      return 'unavailable';
    }
  }

  async loadRuntimeReadiness(
    runtimeId: string,
    group: 'base' | 'neural' | 'recovery',
    buildId = '',
  ): Promise<ReadinessRecord | null> {
    const db = await this.db();
    if (!db) return null;
    try {
      const store = db.transaction(METADATA).objectStore(METADATA);
      const [policy, record, marker] = await Promise.all([
        readStoragePolicy(store),
        requestResult<ReadinessRecord | undefined>(
          store.get(this.readinessKey(runtimeId, group, buildId)),
        ),
        requestResult<CorruptionRecord | undefined>(
          store.get(this.corruptionKey(runtimeId, group, buildId)),
        ),
      ]);
      if (
        !readinessIsCurrent(policy, record, marker) ||
        record?.runtimeId !== runtimeId ||
        record.group !== group ||
        record.buildId !== buildId
      ) {
        return null;
      }
      return record;
    } catch {
      return null;
    }
  }

  /** Read the current readiness record and corruption marker for diagnostics. */
  async inspectRuntimeReadiness(
    runtimeId: string,
    group: 'base' | 'neural' | 'recovery',
    buildId = '',
  ): Promise<{
    policy: { generation: number; retired: boolean } | null;
    record: ReadinessRecord | null;
    marker: CorruptionRecord | null;
    current: boolean;
  }> {
    const db = await this.db();
    if (!db) return { policy: null, record: null, marker: null, current: false };
    try {
      const store = db.transaction(METADATA).objectStore(METADATA);
      const [policy, record, marker] = await Promise.all([
        readStoragePolicy(store),
        requestResult<ReadinessRecord | undefined>(
          store.get(this.readinessKey(runtimeId, group, buildId)),
        ),
        requestResult<CorruptionRecord | undefined>(
          store.get(this.corruptionKey(runtimeId, group, buildId)),
        ),
      ]);
      return {
        policy,
        record: record ?? null,
        marker: marker ?? null,
        current: readinessIsCurrent(policy, record, marker),
      };
    } catch {
      return { policy: null, record: null, marker: null, current: false };
    }
  }

  private corruptionKey(
    runtimeId: string,
    group: 'base' | 'neural' | 'recovery',
    buildId: string,
  ): string {
    return `corrupt:${buildId}:${runtimeId}:${group}`;
  }

  /**
   * Remove a readiness record only when it is at or below the version that the
   * failed delivery observed. A newer record belongs to a completed repair and
   * survives a late obsolete notification. The durable corruption marker already
   * makes an invalid record unusable, so this is cleanup, not the authority.
   */
  async deleteRuntimeReadiness(
    runtimeId: string,
    group: 'base' | 'neural' | 'recovery',
    buildId = '',
    invalidatedVersion?: number,
    storageGeneration?: number,
  ): Promise<boolean> {
    const db = await this.db();
    if (!db) return false;
    try {
      const tx = db.transaction(METADATA, 'readwrite');
      const store = tx.objectStore(METADATA);
      const key = this.readinessKey(runtimeId, group, buildId);
      const markerKey = this.corruptionKey(runtimeId, group, buildId);
      const [policy, record, marker] = await Promise.all([
        readStoragePolicy(store),
        requestResult<ReadinessRecord | undefined>(store.get(key)),
        requestResult<CorruptionRecord | undefined>(store.get(markerKey)),
      ]);
      if (!policy || policy.retired) {
        tx.abort();
        return false;
      }
      if (storageGeneration !== undefined && policy.generation !== storageGeneration) {
        tx.abort();
        return false;
      }
      if (
        !record ||
        record.runtimeId !== runtimeId ||
        record.group !== group ||
        record.buildId !== buildId ||
        (record.storageGeneration ?? 0) !== policy.generation
      ) {
        // Nothing applicable to delete in the active generation.
        tx.abort();
        return false;
      }
      const version = invalidatedVersion ?? record.version;
      if (
        !Number.isSafeInteger(version) ||
        record.version > version ||
        (marker?.storageGeneration === policy.generation && marker.version > version)
      ) {
        // A completed repair published newer verified readiness; a late
        // observation must not delete it.
        tx.abort();
        return false;
      }
      store.delete(key);
      store.delete(markerKey);
      store.add({
        key: markerKey,
        runtimeId,
        buildId,
        group,
        version,
        storageGeneration: policy.generation,
        revision: (marker?.revision ?? 0) + 1,
        path: '',
        sha256: null,
        bytes: null,
        reason: 'fallback-deletion',
        observedAt: Date.now(),
      });
      await waitForTransaction(tx);
      return true;
    } catch {
      return false;
    }
  }

  // -------------------------------------------------------------------- contexts
  async saveContext(
    record: Omit<PersistedContext, 'bytes' | 'savedAt' | 'epoch'>,
    options: { expectedEpoch?: number; protect?: ReadonlySet<string> } = {},
  ): Promise<boolean> {
    const bytes = bytesOf(record.payload);
    if (bytes > CONTEXT_PERSIST_BYTES) return false;
    const db = await this.db();
    if (!db) return false;
    const account = record.account;
    try {
      const tx = db.transaction([CONTEXTS, METADATA], 'readwrite');
      const epoch = account ? await this.currentEpoch(tx, account) : 0;
      if (options.expectedEpoch !== undefined && epoch !== options.expectedEpoch) {
        tx.abort();
        return false;
      }
      const store = tx.objectStore(CONTEXTS);
      const entries = await requestResult<PersistedContext[]>(
        store.getAll() as IDBRequest<PersistedContext[]>,
      );
      const plan = planEviction(
        entries,
        (entry) => entry.bytes,
        CONTEXT_PERSIST_LIMIT,
        CONTEXT_PERSIST_BYTES,
        bytes,
        record.key,
        options.protect ?? new Set<string>(),
        (entry) => entry.key,
      );
      if (!plan.admitted) {
        tx.abort();
        return false;
      }
      for (const victim of plan.evict) store.delete(victim.key);
      store.put({
        ...record,
        bytes,
        epoch,
        savedAt: this.clock(),
      } satisfies PersistedContext);
      await waitForTransaction(tx);
      return true;
    } catch {
      return false;
    }
  }

  async loadContext(
    key: string,
    account: string | null,
    basePath: string,
    gameId: string,
    version: number,
    revision: number,
  ): Promise<PersistedContext | null> {
    const record = await this.get<PersistedContext>(CONTEXTS, key);
    if (
      !record ||
      record.account !== account ||
      record.basePath !== basePath ||
      record.gameId !== gameId ||
      record.version !== version ||
      record.revision !== revision
    ) {
      return null;
    }
    if (account) {
      const epoch = await this.accountEpoch(account);
      if (record.epoch !== epoch) return null;
    }
    return record;
  }

  /** Every prepared cursor for one authorized game/revision, oldest first. */
  async listContexts(
    account: string | null,
    basePath: string,
    gameId: string,
    version: number,
    revision: number,
  ): Promise<PersistedContext[]> {
    return (await this.all<PersistedContext>(CONTEXTS))
      .filter(
        (record) =>
          record.account === account &&
          record.basePath === basePath &&
          record.gameId === gameId &&
          record.version === version &&
          record.revision === revision,
      )
      .sort((left, right) => left.cursor - right.cursor);
  }

  async deleteContext(key: string): Promise<void> {
    await this.remove(CONTEXTS, key);
  }

  // ---------------------------------------------------------------------- grants
  async saveGrant(
    record: Omit<PersistedGrant, 'savedAt' | 'epoch'>,
    options: {
      expectedEpoch?: number;
      protect?: ReadonlySet<string>;
      storageGeneration?: number | null;
    } = {},
  ): Promise<boolean> {
    const bytes = bytesOf(record.grant);
    if (bytes > GRANT_PERSIST_BYTES || options.storageGeneration === null) return false;
    const db = await this.db();
    if (!db) return false;
    try {
      const tx = db.transaction([GRANTS, METADATA], 'readwrite');
      const policy = await readStoragePolicy(tx.objectStore(METADATA));
      if (
        policy.retired ||
        (options.storageGeneration !== undefined && policy.generation !== options.storageGeneration)
      ) {
        return false;
      }
      const epoch = await this.currentEpoch(tx, record.account);
      if (options.expectedEpoch !== undefined && epoch !== options.expectedEpoch) {
        tx.abort();
        return false;
      }
      const store = tx.objectStore(GRANTS);
      const entries = await requestResult<PersistedGrant[]>(
        store.getAll() as IDBRequest<PersistedGrant[]>,
      );
      const plan = planEviction(
        entries,
        (entry) => bytesOf(entry.grant),
        GRANT_PERSIST_LIMIT,
        GRANT_PERSIST_BYTES,
        bytes,
        record.key,
        options.protect ?? new Set<string>(),
        (entry) => entry.key,
      );
      if (!plan.admitted) {
        tx.abort();
        return false;
      }
      for (const victim of plan.evict) store.delete(victim.key);
      store.put({
        ...record,
        epoch,
        storageGeneration: policy.generation,
        savedAt: this.clock(),
      } satisfies PersistedGrant);
      await waitForTransaction(tx);
      return true;
    } catch {
      return false;
    }
  }

  async loadGrant(key: string, account: string): Promise<PersistedGrant | null> {
    return (await this.currentGrants(account, key))[0] ?? null;
  }

  /** Every persisted grant, newest first, without requiring a session owner. */
  async allGrants(): Promise<PersistedGrant[]> {
    return (await this.all<PersistedGrant>(GRANTS)).sort(
      (left, right) => right.savedAt - left.savedAt,
    );
  }

  async listGrants(account: string): Promise<PersistedGrant[]> {
    return this.currentGrants(account);
  }

  private async currentGrants(account: string, key?: string): Promise<PersistedGrant[]> {
    const db = await this.db();
    if (!db) return [];
    try {
      const tx = db.transaction([GRANTS, METADATA]);
      const store = tx.objectStore(GRANTS);
      const [policy, epoch, records] = await Promise.all([
        readStoragePolicy(tx.objectStore(METADATA)),
        this.currentEpoch(tx, account),
        key
          ? requestResult<PersistedGrant | undefined>(store.get(key)).then((record) =>
              record ? [record] : [],
            )
          : requestResult<PersistedGrant[]>(store.getAll()),
      ]);
      if (policy.retired) return [];
      return records.filter(
        (record) =>
          record.account === account &&
          record.epoch === epoch &&
          (record.storageGeneration ?? 0) === policy.generation,
      );
    } catch {
      return [];
    }
  }

  async deleteGrant(key: string): Promise<void> {
    await this.remove(GRANTS, key);
  }

  /** Invalidate only the grants that authorized one publication. */
  async deleteGrantsForModel(
    account: string,
    publicationId: string,
    sha256: string,
  ): Promise<void> {
    const removed = (await this.all<PersistedGrant>(GRANTS)).filter(
      (record) =>
        record.account === account &&
        record.modelPublicationId === publicationId &&
        record.modelSha256 === sha256,
    );
    for (const record of removed) await this.remove(GRANTS, record.key);
  }

  /** Invalidate one game/replay after a known access revocation or deletion. */
  async deleteGame(account: string | null, basePath: string, gameId: string): Promise<void> {
    const contexts = (await this.all<PersistedContext>(CONTEXTS)).filter(
      (record) =>
        record.account === account && record.basePath === basePath && record.gameId === gameId,
    );
    for (const record of contexts) await this.remove(CONTEXTS, record.key);
    const grants = (await this.all<PersistedGrant>(GRANTS)).filter(
      (record) =>
        record.account === account && record.basePath === basePath && record.gameId === gameId,
    );
    for (const record of grants) await this.remove(GRANTS, record.key);
  }

  async clearGrants(): Promise<void> {
    await this.clear(GRANTS);
  }

  /** Remove expired grants and orphaned contexts in bounded batches. */
  async prune(nowMs = Date.now(), protectedKeys: ReadonlySet<string> = new Set()): Promise<void> {
    const expired = (await this.all<PersistedGrant>(GRANTS)).filter(
      (record) =>
        !protectedKeys.has(record.key) &&
        (!Number.isFinite(record.expiresAt) || record.expiresAt * 1000 <= nowMs),
    );
    for (const record of expired) await this.remove(GRANTS, record.key);
  }

  // -------------------------------------------------------------------- lifecycle
  /** Invalidate every cached authorization/context for one account. */
  async clearAccount(account: string | null): Promise<void> {
    await this.invalidateAccount(account);
  }

  async clearAll(): Promise<void> {
    const db = await this.db();
    if (!db) return;
    try {
      const tx = db.transaction([...ALL_STORES], 'readwrite');
      const metadata = tx.objectStore(METADATA);
      const policy = await requestResult(metadata.get(ANALYSIS_STORAGE_POLICY_KEY));
      for (const name of ALL_STORES) tx.objectStore(name).clear();
      if (policy) metadata.put(policy);
      await waitForTransaction(tx);
    } catch {
      // Optional storage.
    }
  }

  async storageUsage(): Promise<{
    contexts: number;
    grants: number;
    contextCount: number;
    grantCount: number;
  }> {
    const contexts = await this.all<PersistedContext>(CONTEXTS);
    const grants = await this.all<PersistedGrant>(GRANTS);
    return {
      contexts: contexts.reduce((sum, record) => sum + (record.bytes || 0), 0),
      grants: grants.reduce((sum, record) => sum + bytesOf(record.grant), 0),
      contextCount: contexts.length,
      grantCount: grants.length,
    };
  }

  private async currentEpoch(tx: IDBTransaction, account: string): Promise<number> {
    const record = await requestResult<EpochRecord | undefined>(
      tx.objectStore(METADATA).get(this.epochKey(account)),
    );
    return record && Number.isSafeInteger(record.epoch) && record.epoch >= 0 ? record.epoch : 0;
  }
}
