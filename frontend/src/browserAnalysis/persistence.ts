/**
 * Bounded persistent storage for offline browser analysis.
 *
 * Four records are persisted, each with an explicit budget:
 *  - the last verified runtime availability/manifest (small, replaced atomically);
 *  - the published-model catalogue needed to resolve an already authorized model;
 *  - canonical analysis contexts (bounded count/bytes, account scoped);
 *  - server-issued offline grants (bounded count/bytes, account scoped).
 *
 * Model bytes and runtime assets live elsewhere (IndexedDB artifacts and Cache
 * Storage respectively). Nothing here is authorization by itself: a context or
 * grant is only usable after its own structural, identity, account and expiry
 * checks, and a cached grant never establishes an online session.
 */
import type { Availability } from './contracts';
import { openAnalysisDatabase, requestResult, waitForTransaction } from './storage';

export const CONTEXT_PERSIST_LIMIT = 64;
export const CONTEXT_PERSIST_BYTES = 8 * 1024 * 1024;
export const GRANT_PERSIST_LIMIT = 64;
export const GRANT_PERSIST_BYTES = 256 * 1024;
export const MODEL_CATALOG_PERSIST_LIMIT = 4;

const METADATA = 'metadata';
const CONTEXTS = 'contexts';
const GRANTS = 'grants';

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

function transaction(db: IDBDatabase, store: string, mode: IDBTransactionMode): IDBTransaction {
  return db.transaction(store, mode);
}

function now(): number {
  return Date.now();
}

