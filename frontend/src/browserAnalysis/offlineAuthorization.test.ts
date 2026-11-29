import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeExecutionPolicy } from '../analysisPolicy';
import type { ModelManifest } from './contracts';
import {
  GRANT_CLOCK_KEY,
  OfflineClock,
  canonicalJson,
  contextIdentityHash,
  grantKey,
  grantPolicy,
  type GrantPayload,
  policyProjection,
  samePolicy,
  validateGrantEnvelope,
} from './offlineAuthorization';

const policy = normalizeExecutionPolicy({
  mode: 'browser_only',
  browser_delivery: true,
  browser_execution: true,
  server_computation: false,
  fallback: false,
  webgpu: false,
  offline_authorization_seconds: 900,
  limits: { max_concurrent: 16, max_per_user: 4, requests_per_minute: 240 },
});

const base = {
  account: 'account-1',
  gameId: 'g1',
  basePath: '/games',
  version: 3,
  revision: 2,
  runtimeId: '0123456789abcdef',
  ruleset: 'brandubh',
  contextSha256: 'c'.repeat(64),
  policy,
  model: null,
};

function token(overrides: Record<string, unknown> = {}, issuedAt = 1_700_000_000) {
  const payload = {
    schema: 1,
    account_id: base.account,
    game_id: base.gameId,
    game_version: base.version,
    base_path: base.basePath,
    ruleset: base.ruleset,
    advisor_revision: base.revision,
    context_sha256: base.contextSha256,
    execution: policyProjection(policy),
    runtime_id: base.runtimeId,
    model: null,
    issued_at: issuedAt,
    expires_at: issuedAt + 900,
    nonce: 'a'.repeat(32),
    ...overrides,
  };
  return { v: 1, payload, sig: 'a'.repeat(64) };
}

afterEach(() => {
  localStorage.clear();
  vi.useRealTimers();
});

describe('offline authorization contract', () => {
  it('matches the Python canonical context identity', async () => {
    const hash = await contextIdentityHash({
      gameId: 'g1',
      version: 3,
      ruleset: 'brandubh',
      revision: 2,
      positionKeys: ['a'.repeat(64), 'b'.repeat(64)],
    });
    expect(hash).toBe('cb1461285e4b36763ad8c36d3ec9944b4296dac66910630886b17834b5c57083');
    expect(canonicalJson({ b: 1, a: [2, 3] })).toBe('{"a":[2,3],"b":1}');
  });

  it('accepts only an exact account, context, policy, runtime and expiry binding', () => {
    const now = 1_700_000_100_000;
    const clock = new OfflineClock();
    const at = { ...base, now: 1_700_000_100_000 };
    expect(validateGrantEnvelope(token(), at, clock)?.context_sha256).toBe(base.contextSha256);
    expect(validateGrantEnvelope(token(), { ...at, account: 'other' }, clock)).toBeNull();
    expect(
      validateGrantEnvelope(token(), { ...at, contextSha256: 'd'.repeat(64) }, clock),
    ).toBeNull();
    expect(
      validateGrantEnvelope(
        token(),
        {
          ...at,
          policy: { ...policy, webgpu: true },
        },
        clock,
      ),
    ).toBeNull();
    expect(validateGrantEnvelope(token({ expires_at: 1_700_000_099 }), at, clock)).toBeNull();
    expect(validateGrantEnvelope(token({ runtime_id: 'ffffffffffffffff' }), at, clock)).toBeNull();
    expect(validateGrantEnvelope(token(), { ...at, now }, clock)).not.toBeNull();
  });

  it('rejects forged, malformed and shortened authorizations', () => {
    const clock = new OfflineClock();
    const forged = token();
    forged.payload.expires_at += 3600;
    expect(validateGrantEnvelope(forged, base, clock)).toBeNull();
    expect(validateGrantEnvelope(token({ expires_at: 1_700_000_000 + 1 }), base, clock)).toBeNull();
    expect(validateGrantEnvelope({ v: 2, payload: {}, sig: 'x' }, base, clock)).toBeNull();
  });

  it('requires the exact authorized model and forbids a silent substitution', () => {
    const model = {
      publicationId: 'a'.repeat(24),
      onnxSha256: 'b'.repeat(64),
      ruleset: 'brandubh',
    } as unknown as ModelManifest;
    const clock = new OfflineClock();
    const at = { ...base, now: 1_700_000_100_000 };
    const modelToken = token({
      model: {
        publication_id: model.publicationId,
        artifact_sha256: model.onnxSha256,
        ruleset: 'brandubh',
        board_size: 7,
      },
    });
    expect(validateGrantEnvelope(modelToken, { ...at, model }, clock)).not.toBeNull();
    expect(
      validateGrantEnvelope(
        modelToken,
        {
          ...at,
          model: { ...model, onnxSha256: 'c'.repeat(64) },
        },
        clock,
      ),
    ).toBeNull();
    expect(validateGrantEnvelope(token(), { ...at, model }, clock)).toBeNull();
  });

  it('treats a backward clock jump as unreliable and requires revalidation', () => {
    vi.useFakeTimers();
    const clock = new OfflineClock();
    vi.setSystemTime(new Date(1_700_000_100_000));
    expect(clock.observe()).toBe(true);
    vi.setSystemTime(new Date(1_699_900_000_000));
    expect(clock.observe()).toBe(false);
    expect(localStorage.getItem(GRANT_CLOCK_KEY)).toBe(String(1_700_000_100_000));
  });

  it('keeps grant keys account/model/runtime scoped', () => {
    const jarl = grantKey('a', '/games', 'g', 1, 2, 'r', null);
    expect(jarl).toBe('a:/games:g:1:2:r:jarl');
    expect(grantKey('b', '/games', 'g', 1, 2, 'r', null)).not.toBe(jarl);
    expect(
      grantKey('a', '/games', 'g', 1, 2, 'r', {
        publicationId: 'p'.repeat(24),
        onnxSha256: 's'.repeat(64),
      } as unknown as ModelManifest),
    ).toContain('p'.repeat(24));
  });

  it('normalizes the server policy projection exactly', () => {
    expect(samePolicy(grantPolicy(token().payload as unknown as GrantPayload), policy)).toBe(true);
    expect(policyProjection(policy)).toEqual({
      mode: 'browser_only',
      browser_delivery: true,
      browser_execution: true,
      server_computation: false,
      fallback: false,
      webgpu: false,
      offline_authorization_seconds: 900,
      limits: { max_concurrent: 16, max_per_user: 4, requests_per_minute: 240 },
    });
  });
});
