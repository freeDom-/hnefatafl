/**
 * Client-side contract for persisted, server-issued offline authorization.
 *
 * The browser never mints a grant. It persists the signed server token, checks
 * that its structure, account, context identity, policy projection, runtime and
 * model bindings match the local request, verifies the ECDSA P-256 signature
 * with a public key pinned during an authenticated online response, and enforces
 * its immutable expiry with conservative clock evidence. Cryptographic
 * authenticity and current server permissions are re-established only by a
 * successful online revalidation; a cached token is never proof of an online
 * session.
 */
import { api } from '../api';
import { normalizeExecutionPolicy, type ExecutionPolicy } from '../analysisPolicy';
import type { Availability, ModelManifest } from './contracts';
import { sha256Hex } from './storage';
import type { AnalysisPersistence, PersistedGrant, PersistedGrantKey } from './persistence';

export const GRANT_CLOCK_KEY = 'hnefatafl-analysis-clock-v1';
export const GRANT_ENVELOPE_SCHEMA = 2;
export const GRANT_PAYLOAD_SCHEMA = 2;
const CLOCK_TOLERANCE_MS = 5 * 60_000;
const SIGNATURE_BYTES = 64;

/** The authenticated grant response could not be trusted or matched locally. */
export class OfflineGrantVerificationError extends Error {
  constructor(
    message: string,
    public readonly code: string = 'offline-grant-integrity',
  ) {
    super(message);
    this.name = 'OfflineGrantVerificationError';
  }
}

export interface GrantAdvisorIdentity {
  profile_id: string | null;
  requested_config: Record<string, unknown> | null;
  effective_config: Record<string, unknown> | null;
  time_limit: number | null;
  show_win_chances: boolean | null;
  revision: number | null;
  seed_with_ply: boolean | null;
}

