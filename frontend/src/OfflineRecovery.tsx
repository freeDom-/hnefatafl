import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Board from './Board';
import AgentAnalysis from './AgentAnalysis';
import { translate, useI18n } from './i18n';
import type { AnalyticsSettings, Advisor, PositionAnalysis } from './analysisTypes';
import type { Config } from './types';
import type { Game, Move, Side } from './types';
import { loadAnalysisIntegration } from './browserAnalysis/loader';
import type { LocalAnalysisStage } from './browserAnalysis/integration';
import type { RecoverySession } from './browserAnalysis/recovery';
import { recoveryGerman } from './locales/de-recovery';
import { formatLocalDateTime } from './localDateTime';
import './analysis.css';

function stateAt(session: RecoverySession, cursor: number): Record<string, unknown> {
  return session.states[Math.min(Math.max(cursor, 0), session.states.length - 1)];
}

function syntheticGame(session: RecoverySession, cursor: number): Game {
  const state = stateAt(session, cursor);
  const captured = (state.captured ?? {}) as Record<string, unknown>;
  const legal = Array.isArray(state.legal_moves) ? (state.legal_moves as Move[]) : [];
  const side = (state.turn === 'defenders' ? 'defenders' : 'attackers') as Side;
  return {
    id: session.gameId,
    ruleset: session.ruleset,
    size: session.size,
    board: state.board as string[],
    turn: side,
    ply: Number.isInteger(state.ply) ? Number(state.ply) : cursor,
    winner: (state.winner as Side | 'draw' | null) ?? null,
    reason: typeof state.reason === 'string' ? state.reason : null,
    moves: [],
    cursor,
    total_moves: session.positionKeys.length - 1,
    legal_moves: legal,
    mode: 'human-ai',
    players: {
      attackers: { name: '', kind: 'human', config: {} },
      defenders: { name: '', kind: 'ai', config: {} },
    },
    version: session.version,
    captured: {
      attackers: Number(captured.attackers ?? 0) || 0,
      defenders: Number(captured.defenders ?? 0) || 0,
    },
    created_at: new Date(session.issuedAt * 1000).toISOString(),
    analysis_enabled: true,
  };
}

function syntheticSettings(session: RecoverySession): AnalyticsSettings {
  const advisor: Advisor = {
    name: session.advisor.name ?? 'Advisor',
    profile_id: session.advisor.profile_id,
    profile_name: session.advisor.profile_id,
    model_name: session.advisor.model_name,
    config: session.advisor.requested_config as Config,
  };
  return {
    advisor,
    time_limit: session.advisor.time_limit,
    show_win_chances: session.advisor.show_win_chances,
    revision: session.advisor.revision,
  };
}

