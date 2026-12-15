/**
 * Session-scoped retirement records for admitted server fallback work.
 *
 * The records deliberately live outside the React component: navigation,
 * unmount/remount, account transitions and route changes must not forget that a
 * server request may still be admitted. A record is removed only on explicit
 * status evidence (retired/expired or a server-epoch change). Elapsed time and
 * registry pressure are never evidence that work finished.
 */

import { api, requestSession } from './api';
import type { PositionAnalysis } from './analysisTypes';

export interface RetirementRecord {
  receipt: string;
  epoch: string;
  createdAt: number;
  sequence: number;
  account: string | null;
  gameId: string;
  basePath: string;
  version: number;
  cursor: number;
  revision: number;
  positionKey: string;
  ply: number;
  turn: PositionAnalysis['side_to_move'];
}

export const MAX_RETIREMENTS = 64;
export const MAX_GLOBAL_RETIREMENTS = 256;
const STORAGE_PREFIX = 'hnefatafl-analysis-retirement-v2:';

const STORAGE_SCHEMA = 2;
const records = new Map<string, RetirementRecord>();

/**
 * Outstanding fallback retirement metadata survives a browser restart.
 *
 * Each record is persisted under its own localStorage key, so a tab can never
 * overwrite another tab's outstanding receipt with a stale whole-registry
 * snapshot. A write is read back to detect a concurrent writer; a conflicting
 * receipt is never overwritten. Only bounded receipt/identity metadata is
 * stored: no report, evaluation, board snapshot or other analysis content.
 * Records stay account-scoped and are never removed because time elapsed, a tab
 * closed or the browser restarted; only authoritative receipt status, an
 * explicit server epoch change or the existing explicit retry/reconciliation
 * evidence settles them. When durable ownership cannot be persisted the caller
 * can refuse to submit server work rather than silently degrading to a
 * restart-unsafe in-memory record.
 */
function retirementStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function storageKey(key: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(key)}`;
}

function settledKey(key: string): string {
  return `${storageKey(key)}:settled`;
}

function keyFromStorage(name: string, { settled = false } = {}): string | null {
  if (!name.startsWith(STORAGE_PREFIX)) return null;
  const suffix = ':settled';
  if (settled !== name.endsWith(suffix)) return null;
  const body = settled ? name.slice(0, -suffix.length) : name;
  try {
    return decodeURIComponent(body.slice(STORAGE_PREFIX.length));
  } catch {
    return null;
  }
}

/** Serialize ownership transitions across tabs when the browser supports it. */
async function withRetirementLock<T>(task: () => Promise<T> | T): Promise<T> {
  const locks = (navigator as { locks?: { request?: unknown } } | undefined)?.locks as
    | {
        request: <R>(name: string, callback: () => Promise<R> | R) => Promise<R>;
      }
    | undefined;
  if (locks && typeof locks.request === 'function') {
    return locks.request('hnefatafl-analysis-retirements-v2', task);
  }
  return task();
}

type PersistedScan = {
  records: RetirementRecord[];
  available: boolean;
  complete: boolean;
  invalid: boolean;
};

function scanPersistedRecords(): PersistedScan {
  const target = retirementStorage();
  if (!target) return { records: [], available: false, complete: false, invalid: false };
  const result: RetirementRecord[] = [];
  let invalid = false;
  try {
    for (let index = 0; index < target.length; index += 1) {
      const name = target.key(index);
      if (!name) continue;
      const key = keyFromStorage(name);
      if (key === null) continue;
      const state = readPersistedState(key);
      if (state.status === 'found') result.push(state.record);
      else if (state.status === 'invalid') invalid = true;
      else if (state.status === 'unavailable') {
        return { records: result, available: true, complete: false, invalid };
      }
    }
  } catch {
    return { records: result, available: true, complete: false, invalid };
  }
  return { records: result, available: true, complete: true, invalid };
}

function writeSettlement(key: string, receipt: string): void {
  const target = retirementStorage();
  if (!target) return;
  try {
    target.setItem(
      settledKey(key),
      JSON.stringify({ schema: STORAGE_SCHEMA, receipt, settledAt: Date.now() }),
    );
    pruneSettlements();
  } catch {
    // The record deletion itself still conveys settlement to this tab.
  }
}

function settlementMatches(key: string, receipt: string): boolean {
  const target = retirementStorage();
  if (!target) return false;
  try {
    const encoded = target.getItem(settledKey(key));
    if (!encoded) return false;
    const value = JSON.parse(encoded) as { receipt?: unknown } | null;
    return value?.receipt === receipt;
  } catch {
    return false;
  }
}

function validPersistedRecord(value: unknown): RetirementRecord | null {
  const item = value as Partial<RetirementRecord> | null;
  if (
    !item ||
    typeof item.receipt !== 'string' ||
    !item.receipt ||
    typeof item.epoch !== 'string' ||
    !item.epoch ||
    typeof item.createdAt !== 'number' ||
    !Number.isFinite(item.createdAt) ||
    typeof item.sequence !== 'number' ||
    !Number.isSafeInteger(item.sequence) ||
    item.sequence <= 0 ||
    (item.account !== null && typeof item.account !== 'string') ||
    typeof item.gameId !== 'string' ||
    !item.gameId ||
    typeof item.basePath !== 'string' ||
    (item.basePath !== '/games' && item.basePath !== '/history/online') ||
    typeof item.version !== 'number' ||
    !Number.isSafeInteger(item.version) ||
    item.version < 0 ||
    typeof item.cursor !== 'number' ||
    !Number.isSafeInteger(item.cursor) ||
    item.cursor < 0 ||
    typeof item.revision !== 'number' ||
    !Number.isSafeInteger(item.revision) ||
    item.revision < 0 ||
    typeof item.positionKey !== 'string' ||
    !item.positionKey ||
    item.ply !== item.cursor ||
    (item.turn !== 'attackers' && item.turn !== 'defenders')
  ) {
    return null;
  }
  return item as RetirementRecord;
}

type PersistedState =
  | { status: 'found'; record: RetirementRecord }
  | { status: 'missing' }
  | { status: 'invalid' }
  | { status: 'unavailable' };

function readPersistedState(key: string): PersistedState {
  const target = retirementStorage();
  if (!target) return { status: 'unavailable' };
  try {
    const encoded = target.getItem(storageKey(key));
    if (!encoded) return { status: 'missing' };
    const envelope = JSON.parse(encoded) as {
      schema?: unknown;
      key?: unknown;
      record?: unknown;
    } | null;
    if (!envelope || envelope.schema !== STORAGE_SCHEMA) return { status: 'invalid' };
    const record = validPersistedRecord(envelope.record);
    if (!record) return { status: 'invalid' };
    const expected = retirementKey(
      record.account,
      record.basePath,
      record.gameId,
      record.version,
      record.cursor,
      record.revision,
    );
    if (expected !== key) return { status: 'invalid' };
    if (envelope.key !== undefined && envelope.key !== key) return { status: 'invalid' };
    return { status: 'found', record };
  } catch {
    return { status: 'unavailable' };
  }
}

function readPersisted(key: string): RetirementRecord | null {
  const state = readPersistedState(key);
  return state.status === 'found' ? state.record : null;
}

/** Persist one exact record and confirm no concurrent writer replaced it. */
function persistRecord(key: string, record: RetirementRecord): boolean {
  const target = retirementStorage();
  if (!target) return false;
  const name = storageKey(key);
  try {
    const existing = target.getItem(name);
    if (existing) {
      const parsed = JSON.parse(existing) as { record?: { receipt?: unknown } } | null;
      if (parsed?.record?.receipt && parsed.record.receipt !== record.receipt) return false;
    }
    target.setItem(name, JSON.stringify({ schema: STORAGE_SCHEMA, key, record }));
    const confirmed = readPersisted(key);
    return Boolean(confirmed && confirmed.receipt === record.receipt);
  } catch {
    return false;
  }
}

function deletePersisted(key: string, receipt: string): void {
  const target = retirementStorage();
  if (!target) return;
  try {
    const state = readPersistedState(key);
    if (state.status === 'unavailable' || state.status === 'invalid') return;
    if (state.status === 'found' && state.record.receipt !== receipt) return;
    target.removeItem(storageKey(key));
  } catch {
    // Storage failure never changes the authoritative in-memory decision.
  }
}

function pruneSettlements(): void {
  const target = retirementStorage();
  if (!target) return;
  try {
    const tombstones: Array<{ name: string; at: number }> = [];
    for (let index = 0; index < target.length; index += 1) {
      const name = target.key(index);
      if (!name || keyFromStorage(name, { settled: true }) === null) continue;
      try {
        const value = JSON.parse(target.getItem(name) ?? '') as { settledAt?: unknown } | null;
        tombstones.push({
          name,
          at: typeof value?.settledAt === 'number' ? value.settledAt : 0,
        });
      } catch {
        target.removeItem(name);
      }
    }
    tombstones.sort((left, right) => right.at - left.at);
    for (const entry of tombstones.slice(256)) target.removeItem(entry.name);
    for (const entry of tombstones) {
      if (Date.now() - entry.at > 60 * 60_000) target.removeItem(entry.name);
    }
  } catch {
    // Bounded cleanup is best-effort; exact receipt ownership is unaffected.
  }
}

/** Restore bounded records written by an earlier browser process. */
export function restorePersistedRetirements(): number {
  const target = retirementStorage();
  if (!target) return 0;
  let restored = 0;
  try {
    for (let index = 0; index < target.length; index += 1) {
      const name = target.key(index);
      if (!name) continue;
      const key = keyFromStorage(name);
      if (key === null) continue;
      const record = readPersisted(key);
      if (!record) continue;
      if (records.has(key)) continue;
      records.set(key, record);
      restored += 1;
    }
    pruneSettlements();
  } catch {
    return restored;
  }
  return restored;
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (!event.key) return;
    const key = keyFromStorage(event.key);
    if (key === null) return;
    if (event.newValue === null) {
      // A deletion is not by itself proof of retirement. Remove only when the
      // durable tombstone names the exact receipt this tab holds.
      const existing = records.get(key);
      if (existing && settlementMatches(key, existing.receipt)) records.delete(key);
      return;
    }
    try {
      const envelope = JSON.parse(event.newValue) as { schema?: unknown; record?: unknown } | null;
      if (!envelope || envelope.schema !== STORAGE_SCHEMA) return;
      const record = validPersistedRecord(envelope.record);
      if (!record) return;
      const existing = records.get(key);
      if (existing && existing.receipt !== record.receipt) return;
      records.set(key, record);
    } catch {
      // Ignore malformed coordination records.
    }
  });
}

restorePersistedRetirements();

export interface AnalysisReceipt {
  schema: number;
  receipt: string;
  epoch: string;
  created_at: number;
  sequence: number;
  reconciled_before: number;
  reconciled_before_sequence: number;
  game_id: string;
  version: number;
  cursor: number;
  advisor_revision: number;
  position_key: string;
  ply: number;
  side_to_move: PositionAnalysis['side_to_move'];
}

export function validReceipt(
  raw: unknown,
  expected: Pick<AnalysisReceipt, 'game_id' | 'version' | 'cursor' | 'advisor_revision'>,
): AnalysisReceipt | null {
  const value = raw as Partial<AnalysisReceipt> | null;
  if (
    !value ||
    value.schema !== 1 ||
    typeof value.receipt !== 'string' ||
    !value.receipt ||
    typeof value.epoch !== 'string' ||
    !value.epoch ||
    typeof value.created_at !== 'number' ||
    !Number.isFinite(value.created_at) ||
    typeof value.sequence !== 'number' ||
    !Number.isSafeInteger(value.sequence) ||
    value.sequence <= 0 ||
    typeof value.reconciled_before !== 'number' ||
    !Number.isFinite(value.reconciled_before) ||
    typeof value.reconciled_before_sequence !== 'number' ||
    !Number.isSafeInteger(value.reconciled_before_sequence) ||
    value.reconciled_before_sequence < 0 ||
    value.reconciled_before_sequence >= value.sequence ||
    value.game_id !== expected.game_id ||
    value.version !== expected.version ||
    value.cursor !== expected.cursor ||
    value.advisor_revision !== expected.advisor_revision ||
    typeof value.position_key !== 'string' ||
    !value.position_key ||
    value.ply !== expected.cursor ||
    (value.side_to_move !== 'attackers' && value.side_to_move !== 'defenders')
  ) {
    return null;
  }
  return value as AnalysisReceipt;
}

export function retirementKey(
  account: string | null,
  basePath: string,
  gameId: string,
  version: number,
  cursor: number,
  revision: number,
): string {
  return `${account ?? ''}:${basePath}:${gameId}:${version}:${cursor}:${revision}`;
}

export function retirementFor(key: string): RetirementRecord | undefined {
  const state = readPersistedState(key);
  if (state.status === 'found') {
    records.set(key, state.record);
    return state.record;
  }
  // Missing, inaccessible or invalid durable state is not authoritative proof
  // that admitted server work retired. Keep the unresolved receipt in memory
  // until explicit receipt/settlement/epoch evidence reconciles it.
  return records.get(key);
}

interface HeldLocalClaim {
  key: string;
  token: string;
  release: () => void;
  closed: boolean;
  done: Promise<void> | null;
}

const heldLocalClaims = new Map<string, HeldLocalClaim>();
const localLockName = (key: string) => `hnefatafl-analysis-local-owner:${key}`;

function lockManager() {
  const locks = (navigator as { locks?: unknown } | undefined)?.locks as
    | {
        request: <R>(
          name: string,
          options: { ifAvailable?: boolean; signal?: AbortSignal; mode?: 'exclusive' | 'shared' },
          callback: (lock: unknown) => Promise<R> | R,
        ) => Promise<R>;
      }
    | undefined;
  return locks && typeof locks.request === 'function' ? locks : null;
}

export interface LocalExecutionAdmission {
  ok: boolean;
  reason: 'retirement' | 'busy' | 'unavailable' | null;
  token: string | null;
}

/**
 * Hold a per-position Web Lock for the whole local operation. Browser crash,
 * tab close and navigation release it automatically; no elapsed-time expiry is
 * used as proof that active work stopped. Without Web Locks local admission is
 * refused (server fallback is likewise refused) rather than pretending that
 * localStorage read-back is atomic across tabs.
 */
export async function reserveLocalExecution(
  key: string,
  _account: string | null,
  signal?: AbortSignal,
  allowServerDisabled = false,
): Promise<LocalExecutionAdmission> {
  // Known unresolved work remains authoritative even if its durable copy was
  // deleted or storage became inaccessible.
  if (records.has(key)) return { ok: false, reason: 'retirement', token: null };
  const state = readPersistedState(key);
  if (state.status === 'found') return { ok: false, reason: 'retirement', token: null };
  if (state.status !== 'missing') return { ok: false, reason: 'unavailable', token: null };
  if (signal?.aborted) return { ok: false, reason: 'unavailable', token: null };
  const locks = lockManager();
  if (!locks) {
    // Without cross-tab ownership, local work is only safe when deployment
    // policy disables server computation entirely, so no fallback can overlap.
    if (records.has(key)) return { ok: false, reason: 'retirement', token: null };
    return allowServerDisabled
      ? { ok: true, reason: null, token: `server-disabled:${key}` }
      : { ok: false, reason: 'unavailable', token: null };
  }
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const token =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}`;
  let acquired = false;
  let holdDone: Promise<void> | null = null;
  try {
    acquired = await new Promise<boolean>((resolve, reject) => {
      const request = locks.request(
        localLockName(key),
        { ifAvailable: true, mode: 'exclusive' },
        async (lock) => {
          if (!lock) {
            resolve(false);
            return;
          }
          const held: HeldLocalClaim = {
            key,
            token,
            release,
            closed: false,
            done: null,
          };
          heldLocalClaims.set(token, held);
          resolve(true);
          await gate;
          held.closed = true;
          if (heldLocalClaims.get(token) === held) heldLocalClaims.delete(token);
        },
      );
      holdDone = request.then(
        () => undefined,
        () => undefined,
      );
      request.catch((error) => reject(error));
    });
  } catch {
    return { ok: false, reason: 'unavailable', token: null };
  }
  const held = heldLocalClaims.get(token);
  if (held) held.done = holdDone;
  if (!acquired) {
    release();
    return { ok: false, reason: 'busy', token: null };
  }
  if (records.has(key)) {
    await releaseLocalExecution(key, token);
    return { ok: false, reason: 'retirement', token: null };
  }
  if (signal?.aborted) {
    await releaseLocalExecution(key, token);
    return { ok: false, reason: 'unavailable', token: null };
  }
  // The operation must still be admissible after acquisition.
  if (records.has(key)) {
    await releaseLocalExecution(key, token);
    return { ok: false, reason: 'retirement', token: null };
  }
  const after = readPersistedState(key);
  if (after.status !== 'missing') {
    await releaseLocalExecution(key, token);
    return {
      ok: false,
      reason: after.status === 'found' ? 'retirement' : 'unavailable',
      token: null,
    };
  }
  return { ok: true, reason: null, token };
}

