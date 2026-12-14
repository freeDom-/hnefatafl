/**
 * Transparent browser-first analysis orchestration (Phase 5).
 *
 * This module is loaded only from a deferred/dynamic boundary. It normalizes an
 * existing analysis request, resolves the server-owned execution policy, owns the
 * managed Phase 4 runtime, selects a validated provider, executes locally and
 * adapts the advisory result to the existing presentation contract.
 *
 * It never changes the requested agent, model, depth, simulation count or time
 * budget. When a request cannot be executed locally it returns a classified
 * failure; only the caller may decide whether the server policy permits fallback.
 */
import type { AgentEvaluation, AnalyticsSettings, PositionAnalysis } from '../analysisTypes';
import type { Game, Move, Side } from '../types';
import { normalizeExecutionPolicy, type ExecutionPolicy } from '../analysisPolicy';
import { canonicalDigest, searchIdentity } from './canonical';
import { AnalysisPersistence } from './persistence';
import { ApiError } from '../api';
import {
  OfflineClock,
  OfflineGrantVerificationError,
  contextIdentityHash,
  grantKey,
  requestOfflineGrant,
  validateGrantRecord,
} from './offlineAuthorization';
import {
  ANALYSIS_BUILD_ID,
  activeAnalysisStorageGeneration,
  analysisControllerStorageGeneration,
  analysisShellCacheName,
  onAnalysisWorkerRetirement,
  prepareAnalysisShell,
  retireAnalysisServiceWorker,
  setMandatoryRecoveryAssets,
} from './serviceWorker';
import { analysisStoragePolicy } from './storage';
import { releaseLocalExecution, reserveLocalExecution } from '../analysisRetirements';
import {
  awaitOfflineInvalidation,
  clearOfflineDenial,
  reconcileAccountAuthorization,
  denyOfflineRecovery,
  invalidateAuth,
  invalidateOfflineSession,
  offlineDenialVersion,
  offlineGlobalDenied,
  offlineRecoveryDenied,
  onOfflineInvalidation,
} from './sessionInvalidation';
import {
  BrowserAnalysisError,
  createBrowserAnalysis,
  type AnalysisAlgorithm,
  LIMITS,
  type BrowserAnalysisApi,
  type ModelManifest,
  type SearchExecutionEvidence,
  type SearchResult,
} from './entry';

export { normalizeExecutionPolicy } from '../analysisPolicy';
export type { ExecutionPolicy } from '../analysisPolicy';
export {
  reconcileRetirements,
  retirementFor,
  resumeServerFallback,
  runServerFallback,
} from '../analysisRetirements';

export type LocalAnalysisStage =
  | 'preparing'
  | 'downloading'
  | 'initializing'
  | 'loading-model'
  | 'searching';

export type LocalFailureCategory =
  | 'unsupported-agent'
  | 'unsupported-budget'
  | 'model-unavailable'
  | 'browser-unsupported'
  | 'initialization'
  | 'download'
  | 'integrity'
  | 'cancelled'
  | 'unauthorized'
  | 'retirement-pending'
  | 'offline'
  | 'disabled'
  | 'busy'
  | 'search'
  | 'unknown';

export class LocalAnalysisError extends Error {
  constructor(
    public readonly category: LocalFailureCategory,
    message: string,
    public readonly fallbackEligible: boolean,
    public readonly code: string | null = null,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = 'LocalAnalysisError';
  }
}

export interface LocalAnalysisOutcome {
  report: PositionAnalysis;
  evidence: SearchExecutionEvidence;
  provider: 'wasm' | 'webgpu';
  offline: boolean;
  model: { sha256: string; ruleset: string; size: number } | null;
  fromCache: boolean;
}

export interface LocalAnalysisInput {
  accountId: string | null;
  game: Game;
  basePath: string;
  cursor: number;
  settings: AnalyticsSettings;
  policy: ExecutionPolicy;
  signal: AbortSignal;
  offline?: boolean;
  onStage?: (stage: LocalAnalysisStage) => void;
  onDownloadProgress?: (progress: { transferredBytes: number; totalBytes: number }) => void;
}

interface AdvisorContext {
  name?: string;
  profile_id?: string;
  model_name?: string;
  effective_config: Record<string, unknown>;
  requested_config?: Record<string, unknown>;
  show_win_chances?: boolean;
  revision?: number;
  seed_with_ply?: boolean;
}

interface ContextPayload {
  schema: number;
  game_id: string;
  version: number;
  ruleset: string;
  cursor: number;
  position_key: string;
  position_keys?: string[];
  history_keys?: string[];
  states: Record<string, unknown>[];
  seed?: number | null;
  advisor?: AdvisorContext | null;
  execution?: unknown;
}

interface CachedContext {
  states: Record<string, unknown>[];
  historyKeys: string[];
  positionKey: string;
  positionKeys: string[];
  advisor: AdvisorContext | null;
  version: number;
  scope: string;
  bytes: number;
  verifiedPositions: Set<number>;
  payload: ContextPayload;
  account: string | null;
  basePath: string;
}

interface ContextLease {
  account: string | null;
  gameId: string;
  version: number;
  revision: number;
  policyMode: ExecutionPolicy['mode'];
  offlineSeconds: number;
  runtimeId: string;
  storageGeneration: number;
  expiresAt: number;
}

interface SharedContextRequest {
  key: string;
  generation: number;
  controller: AbortController;
  consumers: Set<AbortSignal>;
  promise: Promise<CachedContext>;
}

const CONTEXT_LIMIT = 64;
const CONTEXT_BYTE_LIMIT = 8 * 1024 * 1024;
const MODEL_CACHE_MS = 5 * 60_000;

let account: string | null = null;
let generation = 0;
let binding: Promise<void> = Promise.resolve();
let retirement: Promise<void> = Promise.resolve();
let bindSequence = 0;
let policyRevision = 0;
let currentPolicy: ExecutionPolicy | null = null;
let searchQueue: Promise<unknown> = Promise.resolve();
let runtimePromise: Promise<BrowserAnalysisApi> | null = null;
let runtimeGeneration = -1;
let modelCache: {
  account: string | null;
  generation: number;
  at: number;
  models: ModelManifest[];
} | null = null;
const contexts = new Map<string, CachedContext>();
let contextBytes = 0;
const persistence = new AnalysisPersistence();
const offlineClock = new OfflineClock();
const contextRequests = new Map<string, SharedContextRequest>();
const lastProviders = new Map<string, 'wasm' | 'webgpu'>();
const contextLeases = new Map<string, ContextLease>();
const modelLeases = new Map<
  string,
  {
    account: string | null;
    sha256: string;
    publicationId: string;
    runtimeId: string;
    storageGeneration: number;
    expiresAt: number;
  }
>();
let lastPolicySignature: string | null = null;
let lastAuthorizationScope: string | null = null;
let lastRecoveryRepair = 0;
let onlineValidationRequired = true;
let lastOnlineValidationAt = 0;
let authorizationRevision = 0;
let contextPersistence: Promise<unknown> = Promise.resolve();

function now(): number {
  return Date.now();
}

function scopeKey(
  input: Pick<LocalAnalysisInput, 'game' | 'basePath' | 'accountId' | 'settings'>,
): string {
  // Advisor/strength changes are their own context identity: cached analysis,
  // effective configuration and offline authorization must not cross revisions.
  return `${input.accountId ?? ''}:${input.basePath}:${input.game.id}:${input.game.version}:${input.settings.revision}`;
}

function assertGeneration(expected: number): void {
  if (generation !== expected) {
    throw failure('cancelled', 'Analysis was superseded by an account change', false, 'cancelled');
  }
}

function abortContextRequests(): void {
  for (const request of contextRequests.values()) request.controller.abort();
  contextRequests.clear();
}

function clearAccountState(): void {
  contexts.clear();
  contextBytes = 0;
  abortContextRequests();
  lastProviders.clear();
  contextLeases.clear();
  modelLeases.clear();
  modelCache = null;
  lastPolicySignature = null;
  onlineValidationRequired = true;
  lastOnlineValidationAt = 0;
  authorizationRevision += 1;
}

function chainRetirement(task: () => Promise<void>): Promise<void> {
  const previous = retirement;
  retirement = previous.catch(() => undefined).then(task);
  return retirement;
}

function retireRuntime(reason: string): Promise<void> {
  const previous = runtimePromise;
  const previousAccount = account;
  runtimePromise = null;
  runtimeGeneration = -1;
  generation += 1;
  clearAccountState();
  policyRevision += 1;
  searchQueue = Promise.resolve();
  return chainRetirement(async () => {
    if (!previous) return;
    try {
      const api = await previous;
      await api.clearOfflineAuthorization(previousAccount ?? undefined);
      await api.dispose();
    } catch {
      // A failed creation has nothing left to retire.
    }
    void reason;
  });
}

onAnalysisWorkerRetirement(() => {
  void retireRuntime('The deployment retired browser analysis storage');
});

function exclusiveSearch<T>(task: () => Promise<T>, signal: AbortSignal): Promise<T> {
  const run = searchQueue
    .catch(() => undefined)
    .then(() => {
      if (signal.aborted) {
        throw failure('cancelled', 'Analysis was cancelled', false, 'cancelled');
      }
      return task();
    });
  searchQueue = run.catch(() => undefined);
  return run;
}

/**
 * Apply a server-authoritative policy change outside a request. Known policy
 * changes must invalidate continuation authorizations even when no further local
 * search runs. An obsolete account request is ignored and cannot mutate the
 * current account's policy state.
 */
export function setAnalysisPolicy(
  policy: ExecutionPolicy,
  accountId: string | null,
): Promise<void> {
  if (account !== accountId) return Promise.resolve();
  currentPolicy = policy;
  const signature = policySignature(policy);
  if (lastPolicySignature === signature) return binding;
  const changedFromKnownPolicy = lastPolicySignature !== null;
  policyRevision += 1;
  lastPolicySignature = signature;
  contextLeases.clear();
  modelLeases.clear();
  lastProviders.clear();
  onlineValidationRequired = true;
  lastOnlineValidationAt = 0;
  // The policy projection is part of every grant, so a genuine policy change
  // makes all outstanding grants incompatible. Initial adoption of the current
  // policy (for example during restart recovery) must not clear the very grant
  // being restored; a changed policy still fails every grant's own validation.
  if (changedFromKnownPolicy) void persistence.clearGrants().catch(() => undefined);
  if (!policy.browserExecution) {
    void retireAnalysisServiceWorker();
    return retireRuntime('Execution policy no longer permits browser analysis');
  }
  const current = runtimePromise;
  if (current) {
    void current
      .then((api) => api.clearOfflineAuthorization(account ?? undefined))
      .catch(() => undefined);
  }
  return binding;
}

