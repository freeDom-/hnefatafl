/**
 * Client-side contract for persisted, server-issued offline authorization.
 *
 * The browser never mints a grant. It persists the opaque server token, checks
 * that its structure, account, context identity, policy projection, runtime and
 * model bindings match the local request, and enforces its immutable expiry with
 * conservative clock evidence. Cryptographic authenticity and current server
 * permissions are re-established only by a successful online revalidation; a
 * cached token is never proof of an online session.
 */
import { api } from '../api';
import { normalizeExecutionPolicy, type ExecutionPolicy } from '../analysisPolicy';
import type { Availability, ModelManifest } from './contracts';
import { sha256Hex } from './storage';
import type { AnalysisPersistence, PersistedGrant } from './persistence';

export const GRANT_CLOCK_KEY = 'hnefatafl-analysis-clock-v1';
const CLOCK_TOLERANCE_MS = 5 * 60_000;

export interface GrantPayload {
  schema: number;
  account_id: string;
  game_id: string;
  game_version: number;
  base_path: string;
  ruleset: string;
  advisor_revision: number;
  context_sha256: string;
  execution: Record<string, unknown>;
  runtime_id: string;
  model: {
    publication_id: string;
    artifact_sha256: string;
    ruleset: string;
    board_size: number;
  } | null;
  issued_at: number;
  expires_at: number;
  nonce: string;
}

export interface GrantEnvelope {
  v: number;
  payload: GrantPayload;
  sig: string;
}

export interface OfflineAuthorizationRequest {
  account: string;
  gameId: string;
  basePath: string;
  version: number;
  cursor: number;
  revision: number;
  runtimeId: string;
  model?: ModelManifest | null;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Canonical context identity, byte-for-byte compatible with the Python
 * `context_identity()` projection. The grant binds the ordered position keys,
 * never the serialized boards or repetition history.
 */
export async function contextIdentityHash(input: {
  gameId: string;
  version: number;
  ruleset: string;
  revision: number;
  positionKeys: string[];
}): Promise<string> {
  const encoded = new TextEncoder().encode(
    canonicalJson({
      schema: 1,
      game_id: input.gameId,
      game_version: input.version,
      ruleset: input.ruleset,
      advisor_revision: input.revision,
      position_keys: input.positionKeys,
    }),
  );
  const buffer = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
  return sha256Hex(buffer as ArrayBuffer);
}

export function grantKey(
  account: string,
  basePath: string,
  gameId: string,
  version: number,
  revision: number,
  runtimeId: string,
  model: Pick<ModelManifest, 'publicationId' | 'onnxSha256'> | null,
): string {
  return `${account}:${basePath}:${gameId}:${version}:${revision}:${runtimeId}:${
    model ? `${model.publicationId}:${model.onnxSha256}` : 'jarl'
  }`;
}

/** Conservative cross-restart clock evidence. */
export class OfflineClock {
  constructor(
    private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null = safeStorage(),
  ) {}

  private read(): number {
    try {
      const raw = Number(this.storage?.getItem(GRANT_CLOCK_KEY));
      return Number.isFinite(raw) && raw > 0 ? raw : 0;
    } catch {
      return 0;
    }
  }

  /** Returns false after a backward jump large enough to make expiry unreliable. */
  observe(now = Date.now()): boolean {
    const maximum = this.read();
    if (maximum && now < maximum - CLOCK_TOLERANCE_MS) return false;
    try {
      if (now > maximum) this.storage?.setItem(GRANT_CLOCK_KEY, String(now));
    } catch {
      // Optional evidence; expiry still uses the current wall clock.
    }
    return true;
  }