export async function releaseLocalExecution(key: string, token: string | null): Promise<void> {
  if (!token) return;
  const held = heldLocalClaims.get(token);
  if (!held || held.key !== key || held.closed) return;
  held.release();
  if (held.done) await held.done;
}

/** Test/diagnostic visibility without exposing analysis content. */
export function localExecutionClaimOwner(key: string): string | null {
  for (const held of heldLocalClaims.values()) {
    if (held.key === key && !held.closed) return held.token;
  }
  return null;
}

async function withPositionOwnership<T>(
  key: string,
  task: () => Promise<T> | T,
): Promise<T | null> {
  const locks = lockManager();
  if (!locks) return null;
  return new Promise<T | null>((resolve) => {
    locks
      .request(localLockName(key), { ifAvailable: true, mode: 'exclusive' }, async (lock) => {
        if (!lock) {
          resolve(null);
          return;
        }
        try {
          resolve(await task());
        } catch {
          resolve(null);
        }
      })
      .catch(() => resolve(null));
  });
}

/**
 * Reserve bounded ownership before any fallback request is submitted.
 *
 * `requireDurable` makes a storage failure or a conflicting writer fail the
 * reservation instead of silently relying on restart-unsafe in-memory state.
 */
export async function addRetirement(
  key: string,
  record: RetirementRecord,
  options: { requireDurable?: boolean } = {},
): Promise<boolean> {
  return withRetirementLock(async () => {
    // The position lock is held across the availability check and durable
    // reservation, so a local operation cannot start between them.
    return withPositionOwnership(key, async () => {
      const state = readPersistedState(key);
      if (state.status === 'found') {
        if (state.record.receipt !== record.receipt) return false;
        records.set(key, state.record);
        return true;
      }
      // Missing is the only safe proof of absence; inaccessible or invalid
      // durable state must fail closed. Known unresolved in-memory ownership is
      // never overwritten by a new fallback reservation.
      if (state.status !== 'missing') return false;
      const existing = records.get(key);
      if (existing && existing.receipt !== record.receipt) return false;
      const shared = scanPersistedRecords();
      if (!shared.available || !shared.complete || shared.invalid) return false;
      if (shared.records.length >= MAX_GLOBAL_RETIREMENTS) return false;
      let owned = 0;
      for (const item of shared.records) if (item.account === record.account) owned += 1;
      if (owned >= MAX_RETIREMENTS) return false;
      // Yield between admission and the durable write without scheduling a
      // timer, keeping the shared critical section bounded.
      await Promise.resolve();
      if (options.requireDurable) {
        if (!persistRecord(key, record)) return false;
      } else {
        persistRecord(key, record);
      }
      records.set(key, record);
      return true;
    }).then((result) => result === true);
  });
}