/** Explicit authorization denial invalidates every continuation artifact. */
export function invalidateAnalysisAuthorization(
  accountId: string | null,
  origin: 'local' | 'remote' = 'local',
  epoch?: number,
  scopeKey?: string,
): void {
  if (account !== accountId) return;
  contextLeases.clear();
  modelLeases.clear();
  lastProviders.clear();
  onlineValidationRequired = true;
  authorizationRevision += 1;
  if (accountId) {
    if (origin === 'local') {
      // Originating denial binds fail-closed evidence before asynchronous
      // deletion. Consuming a committed remote invalidation must not recreate a
      // marker: that tab already advanced the epoch and removed obsolete grants.
      denyOfflineRecovery(accountId, scopeKey);
      // Originating an invalidation commits the epoch and broadcasts once.
      void invalidateOfflineSession(accountId);
    } else {
      // Applying another tab's already committed invalidation must not advance
      // the epoch again or broadcast a replacement event.
      void persistence.prune(Date.now()).catch(() => undefined);
      void epoch;
    }
  }
  const current = runtimePromise;
  if (current) {
    void current
      .then((api) => api.clearOfflineAuthorization(accountId ?? undefined))
      .catch(() => undefined);
  }
}

/**
 * Bind the runtime to the current account. A change invalidates every worker,
 * cached position, catalogue and lease before a new search can start; logout
 * disposes the runtime entirely.
 */
export function setAnalysisAccount(next: string | null): Promise<void> {
  if (next === account) return binding;
  const sequence = ++bindSequence;
  generation += 1;
  policyRevision += 1;
  searchQueue = Promise.resolve();
  const targetGeneration = generation;
  const previous = runtimePromise;
  const previousAccount = account;
  account = next;
  clearAccountState();
  if (previousAccount && previousAccount !== next) {
    // Leaving an account commits fail-closed denial evidence before the
    // asynchronous persisted invalidation, so a failed deletion cannot leave
    // obsolete grants eligible for the next session of the same account.
    void invalidateAuth(previousAccount).catch(() => undefined);
  }
  binding = (async () => {
    await retirement;
    if (!previous) return;
    let api: BrowserAnalysisApi;
    try {
      api = await previous;
    } catch {
      return;
    }
    if (next === null) {
      await chainRetirement(async () => {
        await api.clearOfflineAuthorization(previousAccount ?? undefined);
        await api.dispose();
      });
      return;
    }
    if (bindSequence === sequence && generation === targetGeneration) {
      await api.invalidateAccountContext();
      if (runtimePromise === previous) runtimeGeneration = targetGeneration;
    }
  })();
  if (next === null) runtimePromise = null;
  return binding;
}

/** Test/logout hook: release the managed runtime and every cached context. */
export function disposeLocalAnalysis(): Promise<void> {
  bindSequence += 1;
  generation += 1;
  policyRevision += 1;
  searchQueue = Promise.resolve();
  const previousAccount = account;
  account = null;
  clearAccountState();
  const previous = runtimePromise;
  runtimePromise = null;
  runtimeGeneration = -1;
  if (previousAccount) {
    void invalidateAuth(previousAccount).catch(() => undefined);
  }
  const disposal = chainRetirement(async () => {
    if (!previous) return;
    try {
      const api = await previous;
      await api.clearOfflineAuthorization(previousAccount ?? undefined);
      await api.dispose();
    } catch {
      // A failed creation has nothing to retire.
    }
  });
  binding = disposal;
  return disposal;
}

async function getRuntime(accountId: string | null, expected: number): Promise<BrowserAnalysisApi> {
  await binding;
  await retirement;
  assertGeneration(expected);
  if (account !== accountId) {
    throw failure(
      'cancelled',
      'Analysis belongs to an obsolete account context',
      false,
      'account-context-changed',
    );
  }
  if (!runtimePromise) {
    const creation = createBrowserAnalysis();
    runtimePromise = creation;
    const creationGeneration = expected;
    creation.then(
      (api) => {
        if (generation !== creationGeneration || account !== accountId) {
          void chainRetirement(async () => {
            await api.clearOfflineAuthorization(accountId ?? undefined);
            await api.dispose();
          });
          if (runtimePromise === creation) {
            runtimePromise = null;
            runtimeGeneration = -1;
          }
          return;
        }
        runtimeGeneration = creationGeneration;
      },
      () => {
        if (runtimePromise === creation) runtimePromise = null;
      },
    );
  }
  const api = await runtimePromise;
  assertGeneration(expected);
  if (runtimeGeneration !== expected) {
    throw failure('cancelled', 'The runtime belongs to an obsolete account context', false);
  }
  return api;
}

function isAbort(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof BrowserAnalysisError && error.code === 'cancelled')
  );
}

function failure(
  category: LocalFailureCategory,
  message: string,
  fallbackEligible: boolean,
  code: string | null = null,
  retryable = false,
): LocalAnalysisError {
  return new LocalAnalysisError(category, message, fallbackEligible, code, retryable);
}

function classify(error: unknown): LocalAnalysisError {
  if (error instanceof LocalAnalysisError) return error;
  if (isAbort(error)) return failure('cancelled', 'Analysis was cancelled', false, 'cancelled');
  if (error instanceof BrowserAnalysisError) {
    const code = error.code;
    const text = error.message;
    if (code === 'unauthorized') return failure('unauthorized', text, false, code, false);
    if (
      code === 'runtime-integrity' ||
      code === 'model-integrity' ||
      code === 'digest-mismatch' ||
      code === 'size-mismatch'
    ) {
      return failure('integrity', text, false, code, false);
    }
    if (code === 'model-not-published') {
      return failure('model-unavailable', text, true, code, false);
    }
    if (code === 'network-unavailable') {
      return failure('offline', text, false, code, true);
    }
    if (code === 'capability-missing') {
      return failure('browser-unsupported', text, true, code, false);
    }
    if (code === 'runtime-missing') {
      const integrity = /integrity|identity|digest|manifest/i.test(text);
      return failure(
        integrity ? 'integrity' : 'browser-unsupported',
        text,
        !integrity,
        code,
        !integrity,
      );
    }
    if (code === 'download-aborted') {
      return failure('cancelled', text, false, code, false);
    }
    if (code === 'download-failed' || code === 'download-timeout' || code === 'quota-exceeded') {
      return failure('download', text, true, code, error.retryable);
    }
    if (code === 'storage-unavailable') {
      return failure('initialization', text, false, code, false);
    }
    if (code === 'not-initialized') {
      return failure('initialization', text, true, code, false);
    }
    if (code === 'disabled') return failure('disabled', text, false, code, false);
    if (code === 'superseded') return failure('busy', text, false, code, true);
    if (code === 'unsupported') {
      // Runtime-internal unsupported/disposed states are not evidence that a
      // server fallback is appropriate; user-requested incompatibilities are
      // rejected before entering the runtime with a structured decision.
      return failure('initialization', text, false, code, false);
    }
    if (code === 'search-failed') {
      const memory = /memory|resource|exhaust/i.test(text);
      return failure('search', text, memory, code, error.retryable);
    }
    return failure('unknown', text, false, code, false);
  }
  // A generic TypeError is an engine/protocol fault, not proof of a network
  // outage. Network failures are converted at the fetch boundary.
  return failure('unknown', (error as Error)?.message ?? 'Local analysis failed', false);
}

function executionPolicy(raw: unknown, fallback: ExecutionPolicy): ExecutionPolicy {
  try {
    return normalizeExecutionPolicy(raw, { browserDelivery: fallback.browserDelivery });
  } catch {
    throw failure('integrity', 'The analysis execution policy is invalid', false);
  }
}

function policiesEqual(left: ExecutionPolicy, right: ExecutionPolicy): boolean {
  return (
    left.mode === right.mode &&
    left.browserDelivery === right.browserDelivery &&
    left.browserExecution === right.browserExecution &&
    left.serverComputation === right.serverComputation &&
    left.fallback === right.fallback &&
    left.webgpu === right.webgpu &&
    left.offlineAuthorizationSeconds === right.offlineAuthorizationSeconds &&
    left.limits.maxConcurrent === right.limits.maxConcurrent &&
    left.limits.maxPerUser === right.limits.maxPerUser &&
    left.limits.requestsPerMinute === right.limits.requestsPerMinute
  );
}

async function fetchJson(path: string, signal: AbortSignal): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(path, {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json' },
      signal,
    });
  } catch {
    if (signal.aborted) throw failure('cancelled', 'Analysis was cancelled', false, 'cancelled');
    throw failure(
      'offline',
      'The analysis server is unreachable',
      false,
      'network-unavailable',
      true,
    );
  }
  if (!response.ok) {
    let errorCode = '';
    try {
      const payload = (await response.clone().json()) as { code?: unknown };
      errorCode = typeof payload?.code === 'string' ? payload.code : '';
    } catch {
      // A non-JSON error keeps the status-based classification.
    }
    if (response.status === 401 || response.status === 403) {
      throw failure('unauthorized', 'Sign in to analyze this position', false, 'unauthorized');
    }
    if (response.status === 409) {
      throw failure(
        'disabled',
        errorCode === 'analysis_revision_stale'
          ? 'The move advisor changed. Refresh analysis settings.'
          : 'Analysis is not available for this position',
        false,
        errorCode || 'analysis_context_changed',
        true,
      );
    }
    if (response.status === 413 || response.status === 422) {
      throw failure(
        'integrity',
        'The analysis context is too large or invalid',
        false,
        errorCode || 'analysis_context_invalid',
      );
    }
    if (response.status === 429) {
      throw failure('search', 'Analysis is rate limited', false, 'analysis_rate_limited', true);
    }
    throw failure(
      'search',
      `Analysis context request failed (HTTP ${response.status})`,
      false,
      'context-failed',
      response.status >= 500,
    );
  }
  return response.json();
}

function completeState(
  state: Record<string, unknown>,
  historyKeys: string[],
  index: number,
): Record<string, unknown> {
  const ply = Number.isInteger(state.ply) ? Number(state.ply) : index;
  return { ...state, history: historyKeys.slice(0, Math.max(1, ply + 1)) };
}