export interface GrantPayload {
  schema: number;
  key_id: string;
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
  seed?: number | null;
  advisor?: unknown;
  epoch?: number;
  storageGeneration?: number | null;
  model?: ModelManifest | null;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Canonical advisor projection shared byte-for-byte with `advisor_identity()`. */
export function advisorIdentity(advisor: unknown): GrantAdvisorIdentity | null {
  const value = record(advisor);
  if (!value) return null;
  return {
    profile_id: typeof value.profile_id === 'string' ? value.profile_id : null,
    requested_config: record(value.requested_config),
    effective_config: record(value.effective_config),
    time_limit: typeof value.time_limit === 'number' ? value.time_limit : null,
    show_win_chances: typeof value.show_win_chances === 'boolean' ? value.show_win_chances : null,
    revision: typeof value.revision === 'number' ? value.revision : null,
    seed_with_ply: typeof value.seed_with_ply === 'boolean' ? value.seed_with_ply : null,
  };
}

/**
 * Canonical context identity, byte-for-byte compatible with the Python
 * `context_identity()` projection. The grant binds the ordered position keys,
 * the effective advisor configuration and the seed identity, never the
 * serialized boards or repetition history.
 */
export async function contextIdentityHash(input: {
  gameId: string;
  version: number;
  ruleset: string;
  revision: number;
  seed?: number | null;
  advisor?: unknown;
  positionKeys: string[];
}): Promise<string> {
  const encoded = new TextEncoder().encode(
    canonicalJson({
      schema: 2,
      game_id: input.gameId,
      game_version: input.version,
      ruleset: input.ruleset,
      advisor_revision: input.revision,
      seed: input.seed ?? null,
      advisor: advisorIdentity(input.advisor),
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

  /**
   * Returns false on any detectable backward movement. A user-controlled clock
   * must not be able to extend the effective authorization deadline, even by
   * less than the old tolerance; expiry is re-established online instead.
   */
  observe(now = Date.now()): boolean {
    const maximum = this.read();
    if (maximum && now < maximum) return false;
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

function base64url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

function validJwk(value: unknown): value is JsonWebKey {
  const jwk = record(value);
  return Boolean(
    jwk &&
      jwk.kty === 'EC' &&
      jwk.crv === 'P-256' &&
      typeof jwk.x === 'string' &&
      typeof jwk.y === 'string',
  );
}

export function pinnedKeys(raw: unknown): PersistedGrantKey[] {
  if (!Array.isArray(raw)) return [];
  const keys: PersistedGrantKey[] = [];
  for (const entry of raw) {
    const value = record(entry);
    if (
      !value ||
      typeof value.key_id !== 'string' ||
      !value.key_id ||
      !validJwk(value.jwk) ||
      keys.some((candidate) => candidate.keyId === value.key_id)
    ) {
      continue;
    }
    keys.push({ keyId: value.key_id, jwk: value.jwk as Record<string, unknown> });
  }
  return keys;
}

async function signatureValid(
  payload: Record<string, unknown>,
  signature: string,
  key: PersistedGrantKey,
): Promise<boolean> {
  const bytes = base64url(signature);
  if (!bytes || bytes.byteLength !== SIGNATURE_BYTES) return false;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return false;
  try {
    const imported = await subtle.importKey(
      'jwk',
      key.jwk as JsonWebKey,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    return await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      imported,
      bytes as unknown as BufferSource,
      new TextEncoder().encode(canonicalJson(payload)),
    );
  } catch {
    return false;
  }
}

/**
 * Verify structure, signature, bindings and expiry against pinned public keys.
 * An unknown key id, a missing pin or a malformed signature fails closed; the
 * grant can never supply its own trust anchor.
 */
export async function validateGrantEnvelope(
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
    keys: PersistedGrantKey[];
    now?: number;
  },
  clock: OfflineClock = new OfflineClock(),
): Promise<GrantPayload | null> {
  const envelope = record(raw);
  const payload = record(envelope?.payload);
  if (!envelope || envelope.v !== GRANT_ENVELOPE_SCHEMA || !payload) return null;
  if (typeof envelope.sig !== 'string') return null;
  if (
    payload.schema !== GRANT_PAYLOAD_SCHEMA ||
    typeof payload.key_id !== 'string' ||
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
  const key = expected.keys.find((candidate) => candidate.keyId === payload.key_id);
  if (!key) return null;
  if (!(await signatureValid(payload, envelope.sig, key))) return null;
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
      model.ruleset !== expected.ruleset ||
      model.board_size !== expected.model.boardSize
    ) {
      return null;
    }
  } else if (model !== null) {
    return null;
  }
  return payload as unknown as GrantPayload;
}

export async function validateGrantRecord(
  stored: PersistedGrant,
  expected: Parameters<typeof validateGrantEnvelope>[1],
  clock?: OfflineClock,
): Promise<GrantPayload | null> {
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
  return validateGrantEnvelope(stored.grant, expected, clock);
}

/** Issue a fresh grant from a genuine online request, verify it and persist it. */
export async function requestOfflineGrant(
  request: OfflineAuthorizationRequest,
  signal: AbortSignal,
  persistence: AnalysisPersistence,
  clock: OfflineClock = new OfflineClock(),
): Promise<PersistedGrant | null> {
  if (!(await persistence.available())) return null;
  const epoch = request.epoch ?? (await persistence.accountEpoch(request.account));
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
  const raw = await api<unknown>('/browser-analysis/offline-grant', body, 'POST', signal);
  const response = record(raw);
  const envelope = record(response?.grant);
  const payload = record(envelope?.payload);
  const keys = pinnedKeys(response?.keys);
  if (!response || response.schema !== 2) {
    throw new OfflineGrantVerificationError('Offline authorization response is malformed');
  }
  if (!envelope || envelope.v !== GRANT_ENVELOPE_SCHEMA || !payload) {
    throw new OfflineGrantVerificationError('Offline authorization is malformed');
  }
  if (typeof envelope.sig !== 'string' || keys.length === 0) {
    throw new OfflineGrantVerificationError('Offline authorization has no verifiable signature');
  }
  if (
    typeof payload.context_sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(payload.context_sha256) ||
    typeof payload.account_id !== 'string' ||
    typeof payload.issued_at !== 'number' ||
    typeof payload.expires_at !== 'number' ||
    typeof payload.key_id !== 'string' ||
    !keys.some((key) => key.keyId === payload.key_id)
  ) {
    throw new OfflineGrantVerificationError('Offline authorization is incomplete');
  }
  if (!clock.observe()) {
    throw new OfflineGrantVerificationError(
      'The system clock moved backwards; reconnect to revalidate offline authorization',
      'offline-grant-clock-invalid',
    );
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
    throw new OfflineGrantVerificationError(
      'Offline authorization does not match this request',
      'offline-grant-binding-mismatch',
    );
  }
  // Verify the signature before pinning the keys or persisting the grant. A
  // response that merely looks well-formed is not offline authorization.
  const key = keys.find((candidate) => candidate.keyId === payload.key_id)!;
  if (!(await signatureValid(payload, envelope.sig, key))) {
    throw new OfflineGrantVerificationError('Offline authorization is not authentic');
  }
  await persistence.saveGrantKeys(keys, { expectedEpoch: epoch, account: request.account });
  const stored: Omit<PersistedGrant, 'savedAt' | 'epoch'> = {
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
  return (await persistence.saveGrant(stored, {
    expectedEpoch: epoch,
    storageGeneration: request.storageGeneration,
  }))
    ? { ...stored, epoch, savedAt: Date.now() }
    : null;
}

export function persistedAvailabilityPolicy(availability: Availability): ExecutionPolicy {
  return normalizeExecutionPolicy(availability.execution, {
    browserDelivery: availability.enabled,
  });
}