export default function OfflineRecovery({ session }: { session: RecoverySession }) {
  const { language, locale } = useI18n();
  // The deferred German copy is interpolated through the existing translator;
  // it stays out of the eager dictionary.
  const t = (source: string, values: Record<string, string | number> = {}) =>
    translate(language === 'de' ? (recoveryGerman[source] ?? source) : source, values, language);
  const [cursor, setCursor] = useState(() => session.preparedCursor);
  const [report, setReport] = useState<PositionAnalysis | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCategory, setErrorCategory] = useState<string | null>(null);
  const [stage, setStage] = useState<LocalAnalysisStage | undefined>(undefined);
  const [reconnected, setReconnected] = useState(false);
  const [terminated, setTerminated] = useState<'expired' | 'revoked' | null>(() =>
    Date.now() >= session.expiresAt * 1000 ? 'expired' : null,
  );
  // Protected content is only presented after the persisted authorization has
  // been revalidated. This also covers a restored back-forward cache snapshot
  // that would otherwise paint stale protected content before revalidation.
  const [authorized, setAuthorized] = useState(false);
  const operation = useRef<{
    id: number;
    controller: AbortController;
    cursor: number;
    session: RecoverySession;
  } | null>(null);
  const operationSequence = useRef(0);
  const validation = useRef(0);
  // Presentation eligibility belongs to one session and lifecycle generation:
  // hiding the document or restoring a page invalidates older checks.
  const lifecycle = useRef(0);
  const latestWall = useRef(Date.now());
  const clockAnchor = useRef({
    wall: Date.now(),
    mono: typeof performance !== 'undefined' ? performance.now() : Date.now(),
  });
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;
  const terminatedRef = useRef(terminated);
  terminatedRef.current = terminated;
  const game = useMemo(() => syntheticGame(session, cursor), [session, cursor]);
  const settings = useMemo(() => syntheticSettings(session), [session]);

  /**
   * Conservative authorization time. Alongside the maximum observed wall time
   * this advances monotonically with elapsed performance time, so a backward
   * clock change (or a suspended tab whose wall clock was adjusted) cannot pause
   * or extend the immutable signed expiry.
   */
  const wallNow = useCallback(() => {
    const wall = Date.now();
    const mono = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const advanced = clockAnchor.current.wall + (mono - clockAnchor.current.mono);
    const effective = Math.max(wall, advanced, latestWall.current);
    latestWall.current = effective;
    return effective;
  }, []);

  const end = useCallback((reason: 'expired' | 'revoked') => {
    terminatedRef.current = reason;
    setTerminated(reason);
    setReport(null);
    setStage(undefined);
    setError(null);
    setErrorCategory(null);
    setAuthorized(false);
    operation.current?.controller.abort();
    validation.current += 1;
  }, []);

  /**
   * Revalidate the persisted grant, signed expiry and authorization epoch.
   * Only the newest validation may publish its outcome; a delayed success can
   * never resurrect revoked, expired or superseded content.
   */
  const authorize = useCallback(
    async ({ hide = false }: { hide?: boolean } = {}) => {
      if (terminatedRef.current) return false;
      const request = ++validation.current;
      const generation = lifecycle.current;
      const ownedSession = session;
      const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (hide || hidden()) {
        setAuthorized(false);
      }
      const wall = wallNow();
      if (wall >= ownedSession.expiresAt * 1000) {
        end('expired');
        return false;
      }
      try {
        const module = await import('./browserAnalysis/recovery');
        const current = await module.recoveryAuthorizationCurrent(ownedSession, wall);
        if (
          request !== validation.current ||
          generation !== lifecycle.current ||
          terminatedRef.current ||
          sessionRef.current !== ownedSession
        ) {
          return false;
        }
        // Recheck after the asynchronous validation: time may have crossed the
        // immutable expiry or the document may have been hidden meanwhile.
        const after = wallNow();
        if (after >= ownedSession.expiresAt * 1000) {
          end('expired');
          return false;
        }
        if (hidden()) {
          setAuthorized(false);
          return false;
        }
        if (!current) {
          end('revoked');
          return false;
        }
        setAuthorized(true);
        return true;
      } catch {
        if (
          request === validation.current &&
          generation === lifecycle.current &&
          !terminatedRef.current
        ) {
          end('revoked');
        }
        return false;
      }
    },
    [end, session, wallNow],
  );

  useEffect(() => {
    const online = () => setReconnected(true);
    window.addEventListener('online', online);
    return () => {
      window.removeEventListener('online', online);
    };
  }, []);

  useEffect(() => {
    // A new or replaced recovery session starts from a hidden, unvalidated
    // state so no result prepared for the previous session can remain visible.
    lifecycle.current += 1;
    validation.current += 1;
    clockAnchor.current = {
      wall: Date.now(),
      mono: typeof performance !== 'undefined' ? performance.now() : Date.now(),
    };
    latestWall.current = clockAnchor.current.wall;
    terminatedRef.current = Date.now() >= session.expiresAt * 1000 ? 'expired' : null;
    setTerminated(terminatedRef.current);
    setAuthorized(false);
    setReport(null);
    setStage(undefined);
    setError(null);
    setErrorCategory(null);
    setPending(false);
    setCursor(session.preparedCursor);
    operation.current?.controller.abort();
    operation.current = null;
    void authorize({ hide: true });
    return () => {
      validation.current += 1;
      operation.current?.controller.abort();
    };
  }, [authorize, session]);

  useEffect(() => {
    // Authorization is rechecked on foreground restoration. Content is hidden
    // while hidden and on back-forward restore, then presented only after the
    // asynchronous check succeeds. Expiry hides the replay and results; a
    // cross-tab invalidation closes the surface instead of leaving stale
    // protected content on screen.
    const remaining = session.expiresAt * 1000 - wallNow();
    const timer =
      remaining > 0
        ? setTimeout(() => end('expired'), Math.min(remaining, 2 ** 31 - 1))
        : undefined;
    if (remaining <= 0) end('expired');
    let alive = true;
    let unsubscribe: () => void = () => undefined;
    void import('./browserAnalysis/sessionInvalidation').then((module) => {
      if (!alive) return;
      unsubscribe = module.onOfflineInvalidation((accountId) => {
        if (accountId !== session.accountId) return;
        end('revoked');
      });
    });
    const hidden = () => {
      if (document.visibilityState !== 'hidden') return;
      // Invalidate pending checks: a delayed success must not restore protected
      // content while the document is hidden.
      lifecycle.current += 1;
      validation.current += 1;
      setAuthorized(false);
    };
    const revalidate = () => {
      if (document.visibilityState !== 'visible') return;
      // Foreground restoration requires a fresh validation and hides protected
      // content until it succeeds.
      lifecycle.current += 1;
      setAuthorized(false);
      void authorize({ hide: true });
    };
    const restored = () => {
      lifecycle.current += 1;
      setAuthorized(false);
      void authorize({ hide: true });
    };
    document.addEventListener('visibilitychange', hidden);
    document.addEventListener('visibilitychange', revalidate);
    window.addEventListener('focus', revalidate);
    window.addEventListener('pageshow', restored);
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe();
      document.removeEventListener('visibilitychange', hidden);
      document.removeEventListener('visibilitychange', revalidate);
      window.removeEventListener('focus', revalidate);
      window.removeEventListener('pageshow', restored);
    };
  }, [authorize, end, session, wallNow]);

  const run = useCallback(
    async (target: number) => {
      if (terminatedRef.current || !authorized) return;
      operation.current?.controller.abort();
      const currentOperation = {
        id: ++operationSequence.current,
        controller: new AbortController(),
        cursor: target,
        session,
      };
      operation.current = currentOperation;
      const owned = () => operation.current === currentOperation;
      const publishable = () =>
        owned() &&
        !currentOperation.controller.signal.aborted &&
        sessionRef.current === currentOperation.session &&
        cursorRef.current === currentOperation.cursor &&
        !terminatedRef.current &&
        (typeof document === 'undefined' || document.visibilityState !== 'hidden');
      setPending(true);
      setError(null);
      setErrorCategory(null);
      setStage('preparing');
      setReport(null);
      try {
        if (!(await authorize())) return;
        if (!publishable()) return;
        const integration = await loadAnalysisIntegration();
        await integration.setAnalysisAccount(session.accountId);
        integration.setAnalysisPolicy(session.policy, session.accountId);
        if (!publishable()) return;
        const outcome = await integration.runLocalAnalysis({
          accountId: session.accountId,
          game: syntheticGame(session, target),
          basePath: session.basePath,
          cursor: target,
          settings,
          policy: session.policy,
          signal: currentOperation.controller.signal,
          offline: true,
          onStage: (next) => {
            if (publishable()) setStage(next);
          },
        });
        // The authorization check is asynchronous: cancellation, navigation, a
        // replaced session or a revocation can happen while it is pending.
        if (!(await authorize())) return;
        if (!publishable()) return;
        setReport(outcome.report);
      } catch (failure) {
        if (!owned()) return;
        if (currentOperation.controller.signal.aborted) return;
        const category = (failure as { category?: string })?.category;
        if (category === 'cancelled') {
          setError(null);
        } else {
          const message =
            (failure as { message?: string })?.message ?? t('Offline analysis could not run.');
          if (typeof console !== 'undefined')
            console.warn('Offline analysis failed', category, message);
          setErrorCategory(category ?? 'unknown');
          setError(message);
        }
      } finally {
        if (owned()) {
          operation.current = null;
          setPending(false);
          setStage(undefined);
        }
      }
    },
    [authorize, authorized, session, settings],
  );

  const cancel = () => {
    // Abort the operation but keep it active (and its pending gate) until its
    // own cleanup settles. Cancellation can never publish a delayed result and
    // a second search cannot overlap the settling operation.
    operation.current?.controller.abort();
  };

  const move = (delta: number) => {
    const next = Math.min(
      Math.max(cursor + delta, 0),
      Math.max(0, session.positionKeys.length - 1),
    );
    if (next === cursor) return;
    cancel();
    cursorRef.current = next;
    setCursor(next);
    setReport(null);
    setError(null);
    setErrorCategory(null);
  };

  if (!authorized && !terminated) {
    return (
      <main className="auth-screen analysis-recovery" role="status">
        <h1>{t('Offline analysis recovery')}</h1>
        <p>{t('Checking offline authorization…')}</p>
      </main>
    );
  }

  return (
    <main className="auth-screen analysis-recovery" role="main">
      <h1>{t('Offline analysis recovery')}</h1>
      <p role="status">
        {t(
          'This device restored one previously prepared analysis position. It is not an online session and cannot change the game.',
        )}
      </p>
      {reconnected && (
        <p role="alert">
          {t('A network connection is available again. Reload to resume online authentication.')}{' '}
          <button className="button primary" onClick={() => location.reload()}>
            {t('Reload')}
          </button>
        </p>
      )}
      {terminated && (
        <p role="alert">
          {t('Offline analysis authorization has ended. Reconnect to revalidate.')}{' '}
          <button className="button primary" onClick={() => location.reload()}>
            {t('Reload')}
          </button>
        </p>
      )}
      {!terminated && authorized && (
        <>
          <p>
            {t('Position {cursor} of {total}', {
              cursor: cursor + 1,
              total: session.positionKeys.length,
            })}
          </p>
          <div className="analysis-recovery-board">
            <Board
              game={game}
              selected={null}
              onSelect={() => undefined}
              readOnly
              hint={report?.hint?.move}
            />
          </div>
          <div className="analysis-controls">
            <button className="button" onClick={() => move(-1)} disabled={cursor <= 0}>
              {t('Previous position')}
            </button>
            <button
              className="button"
              onClick={() => move(1)}
              disabled={cursor >= session.positionKeys.length - 1}
            >
              {t('Next position')}
            </button>
          </div>
          <div className="analysis-controls">
            <button className="button primary" onClick={() => void run(cursor)} disabled={pending}>
              {t('Analyze this position')}
            </button>
            {pending && (
              <button className="button" onClick={cancel}>
                {t('Cancel analysis')}
              </button>
            )}
          </div>
          <AgentAnalysis
            game={game}
            report={report}
            pending={pending}
            failed={Boolean(error)}
            retry={() => void run(cursor)}
            stage={stage}
            offline
            analysisError={errorCategory ?? undefined}
            cancel={cancel}
            cancelled={false}
          />
          <p className="analysis-note">
            {t('Offline analysis authorization expires at {time}.', {
              time: formatLocalDateTime(new Date(session.expiresAt * 1000), locale),
            })}
          </p>
        </>
      )}
    </main>
  );
}
