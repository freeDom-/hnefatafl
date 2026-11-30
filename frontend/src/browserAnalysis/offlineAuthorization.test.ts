import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { normalizeExecutionPolicy } from '../analysisPolicy';
import { setCSRF } from '../api';
import type { ModelManifest } from './contracts';
import vectors from './grantVectors.json';
import {
  GRANT_CLOCK_KEY,
  OfflineClock,
  advisorIdentity,
  canonicalJson,
  contextIdentityHash,
  grantKey,
  grantPolicy,
  requestOfflineGrant,
  validateGrantEnvelope,
  type GrantPayload,
  policyProjection,
  samePolicy,
} from './offlineAuthorization';

if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto });
}

const policy = normalizeExecutionPolicy(vectors.payload.execution, { browserDelivery: true });
const pinned = [{ keyId: vectors.key_id, jwk: vectors.jwk as Record<string, unknown> }];

const base = {
  account: vectors.payload.account_id,
  gameId: vectors.payload.game_id,
  basePath: '/games',
  version: vectors.payload.game_version,
  revision: vectors.payload.advisor_revision,
  runtimeId: vectors.payload.runtime_id,
  ruleset: vectors.payload.ruleset,
  contextSha256: vectors.payload.context_sha256,
  policy,
  model: {
    publicationId: vectors.payload.model.publication_id,
    onnxSha256: vectors.payload.model.artifact_sha256,
    ruleset: vectors.payload.model.ruleset,
    boardSize: vectors.payload.model.board_size,
  } as unknown as ModelManifest,
  keys: pinned,
};

const token = () => ({
  v: 2,
  payload: JSON.parse(JSON.stringify(vectors.payload)),
  sig: vectors.signature,
});

function at(now = (vectors.payload.issued_at + 10) * 1000) {
  return { ...base, now };
}