async function validateContext(
  raw: unknown,
  input: LocalAnalysisInput,
  persisted = false,
): Promise<ContextPayload> {
  if (
    !raw ||
    typeof raw !== 'object' ||
    (raw as ContextPayload).schema !== 1 ||
    typeof (raw as ContextPayload).game_id !== 'string' ||
    !Array.isArray((raw as ContextPayload).states) ||
    (raw as ContextPayload).states.length === 0 ||
    !Number.isInteger((raw as ContextPayload).cursor) ||
    typeof (raw as ContextPayload).position_key !== 'string'
  ) {
    throw failure('integrity', 'The analysis position context is malformed', false);
  }
  const payload = raw as ContextPayload;
  if (
    payload.game_id !== input.game.id ||
    payload.version !== input.game.version ||
    payload.ruleset !== input.game.ruleset ||
    (!persisted && payload.cursor !== input.cursor)
  ) {
    throw failure('integrity', 'The analysis context does not match this request', false);
  }
  if (persisted) {
    // A persisted canonical context covers the whole authorized replay. The
    // network-response cursor must equal the requested cursor, but a restart at
    // another authorized historical position reuses the same verified context.
    if (!Number.isInteger(payload.cursor) || payload.cursor < 0) {
      throw failure('integrity', 'The persisted analysis context is malformed', false);
    }
    if (!Array.isArray(payload.position_keys) || payload.cursor >= payload.position_keys.length) {
      throw failure('integrity', 'The persisted analysis cursor is outside this replay', false);
    }
    if (payload.position_keys[payload.cursor] !== payload.position_key) {
      throw failure(
        'integrity',
        'The persisted analysis position association is inconsistent',
        false,
      );
    }
    if (input.cursor < 0 || input.cursor >= (payload.states?.length ?? 0)) {
      throw failure(
        'integrity',
        'The requested position is outside this authorized replay context',
        false,
      );
    }
  }
  if (payload.states.length > 4096) {
    throw failure('integrity', 'The analysis context is larger than the supported bound', false);
  }
  if (
    !Array.isArray(payload.history_keys) ||
    payload.history_keys.length !== payload.states.length
  ) {
    throw failure('integrity', 'The analysis history keys are malformed', false);
  }
  if (
    !Array.isArray(payload.position_keys) ||
    payload.position_keys.length !== payload.states.length ||
    payload.position_keys.some((key) => typeof key !== 'string' || key.length === 0)
  ) {
    throw failure('integrity', 'The analysis position keys are malformed', false);
  }
  if (payload.history_keys.some((key) => typeof key !== 'string' || key.length === 0)) {
    throw failure('integrity', 'The analysis history keys are malformed', false);
  }
  if (!persisted && payload.position_keys[input.cursor] !== payload.position_key) {
    throw failure('integrity', 'The analysis position key association is inconsistent', false);
  }
  const boardSize = Math.round(Math.sqrt(input.game.board.length));
  if (
    boardSize * boardSize !== input.game.board.length ||
    payload.states.length !== payload.position_keys.length
  ) {
    throw failure('integrity', 'The analysis board/context shape is invalid', false);
  }
  for (const [index, state] of payload.states.entries()) {
    if (
      !state ||
      typeof state !== 'object' ||
      !Array.isArray((state as { board?: unknown }).board) ||
      (state as { board: unknown[] }).board.length !== input.game.board.length ||
      (state as { board: unknown[] }).board.some((piece) => typeof piece !== 'string') ||
      (state as { ruleset?: unknown }).ruleset !== payload.ruleset ||
      ((state as { turn?: unknown }).turn !== 'attackers' &&
        (state as { turn?: unknown }).turn !== 'defenders') ||
      (state as { ply?: unknown }).ply !== index
    ) {
      throw failure('integrity', 'A serialized analysis position is malformed', false);
    }
    const board = (state as { board: string[] }).board;
    const expectedHistoryKey = `${(state as { turn: string }).turn}:${board.join('')}`;
    if (payload.history_keys[index] !== expectedHistoryKey) {
      throw failure('integrity', 'The analysis repetition history is inconsistent', false);
    }
  }
  const analyzed = payload.states[input.cursor] as Record<string, unknown>;
  if (
    JSON.stringify(analyzed.board) !== JSON.stringify(input.game.board) ||
    analyzed.turn !== input.game.turn ||
    Number(analyzed.ply) !== input.cursor
  ) {
    throw failure(
      'integrity',
      'The analysis context does not describe the displayed position',
      false,
    );
  }
  const canonical = completeState(analyzed, payload.history_keys, input.cursor);
  const expectedKey = payload.position_keys[input.cursor];
  if ((await canonicalDigest(canonical)) !== expectedKey) {
    throw failure('integrity', 'The analysis position identity is inconsistent', false);
  }
  const normalized = persisted
    ? { ...payload, cursor: input.cursor, position_key: expectedKey }
    : payload;
  const advisor = payload.advisor;
  if (
    advisor === null ||
    advisor === undefined ||
    typeof advisor !== 'object' ||
    !advisor.effective_config ||
    typeof advisor.effective_config !== 'object' ||
    typeof advisor.show_win_chances !== 'boolean' ||
    typeof advisor.seed_with_ply !== 'boolean' ||
    !Number.isInteger(advisor.revision) ||
    advisor.revision !== input.settings.revision
  ) {
    throw failure(
      'integrity',
      'Canonical advisor configuration or revision is missing or stale',
      false,
    );
  }
  const requested = input.settings.advisor;
  const requestedConfig = requested?.config as Record<string, unknown> | undefined;
  const effective = advisor.effective_config;
  if (
    requested &&
    ((advisor.profile_id !== undefined &&
      requested.profile_id !== undefined &&
      advisor.profile_id !== requested.profile_id) ||
      (advisor.name !== undefined &&
        requested.name !== undefined &&
        advisor.name !== requested.name) ||
      (requestedConfig?.model_id !== undefined && effective.model_id !== requestedConfig.model_id))
  ) {
    throw failure('integrity', 'The analysis advisor identity changed', false);
  }
  const normalizeAlgorithm = (value: unknown) => (value === 'alphabeta' ? 'alpha_beta' : value);
  if (
    requestedConfig?.algorithm !== undefined &&
    normalizeAlgorithm(effective.algorithm) !== normalizeAlgorithm(requestedConfig.algorithm)
  ) {
    throw failure('integrity', 'The analysis advisor algorithm changed', false);
  }
  if (!payload.execution || typeof payload.execution !== 'object') {
    throw failure(
      'integrity',
      'The canonical analysis execution-policy projection is missing',
      false,
    );
  }
  {
    const next = executionPolicy(payload.execution, input.policy);
    if (!policiesEqual(next, input.policy)) {
      throw failure(
        'disabled',
        'The analysis execution policy changed. Retry analysis.',
        false,
        'policy-changed',
        true,
      );
    }
  }
  return normalized;
}

function contextFromPayload(
  payload: ContextPayload,
  scope: string,
  account: string | null,
  basePath: string,
): CachedContext {
  const bytes = new TextEncoder().encode(JSON.stringify(payload)).length;
  return {
    states: payload.states,
    historyKeys: payload.history_keys ?? [],
    positionKey: payload.position_key,
    positionKeys: payload.position_keys ?? [payload.position_key],
    advisor: payload.advisor ?? null,
    version: payload.version,
    scope,
    bytes,
    verifiedPositions: new Set<number>(),
    payload,
    account,
    basePath,
  };
}

function trimLeases(): void {
  while (contextLeases.size > 128) {
    const oldest = contextLeases.keys().next().value;
    if (oldest === undefined) break;
    contextLeases.delete(oldest);
  }
  while (modelLeases.size > 16) {
    const oldest = modelLeases.keys().next().value;
    if (oldest === undefined) break;
    modelLeases.delete(oldest);
  }
  while (lastProviders.size > 16) {
    const oldest = lastProviders.keys().next().value;
    if (oldest === undefined) break;
    lastProviders.delete(oldest);
  }
}

function cacheContext(
  key: string,
  context: CachedContext,
  persistEpoch: number | null = null,
): void {
  const existing = contexts.get(key);
  if (existing) {
    contextBytes -= existing.bytes;
    contexts.delete(key);
  }
  if (context.bytes > CONTEXT_BYTE_LIMIT) {
    // A single oversized context is usable for this request but never retained
    // in either the byte-bounded cache or its authorization registry.
    contextLeases.delete(key);
    return;
  }
  contexts.set(key, context);
  contextBytes += context.bytes;
  while (contexts.size > CONTEXT_LIMIT || contextBytes > CONTEXT_BYTE_LIMIT) {
    const oldest = contexts.keys().next().value;
    if (oldest === undefined || oldest === key) break;
    const removed = contexts.get(oldest);
    if (removed) contextBytes -= removed.bytes;
    contexts.delete(oldest);
    contextLeases.delete(oldest);
  }
  if (context.account && persistEpoch !== null) {
    // Persist the canonical context for restart recovery. A failure is optional
    // storage degradation, never a reason to fail the online request. The epoch
    // captured before the online authorization commits only while the account
    // session is current, so a delayed write cannot resurrect a revoked grant.
    // The promise is tracked so grant issuance can verify the committed context.
    contextPersistence = persistence
      .saveContext(
        {
          key,
          account: context.account,
          gameId: String(context.payload.game_id),
          basePath: context.basePath,
          version: context.version,
          revision: Number(context.advisor?.revision ?? 0),
          cursor: context.payload.cursor,
          positionKey: context.positionKey,
          payload: context.payload,
        },
        { expectedEpoch: persistEpoch, protect: new Set(contexts.keys()) },
      )
      .catch(() => undefined);
  }
}

function subscribe(request: SharedContextRequest, signal: AbortSignal): Promise<CachedContext> {
  if (signal.aborted) {
    return Promise.reject(failure('cancelled', 'Analysis was cancelled', false, 'cancelled'));
  }
  request.consumers.add(signal);
  return new Promise<CachedContext>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      cleanup();
      request.consumers.delete(signal);
      if (request.consumers.size === 0) request.controller.abort();
      reject(failure('cancelled', 'Analysis was cancelled', false, 'cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    request.promise.then(
      (value) => {
        cleanup();
        request.consumers.delete(signal);
        resolve(value);
      },
      (error) => {
        cleanup();
        request.consumers.delete(signal);
        reject(error);
      },
    );
  });
}

async function ensureContext(
  input: LocalAnalysisInput,
  offline: boolean,
  expectedGeneration: number,
  force = false,
): Promise<{ context: CachedContext; fromNetwork: boolean }> {
  const key = scopeKey(input);
  // A forced revalidation fetches fresh authorization but keeps the previous
  // prepared context until the replacement genuinely succeeds. An unreachable
  // origin must not erase an otherwise valid warm position.
  const cached = contexts.get(key);
  if (cached && !force) return { context: cached, fromNetwork: false };
  if (offline) {
    const stored = await persistence.loadContext(
      key,
      input.accountId,
      input.basePath,
      input.game.id,
      input.game.version,
      input.settings.revision,
    );
    if (!stored) {
      throw failure(
        'offline',
        'This position was not prepared for offline analysis',
        false,
        'offline-context-missing',
      );
    }
    const payload = await validateContext(stored.payload, input, true);
    assertGeneration(expectedGeneration);
    const context = contextFromPayload(payload, key, input.accountId, input.basePath);
    cacheContext(key, context, null);
    return { context, fromNetwork: false };
  }
  const requestKey = `${key}:${force ? 'revalidated' : 'initial'}`;
  let shared = contextRequests.get(requestKey);
  if (!shared || shared.generation !== expectedGeneration || shared.controller.signal.aborted) {
    const controller = new AbortController();
    const promise = (async () => {
      const path =
        input.basePath === '/history/online'
          ? `/api/history/online/${input.game.id}/analysis-context?cursor=${input.cursor}&version=${input.game.version}&revision=${input.settings.revision}`
          : `/api/games/${input.game.id}/analysis-context?cursor=${input.cursor}&version=${input.game.version}&revision=${input.settings.revision}`;
      const epoch = input.accountId ? await persistence.accountEpoch(input.accountId) : null;
      const raw = await fetchJson(path, controller.signal);
      if (controller.signal.aborted) {
        throw failure('cancelled', 'Analysis was cancelled', false, 'cancelled');
      }
      const payload = await validateContext(raw, input);
      assertGeneration(expectedGeneration);
      const context = contextFromPayload(payload, key, input.accountId, input.basePath);
      cacheContext(key, context, epoch);
      return context;
    })();
    shared = {
      key: requestKey,
      generation: expectedGeneration,
      controller,
      consumers: new Set(),
      promise,
    };
    contextRequests.set(requestKey, shared);
    promise.then(
      () => {
        if (contextRequests.get(requestKey) === shared) contextRequests.delete(requestKey);
      },
      () => {
        if (contextRequests.get(requestKey) === shared) contextRequests.delete(requestKey);
      },
    );
  }
  return { context: await subscribe(shared, input.signal), fromNetwork: true };
}