/** Remove only the exact receipt that explicit evidence retired. */
export async function settleRetirement(key: string, receipt: string): Promise<boolean> {
  return withRetirementLock(() => {
    const persisted = readPersisted(key);
    if (persisted && persisted.receipt !== receipt) return false;
    const existing = records.get(key);
    if (!persisted && (!existing || existing.receipt !== receipt)) return false;
    // Write the durable tombstone before removing the record so a delayed
    // deletion event can be matched to this exact receipt.
    writeSettlement(key, receipt);
    records.delete(key);
    deletePersisted(key, receipt);
    return true;
  });
}

export function retirementCount(): number {
  return records.size;
}

export function __persistedRetirementCount(): number {
  return scanPersistedRecords().records.length;
}

/** Test-only/reset hook; production callers never clear potentially active work. */
export function __resetRetirements(): void {
  records.clear();
  const target = retirementStorage();
  if (!target) return;
  try {
    const names: string[] = [];
    for (let index = 0; index < target.length; index += 1) {
      const name = target.key(index);
      if (
        name &&
        (keyFromStorage(name) !== null || keyFromStorage(name, { settled: true }) !== null)
      ) {
        names.push(name);
      }
    }
    for (const name of names) target.removeItem(name);
  } catch {
    // Test/reset hook only.
  }
}

