/**
 * Narrow restarted-browser recovery for already authorized offline analysis.
 *
 * The application deliberately does not implement a full offline PWA or offline
 * login. After a complete browser restart without network access, this module
 * restores only the analysis context the user previously prepared: a persisted
 * canonical replay context, its verified ECDSA-signed grant and the pinned
 * public verification key. It never presents the session as authenticated,
 * never exposes unrelated account data and never permits account switching; the
 * newest authorized account/context is the only candidate.
 *
 * The site shell and lazy application chunks must already be cached by the
 * analysis service worker from the earlier online visit.
 */
import { normalizeExecutionPolicy, type ExecutionPolicy } from '../analysisPolicy';
import {
  OfflineClock,
  contextIdentityHash,
  grantKey,
  grantPolicy,
  validateGrantEnvelope,
  type GrantPayload,
} from './offlineAuthorization';
import { AnalysisPersistence, type PersistedGrant, type PersistedGrantKey } from './persistence';
import { ANALYSIS_BUILD_ID, analysisShellCacheName } from './serviceWorker';
import type { ModelManifest } from './contracts';

export interface RecoveryAdvisor {
  name?: string;
  profile_id?: string;
  model_name?: string;
  requested_config: Record<string, unknown>;
  effective_config: Record<string, unknown>;
  time_limit: number;
  show_win_chances: boolean;
  revision: number;
  seed_with_ply: boolean;
}