function policySignature(policy: ExecutionPolicy): string {
  return JSON.stringify({
    mode: policy.mode,
    browserExecution: policy.browserExecution,
    serverComputation: policy.serverComputation,
    fallback: policy.fallback,
    webgpu: policy.webgpu,
    offline: policy.offlineAuthorizationSeconds,
    limits: policy.limits,
  });
}

function contextLeaseValid(
  input: LocalAnalysisInput,
  runtimeId: string,
  storageGeneration: number,
): boolean {
  const lease = contextLeases.get(scopeKey(input));
  return Boolean(
    lease &&
      lease.account === input.accountId &&
      lease.gameId === input.game.id &&
      lease.version === input.game.version &&
      lease.revision === input.settings.revision &&
      lease.policyMode === input.policy.mode &&
      lease.offlineSeconds === input.policy.offlineAuthorizationSeconds &&
      lease.runtimeId === runtimeId &&
      lease.storageGeneration === storageGeneration &&
      now() < lease.expiresAt,
  );
}

function modelLeaseValid(
  input: LocalAnalysisInput,
  model: ModelManifest,
  runtimeId: string,
  storageGeneration: number,
): boolean {
  const lease = modelLeases.get(
    `${input.accountId ?? ''}:${model.publicationId}:${model.onnxSha256}`,
  );
  return Boolean(
    lease &&
      lease.account === input.accountId &&
      lease.sha256 === model.onnxSha256 &&
      lease.publicationId === model.publicationId &&
      lease.runtimeId === runtimeId &&
      lease.storageGeneration === storageGeneration &&
      now() < lease.expiresAt,
  );
}

async function offlineStorageGeneration(expected?: number): Promise<number | null> {
  const policy = await analysisStoragePolicy();
  if (!policy) return null;
  if (policy.retired || (expected !== undefined && expected !== policy.generation)) {
    throw failure(
      'disabled',
      'The deployment retired this browser analysis authorization',
      false,
      policy.retired ? 'offline-storage-retired' : 'offline-storage-superseded',
      true,
    );
  }
  return policy.generation;
}

function offlineStorageRetired(error: LocalAnalysisError): boolean {
  return error.code === 'offline-storage-retired' || error.code === 'offline-storage-superseded';
}

async function ensureModels(
  api: BrowserAnalysisApi,
  input: LocalAnalysisInput,
  offline: boolean,
  expectedGeneration: number,
): Promise<ModelManifest[]> {
  if (
    modelCache &&
    modelCache.account === input.accountId &&
    modelCache.generation === expectedGeneration
  ) {
    if (offline || now() - modelCache.at < MODEL_CACHE_MS) return modelCache.models;
  }
  if (offline) {
    const models = await api.listModels({
      signal: input.signal,
      offline: true,
      account: input.accountId,
    });
    assertGeneration(expectedGeneration);
    modelCache = {
      account: input.accountId,
      generation: expectedGeneration,
      at: now(),
      models,
    };
    return models;
  }
  const models = await api.listModels({ signal: input.signal, account: input.accountId });
  assertGeneration(expectedGeneration);
  modelCache = {
    account: input.accountId,
    generation: expectedGeneration,
    at: now(),
    models,
  };
  return models;
}

function numeric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function effectiveAlgorithm(config: Record<string, unknown>): AnalysisAlgorithm | null {
  if (config.algorithm === 'baseline' || config.algorithm === 'shield_maiden')
    return config.algorithm;
  if (config.algorithm === 'mcts' && !config.model_id) return 'mcts';
  if (config.algorithm === 'alpha_beta' || config.algorithm === 'alphabeta') return 'jarl';
  if (
    (config.algorithm === 'neural' || config.algorithm === 'mcts') &&
    (config.search_wrapper ?? 'mcts') === 'mcts' &&
    Boolean(config.model_id)
  ) {
    return 'neural_mcts';
  }
  return null;
}

const BASE_CONFIG_FIELDS = new Set(['algorithm', 'seed', 'time_limit', 'evaluation']);
const MAIDEN_CONFIG_FIELDS = new Set([...BASE_CONFIG_FIELDS, 'heuristic_version']);
const JARL_CONFIG_FIELDS = new Set([
  ...BASE_CONFIG_FIELDS,
  'heuristic',
  'depth',
  'search',
  'heuristic_version',
]);
const MCTS_CONFIG_FIELDS = new Set([
  ...BASE_CONFIG_FIELDS,
  'iterations',
  'rollout_depth',
  'exploration',
  'temperature',
  'heuristic',
]);
const NEURAL_CONFIG_FIELDS = new Set([...MCTS_CONFIG_FIELDS, 'search_wrapper', 'model_id']);

function rejectUnsupportedConfig(config: Record<string, unknown>, allowed: Set<string>): void {
  for (const key of Object.keys(config)) {
    if (!allowed.has(key) && config[key] !== undefined && config[key] !== null) {
      throw failure(
        'unsupported-agent',
        `Unsupported local analysis setting: ${key}`,
        true,
        'unsupported-setting',
      );
    }
  }
}

function canonicalNumber(
  config: Record<string, unknown>,
  field: string,
  bounds: { min: number; max: number; integer?: boolean; unsupported?: boolean },
): number {
  const value = config[field];
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    (bounds.integer === true && !Number.isInteger(value))
  ) {
    throw failure(
      'integrity',
      `Canonical analysis setting ${field} is missing or malformed`,
      false,
      'canonical-config',
    );
  }
  if (value < bounds.min || value > bounds.max) {
    throw failure(
      bounds.unsupported === false ? 'integrity' : 'unsupported-budget',
      `The requested analysis setting ${field} is outside the supported local range`,
      bounds.unsupported !== false,
      bounds.unsupported === false ? 'canonical-config' : 'local-budget',
    );
  }
  return value;
}

function canonicalSeed(config: Record<string, unknown>): number {
  const seed = config.seed;
  if (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw failure(
      'integrity',
      'Canonical analysis seed is missing or invalid',
      false,
      'canonical-config',
    );
  }
  return seed;
}

function seedForState(
  config: Record<string, unknown>,
  state: Record<string, unknown>,
  seedWithPly: boolean,
): number {
  return (canonicalSeed(config) + (seedWithPly ? Number(state.ply ?? 0) : 0)) >>> 0;
}

// analyze_position always selects the strongest suggestion, independently of
// the sampling temperature used when the same agent plays a move.
function validatePlayTemperature(config: Record<string, unknown>) {
  if (config.temperature !== undefined)
    canonicalNumber(config, 'temperature', { min: 0, max: 5, unsupported: false });
}

function classicalSettings(
  algorithm: Exclude<AnalysisAlgorithm, 'neural_mcts'>,
  config: Record<string, unknown>,
  state: Record<string, unknown>,
  seedWithPly: boolean,
) {
  const fields = {
    jarl: JARL_CONFIG_FIELDS,
    baseline: BASE_CONFIG_FIELDS,
    shield_maiden: MAIDEN_CONFIG_FIELDS,
    mcts: MCTS_CONFIG_FIELDS,
  };
  rejectUnsupportedConfig(config, fields[algorithm]);
  if (config.evaluation !== 'heuristic') {
    throw failure(
      'integrity',
      'Canonical classical evaluation mode is invalid',
      false,
      'canonical-config',
    );
  }
  const settings: Record<string, unknown> = {
    time_limit: canonicalNumber(config, 'time_limit', {
      min: 0.01,
      max: LIMITS.maxClassicalBudgetSeconds,
    }),
    seed: seedForState(config, state, seedWithPly),
  };
  if (algorithm === 'baseline') return settings;
  if (algorithm === 'shield_maiden') {
    settings.heuristic_version = canonicalNumber(config, 'heuristic_version', {
      min: 1,
      max: 1,
      integer: true,
    });
    return settings;
  }
  if (
    config.heuristic !== undefined &&
    (typeof config.heuristic !== 'string' ||
      !['shield_maiden', 'shield_bearer'].includes(config.heuristic))
  ) {
    throw failure('integrity', 'Canonical search heuristic is invalid', false, 'canonical-config');
  }
  if (algorithm === 'mcts') {
    validatePlayTemperature(config);
    return {
      ...settings,
      heuristic: config.heuristic,
      iterations: canonicalNumber(config, 'iterations', {
        min: 1,
        max: LIMITS.maxClassicalIterations,
        integer: true,
      }),
      rollout_depth: canonicalNumber(config, 'rollout_depth', { min: 0, max: 50, integer: true }),
      exploration: canonicalNumber(config, 'exploration', { min: 0, max: 10, unsupported: false }),
      temperature: 0,
    };
  }
  if (
    config.search !== undefined &&
    config.search !== null &&
    (typeof config.search !== 'object' || Array.isArray(config.search))
  ) {
    throw failure(
      'integrity',
      'Canonical Jarl search settings are invalid',
      false,
      'canonical-config',
    );
  }
  settings.depth = canonicalNumber(config, 'depth', { min: 1, max: 5, integer: true });
  if (typeof config.heuristic === 'string') settings.heuristic = config.heuristic;
  if (config.search && typeof config.search === 'object') settings.search = config.search;
  return settings;
}