export interface ReceiptStatus {
  schema: number;
  receipt: string;
  epoch: string;
  state: string;
  terminal: boolean;
  reconciled_before: number;
  reconciled_before_sequence: number;
  created_at?: number;
}

export type ReceiptOutcome = 'terminal' | 'active' | 'unknown' | 'invalid';

const terminalStates = new Set(['completed', 'failed', 'expired']);

export function receiptOutcome(raw: unknown, record: RetirementRecord): ReceiptOutcome {
  const value = raw as Partial<ReceiptStatus> | null;
  if (
    !value ||
    value.schema !== 1 ||
    value.receipt !== record.receipt ||
    typeof value.epoch !== 'string' ||
    !value.epoch ||
    typeof value.state !== 'string' ||
    typeof value.terminal !== 'boolean' ||
    typeof value.reconciled_before !== 'number' ||
    !Number.isFinite(value.reconciled_before) ||
    typeof value.reconciled_before_sequence !== 'number' ||
    !Number.isSafeInteger(value.reconciled_before_sequence) ||
    value.reconciled_before_sequence < 0 ||
    value.terminal !== terminalStates.has(value.state)
  ) {
    return 'invalid';
  }
  if (value.state === 'unknown') {
    return value.epoch !== record.epoch || record.sequence <= value.reconciled_before_sequence
      ? 'terminal'
      : 'unknown';
  }
  if (value.epoch !== record.epoch) return 'invalid';
  if (value.terminal) return 'terminal';
  return ['prepared', 'submitted', 'active'].includes(value.state) &&
    record.sequence > value.reconciled_before_sequence
    ? 'active'
    : 'invalid';
}