afterEach(() => {
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('offline authorization contract', () => {
  it('matches the shared Python/JavaScript context identity fixture', async () => {
    expect(canonicalJson(vectors.context)).toContain('advisor');
    expect(advisorIdentity(vectors.context.advisor)).toEqual(vectors.context.advisor);
    const hash = await contextIdentityHash({
      gameId: vectors.context.game_id,
      version: vectors.context.game_version,
      ruleset: vectors.context.ruleset,
      revision: vectors.context.advisor_revision,
      seed: vectors.context.seed,
      advisor: vectors.context.advisor,
      positionKeys: vectors.context.position_keys,
    });
    expect(hash).toBe(vectors.context_sha256);
    expect(canonicalJson({ b: 1, a: [2, 3] })).toBe('{"a":[2,3],"b":1}');
  });

  it('verifies the shared ECDSA P-256 fixture signature', async () => {
    const clock = new OfflineClock();
    expect((await validateGrantEnvelope(token(), at(), clock))?.context_sha256).toBe(
      base.contextSha256,
    );
  });

  it('rejects modified timestamps that preserve the nominal duration', async () => {
    const clock = new OfflineClock();
    const shifted = token();
    shifted.payload.issued_at += 3600;
    shifted.payload.expires_at += 3600;
    expect(await validateGrantEnvelope(shifted, at(), clock)).toBeNull();
    const extended = token();
    extended.payload.expires_at += 3600;
    expect(await validateGrantEnvelope(extended, at(), clock)).toBeNull();
  });

  it('rejects changed account, context, model, runtime, policy and key identity', async () => {
    const clock = new OfflineClock();
    const expected = at();
    expect(
      await validateGrantEnvelope(token(), { ...expected, account: 'other' }, clock),
    ).toBeNull();
    expect(
      await validateGrantEnvelope(token(), { ...expected, contextSha256: 'd'.repeat(64) }, clock),
    ).toBeNull();
    expect(
      await validateGrantEnvelope(token(), { ...expected, runtimeId: 'f'.repeat(16) }, clock),
    ).toBeNull();
    expect(
      await validateGrantEnvelope(
        token(),
        { ...expected, policy: { ...policy, webgpu: true } },
        clock,
      ),
    ).toBeNull();
    expect(
      await validateGrantEnvelope(
        token(),
        { ...expected, model: { ...base.model!, onnxSha256: 'c'.repeat(64) } },
        clock,
      ),
    ).toBeNull();
    expect(await validateGrantEnvelope(token(), { ...expected, keys: [] }, clock)).toBeNull();
    const rewrittenKey = token();
    rewrittenKey.payload.key_id = 'unknown-key';
    expect(await validateGrantEnvelope(rewrittenKey, expected, clock)).toBeNull();
    expect(
      await validateGrantEnvelope({ ...token(), sig: 'A'.repeat(86) }, expected, clock),
    ).toBeNull();
    expect(
      await validateGrantEnvelope(
        token(),
        { ...expected, now: (vectors.payload.expires_at + 1) * 1000 },
        clock,
      ),
    ).toBeNull();
  });

  it('rejects different advisor settings even when the rest of the identity matches', async () => {
    const changedAdvisor = {
      ...vectors.context.advisor,
      effective_config: { ...vectors.context.advisor.effective_config, depth: 6 },
    };
    const changed = await contextIdentityHash({
      gameId: vectors.context.game_id,
      version: vectors.context.game_version,
      ruleset: vectors.context.ruleset,
      revision: vectors.context.advisor_revision,
      seed: vectors.context.seed,
      advisor: changedAdvisor,
      positionKeys: vectors.context.position_keys,
    });
    expect(changed).not.toBe(vectors.context_sha256);
    expect(
      await validateGrantEnvelope(token(), { ...at(), contextSha256: changed }, new OfflineClock()),
    ).toBeNull();
  });

  it('rejects even a small backward clock jump so expiry cannot be extended', () => {
    vi.useFakeTimers();
    const clock = new OfflineClock();
    vi.setSystemTime(new Date(1_700_000_100_000));
    expect(clock.observe()).toBe(true);
    vi.setSystemTime(new Date(1_700_000_040_000));
    expect(clock.observe()).toBe(false);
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
    expect(policyProjection(policy)).toEqual(vectors.payload.execution);
  });
});

describe('frontend-to-backend grant issuance (T01)', () => {
  const response = () => ({
    schema: 2,
    grant: token(),
    keys: [
      {
        key_id: vectors.key_id,
        current: true,
        jwk: vectors.jwk,
      },
    ],
    offline_seconds: 900,
  });

  function persistence() {
    const saved: unknown[] = [];
    return {
      saved,
      available: async () => true,
      accountEpoch: async () => 3,
      saveGrantKeys: async (keys: unknown) => {
        (saved as unknown[]).push({ keys });
        return true;
      },
      saveGrant: async (record: unknown, options: unknown) => {
        (saved as unknown[]).push({ record, options });
        return true;
      },
    };
  }

  beforeEach(() => {
    setCSRF('csrf-token-value', vectors.payload.account_id);
  });

  it('posts to the correct /api endpoint with CSRF and persists a verified grant', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify(response()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    const store = persistence();
    const stored = await requestOfflineGrant(
      {
        account: base.account,
        gameId: base.gameId,
        basePath: '/games',
        version: base.version,
        cursor: 0,
        revision: base.revision,
        runtimeId: base.runtimeId,
        model: base.model,
        epoch: 3,
      },
      new AbortController().signal,
      store as never,
      new OfflineClock(),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/browser-analysis/offline-grant');
    expect(calls[0].url).not.toContain('/api/api/');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['X-CSRF-Token']).toBe('csrf-token-value');
    expect(calls[0].init.credentials).toBe('same-origin');
    expect(stored?.key).toBe(
      grantKey(
        base.account,
        '/games',
        base.gameId,
        base.version,
        base.revision,
        base.runtimeId,
        base.model,
      ),
    );
    expect(store.saved).toHaveLength(2);
    expect((store.saved[1] as { options: { expectedEpoch: number } }).options.expectedEpoch).toBe(
      3,
    );
  });

  it('refuses a correctly formatted response whose signature does not verify', async () => {
    const payload = JSON.parse(JSON.stringify(response()));
    payload.grant.sig = 'A'.repeat(86);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );
    const store = persistence();
    await expect(
      requestOfflineGrant(
        {
          account: base.account,
          gameId: base.gameId,
          basePath: '/games',
          version: base.version,
          cursor: 0,
          revision: base.revision,
          runtimeId: base.runtimeId,
          model: base.model,
          epoch: 3,
        },
        new AbortController().signal,
        store as never,
        new OfflineClock(),
      ),
    ).rejects.toThrow(/not authentic|integrity/i);
    expect(store.saved).toHaveLength(0);
  });

  it('reports a storage failure instead of claiming offline readiness', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify(response()), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );
    const store = persistence();
    store.saveGrant = async () => false;
    const stored = await requestOfflineGrant(
      {
        account: base.account,
        gameId: base.gameId,
        basePath: '/games',
        version: base.version,
        cursor: 0,
        revision: base.revision,
        runtimeId: base.runtimeId,
        model: base.model,
        epoch: 3,
      },
      new AbortController().signal,
      store as never,
      new OfflineClock(),
    );
    expect(stored).toBeNull();
  });
});