/** Only these routes may restore a prepared replay context. */
export function recoveryRoute(
  pathname: string,
  search = '',
): { gameId: string; basePath: '/games' | '/history/online' } | null {
  // The Hall of records retains list filters alongside the selected review.
  if (pathname === '/archive') {
    const query = new URLSearchParams(search);
    const gameId = query.get('selected');
    if (!gameId || !/^(?:online-)?[a-f0-9]{32}$/.test(gameId) || query.get('view') === 'list')
      return null;
    const review = query.get('review');
    if (review === 'account-single-player') return { gameId, basePath: '/games' };
    if (review === 'online') return { gameId, basePath: '/history/online' };
    return null;
  }
  const game = /^\/games\/([^/?#]+)\/?$/.exec(pathname);
  if (game) return { gameId: decodeURIComponent(game[1]), basePath: '/games' };
  const history = /^\/history\/online\/([^/?#]+)\/?$/.exec(pathname);
  if (history) {
    return { gameId: decodeURIComponent(history[1]), basePath: '/history/online' };
  }
  return null;
}

export interface RecoverySession {
  accountId: string;
  gameId: string;
  basePath: '/games' | '/history/online';
  version: number;
  revision: number;
  preparedCursor: number;
  ruleset: string;
  size: number;
  states: Record<string, unknown>[];
  positionKeys: string[];
  historyKeys: string[];
  seed: number | null;
  advisor: RecoveryAdvisor;
  policy: ExecutionPolicy;
  runtimeId: string;
  model: ModelManifest | null;
  epoch: number;
  storageGeneration?: number;
  issuedAt: number;
  expiresAt: number;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function contextShape(payload: unknown): {
  states: Record<string, unknown>[];
  positionKeys: string[];
  historyKeys: string[];
  cursor: number;
  seed: number | null;
  advisor: RecoveryAdvisor;
  size: number;
} | null {
  const value = record(payload);
  if (
    !value ||
    value.schema !== 1 ||
    !Array.isArray(value.states) ||
    !value.states.length ||
    !Array.isArray(value.position_keys) ||
    !Array.isArray(value.history_keys) ||
    value.position_keys.length !== value.states.length ||
    value.history_keys.length !== value.states.length
  ) {
    return null;
  }
  const states = value.states as Record<string, unknown>[];
  const first = record(states[0]);
  const board = first && Array.isArray(first.board) ? (first.board as unknown[]) : null;
  if (!board || !board.length) return null;
  const size = Math.round(Math.sqrt(board.length));
  if (size * size !== board.length) return null;
  const advisor = record(value.advisor);
  const effective = advisor ? record(advisor.effective_config) : null;
  if (!advisor || !effective) return null;
  const cursor = typeof value.cursor === 'number' ? value.cursor : 0;
  return {
    states,
    positionKeys: value.position_keys as string[],
    historyKeys: value.history_keys as string[],
    cursor: Number.isInteger(cursor) && cursor >= 0 && cursor < states.length ? cursor : 0,
    seed: typeof value.seed === 'number' ? value.seed : null,
    advisor: {
      name: typeof advisor.name === 'string' ? advisor.name : undefined,
      profile_id: typeof advisor.profile_id === 'string' ? advisor.profile_id : undefined,
      model_name: typeof advisor.model_name === 'string' ? advisor.model_name : undefined,
      requested_config: record(advisor.requested_config) ?? {},
      effective_config: effective,
      time_limit: typeof advisor.time_limit === 'number' ? advisor.time_limit : 5,
      show_win_chances: advisor.show_win_chances !== false,
      revision: typeof advisor.revision === 'number' ? advisor.revision : 0,
      seed_with_ply: advisor.seed_with_ply === true,
    },
    size,
  };
}

async function verifiedSession(
  grant: PersistedGrant,
  keys: PersistedGrantKey[],
  persistence: AnalysisPersistence,
  clock: OfflineClock,
  now?: number,
): Promise<RecoverySession | null> {
  const account = grant.account;
  if (!account) return null;
  const scope = `${account}:${grant.basePath}:${grant.gameId}:${grant.version}:${grant.revision}`;
  const context = await persistence.loadContext(
    scope,
    account,
    grant.basePath,
    grant.gameId,
    grant.version,
    grant.revision,
  );
  if (!context) return null;
  const shape = contextShape(context.payload);
  if (!shape || shape.advisor.revision !== grant.revision) return null;
  const envelope = record(grant.grant);
  const payload = record(envelope?.payload);
  if (!payload || payload.schema !== 2 || typeof payload.ruleset !== 'string') return null;
  const storedPolicy = grantPolicy(payload as unknown as GrantPayload);
  const modelBinding = record(payload.model);
  let model: ModelManifest | null = null;
  if (modelBinding) {
    const catalog = await persistence.loadModelCatalog(account);
    const match = (catalog ?? []).find((entry) => {
      const candidate = record(entry);
      return (
        candidate?.publication_id === modelBinding.publication_id &&
        candidate?.onnx_sha256 === modelBinding.artifact_sha256
      );
    });
    // A neural grant without its validated persisted catalogue cannot resolve
    // the exact authorized model after a restart.
    if (!match) return null;
    const candidate = match as Record<string, unknown>;
    model = {
      publicationId: String(candidate.publication_id),
      onnxSha256: String(candidate.onnx_sha256),
      ruleset: String(candidate.ruleset),
      boardSize: Number(candidate.board_size),
    } as unknown as ModelManifest;
  }
  // Recompute the advisor projection from the persisted canonical context, not
  // from the token, so a modified context or advisor cannot pass validation.
  const contextSha = await contextIdentityHash({
    gameId: grant.gameId,
    version: grant.version,
    ruleset: String(payload.ruleset),
    revision: shape.advisor.revision,
    seed: shape.seed,
    advisor: shape.advisor,
    positionKeys: shape.positionKeys,
  });
  const validated = await validateGrantEnvelope(
    grant.grant,
    {
      account,
      gameId: grant.gameId,
      basePath: grant.basePath,
      version: grant.version,
      revision: shape.advisor.revision,
      runtimeId: grant.runtimeId,
      ruleset: String(payload.ruleset),
      contextSha256: contextSha,
      policy: storedPolicy,
      model,
      keys,
      now,
    },
    clock,
  );
  if (!validated) return null;
  if (typeof persistence.loadRuntimeReadiness === 'function') {
    const readiness = await persistence.loadRuntimeReadiness(
      grant.runtimeId,
      'recovery',
      ANALYSIS_BUILD_ID,
    );
    if (!readiness || !readiness.urls?.length) return null;
    if (typeof caches !== 'undefined') {
      // Readiness is rechecked in the exact compatible shell cache; an evicted
      // mandatory chunk invalidates the claim instead of failing later.
      try {
        const cacheName = analysisShellCacheName(ANALYSIS_BUILD_ID);
        for (const url of readiness.urls) {
          if (!(await caches.match(url, { cacheName }))) return null;
        }
      } catch {
        return null;
      }
    }
  }
  return {
    accountId: account,
    gameId: grant.gameId,
    basePath: grant.basePath as '/games' | '/history/online',
    version: grant.version,
    revision: shape.advisor.revision,
    preparedCursor: shape.cursor,
    ruleset: String(payload.ruleset),
    size: shape.size,
    states: shape.states,
    positionKeys: shape.positionKeys,
    historyKeys: shape.historyKeys,
    seed: shape.seed,
    advisor: shape.advisor,
    policy: storedPolicy,
    runtimeId: grant.runtimeId,
    model,
    epoch: grant.epoch,
    storageGeneration: grant.storageGeneration,
    issuedAt: Number(payload.issued_at),
    expiresAt: Number(payload.expires_at),
  };
}

/**
 * Load the single newest authorized offline session, or null.
 *
 * Only a genuine offline start is considered; an online page always uses normal
 * authentication. The authenticated account hint scopes the candidate grants.
 */
export async function loadOfflineRecovery(
  options: {
    now?: number;
    online?: boolean;
    persistence?: AnalysisPersistence;
    pathname?: string;
    search?: string;
    accountHint?: string | null;
  } = {},
): Promise<RecoverySession | null> {
  const online = options.online ?? (typeof navigator !== 'undefined' && navigator.onLine !== false);
  if (online) return null;
  const persistence = options.persistence ?? new AnalysisPersistence();
  if (!(await persistence.available())) return null;
  const { offlineRecoveryDenied } = await import('./sessionInvalidation');
  const cachedAccount = (() => {
    try {
      return globalThis.localStorage?.getItem('hnefatafl-account-cache') ?? null;
    } catch {
      return null;
    }
  })();
  if (cachedAccount && offlineRecoveryDenied(cachedAccount)) return null;
  const keys = await persistence.loadGrantKeys();
  if (!keys.length) return null;
  const clock = new OfflineClock();
  const pathname = options.pathname ?? (typeof location !== 'undefined' ? location.pathname : '/');
  const search = options.search ?? (typeof location !== 'undefined' ? location.search : '');
  const route = recoveryRoute(pathname, search);
  if (!route) return null;
  // The account cache is written only by genuine authentication and removed on
  // logout/account transitions. Without it, no account may be selected merely
  // because its grant is the newest.
  let accountHint = options.accountHint;
  if (accountHint === undefined) {
    try {
      accountHint = globalThis.localStorage?.getItem('hnefatafl-account-cache') ?? null;
    } catch {
      accountHint = null;
    }
  }
  if (!accountHint) return null;
  const all =
    typeof persistence.listGrants === 'function'
      ? await persistence.listGrants(accountHint)
      : (await persistence.allGrants()).filter((grant) => grant.account === accountHint);
  // IndexedDB returns keys in lexical order. A previous advisor can still
  // have a valid signature, even after several settings changes in one game.
  // Never fall back to a superseded revision if the latest grant fails.
  const [latest] = all
    .filter(
      (grant) =>
        grant.account === accountHint &&
        grant.gameId === route.gameId &&
        grant.basePath === route.basePath,
    )
    .sort((a, b) => b.version - a.version || b.revision - a.revision || b.savedAt - a.savedAt);
  if (!latest || offlineRecoveryDenied(latest.account, latest.key)) return null;
  return verifiedSession(latest, keys, persistence, clock, options.now).catch(() => null);
}

/** Recheck persisted ownership after asynchronous restoration/UI subscription. */
export async function recoveryAuthorizationCurrent(
  session: RecoverySession,
  now = Date.now(),
  persistence: AnalysisPersistence = new AnalysisPersistence(),
): Promise<boolean> {
  if (now >= session.expiresAt * 1000) return false;
  if (typeof persistence.accountEpoch !== 'function') return true;
  const epoch = await persistence.accountEpoch(session.accountId);
  if (epoch !== session.epoch) return false;
  const key = grantKey(
    session.accountId,
    session.basePath,
    session.gameId,
    session.version,
    session.revision,
    session.runtimeId,
    session.model
      ? {
          publicationId: session.model.publicationId,
          onnxSha256: session.model.onnxSha256,
        }
      : null,
  );
  const { offlineRecoveryDenied } = await import('./sessionInvalidation');
  if (offlineRecoveryDenied(session.accountId, key)) return false;
  const stored = await persistence.loadGrant(key, session.accountId);
  return Boolean(
    stored &&
      stored.epoch === epoch &&
      (stored.storageGeneration ?? 0) === (session.storageGeneration ?? 0),
  );
}

/** Projection used when the deferred integration is constructed from recovery. */
export function recoveryPolicy(raw: unknown): ExecutionPolicy {
  return normalizeExecutionPolicy(raw, { browserDelivery: true });
}
