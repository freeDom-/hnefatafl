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
  const { language } = useI18n();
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
  const controller = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const game = useMemo(() => syntheticGame(session, cursor), [session, cursor]);
  const settings = useMemo(() => syntheticSettings(session), [session]);
  const ensureCurrent = useCallback(async () => {
    try {
      const module = await import('./browserAnalysis/recovery');
      const current = await module.recoveryAuthorizationCurrent(session);
      if (current) return true;
    } catch {
      // Inaccessible authorization evidence is conservative.
    }
    setTerminated('revoked');
    setReport(null);
    setPending(false);
    setStage(undefined);
    controller.current?.abort();
    generation.current += 1;
    return false;
  }, [session]);

  useEffect(() => {
    const online = () => setReconnected(true);
    window.addEventListener('online', online);
    return () => {
      window.removeEventListener('online', online);
      controller.current?.abort();
    };
  }, []);

  useEffect(() => {
    // Authorization is rechecked while the surface is visible. Expiry hides the
    // replay and results; a cross-tab invalidation closes the surface instead of
    // leaving stale protected content on screen.
    const remaining = session.expiresAt * 1000 - Date.now();
    const timer =
      remaining > 0
        ? setTimeout(
            () => {
              setTerminated('expired');
              setReport(null);
              controller.current?.abort();
            },
            Math.min(remaining, 2 ** 31 - 1),
          )
        : undefined;
    let alive = true;
    let unsubscribe: () => void = () => undefined;
    void import('./browserAnalysis/sessionInvalidation').then((module) => {
      if (!alive) return;
      unsubscribe = module.onOfflineInvalidation((accountId) => {
        if (accountId !== session.accountId) return;
        setTerminated('revoked');
        setReport(null);
        controller.current?.abort();
      });
    });
    // An invalidation can land between grant verification and subscription.
    void ensureCurrent();
    const revalidate = () => {
      if (document.visibilityState === 'visible') void ensureCurrent();
    };
    const restored = () => void ensureCurrent();
    document.addEventListener('visibilitychange', revalidate);
    window.addEventListener('focus', revalidate);
    window.addEventListener('pageshow', restored);
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe();
      document.removeEventListener('visibilitychange', revalidate);
      window.removeEventListener('focus', revalidate);
      window.removeEventListener('pageshow', restored);
    };
  }, [ensureCurrent, session]);

  const run = useCallback(
    async (target: number) => {
      if (terminated) return;
      controller.current?.abort();
      const operation = new AbortController();
      controller.current = operation;
      const sequence = ++generation.current;
      setPending(true);
      setError(null);
      setErrorCategory(null);
      setStage('preparing');
      setReport(null);
      try {
        if (!(await ensureCurrent())) return;
        const integration = await loadAnalysisIntegration();
        await integration.setAnalysisAccount(session.accountId);
        integration.setAnalysisPolicy(session.policy, session.accountId);
        if (operation.signal.aborted) return;
        const outcome = await integration.runLocalAnalysis({
          accountId: session.accountId,
          game: syntheticGame(session, target),
          basePath: session.basePath,
          cursor: target,
          settings,
          policy: session.policy,
          signal: operation.signal,
          offline: true,
          onStage: (next) => {
            if (generation.current === sequence) setStage(next);
          },
        });
        if (generation.current !== sequence) return;
        // Do not publish a result after expiry or a missed invalidation.
        if (!(await ensureCurrent())) return;
        if (generation.current !== sequence) return;
        setReport(outcome.report);
      } catch (failure) {
        if (generation.current !== sequence) return;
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
        if (generation.current === sequence) {
          setPending(false);
          setStage(undefined);
        }
      }
    },
    [session, settings, terminated],
  );

  const cancel = () => {
    // Keep the operation's generation and pending gate until its own cleanup
    // settles. An immediate second click must not overlap the cancelled run.
    controller.current?.abort();
  };

  const move = (delta: number) => {
    const next = Math.min(
      Math.max(cursor + delta, 0),
      Math.max(0, session.positionKeys.length - 1),
    );
    if (next === cursor) return;
    cancel();
    setCursor(next);
    setReport(null);
    setError(null);
    setErrorCategory(null);
  };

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
      {!terminated && (
        <>
          <p>
            {t('Position {cursor} of {total}', {
              cursor: cursor + 1,
              total: session.positionKeys.length,
            })}
          </p>
          <div className="analysis-recovery-board">
            <Board game={game} selected={null} onSelect={() => undefined} readOnly />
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
              time: new Date(session.expiresAt * 1000).toLocaleString(),
            })}
          </p>
        </>
      )}
    </main>
  );
}