function neuralSettings(
  config: Record<string, unknown>,
  state: Record<string, unknown>,
  seedWithPly: boolean,
) {
  rejectUnsupportedConfig(config, NEURAL_CONFIG_FIELDS);
  // Historical model-backed MCTS records include the classical default heuristic.
  if (
    config.heuristic !== undefined &&
    (config.algorithm !== 'mcts' ||
      (config.heuristic !== 'shield_bearer' && config.heuristic !== 'shield_maiden'))
  ) {
    throw failure('integrity', 'Invalid neural advisor heuristic', false, 'canonical-config');
  }
  if ((config.search_wrapper ?? 'mcts') !== 'mcts') {
    throw failure(
      'unsupported-agent',
      'The requested neural search wrapper is not available locally',
      true,
      'unsupported-agent',
    );
  }
  if (config.evaluation !== 'neural' || typeof config.model_id !== 'string' || !config.model_id) {
    throw failure(
      'integrity',
      'Canonical neural model identity is missing or malformed',
      false,
      'canonical-config',
    );
  }
  const iterations = canonicalNumber(config, 'iterations', {
    min: 1,
    max: LIMITS.maxSimulations,
    integer: true,
  });
  const seconds = canonicalNumber(config, 'time_limit', { min: 0.05, max: 10 });
  const exploration = canonicalNumber(config, 'exploration', {
    min: 0,
    max: 10,
    unsupported: false,
  });
  canonicalSeed(config);
  if (config.rollout_depth !== undefined) {
    canonicalNumber(config, 'rollout_depth', { min: 0, max: 50, integer: true });
  }
  validatePlayTemperature(config);
  return {
    iterations,
    time_limit: seconds,
    seed: seedForState(config, state, seedWithPly),
    exploration,
  };
}

function providerCacheKey(
  model: ModelManifest,
  accountId: string | null,
  runtimeId: string,
): string {
  return `${accountId ?? ''}:${model.publicationId}:${model.onnxSha256}:${runtimeId}`;
}

function rememberProvider(key: string, provider: 'wasm' | 'webgpu'): void {
  lastProviders.delete(key);
  lastProviders.set(key, provider);
  while (lastProviders.size > 16) {
    const oldest = lastProviders.keys().next().value;
    if (oldest === undefined) break;
    lastProviders.delete(oldest);
  }
}

function providerFor(
  input: LocalAnalysisInput,
  model: ModelManifest | null,
  runtimeId: string,
): 'wasm' | 'webgpu' {
  if (!model || !input.policy.webgpu) return 'wasm';
  const previous = lastProviders.get(providerCacheKey(model, input.accountId, runtimeId));
  if (previous) return previous;
  return typeof navigator !== 'undefined' && Boolean((navigator as { gpu?: unknown }).gpu)
    ? 'webgpu'
    : 'wasm';
}

async function runWithProvider(
  api: BrowserAnalysisApi,
  input: LocalAnalysisInput,
  request: Parameters<BrowserAnalysisApi['runSearch']>[0],
  provider: 'wasm' | 'webgpu',
  offline: boolean,
  model: ModelManifest | null,
): Promise<{ result: SearchResult; provider: 'wasm' | 'webgpu' }> {
  const attempt = (next: 'wasm' | 'webgpu') =>
    api.runSearch(
      { ...request, provider: model ? next : undefined },
      {
        signal: input.signal,
        offline: offline ? { accountId: input.accountId ?? '' } : undefined,
      },
    );
  try {
    return { result: await attempt(provider), provider };
  } catch (error) {
    const classified = classify(error);
    if (
      provider === 'webgpu' &&
      (classified.code === 'capability-missing' ||
        (!offline &&
          (classified.category === 'browser-unsupported' ||
            classified.category === 'initialization')))
    ) {
      return { result: await attempt('wasm'), provider: 'wasm' };
    }
    throw classified;
  }
}

function valueForSide(state: Record<string, unknown>, value: number): number {
  return state.turn === 'defenders' ? value : -value;
}

function adaptReport(
  input: LocalAnalysisInput,
  context: CachedContext,
  result: SearchResult,
  config: Record<string, unknown>,
  offline: boolean,
): LocalAnalysisOutcome {
  const state = context.states[input.cursor] as Record<string, unknown> | undefined;
  if (!state) {
    throw failure('integrity', 'The analyzed position is unavailable', false);
  }
  const raw = result.analysis;
  const value = numeric(raw.value);
  const source = raw.source;
  const sources = new Set([
    'heuristic',
    'mcts_rollout',
    'neural_value',
    'neural_search',
    'terminal',
  ]);
  if (
    value === null ||
    value < -1 ||
    value > 1 ||
    typeof source !== 'string' ||
    !sources.has(source)
  ) {
    throw failure('integrity', 'The local analysis result is inconsistent', false);
  }
  let best: Move | null = null;
  if (raw.best_move && typeof raw.best_move === 'object') {
    const move = raw.best_move as { source?: unknown; target?: unknown };
    if (
      !Number.isInteger(move.source) ||
      !Number.isInteger(move.target) ||
      Number(move.source) < 0 ||
      Number(move.target) < 0 ||
      Number(move.source) >= input.game.board.length ||
      Number(move.target) >= input.game.board.length
    ) {
      throw failure('integrity', 'The local best move is malformed', false);
    }
    best = { source: Number(move.source), target: Number(move.target) };
  }
  const advisor = input.settings.advisor;
  if (!advisor) throw failure('unsupported-agent', 'No advisor is selected', false);
  const showChances = context.advisor?.show_win_chances ?? true;
  const current = valueForSide(state, value);
  const evaluation: AgentEvaluation = {
    rune: advisor.rune,
    agent_id: 'advisor',
    name: advisor.name,
    role: 'advisor',
    profile_id: advisor.profile_id,
    profile_name: advisor.profile_name,
    model_name: advisor.model_name,
    config: { ...config, ...result.settings } as AgentEvaluation['config'],
    source: source as AgentEvaluation['source'],
    value,
    win_probability: showChances ? Math.max(0, Math.min(1, (current + 1) / 2)) : null,
    estimated: source !== 'terminal',
    calibrated: source === 'terminal',
    best_move: best,
  };
  if (!showChances) delete (evaluation as { value?: number }).value;
  const numbers = [
    'completed_depth',
    'simulations',
    'searched_moves',
    'nodes',
    'evaluations',
    'cutoffs',
    'transposition_hits',
    'symmetry_moves_skipped',
  ] as const;
  for (const key of numbers) {
    if (Number.isInteger(raw[key])) {
      (evaluation as unknown as Record<string, unknown>)[key] = raw[key];
    }
  }
  evaluation.search_seed = Number(result.settings.seed ?? config.seed ?? 0);
  return {
    report: {
      cursor: input.cursor,
      ply: Number(state.ply ?? input.game.ply),
      side_to_move: (state.turn === 'defenders' ? 'defenders' : 'attackers') as Side,
      position_key: context.positionKeys[input.cursor] ?? context.positionKey,
      created_at: new Date().toISOString(),
      evaluations: [evaluation],
      hint: best ? { agent_id: 'advisor', move: best } : null,
      status: 'complete',
      advisor_revision: input.settings.revision,
    },
    evidence: result.evidence,
    provider: result.evidence.requestedProvider ?? 'wasm',
    offline,
    model: result.model,
    fromCache: false,
  };
}

function searchState(context: CachedContext, cursor: number): Record<string, unknown> {
  const state = context.states[cursor];
  if (!state) throw failure('integrity', 'The analyzed position is unavailable', false);
  const history = context.historyKeys.slice(0, Math.max(1, Number(state.ply ?? 0) + 1));
  return { ...state, history };
}

async function validateCachedPosition(
  input: LocalAnalysisInput,
  context: CachedContext,
): Promise<Record<string, unknown>> {
  const state = context.states[input.cursor];
  const expectedKey = context.positionKeys[input.cursor];
  if (
    !state ||
    !expectedKey ||
    state.ply !== input.cursor ||
    state.turn !== input.game.turn ||
    context.advisor?.revision !== input.settings.revision ||
    JSON.stringify(state.board) !== JSON.stringify(input.game.board)
  ) {
    throw failure(
      'integrity',
      'The cached analysis position does not match the requested position',
      false,
    );
  }
  const history = context.historyKeys.slice(0, Math.max(1, input.cursor + 1));
  if (
    history.length !== Math.max(1, input.cursor + 1) ||
    history[history.length - 1] !== `${state.turn}:${(state.board as string[]).join('')}`
  ) {
    throw failure('integrity', 'The cached repetition history is inconsistent', false);
  }
  if (!context.verifiedPositions.has(input.cursor)) {
    const canonical = completeState(state, context.historyKeys, input.cursor);
    if ((await canonicalDigest(canonical)) !== expectedKey) {
      throw failure('integrity', 'The cached analysis position identity is inconsistent', false);
    }
    context.verifiedPositions.add(input.cursor);
  }
  return state;
}

async function validateResultIdentity(
  algorithm: AnalysisAlgorithm,
  state: Record<string, unknown>,
  result: SearchResult,
  settings: Record<string, unknown>,
  model: ModelManifest | null,
  provider: 'wasm' | 'webgpu',
): Promise<void> {
  if (result.algorithm !== algorithm) {
    throw failure('integrity', 'The local result belongs to a different advisor', false);
  }
  const identity = result.positionIdentity;
  if (typeof identity !== 'string' || !/^[a-f0-9]{64}$/.test(identity)) {
    throw failure('integrity', 'The local result has no canonical position identity', false);
  }
  const expected =
    algorithm !== 'neural_mcts'
      ? await canonicalDigest({
          state,
          settings: {
            algorithm: algorithm === 'jarl' ? 'alpha_beta' : algorithm,
            ...settings,
            ...result.settings,
          },
          protocol: 1,
        })
      : await searchIdentity(state, result.settings, model, provider);
  if (identity !== expected) {
    throw failure(
      'integrity',
      'The local result belongs to a different position or configuration',
      false,
    );
  }
}

async function grantContextSha(
  input: LocalAnalysisInput,
  context: CachedContext,
  revision: number,
): Promise<string> {
  return contextIdentityHash({
    gameId: input.game.id,
    version: input.game.version,
    ruleset: input.game.ruleset,
    revision,
    seed: context.payload.seed ?? null,
    advisor: context.payload.advisor ?? null,
    positionKeys: context.positionKeys,
  });
}

/**
 * Warm the worker-cached application assets needed by a restarted-browser
 * recovery. Assets loaded before the worker controlled the page are in the
 * browser's module cache but not in Cache Storage, so re-fetch them once through
 * the controlling worker. This runs only after a grant was persisted.
 */
interface RecoveryInventory {
  buildId: string;
  urls: string[];
}

async function loadRecoveryInventory(): Promise<RecoveryInventory | null> {
  try {
    const response = await fetch('/analysis-recovery.json', { cache: 'reload' });
    if (!response.ok) return null;
    const raw = (await response.json()) as Partial<RecoveryInventory> | null;
    if (
      !raw ||
      raw.buildId !== ANALYSIS_BUILD_ID ||
      !Array.isArray(raw.urls) ||
      raw.urls.length < 3 ||
      raw.urls.length > 256
    ) {
      return null;
    }
    const urls = [...new Set(raw.urls)];
    if (
      urls.length !== raw.urls.length ||
      urls.some(
        (url) => typeof url !== 'string' || !url.startsWith('/assets/') || url.includes('..'),
      )
    ) {
      return null;
    }
    return { buildId: raw.buildId, urls };
  } catch {
    return null;
  }
}