async function withDeadline<T>(
  owner: AbortSignal,
  ms: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await run(AbortSignal.any([owner, controller.signal]));
  } finally {
    clearTimeout(timer);
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

function receiptPath(receipt: string): string {
  return `/analysis/receipts/${encodeURIComponent(receipt)}`;
}

async function runReconciliation(account: string, signal: AbortSignal): Promise<number> {
  let removed = 0;
  for (const [key, record] of [...records]) {
    if (signal.aborted) break;
    if (record.account !== account || records.get(key) !== record) continue;
    try {
      const raw = await api<unknown>(receiptPath(record.receipt), undefined, undefined, signal);
      if (!signal.aborted && receiptOutcome(raw, record) === 'terminal') {
        if (await settleRetirement(key, record.receipt)) removed += 1;
      }
    } catch {
      // Another record may still have readable evidence within this pass.
    }
  }
  return removed;
}

interface Reconciliation {
  owner: AbortSignal;
  controller: AbortController;
  task: Promise<number>;
  consumers: number;
}

let reconciliation: Reconciliation | undefined;

/** One bounded reconciliation per authenticated session, with independent callers. */
export function reconcileRetirements(
  account: string | null,
  signal?: AbortSignal,
): Promise<number> {
  const session = requestSession();
  if (!account || account !== session.account || signal?.aborted) return Promise.resolve(0);
  if (reconciliation?.owner !== session.signal || reconciliation.controller.signal.aborted) {
    const controller = new AbortController();
    const owner = AbortSignal.any([session.signal, controller.signal]);
    const task = withDeadline(owner, 5_000, (signal) => runReconciliation(account, signal)).finally(
      () => {
        if (reconciliation?.task === task) reconciliation = undefined;
      },
    );
    reconciliation = { owner: session.signal, controller, task, consumers: 0 };
  }
  const pass = reconciliation;
  pass.consumers += 1;
  return new Promise((resolve) => {
    const caller = signal ? AbortSignal.any([session.signal, signal]) : session.signal;
    const finish = (removed: number) => {
      caller.removeEventListener('abort', cancel);
      pass.consumers -= 1;
      resolve(removed);
    };
    const cancel = () => {
      finish(0);
      if (!pass.consumers) pass.controller.abort();
    };
    caller.addEventListener('abort', cancel, { once: true });
    void pass.task.then((removed) => {
      if (!caller.aborted) finish(removed);
    });
  });
}

export interface ReceiptRequest {
  key: string;
  account: string | null;
  basePath: string;
  gameId: string;
  version: number;
  cursor: number;
  revision: number;
}

async function createReceipt(
  request: ReceiptRequest,
  signal: AbortSignal,
): Promise<RetirementRecord | null> {
  // Check account capacity before creating server-side prepared work. At global
  // capacity a single creation can also supply a fresh registry watermark.
  const owned = () =>
    [...records.values()].filter((record) => record.account === request.account).length;
  if (owned() >= MAX_RETIREMENTS) {
    await reconcileRetirements(request.account, signal);
    if (owned() >= MAX_RETIREMENTS) return null;
  }
  signal.throwIfAborted();
  const previous = records.size >= MAX_GLOBAL_RETIREMENTS ? [...records] : [];
  const raw = await api<unknown>(
    `${request.basePath}/${request.gameId}/analysis-receipt`,
    { version: request.version, cursor: request.cursor, revision: request.revision },
    'POST',
    signal,
  );
  signal.throwIfAborted();
  const created = validReceipt(raw, {
    game_id: request.gameId,
    version: request.version,
    cursor: request.cursor,
    advisor_revision: request.revision,
  });
  if (!created) return null;
  for (const [key, old] of previous) {
    // This response describes the shared registry. Only consider receipts
    // known before the request, so a late response cannot clear a newer epoch.
    if (old.epoch !== created.epoch || old.sequence <= created.reconciled_before_sequence) {
      await settleRetirement(key, old.receipt);
    }
  }
  const record: RetirementRecord = {
    receipt: created.receipt,
    epoch: created.epoch,
    createdAt: created.created_at,
    sequence: created.sequence,
    account: request.account,
    gameId: request.gameId,
    basePath: request.basePath,
    version: request.version,
    cursor: request.cursor,
    revision: request.revision,
    positionKey: created.position_key,
    ply: created.ply,
    turn: created.side_to_move,
  };
  return (await addRetirement(request.key, record, { requireDurable: true })) ? record : null;
}

type ResultStatus =
  | 'pending'
  | 'unknown'
  | 'expired'
  | 'complete'
  | 'partial'
  | 'unavailable'
  | 'failed'
  | 'superseded';

interface ReceiptResult {
  status: ResultStatus;
  receipt_state: string;
  retired: boolean;
  code?: string;
  retry_admission?: boolean;
  report?: PositionAnalysis;
}

const resultStates: Record<string, readonly ResultStatus[]> = {
  prepared: ['pending'],
  submitted: ['pending'],
  active: ['pending'],
  unknown: ['unknown'],
  expired: ['expired'],
  completed: ['complete', 'partial', 'unavailable', 'superseded'],
  failed: ['failed', 'unavailable', 'superseded'],
};

function consistentReport(result: ReceiptResult, record: RetirementRecord): boolean {
  const { status, report } = result;
  const success = status === 'complete' || status === 'partial';
  if (!report) return !success && report === undefined;
  if (!result.retired || (!success && status !== 'unavailable' && status !== 'failed'))
    return false;
  if (
    report.status !== (success ? status : 'unavailable') ||
    report.cursor !== record.cursor ||
    report.ply !== record.ply ||
    report.side_to_move !== record.turn ||
    report.position_key !== record.positionKey ||
    report.advisor_revision !== record.revision ||
    !Array.isArray(report.evaluations) ||
    report.evaluations.some((entry) => !entry || typeof entry.source !== 'string')
  )
    return false;
  const usable = report.evaluations.some(
    (entry) =>
      entry.agent_id === 'advisor' && entry.source !== 'unavailable' && !entry.unavailable_reason,
  );
  return (
    success === usable && (report.hint === null || (success && report.hint?.agent_id === 'advisor'))
  );
}

async function fetchReceiptResult(
  record: RetirementRecord,
  signal: AbortSignal,
): Promise<ReceiptResult | null> {
  const raw = await api<unknown>(
    `${receiptPath(record.receipt)}/result`,
    undefined,
    undefined,
    signal,
  );
  signal.throwIfAborted();
  const value = raw as
    | (Partial<ReceiptResult> & Partial<ReceiptStatus> & { receipt_epoch?: string })
    | null;
  if (!value || !value.receipt_state || !value.status) return null;
  const outcome = receiptOutcome(
    { ...value, epoch: value.receipt_epoch, state: value.receipt_state },
    record,
  );
  if (outcome === 'invalid' || !resultStates[value.receipt_state]?.includes(value.status))
    return null;
  const result = { ...value, retired: outcome === 'terminal' } as ReceiptResult;
  if (
    result.retry_admission !== undefined &&
    (result.retry_admission !== true || result.status !== 'failed' || result.report !== undefined)
  )
    return null;
  return consistentReport(result, record) ? result : null;
}

export type FallbackOutcome =
  | { kind: 'report'; report: PositionAnalysis }
  | { kind: 'revision-stale' }
  | { kind: 'stale-game' }
  | { kind: 'cancelled' }
  | { kind: 'failed'; category: string };

export interface FallbackRequest extends ReceiptRequest {
  background: boolean;
  historical: boolean;
  retryRevision?: number;
}

interface FallbackHooks {
  signal: AbortSignal;
  onStage: (stage: 'fallback' | 'searching') => void;
  onWaiting: () => void;
}

type RequestError = { code?: string; status?: number; retryAfterMs?: number };

function overload(error: RequestError): boolean {
  return error.status === 429 || error.status === 503;
}

function retryWait(signal: AbortSignal, onWaiting?: () => void) {
  let failures = 0;
  return async (error: RequestError): Promise<boolean> => {
    if (signal.aborted || failures >= 8) return false;
    onWaiting?.();
    const backoff = Math.min(30_000, 1000 * 2 ** failures++);
    await delay(Math.min(120_000, Math.max(backoff, error.retryAfterMs ?? 0)), signal);
    return !signal.aborted;
  };
}

async function observeResult(
  record: RetirementRecord,
  signal: AbortSignal,
  retry: (error: RequestError) => Promise<boolean>,
  allowPrepared: boolean,
  onPending?: () => void,
): Promise<ReceiptResult | null> {
  while (!signal.aborted) {
    let result: ReceiptResult | null;
    try {
      result = await fetchReceiptResult(record, signal);
    } catch (failure) {
      const error = failure as RequestError;
      const temporary =
        failure instanceof TypeError ||
        overload(error) ||
        [408, 502, 504].includes(error.status ?? 0);
      if (!temporary || !(await retry(error))) return null;
      continue;
    }
    if (!result || result.retired || (allowPrepared && result.receipt_state === 'prepared'))
      return result;
    onPending?.();
    await delay(300, signal);
  }
  return null;
}

function serverFailure(busy = false): FallbackOutcome {
  return { kind: 'failed', category: busy ? 'server-busy' : 'server-failed' };
}

function staleOutcome(code: unknown): FallbackOutcome | undefined {
  if (code === 'analysis_revision_stale') return { kind: 'revision-stale' };
  if (code === 'analysis_context_stale') return { kind: 'stale-game' };
}

function observedOutcome(result: ReceiptResult | null, signal: AbortSignal): FallbackOutcome {
  if (result?.report) return { kind: 'report', report: result.report };
  if (result?.status === 'superseded') return staleOutcome(result.code) ?? { kind: 'cancelled' };
  return serverFailure(signal.aborted || result?.status === 'expired' || result?.retry_admission);
}

/** Submit once unless the server explicitly proves an admission rejection. */
export async function runServerFallback(
  request: FallbackRequest,
  hooks: FallbackHooks,
): Promise<FallbackOutcome> {
  const session = requestSession();
  if (!session.account || request.account !== session.account) return serverFailure();
  const owner = AbortSignal.any([session.signal, hooks.signal]);
  return withDeadline(owner, 120_000, async (signal) => {
    const retry = retryWait(signal, hooks.onWaiting);
    const observe = async (record: RetirementRecord, allowPrepared = false) => {
      const result = await observeResult(record, signal, retry, allowPrepared, () =>
        hooks.onStage('searching'),
      );
      if (signal.aborted) return null;
      if (result?.retired) await settleRetirement(request.key, record.receipt);
      return result;
    };
    let record = retirementFor(request.key);
    // An earlier submission may still reach the server. Only observe it.
    if (record) return observedOutcome(await observe(record), signal);
    while (!signal.aborted) {
      if (!record) {
        try {
          record = (await createReceipt(request, signal)) ?? undefined;
        } catch (failure) {
          const error = failure as RequestError;
          const stale = staleOutcome(error.code);
          if (stale) return stale;
          if (overload(error) && error.code && (await retry(error))) continue;
          return serverFailure(signal.aborted || overload(error));
        }
        if (!record) return serverFailure(true);
      }
      if (signal.aborted) break;
      hooks.onStage('fallback');
      let rejection: RequestError | undefined;
      try {
        await api<unknown>(
          `${request.basePath}/${request.gameId}/analysis`,
          {
            version: request.version,
            cursor: request.cursor,
            background: request.background,
            historical: request.historical,
            retry_revision: request.retryRevision,
          },
          undefined,
          signal,
          { 'X-Analysis-Fallback': '1', 'X-Analysis-Receipt': record.receipt },
        );
      } catch (failure) {
        const error = failure as RequestError;
        const stale = staleOutcome(error.code);
        if (stale) return stale;
        if (overload(error)) rejection = error;
      }
      const beforeAdmission =
        rejection?.code === 'analysis_rate_limited' || rejection?.code === 'analysis_rate_capacity';
      // Check a prepared receipt after the delay so a receipt that expired
      // during Retry-After will never be submitted as prepared.
      if (rejection && beforeAdmission && !(await retry(rejection))) return serverFailure(true);
      const result = await observe(record, beforeAdmission);
      if (
        !rejection ||
        !result ||
        !(result.retry_admission || result.receipt_state === 'prepared')
      ) {
        return observedOutcome(result, signal);
      }
      if (!beforeAdmission && !(await retry(rejection))) return serverFailure(true);
      if (result.retired) {
        // A concurrent observer may have reserved the replacement while we waited.
        const replacement = retirementFor(request.key);
        if (replacement) return observedOutcome(await observe(replacement), signal);
        record = undefined;
      } else {
        const current = retirementFor(request.key);
        if (!current || current.receipt !== record.receipt) return serverFailure(true);
      }
    }
    return serverFailure(true);
  });
}

export async function resumeServerFallback(
  key: string,
  record: RetirementRecord,
  signal: AbortSignal,
): Promise<FallbackOutcome | { kind: 'retired' }> {
  const session = requestSession();
  if (!session.account || session.account !== record.account) return serverFailure(true);
  return withDeadline(AbortSignal.any([session.signal, signal]), 30_000, async (owned) => {
    const result = await observeResult(record, owned, retryWait(owned), false);
    if (!result || owned.aborted) return serverFailure(true);
    await settleRetirement(key, record.receipt);
    if (result.status === 'unknown' || result.status === 'expired') return { kind: 'retired' };
    return observedOutcome(result, owned);
  });
}
