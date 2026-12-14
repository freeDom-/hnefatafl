import { describe, expect, it } from 'vitest';
import { sign, webcrypto } from 'node:crypto';
import vectors from './grantVectors.json';
import { canonicalJson, contextIdentityHash } from './offlineAuthorization';
import type { AnalysisPersistence, PersistedContext, PersistedGrant } from './persistence';
import { loadOfflineRecovery, recoveryRoute } from './recovery';

if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto });
}

function base64url(value: Buffer): string {
  return value.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function signedGrant(payload = vectors.payload as Record<string, unknown>) {
  const signature = sign('sha256', Buffer.from(canonicalJson(payload)), {
    key: vectors.test_private_key_pem,
    dsaEncoding: 'ieee-p1363',
  });
  return { v: 2, payload, sig: base64url(signature) };
}

const board = Array.from({ length: 49 }, (_, index) => (index === 24 ? 'K' : '.'));
const context = {
  ...vectors.context,
  schema: 1,
  version: vectors.payload.game_version,
  cursor: 0,
  states: vectors.context.position_keys.map((_, index) => ({
    ruleset: vectors.context.ruleset,
    board,
    turn: 'attackers',
    ply: index,
    winner: null,
    reason: null,
    legal_moves: [],
    captured: { attackers: 0, defenders: 0 },
  })),
  history_keys: vectors.context.position_keys.map(() => 'attackers:' + board.join('')),
  seed: vectors.context.seed,
  advisor: vectors.context.advisor,
  execution: vectors.payload.execution,
};

const catalog = [
  {
    publication_id: vectors.payload.model.publication_id,
    onnx_sha256: vectors.payload.model.artifact_sha256,
    ruleset: vectors.payload.model.ruleset,
    board_size: vectors.payload.model.board_size,
  },
];

function persistedGrant(overrides: Partial<PersistedGrant> = {}): PersistedGrant {
  return {
    key: `${vectors.payload.account_id}:/games:${vectors.payload.game_id}:${vectors.payload.game_version}:${vectors.payload.advisor_revision}`,
    account: vectors.payload.account_id,
    gameId: vectors.payload.game_id,
    basePath: '/games',
    version: vectors.payload.game_version,
    revision: vectors.payload.advisor_revision,
    runtimeId: vectors.payload.runtime_id,
    modelPublicationId: vectors.payload.model.publication_id,
    modelSha256: vectors.payload.model.artifact_sha256,
    grant: signedGrant(),
    issuedAt: vectors.payload.issued_at,
    expiresAt: vectors.payload.expires_at,
    epoch: 0,
    savedAt: 1000,
    ...overrides,
  };
}

const persistedContext: PersistedContext = {
  key: 'context',
  account: vectors.payload.account_id,
  gameId: vectors.payload.game_id,
  basePath: '/games',
  version: vectors.payload.game_version,
  revision: vectors.payload.advisor_revision,
  cursor: 0,
  positionKey: vectors.context.position_keys[0],
  payload: context,
  bytes: 100,
  epoch: 0,
  savedAt: 1000,
};

function persistence(
  grants: PersistedGrant[] = [persistedGrant()],
  contextOverride: PersistedContext | null = persistedContext,
) {
  return {
    available: async () => true,
    loadGrantKeys: async () => [{ keyId: vectors.key_id, jwk: vectors.jwk }],
    allGrants: async () => grants,
    loadContext: async () => contextOverride,
    loadModelCatalog: async () => catalog,
  } as unknown as AnalysisPersistence;
}

const now = (vectors.payload.issued_at + 100) * 1000;
const ACCOUNT = vectors.payload.account_id;
const ROUTE = `/games/${vectors.payload.game_id}`;

describe('restarted-browser recovery', () => {
  it('restores the verified canonical context and grant for the newest account', async () => {
    const session = await loadOfflineRecovery({
      online: false,
      now,
      pathname: ROUTE,
      accountHint: ACCOUNT,
      persistence: persistence(),
    });
    expect(session?.accountId).toBe(vectors.payload.account_id);
    expect(session?.preparedCursor).toBe(0);
    expect(session?.positionKeys).toEqual(vectors.context.position_keys);
    expect(session?.model?.publicationId).toBe(vectors.payload.model.publication_id);
    expect(session?.policy.mode).toBe('browser_preferred');
  });

  it('recovers the latest signed advisor revision regardless of IndexedDB key order', async () => {
    const revision = 11;
    const advisor = {
      ...context.advisor,
      revision,
      name: 'Seer',
      profile_id: 'mcts',
      requested_config: { algorithm: 'mcts' },
      effective_config: { algorithm: 'mcts', iterations: 5000 },
    };
    const contextSha = await contextIdentityHash({
      gameId: context.game_id,
      version: context.version,
      ruleset: context.ruleset,
      revision,
      seed: context.seed,
      advisor,
      positionKeys: context.position_keys,
    });
    const updated = persistedGrant({
      key: 'new',
      revision,
      grant: signedGrant({
        ...vectors.payload,
        advisor_revision: revision,
        model: null,
        context_sha256: contextSha,
      }),
    });
    const store = persistence();
    store.listGrants = async () => [persistedGrant(), updated];
    store.loadContext = async (_key, _account, _path, _game, _version, requested) =>
      requested === revision
        ? {
            ...persistedContext,
            revision,
            payload: { ...context, advisor, advisor_revision: revision },
          }
        : persistedContext;
    const restore = () =>
      loadOfflineRecovery({
        online: false,
        now,
        pathname: ROUTE,
        accountHint: ACCOUNT,
        persistence: store,
      });
    expect(await restore()).toMatchObject({ revision, advisor: { name: 'Seer' } });
    updated.grant = { ...(updated.grant as object), sig: 'A'.repeat(86) };
    expect(await restore()).toBeNull();
  });

  it('restores only the matching signed replay from a Hall of records link', async () => {
    const gameId = vectors.payload.game_id;
    const restore = (search: string) =>
      loadOfflineRecovery({
        online: false,
        now,
        pathname: '/archive',
        search,
        accountHint: ACCOUNT,
        persistence: persistence(),
      });
    const selection = '?ruleset=brandubh&selected=' + gameId;
    const single = selection + '&review=account-single-player';
    expect(await restore(single)).toMatchObject({ gameId, basePath: '/games' });
    expect(await restore(single + '&view=list')).toBeNull();
    expect(await restore(selection + '&review=local')).toBeNull();
    expect(await restore(selection)).toBeNull();
    expect(await restore(single.replace(gameId, 'f'.repeat(32)))).toBeNull();
    const online = selection + '&review=online';
    expect(recoveryRoute('/archive', online)).toEqual({ gameId, basePath: '/history/online' });
    expect(await restore(online)).toBeNull();
  });

  it('restores a completed online review only with its own signed online grant', async () => {
    const gameId = 'online-' + vectors.payload.game_id;
    const basePath = '/history/online';
    const contextSha = await contextIdentityHash({
      gameId,
      version: context.version,
      ruleset: context.ruleset,
      revision: context.advisor_revision,
      seed: context.seed,
      advisor: context.advisor,
      positionKeys: context.position_keys,
    });
    const grant = persistedGrant({
      gameId,
      basePath,
      grant: signedGrant({
        ...vectors.payload,
        game_id: gameId,
        base_path: basePath,
        context_sha256: contextSha,
      }),
    });
    const restore = (review: string) =>
      loadOfflineRecovery({
        online: false,
        now,
        pathname: '/archive',
        search: '?review=' + review + '&selected=' + gameId,
        accountHint: ACCOUNT,
        persistence: persistence([grant], {
          ...persistedContext,
          gameId,
          basePath,
          payload: { ...context, game_id: gameId },
        }),
      });
    expect(await restore('online')).toMatchObject({ gameId, basePath });
    expect(await restore('account-single-player')).toBeNull();
  });

  it('never restores anything while online', async () => {
    expect(await loadOfflineRecovery({ online: true, now, persistence: persistence() })).toBeNull();
  });

  it('rejects a modified grant signature and an expired grant', async () => {
    const tampered = persistedGrant();
    tampered.grant = { ...(tampered.grant as object), sig: 'A'.repeat(86) };
    expect(
      await loadOfflineRecovery({
        online: false,
        now,
        pathname: ROUTE,
        accountHint: ACCOUNT,
        persistence: persistence([tampered]),
      }),
    ).toBeNull();
    expect(
      await loadOfflineRecovery({
        online: false,
        now: (vectors.payload.expires_at + 1) * 1000,
        pathname: ROUTE,
        accountHint: ACCOUNT,
        persistence: persistence(),
      }),
    ).toBeNull();
  });

  it('does not fall back to another account when the newest grant is invalid', async () => {
    const older = persistedGrant({
      account: 'other-account',
      key: 'other',
      savedAt: 1,
    });
    const newest = persistedGrant({ savedAt: 2 });
    newest.grant = { ...(newest.grant as object), sig: 'A'.repeat(86) };
    expect(
      await loadOfflineRecovery({
        online: false,
        now,
        pathname: ROUTE,
        accountHint: ACCOUNT,
        persistence: persistence([newest, older]),
      }),
    ).toBeNull();
  });

  it('requires the exact authorized model catalogue for neural recovery', async () => {
    const store = persistence();
    (store as unknown as { loadModelCatalog: () => Promise<null> }).loadModelCatalog = async () =>
      null;
    expect(
      await loadOfflineRecovery({
        online: false,
        now,
        pathname: ROUTE,
        accountHint: ACCOUNT,
        persistence: store,
      }),
    ).toBeNull();
  });

  it('never restores a different replay route or another account', async () => {
    expect(
      await loadOfflineRecovery({
        online: false,
        now,
        pathname: `/games/${'f'.repeat(32)}`,
        accountHint: ACCOUNT,
        persistence: persistence(),
      }),
    ).toBeNull();
    expect(
      await loadOfflineRecovery({
        online: false,
        now,
        pathname: ROUTE,
        accountHint: 'another-account',
        persistence: persistence(),
      }),
    ).toBeNull();
    expect(
      await loadOfflineRecovery({
        online: false,
        now,
        pathname: '/watch/public',
        accountHint: ACCOUNT,
        persistence: persistence(),
      }),
    ).toBeNull();
  });

  it('rejects a context that no longer matches the granted identity', async () => {
    const changed = {
      ...context,
      seed: (context.seed ?? 0) + 1,
    };
    const store = persistence([persistedGrant()], {
      key: 'context',
      account: vectors.payload.account_id,
      gameId: vectors.payload.game_id,
      basePath: '/games',
      version: vectors.payload.game_version,
      revision: vectors.payload.advisor_revision,
      cursor: 0,
      positionKey: vectors.context.position_keys[0],
      payload: changed,
      bytes: 100,
      epoch: 0,
      savedAt: 1000,
    });
    expect(
      await loadOfflineRecovery({
        online: false,
        now,
        pathname: ROUTE,
        accountHint: ACCOUNT,
        persistence: store,
      }),
    ).toBeNull();
  });
});