async function warmOfflineAssets(urls: string[]): Promise<boolean> {
  if (!urls.length || urls.length > 256) return false;
  let ready = false;
  for (let attempt = 0; attempt < 8 && !ready; attempt += 1) {
    ready = await prepareAnalysisShell();
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!ready) return false;
  try {
    const cacheName = analysisShellCacheName(ANALYSIS_BUILD_ID);
    const fetched = await Promise.all(
      urls.map(async (path) => {
        try {
          const response = await fetch(path, { cache: 'reload' });
          return response.ok && Boolean(await caches.match(path, { cacheName }));
        } catch {
          return false;
        }
      }),
    );
    return fetched.every(Boolean);
  } catch {
    return false;
  }
}

async function issueOfflineGrant(
  input: LocalAnalysisInput,
  context: CachedContext,
  runtimeId: string,
  revision: number,
  model: ModelManifest | null,
  storageGeneration: number | null | undefined,
): Promise<{ expiresAt: number } | null> {
  if (!input.accountId || storageGeneration === null) return null;
  if (!(await persistence.available())) return null;
  if ((await awaitOfflineInvalidation(input.accountId, input.signal)) !== 'settled') return null;
  const scope = grantKey(
    input.accountId,
    input.basePath,
    input.game.id,
    input.game.version,
    revision,
    runtimeId,
    model,
  );
  if (offlineGlobalDenied(input.accountId)) return null;
  await contextPersistence;
  if (input.signal.aborted) return null;
  const epoch = await persistence.accountEpoch(input.accountId);
  // The canonical context must be committed against the current epoch. A newer
  // invalidation during preparation deletes it (or fails its epoch guard), in
  // which case no grant or readiness claim may be issued for it.
  const persistedContext = await persistence.loadContext(
    scopeKey(input),
    input.accountId,
    input.basePath,
    input.game.id,
    input.game.version,
    input.settings.revision,
  );
  if (!persistedContext || persistedContext.epoch !== epoch) return null;
  if (model && typeof persistence.loadModelCatalog === 'function') {
    const catalogue = await persistence.loadModelCatalog(input.accountId);
    const present = (catalogue ?? []).some(
      (entry) => (entry as { onnx_sha256?: unknown } | null)?.onnx_sha256 === model.onnxSha256,
    );
    if (!present) return null;
  }
  // A fresh online context can repair storage without extending an applicable
  // authorization. Revalidate the retained signature against that context.
  const retained = await restoreOfflineGrant(input, context, runtimeId, revision, model);
  if (retained) return retained;
  const denialVersion = offlineDenialVersion(input.accountId, scope);
  let stored;
  try {
    stored = await requestOfflineGrant(
      {
        account: input.accountId,
        gameId: input.game.id,
        basePath: input.basePath,
        version: input.game.version,
        cursor: input.cursor,
        revision,
        runtimeId,
        model,
        epoch,
        storageGeneration,
      },
      input.signal,
      persistence,
      offlineClock,
    );
  } catch (error) {
    if (error instanceof OfflineGrantVerificationError) {
      // A response that claims authorization but fails its own signature or
      // binding is an integrity failure, not optional-readiness degradation.
      invalidateAnalysisAuthorization(input.accountId, 'local', undefined, scope);
      throw failure('integrity', error.message, false, error.code);
    }
    if (error instanceof ApiError) {
      const code = error.code ?? '';
      if (error.status === 401 || error.status === 403 || code === 'analysis_unauthorized') {
        invalidateAnalysisAuthorization(input.accountId, 'local', undefined, scope);
        throw failure(
          'unauthorized',
          'The server denied offline analysis authorization',
          false,
          code || 'analysis_unauthorized',
        );
      }
      if (
        code === 'analysis_context_stale' ||
        code === 'analysis_revision_stale' ||
        code === 'analysis_not_enabled' ||
        code === 'analysis_context_invalid'
      ) {
        // A deleted replay, changed revision or inaccessible game invalidates
        // that account's affected persisted context and grants.
        invalidateAnalysisAuthorization(input.accountId, 'local', undefined, scope);
        void persistence.deleteGame(input.accountId, input.basePath, input.game.id);
        throw failure('unauthorized', 'The analysis context is no longer authorized', false, code);
      }
      if (code === 'analysis_model_not_published' || code === 'analysis_model_invalid') {
        if (model && input.accountId) {
          void persistence.deleteGrantsForModel(
            input.accountId,
            model.publicationId,
            model.onnxSha256,
          );
        }
        modelLeases.clear();
        authorizationRevision += 1;
        throw failure(
          'model-unavailable',
          'The published model is no longer authorized',
          false,
          code,
        );
      }
      if (code === 'analysis_browser_disabled') {
        invalidateAnalysisAuthorization(input.accountId, 'local', undefined, scope);
        void retireAnalysisServiceWorker();
        throw failure('disabled', 'Browser analysis was disabled by the deployment', false, code);
      }
      if (code === 'analysis_runtime_stale') {
        contextLeases.clear();
        modelLeases.clear();
        void persistence.clearGrants().catch(() => undefined);
        throw failure(
          'offline',
          'The analysis runtime changed during preparation',
          false,
          code,
          true,
        );
      }
      if (code === 'analysis_runtime_unavailable' || error.status === 429) {
        // Genuine temporary capacity or an unavailable runtime: offline
        // readiness degrades, but the online analysis result remains valid.
        return null;
      }
    }
    // Network unavailability, an aborted transfer or optional storage failure
    // is readiness degradation for a request that already succeeded.
    return null;
  }
  if (!stored) return null;
  const keys = await persistence.loadGrantKeys();
  const sha = await grantContextSha(input, context, revision);
  const payload = await validateGrantRecord(
    stored,
    {
      account: input.accountId,
      gameId: input.game.id,
      basePath: input.basePath,
      version: input.game.version,
      revision,
      runtimeId,
      ruleset: input.game.ruleset,
      contextSha256: sha,
      policy: input.policy,
      model,
      keys,
    },
    offlineClock,
  );
  if (!payload) return null;
  // A new applicable online grant supersedes the denial gate only after its
  // signature, context, policy and model bindings validate.
  clearOfflineDenial(input.accountId, scope, denialVersion);
  return { expiresAt: payload.expires_at };
}

async function restoreOfflineGrant(
  input: LocalAnalysisInput,
  context: CachedContext,
  runtimeId: string,
  revision: number,
  model: ModelManifest | null,
): Promise<{ expiresAt: number } | null> {
  if (!input.accountId) return null;
  if (!(await persistence.available())) return null;
  const key = grantKey(
    input.accountId,
    input.basePath,
    input.game.id,
    input.game.version,
    revision,
    runtimeId,
    model,
  );
  if (offlineRecoveryDenied(input.accountId)) return null;
  const stored = await persistence.loadGrant(key, input.accountId);
  if (!stored) return null;
  if (offlineRecoveryDenied(input.accountId, key)) return null;
  const keys = await persistence.loadGrantKeys();
  const sha = await grantContextSha(input, context, revision);
  const payload = await validateGrantRecord(
    stored,
    {
      account: input.accountId,
      gameId: input.game.id,
      basePath: input.basePath,
      version: input.game.version,
      revision,
      runtimeId,
      ruleset: input.game.ruleset,
      contextSha256: sha,
      policy: input.policy,
      model,
      keys,
    },
    offlineClock,
  );
  return payload ? { expiresAt: payload.expires_at } : null;
}