function bytesOf(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

export class AnalysisPersistence {
  private opening: Promise<IDBDatabase | null> | null = null;

  constructor(
    private readonly open: () => Promise<IDBDatabase> = openAnalysisDatabase,
    private readonly clock: () => number = now,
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

  private async put(store: string, value: unknown): Promise<boolean> {
    const db = await this.db();
    if (!db) return false;
    try {
      const tx = transaction(db, store, 'readwrite');
      tx.objectStore(store).put(value);
      await waitForTransaction(tx);
      return true;
    } catch {
      return false;
    }
  }

  private async get<T>(store: string, key: string): Promise<T | null> {
    const db = await this.db();
    if (!db) return null;
    try {
      const tx = transaction(db, store, 'readonly');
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
      const tx = transaction(db, store, 'readonly');
      return await requestResult<T[]>(tx.objectStore(store).getAll());
    } catch {
      return [];
    }
  }

  private async remove(store: string, key: string): Promise<void> {
    const db = await this.db();
    if (!db) return;
    try {
      const tx = transaction(db, store, 'readwrite');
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
      const tx = transaction(db, store, 'readwrite');
      tx.objectStore(store).clear();
      await waitForTransaction(tx);
    } catch {
      // Optional storage.
    }
  }

  // --------------------------------------------------------------- availability
  async saveAvailability(availability: Availability): Promise<void> {
    await this.put(METADATA, {
      key: 'availability',
      availability,
      savedAt: this.clock(),
    } satisfies PersistedAvailability);
  }

  async loadAvailability(): Promise<PersistedAvailability | null> {
    const record = await this.get<PersistedAvailability>(METADATA, 'availability');
    if (!record || !record.availability || record.availability.schema !== 1) return null;
    return record;
  }

  // -------------------------------------------------------------- model catalogue
  private catalogKey(account: string): string {
    return `models:${account}`;
  }

  async saveModelCatalog(account: string, models: unknown[]): Promise<void> {
    if (!account) return;
    const records = await this.all<PersistedModelCatalog>(METADATA);
    const existing = records
      .filter(
        (record) => record.key.startsWith('models:') && record.key !== this.catalogKey(account),
      )
      .sort((left, right) => left.savedAt - right.savedAt);
    const db = await this.db();
    if (!db) return;
    // Bounded per-account catalogues; the oldest other-account catalogue is
    // discarded rather than allowing unbounded growth across accounts.
    const excess = Math.max(0, existing.length - (MODEL_CATALOG_PERSIST_LIMIT - 1));
    for (const record of existing.slice(0, excess)) {
      await this.remove(METADATA, record.key);
    }
    await this.put(METADATA, {
      key: this.catalogKey(account),
      account,
      models,
      savedAt: this.clock(),
    } satisfies PersistedModelCatalog);
  }

  async loadModelCatalog(account: string): Promise<unknown[] | null> {
    const record = await this.get<PersistedModelCatalog>(METADATA, this.catalogKey(account));
    return record && Array.isArray(record.models) ? record.models : null;
  }

  // -------------------------------------------------------------------- contexts
  async saveContext(record: Omit<PersistedContext, 'bytes' | 'savedAt'>): Promise<boolean> {
    const bytes = bytesOf(record.payload);
    if (bytes > CONTEXT_PERSIST_BYTES) return false;
    const stored: PersistedContext = { ...record, bytes, savedAt: this.clock() };
    const entries = (await this.all<PersistedContext>(CONTEXTS)).sort(
      (left, right) => left.savedAt - right.savedAt,
    );
    const previous = entries.find((entry) => entry.key === record.key);
    let total = entries.reduce((sum, entry) => sum + entry.bytes, 0) - (previous?.bytes ?? 0);
    let count = entries.length - (previous ? 1 : 0);
    const evictable = entries.filter((entry) => entry.key !== record.key);
    while (
      (total + bytes > CONTEXT_PERSIST_BYTES || count >= CONTEXT_PERSIST_LIMIT) &&
      evictable.length
    ) {
      const victim = evictable.shift()!;
      await this.remove(CONTEXTS, victim.key);
      total -= victim.bytes;
      count -= 1;
    }
    if (total + bytes > CONTEXT_PERSIST_BYTES || count >= CONTEXT_PERSIST_LIMIT) return false;
    return this.put(CONTEXTS, stored);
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
    return record;
  }

  async deleteContext(key: string): Promise<void> {
    await this.remove(CONTEXTS, key);
  }

  // ---------------------------------------------------------------------- grants
  async saveGrant(record: Omit<PersistedGrant, 'savedAt'>): Promise<boolean> {
    const bytes = bytesOf(record.grant);
    if (bytes > GRANT_PERSIST_BYTES) return false;
    const entries = (await this.all<PersistedGrant>(GRANTS)).sort(
      (left, right) => left.savedAt - right.savedAt,
    );
    const previous = entries.find((entry) => entry.key === record.key);
    let total =
      entries.reduce((sum, entry) => sum + bytesOf(entry.grant), 0) -
      (previous ? bytesOf(previous.grant) : 0);
    let count = entries.length - (previous ? 1 : 0);
    const evictable = entries.filter((entry) => entry.key !== record.key);
    while (
      (total + bytes > GRANT_PERSIST_BYTES || count >= GRANT_PERSIST_LIMIT) &&
      evictable.length
    ) {
      const victim = evictable.shift()!;
      await this.remove(GRANTS, victim.key);
      total -= bytesOf(victim.grant);
      count -= 1;
    }
    if (total + bytes > GRANT_PERSIST_BYTES || count >= GRANT_PERSIST_LIMIT) return false;
    return this.put(GRANTS, { ...record, savedAt: this.clock() });
  }

  async loadGrant(key: string, account: string): Promise<PersistedGrant | null> {
    const record = await this.get<PersistedGrant>(GRANTS, key);
    return record && record.account === account ? record : null;
  }

  async listGrants(account: string): Promise<PersistedGrant[]> {
    return (await this.all<PersistedGrant>(GRANTS)).filter((record) => record.account === account);
  }

  async deleteGrant(key: string): Promise<void> {
    await this.remove(GRANTS, key);
  }

  // -------------------------------------------------------------------- lifecycle
  /** Invalidate every cached authorization/context for one account. */
  async clearAccount(account: string | null): Promise<void> {
    const contexts = (await this.all<PersistedContext>(CONTEXTS)).filter(
      (record) => record.account === account,
    );
    for (const record of contexts) await this.remove(CONTEXTS, record.key);
    const grants = (await this.all<PersistedGrant>(GRANTS)).filter(
      (record) => record.account === account,
    );
    for (const record of grants) await this.remove(GRANTS, record.key);
    if (account) await this.remove(METADATA, this.catalogKey(account));
  }

  async clearAll(): Promise<void> {
    await this.clear(CONTEXTS);
    await this.clear(GRANTS);
    await this.clear(METADATA);
  }

  async storageUsage(): Promise<{ contexts: number; grants: number }> {
    const contexts = (await this.all<PersistedContext>(CONTEXTS)).reduce(
      (sum, record) => sum + (record.bytes || 0),
      0,
    );
    const grants = (await this.all<PersistedGrant>(GRANTS)).reduce(
      (sum, record) => sum + bytesOf(record.grant),
      0,
    );
    return { contexts, grants };
  }
}