  reset(): void {
    try {
      this.storage?.setItem(GRANT_CLOCK_KEY, '0');
    } catch {
      // Optional.
    }
  }
}

function safeStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function policyProjection(policy: ExecutionPolicy): Record<string, unknown> {
  return {
    mode: policy.mode,
    browser_delivery: policy.browserDelivery,
    browser_execution: policy.browserExecution,
    server_computation: policy.serverComputation,
    fallback: policy.fallback,
    webgpu: policy.webgpu,
    offline_authorization_seconds: policy.offlineAuthorizationSeconds,
    limits: {
      max_concurrent: policy.limits.maxConcurrent,
      max_per_user: policy.limits.maxPerUser,
      requests_per_minute: policy.limits.requestsPerMinute,
    },
  };
}

export function grantPolicy(payload: GrantPayload): ExecutionPolicy {
  return normalizeExecutionPolicy(payload.execution, {
    browserDelivery: payload.execution?.browser_delivery === true,
  });
}

export function samePolicy(left: ExecutionPolicy, right: ExecutionPolicy): boolean {
  return canonicalJson(policyProjection(left)) === canonicalJson(policyProjection(right));
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function validateGrantEnvelope(
  raw: unknown,
  expected: {
    account: string;
    gameId: string;
    basePath: string;
    version: number;
    revision: number;
    runtimeId: string;
    ruleset: string;
    contextSha256: string;
    policy: ExecutionPolicy;
    model: ModelManifest | null;
    now?: number;
  },
  clock: OfflineClock = new OfflineClock(),
): GrantPayload | null {
  const envelope = record(raw);
  const payload = record(envelope?.payload);
  if (
    !envelope ||
    envelope.v !== 1 ||
    typeof envelope.sig !== 'string' ||
    !/^[0-9a-f]{64}$/.test(envelope.sig) ||
    !payload
  ) {
    return null;
  }
  if (
    payload.schema !== 1 ||
    payload.account_id !== expected.account ||
    payload.game_id !== expected.gameId ||
    payload.base_path !== expected.basePath ||
    payload.game_version !== expected.version ||
    payload.advisor_revision !== expected.revision ||
    payload.ruleset !== expected.ruleset ||
    payload.runtime_id !== expected.runtimeId ||
    payload.context_sha256 !== expected.contextSha256 ||
    typeof payload.issued_at !== 'number' ||
    typeof payload.expires_at !== 'number' ||
    !Number.isInteger(payload.issued_at) ||
    !Number.isInteger(payload.expires_at) ||
    typeof payload.nonce !== 'string' ||
    payload.nonce.length < 16
  ) {
    return null;
  }
  let policy: ExecutionPolicy;
  try {
    policy = grantPolicy(payload as unknown as GrantPayload);
  } catch {
    return null;
  }
  if (!samePolicy(policy, expected.policy)) return null;
  if (payload.expires_at - payload.issued_at !== policy.offlineAuthorizationSeconds) return null;
  const current = expected.now ?? Date.now();
  if (!clock.observe(current)) return null;
  if (current >= payload.expires_at * 1000) return null;
  if (current < payload.issued_at * 1000 - CLOCK_TOLERANCE_MS) return null;
  const model = record(payload.model);
  if (expected.model) {
    if (
      !model ||
      model.publication_id !== expected.model.publicationId ||
      model.artifact_sha256 !== expected.model.onnxSha256 ||
      model.ruleset !== expected.ruleset
    ) {
      return null;
    }
  } else if (model !== null) {
    return null;
  }
  return payload as unknown as GrantPayload;
}

export function validateGrantRecord(
  stored: PersistedGrant,
  expected: Parameters<typeof validateGrantEnvelope>[1],
  clock?: OfflineClock,
): GrantPayload | null {
  if (
    stored.account !== expected.account ||
    stored.gameId !== expected.gameId ||
    stored.basePath !== expected.basePath ||
    stored.version !== expected.version ||
    stored.revision !== expected.revision ||
    stored.runtimeId !== expected.runtimeId ||
    stored.modelPublicationId !== (expected.model?.publicationId ?? null) ||
    stored.modelSha256 !== (expected.model?.onnxSha256 ?? null)
  ) {
    return null;
  }
  const payload = validateGrantEnvelope(stored.grant, expected, clock);
  return payload;
}

/** Issue a fresh grant from a genuine online request and persist it. */
export async function requestOfflineGrant(
  request: OfflineAuthorizationRequest,
  signal: AbortSignal,
  persistence: AnalysisPersistence,
  clock: OfflineClock = new OfflineClock(),
): Promise<PersistedGrant | null> {
  const body = {
    game_id: request.gameId,
    version: request.version,
    cursor: request.cursor,
    revision: request.revision,
    base_path: request.basePath,
    runtime_id: request.runtimeId,
    model_publication_id: request.model?.publicationId ?? null,
    model_artifact_sha256: request.model?.onnxSha256 ?? null,
  };
  const raw = await api<unknown>('/api/browser-analysis/offline-grant', body, 'POST', signal);
  const response = record(raw);
  const envelope = record(response?.grant);
  const payload = record(envelope?.payload);
  if (
    !response ||
    response.schema !== 1 ||
    !envelope ||
    envelope.v !== 1 ||
    !payload ||
    typeof payload.context_sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(payload.context_sha256) ||
    typeof payload.account_id !== 'string' ||
    typeof payload.issued_at !== 'number' ||
    typeof payload.expires_at !== 'number' ||
    !clock.observe()
  ) {
    return null;
  }
  if (
    payload.account_id !== request.account ||
    payload.game_id !== request.gameId ||
    payload.game_version !== request.version ||
    payload.advisor_revision !== request.revision ||
    payload.runtime_id !== request.runtimeId ||
    (request.model
      ? record(payload.model)?.publication_id !== request.model.publicationId ||
        record(payload.model)?.artifact_sha256 !== request.model.onnxSha256
      : payload.model !== null)
  ) {
    return null;
  }
  const stored: Omit<PersistedGrant, 'savedAt'> = {
    key: grantKey(
      request.account,
      request.basePath,
      request.gameId,
      request.version,
      request.revision,
      request.runtimeId,
      request.model ?? null,
    ),
    account: request.account,
    gameId: request.gameId,
    basePath: request.basePath,
    version: request.version,
    revision: request.revision,
    runtimeId: request.runtimeId,
    modelPublicationId: request.model?.publicationId ?? null,
    modelSha256: request.model?.onnxSha256 ?? null,
    grant: response.grant,
    issuedAt: payload.issued_at as number,
    expiresAt: payload.expires_at as number,
  };
  return (await persistence.saveGrant(stored)) ? { ...stored, savedAt: Date.now() } : null;
}

export function persistedAvailabilityPolicy(availability: Availability): ExecutionPolicy {
  return normalizeExecutionPolicy(availability.execution, {
    browserDelivery: availability.enabled,
  });
}