async function localAttempt(
  input: LocalAnalysisInput,
  offline: boolean,
  expectedGeneration: number,
  expectedPolicy: number,
): Promise<LocalAnalysisOutcome> {
  const authorizationStartedAt = Date.now();
  const authorizationAtStart = authorizationRevision;
  const assertCurrent = () => {
    assertGeneration(expectedGeneration);
    if (authorizationRevision !== authorizationAtStart) {
      throw failure(
        'unauthorized',
        'Analysis authorization was invalidated during this operation',
        false,
        'authorization-invalidated',
        true,
      );
    }
    if (policyRevision !== expectedPolicy) {
      throw failure(
        'disabled',
        'The analysis execution policy changed during local analysis',
        false,
        'policy-changed',
        true,
      );
    }
  };
  const observedOfflineGeneration = offline
    ? await offlineStorageGeneration(contextLeases.get(scopeKey(input))?.storageGeneration)
    : null;
  if (!offline && input.accountId) {
    // Retry a previously failed authentication invalidation *before* any fresh
    // account-scoped context, catalogue or grant is captured or persisted. The
    // pass starts synchronously and stays owned by the registry; this caller
    // may cancel its wait without claiming settlement.
    const reconciliation = reconcileAccountAuthorization(input.accountId).catch(() => -1);
    const wait = await awaitOfflineInvalidation(input.accountId, input.signal);
    if (wait === 'cancelled') {
      throw failure('cancelled', 'Analysis was cancelled', false, 'cancelled');
    }
    if (wait === 'settled') await reconciliation;
    // A timeout proceeds with online execution only; fresh grant issuance will
    // refuse persistence/readiness while the invalidation remains unresolved.
    assertCurrent();
  }
  const api = await getRuntime(input.accountId, expectedGeneration);
  assertCurrent();
  // The worker only serves verified runtime assets and a cached shell after a
  // browser restart. Online analysis is unaffected when registration is
  // unavailable; a genuine offline start must wait for it, otherwise preparation
  // proceeds in the background without blocking the request.
  if (offline) {
    // A cold offline start (including browser-restart recovery) relies on the
    // worker for every runtime asset and for the application shell. Warm offline
    // execution in an already initialized process does not, and must keep
    // working in environments without a service worker. Registration without
    // actual page control is not proof of cached delivery: a cold start fails
    // closed unless control and shell readiness are confirmed.
    const status = api.status();
    const warm = status.state === 'ready' || status.state === 'searching';
    if (warm) {
      void prepareAnalysisShell();
    } else if (!(await prepareAnalysisShell())) {
      throw failure(
        'offline',
        'Offline analysis resources are not ready in this browser',
        false,
        'offline-worker-unavailable',
        true,
      );
    }
  } else {
    // Ensure the worker controls the page (and can receive the manifest pins)
    // before runtime verification, otherwise a later offline restart would have
    // no trusted pins for cached executable delivery.
    await prepareAnalysisShell();
  }
  const storageGeneration = offline
    ? observedOfflineGeneration
    : typeof navigator !== 'undefined' && 'serviceWorker' in navigator
      ? await activeAnalysisStorageGeneration()
      : undefined;
  const leaseGeneration =
    storageGeneration ??
    (offline ? contextLeases.get(scopeKey(input))?.storageGeneration : undefined) ??
    analysisControllerStorageGeneration() ??
    0;
  assertCurrent();
  assertCurrent();
  const stage = (value: LocalAnalysisStage) => input.onStage?.(value);
  stage('preparing');
  stage('initializing');
  const requireReady = (status: {
    state: string;
    runtimeId?: string | null;
    error?: { message?: string; code?: string; retryable?: boolean } | null;
  }): string => {
    if (status.state === 'disabled') {
      throw failure('disabled', 'Browser analysis is disabled', false, 'disabled');
    }
    if (status.state === 'unavailable') {
      throw failure(
        'browser-unsupported',
        status.error?.message ?? 'The browser analysis runtime is unavailable',
        true,
        status.error?.code ?? 'runtime-missing',
        true,
      );
    }
    if (status.state === 'error') {
      throw failure(
        'initialization',
        status.error?.message ?? 'The browser analysis runtime failed',
        true,
        status.error?.code ?? 'initialization-failed',
        true,
      );
    }
    if (status.state === 'initializing' || status.state === 'searching') {
      // A healthy runtime busy with compatible work is not unsupported and must
      // never trigger a server fallback merely because it is occupied.
      throw failure('busy', 'The browser analysis runtime is busy', false, 'runtime-busy', true);
    }
    if (status.state !== 'ready') {
      throw failure('integrity', 'The browser analysis runtime state is invalid', false);
    }
    return status.runtimeId ?? api.status().runtimeId ?? '';
  };
  let runtimeId = requireReady(await api.initialize({ signal: input.signal, offline }));
  assertCurrent();

  let context: CachedContext;
  let freshAuthorization = false;
  if (!offline) {
    const stale =
      onlineValidationRequired ||
      now() - lastOnlineValidationAt > input.policy.offlineAuthorizationSeconds * 1000 ||
      !contextLeaseValid(input, runtimeId, leaseGeneration);
    if (stale) {
      await api.availability({ signal: input.signal });
      assertCurrent();
      const revalidated = api.status();
      if (String(revalidated.runtimeId ?? '') !== runtimeId || revalidated.state !== 'ready') {
        runtimeId = requireReady(await api.initialize({ signal: input.signal }));
        assertCurrent();
      }
      ({ context } = await ensureContext(input, false, expectedGeneration, true));
      assertCurrent();
      freshAuthorization = true;
    } else {
      ({ context } = await ensureContext(input, false, expectedGeneration));
      assertCurrent();
    }
    if (freshAuthorization) {
      assertCurrent();
      if (input.accountId) {
        api.noteOnlineAuthorization(
          input.accountId,
          input.policy.offlineAuthorizationSeconds,
          authorizationStartedAt + input.policy.offlineAuthorizationSeconds * 1000,
        );
      }
      contextLeases.set(scopeKey(input), {
        account: input.accountId,
        gameId: input.game.id,
        version: input.game.version,
        revision: input.settings.revision,
        policyMode: input.policy.mode,
        offlineSeconds: input.policy.offlineAuthorizationSeconds,
        runtimeId,
        storageGeneration: leaseGeneration,
        expiresAt: authorizationStartedAt + input.policy.offlineAuthorizationSeconds * 1000,
      });
      lastOnlineValidationAt = now();
      onlineValidationRequired = false;
      trimLeases();
    }
  } else {
    ({ context } = await ensureContext(input, true, expectedGeneration));
    assertCurrent();
  }

  const advisor = input.settings.advisor;
  if (!advisor) throw failure('unsupported-agent', 'No advisor is selected', false);
  const effectiveConfig = context.advisor?.effective_config;
  if (!effectiveConfig) {
    throw failure('integrity', 'Canonical advisor configuration is unavailable', false);
  }
  const seedWithPly = context.advisor?.seed_with_ply === true;
  let state = searchState(context, input.cursor);
  state = { ...(await validateCachedPosition(input, context)), history: state.history };
  assertCurrent();
  const algorithm = effectiveAlgorithm(effectiveConfig);
  if (!algorithm) {
    throw failure(
      'unsupported-agent',
      'The selected agent is not available in local execution',
      true,
      'unsupported-agent',
    );
  }
  if (algorithm !== 'neural_mcts' && (effectiveConfig.model_id || effectiveConfig.search_wrapper)) {
    throw failure(
      'unsupported-agent',
      'This classical advisor cannot use neural settings',
      true,
      'unsupported-agent',
    );
  }

  let settings: Record<string, unknown>;
  let model: ModelManifest | null = null;
  let provider: 'wasm' | 'webgpu' = 'wasm';
  let fromCache = true;

  if (algorithm !== 'neural_mcts') {
    settings = classicalSettings(algorithm, effectiveConfig, state, seedWithPly);
  } else {
    settings = neuralSettings(effectiveConfig, state, seedWithPly);
    const models = await ensureModels(api, input, offline, expectedGeneration);
    assertCurrent();
    const requestedId = String(effectiveConfig.model_id);
    model =
      models.find(
        (candidate) =>
          candidate.ruleset === input.game.ruleset &&
          candidate.boardSize === input.game.size &&
          candidate.registeredModelIds.includes(requestedId),
      ) ?? null;
    if (!model) {
      throw failure(
        'model-unavailable',
        'No compatible published model is available for the selected model',
        true,
        'model-not-published',
      );
    }
    provider = providerFor(input, model, runtimeId);
    if (!api.modelReady(model, provider) && !offline) {
      stage('downloading');
      const downloaded = await api.downloadModel(model, {
        signal: input.signal,
        onProgress: input.onDownloadProgress,
      });
      assertCurrent();
      fromCache = downloaded.fromCache;
      stage('loading-model');
    }
    if (freshAuthorization) {
      assertCurrent();
    }
  }

  {
    const revision = Number(context.advisor?.revision ?? input.settings.revision);
    lastAuthorizationScope = input.accountId
      ? grantKey(
          input.accountId,
          input.basePath,
          input.game.id,
          input.game.version,
          revision,
          runtimeId,
          model,
        )
      : null;
  }
  // Persistent authorization is verified only after the exact algorithm/model
  // is known. Offline execution never renews it; online issuance replaces the
  // previous grant only after a genuine successful context read.
  if (!offline) {
    // Healthy-runtime promotion is idempotent and rate-limited internally; a
    // previous optional-preparation failure can be retried without rebuilding.
    await api.promoteOfflineReadiness({ signal: input.signal }).catch(() => false);
    assertCurrent();
    // Recovery-shell repair is independent of grant issuance. At a bounded
    // online point, reconcile mandatory chunks and the persisted readiness
    // record without extending authorization.
    if (
      storageGeneration !== null &&
      Date.now() - lastRecoveryRepair > 300_000 &&
      input.accountId
    ) {
      lastRecoveryRepair = Date.now();
      const inventory = await loadRecoveryInventory();
      if (inventory) {
        const shellReady = await warmOfflineAssets(inventory.urls);
        const mandatoryPublished =
          shellReady && (await setMandatoryRecoveryAssets(ANALYSIS_BUILD_ID, inventory.urls));
        let graphReady = mandatoryPublished;
        if (graphReady) {
          try {
            await import('./recovery');
            await import('../OfflineRecoveryEntry');
          } catch {
            graphReady = false;
          }
          if (graphReady) graphReady = await warmOfflineAssets(inventory.urls);
        }
        await persistence.saveRuntimeReadiness(
          runtimeId,
          'recovery',
          inventory.urls.length,
          graphReady,
          inventory.urls,
          ANALYSIS_BUILD_ID,
          storageGeneration,
        );
        assertCurrent();
      }
    }
  }
  if (input.accountId) {
    const revision = Number(context.advisor?.revision ?? input.settings.revision);
    if (offline) {
      const restored = await restoreOfflineGrant(input, context, runtimeId, revision, model);
      if (!restored) {
        if (
          input.accountId &&
          (offlineRecoveryDenied(input.accountId) ||
            (lastAuthorizationScope !== null &&
              offlineRecoveryDenied(input.accountId, lastAuthorizationScope)))
        ) {
          throw failure(
            'unauthorized',
            'This offline authorization was denied. Reconnect to reauthorize.',
            false,
            'analysis_unauthorized',
          );
        }
        // Warm Phase 5 leases remain valid when persistent storage is
        // unavailable or the grant could not be retained; they never outlive
        // their original online authorization.
        const warm =
          contextLeaseValid(input, runtimeId, leaseGeneration) &&
          (!model || modelLeaseValid(input, model, runtimeId, leaseGeneration));
        if (!warm) {
          throw failure(
            'unauthorized',
            'Offline analysis authorization has expired for this position',
            false,
            'offline-authorization-expired',
          );
        }
      } else {
        api.restoreOfflineAuthorization(input.accountId, restored.expiresAt * 1000, runtimeId);
        contextLeases.set(scopeKey(input), {
          account: input.accountId,
          gameId: input.game.id,
          version: input.game.version,
          revision: input.settings.revision,
          policyMode: input.policy.mode,
          offlineSeconds: input.policy.offlineAuthorizationSeconds,
          runtimeId,
          storageGeneration: leaseGeneration,
          expiresAt: restored.expiresAt * 1000,
        });
        if (model) {
          modelLeases.set(`${input.accountId}:${model.publicationId}:${model.onnxSha256}`, {
            account: input.accountId,
            sha256: model.onnxSha256,
            publicationId: model.publicationId,
            runtimeId,
            storageGeneration: leaseGeneration,
            expiresAt: restored.expiresAt * 1000,
          });
        }
        trimLeases();
      }
    } else if (
      freshAuthorization ||
      (model && !modelLeaseValid(input, model, runtimeId, leaseGeneration))
    ) {
      const issued = await issueOfflineGrant(
        input,
        context,
        runtimeId,
        revision,
        model,
        storageGeneration,
      );
      if (issued) {
        // Warm the deferred recovery chunks while online so a complete browser
        // restart can load them from the service-worker shell/asset cache. This
        // runs only after a genuine grant was persisted, never on ordinary pages.
        // Offline readiness is confirmed before the search starts: the deferred
        // recovery graph and the page assets it needs are fetched once through
        // the controlling worker. A later browser restart must not depend on
        // timing or on assets that were loaded before the worker controlled us.
        const inventory = await loadRecoveryInventory();
        let graphLoaded = inventory !== null;
        if (inventory) {
          // Populate verified shell entries first, then publish and acknowledge
          // the complete mandatory inventory, then load deferred recovery code.
          graphLoaded = await warmOfflineAssets(inventory.urls);
          const mandatoryPublished =
            graphLoaded && (await setMandatoryRecoveryAssets(ANALYSIS_BUILD_ID, inventory.urls));
          if (mandatoryPublished) {
            try {
              await import('./recovery');
              await import('../OfflineRecoveryEntry');
            } catch {
              graphLoaded = false;
            }
            if (graphLoaded) graphLoaded = await warmOfflineAssets(inventory.urls);
          } else {
            graphLoaded = false;
          }
        }
        await persistence.saveRuntimeReadiness(
          runtimeId,
          'recovery',
          inventory?.urls.length ?? 0,
          graphLoaded,
          inventory?.urls,
          ANALYSIS_BUILD_ID,
          storageGeneration,
        );
        api.noteOnlineAuthorization(
          input.accountId,
          input.policy.offlineAuthorizationSeconds,
          issued.expiresAt * 1000,
        );
        try {
          api.restoreOfflineAuthorization(input.accountId, issued.expiresAt * 1000, runtimeId);
        } catch {
          // The runtime identity changed; the grant validation below still
          // governs the current operation.
        }
        contextLeases.set(scopeKey(input), {
          account: input.accountId,
          gameId: input.game.id,
          version: input.game.version,
          revision: input.settings.revision,
          policyMode: input.policy.mode,
          offlineSeconds: input.policy.offlineAuthorizationSeconds,
          runtimeId,
          storageGeneration: leaseGeneration,
          expiresAt: issued.expiresAt * 1000,
        });
        if (model) {
          modelLeases.set(`${input.accountId}:${model.publicationId}:${model.onnxSha256}`, {
            account: input.accountId,
            sha256: model.onnxSha256,
            publicationId: model.publicationId,
            runtimeId,
            storageGeneration: leaseGeneration,
            expiresAt: issued.expiresAt * 1000,
          });
        }
        trimLeases();
      }
    }
  }

  if (authorizationRevision !== authorizationAtStart) {
    throw failure(
      'unauthorized',
      'Analysis authorization was invalidated before the search started',
      false,
      'authorization-invalidated',
      true,
    );
  }
  const assertOfflineAccess = () => {
    if (
      !contextLeaseValid(input, runtimeId, leaseGeneration) ||
      (model && !modelLeaseValid(input, model, runtimeId, leaseGeneration))
    ) {
      throw failure(
        'unauthorized',
        'Offline analysis authorization has expired for this position',
        false,
        'offline-authorization-expired',
      );
    }
  };
  stage('searching');
  const ran = await exclusiveSearch(async () => {
    if (policyRevision !== expectedPolicy) {
      throw failure(
        'disabled',
        'The analysis execution policy changed before the local search started',
        false,
        'policy-changed',
        true,
      );
    }
    if (offline) {
      await offlineStorageGeneration(leaseGeneration);
      assertCurrent();
      assertOfflineAccess();
    }
    return runWithProvider(
      api,
      input,
      { state, algorithm, settings, model: model ?? undefined },
      provider,
      offline,
      model,
    );
  }, input.signal);
  assertCurrent();
  const result = ran.result;
  await validateResultIdentity(algorithm, state, result, settings, model, ran.provider);
  if (offline) await offlineStorageGeneration(leaseGeneration);
  assertCurrent();
  if (offline) assertOfflineAccess();
  if (model) {
    if (!offline) {
      const evidence = api.modelAuthorization(model);
      if (
        evidence &&
        evidence.runtimeId === runtimeId &&
        evidence.publicationId === model.publicationId &&
        evidence.sha256 === model.onnxSha256
      ) {
        const expiresAt = evidence.checkedAt + input.policy.offlineAuthorizationSeconds * 1000;
        if (expiresAt > now()) {
          modelLeases.set(`${input.accountId ?? ''}:${model.publicationId}:${model.onnxSha256}`, {
            account: input.accountId,
            sha256: model.onnxSha256,
            publicationId: model.publicationId,
            runtimeId,
            storageGeneration: leaseGeneration,
            expiresAt,
          });
          trimLeases();
        }
      }
    }
    rememberProvider(providerCacheKey(model, input.accountId, runtimeId), ran.provider);
  }
  return { ...adaptReport(input, context, result, effectiveConfig, offline), fromCache };
}

/**
 * Execute one logical analysis request locally. Cancellation and stale requests
 * throw `cancelled`; only explicitly classified failures are marked eligible for
 * server fallback.
 */
async function runLocalAnalysisUnreserved(
  input: LocalAnalysisInput,
): Promise<LocalAnalysisOutcome> {
  if (input.signal.aborted) {
    throw failure('cancelled', 'Analysis was cancelled', false, 'cancelled');
  }
  if (input.policy.mode !== 'browser_only' && input.policy.mode !== 'browser_preferred') {
    throw failure('disabled', 'Browser analysis is not permitted', false, 'disabled');
  }
  const signature = policySignature(input.policy);
  if (currentPolicy !== null && policySignature(currentPolicy) !== signature) {
    throw failure(
      'disabled',
      'The analysis execution policy changed. Retry analysis.',
      false,
      'policy-changed',
      true,
    );
  }
  const policyAtStart = policyRevision;
  const expectedGeneration = generation;
  if (account !== input.accountId) {
    throw failure(
      'cancelled',
      'Analysis belongs to an obsolete account context',
      false,
      'account-context-changed',
    );
  }
  if (policyRevision !== policyAtStart) {
    throw failure(
      'disabled',
      'The analysis execution policy changed before local analysis started',
      false,
      'policy-changed',
      true,
    );
  }
  assertGeneration(expectedGeneration);
  if (lastPolicySignature !== null && lastPolicySignature !== signature) {
    // A policy passed directly by the caller also invalidates continuation
    // authorizations issued under the older policy.
    contextLeases.clear();
    modelLeases.clear();
    lastProviders.clear();
  }
  lastPolicySignature = signature;
  const startOffline =
    input.offline === true || (typeof navigator !== 'undefined' && navigator.onLine === false);
  try {
    return await localAttempt(input, startOffline, expectedGeneration, policyAtStart);
  } catch (error) {
    const classified = classify(error);
    if (classified.category === 'cancelled') throw classified;
    if (classified.category === 'busy') throw classified;
    assertGeneration(expectedGeneration);
    if (offlineStorageRetired(classified)) {
      void retireRuntime('Offline storage authorization changed');
      throw classified;
    }
    if (classified.category === 'unauthorized') {
      // A known authorization denial is not optional storage degradation. It
      // invalidates this account's persisted grants and contexts so a restart
      // cannot restore a denied authorization. The evidence is scoped to this
      // exact context/grant so an unrelated newly issued grant cannot clear it.
      invalidateAnalysisAuthorization(
        input.accountId,
        'local',
        undefined,
        lastAuthorizationScope ?? undefined,
      );
    } else if (classified.category === 'model-unavailable') {
      // A known model-publication revocation also invalidates persisted grants,
      // including when the denial arrives outside grant issuance.
      invalidateAnalysisAuthorization(input.accountId);
    } else if (!startOffline && classified.category === 'integrity') {
      contextLeases.clear();
      modelLeases.clear();
    }
    if (startOffline) {
      // Offline failures never become server fallback or lease renewal.
      throw new LocalAnalysisError(
        classified.category,
        classified.message,
        false,
        classified.code,
        classified.retryable,
      );
    }
    if (classified.category === 'offline' && navigatorOnline() === false) {
      throw new LocalAnalysisError(classified.category, classified.message, false, classified.code);
    }
    if (classified.category === 'offline') {
      // Origin unreachable while the browser still reports online. Reuse only an
      // already-authorized warm context; never treat the failure as fresh auth.
      try {
        return await localAttempt(input, true, expectedGeneration, policyAtStart);
      } catch (retry) {
        const second = classify(retry);
        if (offlineStorageRetired(second)) {
          assertGeneration(expectedGeneration);
          void retireRuntime('Offline storage authorization changed');
          throw second;
        }
        throw second.category === 'cancelled' ? second : classified;
      }
    }
    throw classified;
  }
}

/**
 * Execute one logical analysis request locally. Cross-tab ownership is reserved
 * durably before any runtime initialization, context read or server fallback can
 * race this position; an equivalent outstanding receipt or another tab's active
 * local execution blocks admission.
 */
export async function runLocalAnalysis(input: LocalAnalysisInput): Promise<LocalAnalysisOutcome> {
  const key = `${input.accountId ?? ''}:${input.basePath}:${input.game.id}:${input.game.version}:${input.cursor}:${input.settings.revision}`;
  const admission = await reserveLocalExecution(
    key,
    input.accountId,
    input.signal,
    input.policy.mode === 'browser_only',
  );
  if (!admission.ok) {
    if (admission.reason === 'retirement') {
      throw failure(
        'retirement-pending',
        'A previous server analysis request may still be running. Retry after it is reconciled.',
        false,
        'retirement-pending',
        true,
      );
    }
    if (admission.reason === 'busy') {
      throw failure(
        'busy',
        'This position is already being analyzed in another tab',
        false,
        'analysis-owned-elsewhere',
        true,
      );
    }
    throw failure(
      'unauthorized',
      'Cross-tab analysis ownership could not be established safely',
      false,
      'analysis-ownership-unavailable',
      false,
    );
  }
  try {
    return await runLocalAnalysisUnreserved(input);
  } finally {
    await releaseLocalExecution(key, admission.token);
  }
}

function navigatorOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

if (typeof window !== 'undefined') {
  window.addEventListener('hnefatafl:session-ended', () => {
    void disposeLocalAnalysis();
  });
  window.addEventListener('online', () => {
    // A genuine reconnection re-enters the online lifecycle: the next local
    // request must revalidate origin authorization instead of reusing an
    // offline restoration as if it were an online session.
    onlineValidationRequired = true;
    lastOnlineValidationAt = 0;
    void runtimePromise
      ?.then((runtime) => runtime.setOfflineLifecycle(false))
      .catch(() => undefined);
  });
  // Another tab's logout, account transition or known denial must invalidate
  // this tab's in-memory leases and persistent grants too.
  onOfflineInvalidation((accountId, epoch) => {
    if (account === accountId) invalidateAnalysisAuthorization(accountId, 'remote', epoch);
  });
}

/** Exposed for deterministic tests without weakening production behavior. */
export const __testing = {
  resetCaches() {
    contexts.clear();
    contextBytes = 0;
    abortContextRequests();
    lastProviders.clear();
    contextLeases.clear();
    modelLeases.clear();
    modelCache = null;
    lastPolicySignature = null;
    currentPolicy = null;
    policyRevision = 0;
    searchQueue = Promise.resolve();
    onlineValidationRequired = true;
    lastOnlineValidationAt = 0;
    authorizationRevision = 0;
  },
  contextStats() {
    return { entries: contexts.size, bytes: contextBytes };
  },
  async storageActivity() {
    const active = await runtimePromise?.catch(() => null);
    return active?.storageActivity?.() ?? null;
  },
  async disposeWithStorageActivity() {
    const active = await runtimePromise?.catch(() => null);
    await disposeLocalAnalysis();
    return active?.storageActivity?.() ?? null;
  },
  async readinessActivity() {
    const active = await runtimePromise?.catch(() => null);
    return active?.readinessActivity?.() ?? null;
  },
  leaseStats() {
    return {
      context: [...contextLeases.values()],
      model: [...modelLeases.values()],
    };
  },
  mutateContexts(mutate: (context: CachedContext) => void) {
    for (const context of contexts.values()) mutate(context);
  },
};
