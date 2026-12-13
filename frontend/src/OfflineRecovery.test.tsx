import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const recoveryAuthorizationCurrent = vi.fn();
vi.mock('./browserAnalysis/recovery', () => ({
  recoveryAuthorizationCurrent: (...args: unknown[]) => recoveryAuthorizationCurrent(...args),
  recoveryPolicy: (raw: unknown) => raw,
}));

const runLocalAnalysis = vi.fn();
const setAnalysisAccount = vi.fn(async () => undefined);
const setAnalysisPolicy = vi.fn(async () => undefined);
vi.mock('./browserAnalysis/loader', () => ({
  loadAnalysisIntegration: vi.fn(async () => ({
    runLocalAnalysis,
    setAnalysisAccount,
    setAnalysisPolicy,
  })),
}));

let invalidationHandler: ((account: string, epoch: number) => void) | null = null;
vi.mock('./browserAnalysis/sessionInvalidation', () => ({
  onOfflineInvalidation: (handler: (account: string, epoch: number) => void) => {
    invalidationHandler = handler;
    return () => {
      invalidationHandler = null;
    };
  },
}));

import OfflineRecovery from './OfflineRecovery';
import type { RecoverySession } from './browserAnalysis/recovery';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

function session(overrides: Partial<RecoverySession> = {}): RecoverySession {
  const state = {
    board: Array.from({ length: 49 }, (_, index) => (index === 24 ? 'K' : '.')),
    turn: 'attackers',
    ply: 2,
    winner: null,
    reason: null,
    legal_moves: [],
    captured: { attackers: 0, defenders: 0 },
  };
  return {
    accountId: 'recovery-account',
    gameId: 'game-recovery',
    basePath: '/games',
    version: 3,
    revision: 2,
    preparedCursor: 2,
    ruleset: 'brandubh',
    size: 7,
    states: [state, state, state, state],
    positionKeys: ['key-0', 'key-1', 'key-2', 'key-3'],
    historyKeys: ['key-0'],
    seed: 7,
    advisor: {
      name: 'Jarl advisor',
      profile_id: 'alpha_beta',
      requested_config: { algorithm: 'alpha_beta', depth: 3, time_limit: 1 },
      effective_config: { algorithm: 'alpha_beta', depth: 3, time_limit: 1 },
      seed_with_ply: true,
      time_limit: 5,
      show_win_chances: true,
      revision: 2,
    },
    policy: {
      mode: 'browser_preferred',
      browserDelivery: true,
      browserExecution: true,
      serverComputation: true,
      fallback: true,
      webgpu: false,
      offlineAuthorizationSeconds: 900,
      limits: { maxConcurrent: 1, maxPerUser: 1, requestsPerMinute: 10 },
    },
    runtimeId: '0123456789abcdef',
    model: null,
    epoch: 1,
    issuedAt: 1_700_000_000,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    ...overrides,
  };
}

const report = (cursor: number) => ({
  cursor,
  status: 'complete',
  hint: { agent_id: 'advisor', move: { source: 24, target: 17 } },
  evaluations: [
    {
      agent_id: 'advisor',
      role: 'advisor',
      name: 'Jarl',
      source: 'heuristic',
      config: {},
      win_probability: 0.3,
    },
  ],
});

beforeEach(() => {
  recoveryAuthorizationCurrent.mockReset();
  runLocalAnalysis.mockReset();
  setAnalysisAccount.mockClear();
  setAnalysisPolicy.mockClear();
  invalidationHandler = null;
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => 'visible',
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (document as { visibilityState?: string }).visibilityState;
});

describe('offline recovery authorization presentation', () => {
  it('does not present protected content until authorization revalidation succeeds', async () => {
    const gate = deferred<boolean>();
    recoveryAuthorizationCurrent.mockReturnValueOnce(gate.promise);
    render(<OfflineRecovery session={session()} />);
    expect(screen.getByRole('status')).toHaveTextContent('Checking offline authorization…');
    expect(screen.queryByRole('grid')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Analyze this position' })).toBeNull();
    await act(async () => gate.resolve(true));
    expect(await screen.findByRole('grid')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Analyze this position' })).toBeEnabled();
  });

  it('hides protected content while hidden and requires a fresh check on restore', async () => {
    recoveryAuthorizationCurrent.mockResolvedValueOnce(true);
    render(<OfflineRecovery session={session()} />);
    await screen.findByRole('grid');
    const revalidation = deferred<boolean>();
    recoveryAuthorizationCurrent.mockReturnValueOnce(revalidation.promise);
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    // A restored back-forward snapshot must not paint protected content.
    expect(screen.queryByRole('grid')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Checking offline authorization…');
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(screen.queryByRole('grid')).toBeNull();
    await act(async () => revalidation.resolve(true));
    expect(await screen.findByRole('grid')).toBeVisible();
  });

  it('closes the surface when a restored check reports invalid authorization', async () => {
    recoveryAuthorizationCurrent.mockResolvedValueOnce(true);
    render(<OfflineRecovery session={session()} />);
    await screen.findByRole('grid');
    const revalidation = deferred<boolean>();
    recoveryAuthorizationCurrent.mockReturnValueOnce(revalidation.promise);
    await act(async () => {
      fireEvent(window, new Event('pageshow'));
    });
    expect(screen.queryByRole('grid')).toBeNull();
    await act(async () => revalidation.resolve(false));
    expect(
      screen.getByText('Offline analysis authorization has ended. Reconnect to revalidate.'),
    ).toBeVisible();
    expect(screen.queryByRole('grid')).toBeNull();
  });

  it('treats a backward clock jump conservatively during revalidation', async () => {
    recoveryAuthorizationCurrent.mockResolvedValue(true);
    const wall = Date.now();
    render(<OfflineRecovery session={session()} />);
    await screen.findByRole('grid');
    const firstCall = recoveryAuthorizationCurrent.mock.calls[0][1] as number;
    expect(firstCall).toBeGreaterThanOrEqual(wall);
    vi.spyOn(Date, 'now').mockReturnValue(wall - 600_000);
    await act(async () => {
      fireEvent(window, new Event('focus'));
    });
    const secondCall = recoveryAuthorizationCurrent.mock.calls.at(-1)?.[1] as number;
    expect(secondCall).toBeGreaterThanOrEqual(firstCall);
  });

  it('shows the ended state for an already expired immutable expiry', async () => {
    render(
      <OfflineRecovery session={session({ expiresAt: Math.floor(Date.now() / 1000) - 60 })} />,
    );
    expect(
      screen.getByText('Offline analysis authorization has ended. Reconnect to revalidate.'),
    ).toBeVisible();
    expect(screen.queryByRole('grid')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Analyze this position' })).toBeNull();
  });
});

describe('offline recovery result publication identity', () => {
  async function readySession() {
    recoveryAuthorizationCurrent.mockResolvedValue(true);
    render(<OfflineRecovery session={session()} />);
    await screen.findByRole('grid');
  }

  it('pairs a read-only board hint with the current side estimate until navigation', async () => {
    await readySession();
    runLocalAnalysis.mockResolvedValueOnce({ report: report(2) });
    fireEvent.click(screen.getByRole('button', { name: 'Analyze this position' }));
    expect(
      await screen.findByRole('meter', { name: 'Jarl estimate for Attackers' }),
    ).toHaveAttribute('aria-valuenow', '30');
    expect(screen.getByText('Suggested move: d4 → d5')).toBeVisible();
    expect(screen.getByRole('gridcell', { name: /d4, .*suggested source/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('gridcell', { name: /d5, .*suggested target/ })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Next position' }));
    expect(screen.queryByRole('meter')).toBeNull();
    expect(screen.queryByText(/Suggested move/)).toBeNull();
    expect(screen.queryByRole('gridcell', { name: /suggested/ })).toBeNull();
  });

  it('never publishes a delayed result after explicit cancellation', async () => {
    await readySession();
    const analysis = deferred<{ report: unknown }>();
    runLocalAnalysis.mockReturnValueOnce(analysis.promise);
    const publication = deferred<boolean>();
    fireEvent.click(screen.getByRole('button', { name: 'Analyze this position' }));
    await waitFor(() => expect(runLocalAnalysis).toHaveBeenCalledTimes(1));
    recoveryAuthorizationCurrent.mockReturnValueOnce(publication.promise);
    await act(async () => analysis.resolve({ report: report(2) }));
    // The post-search authorization check is now held; the run is still pending.
    expect(screen.getByText('Preparing analysis…')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel analysis' }));
    await act(async () => publication.resolve(true));
    expect(screen.queryByRole('meter')).toBeNull();
    await waitFor(() => expect(screen.queryByText('Preparing analysis…')).toBeNull());
  });

  it('never publishes a delayed result after cursor navigation', async () => {
    await readySession();
    const analysis = deferred<{ report: unknown }>();
    runLocalAnalysis.mockReturnValueOnce(analysis.promise);
    const publication = deferred<boolean>();
    fireEvent.click(screen.getByRole('button', { name: 'Analyze this position' }));
    await waitFor(() => expect(runLocalAnalysis).toHaveBeenCalledTimes(1));
    recoveryAuthorizationCurrent.mockReturnValueOnce(publication.promise);
    await act(async () => analysis.resolve({ report: report(2) }));
    // The post-search authorization check is now held; the run is still pending.
    expect(screen.getByText('Preparing analysis…')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Next position' }));
    expect(screen.getByText('Position 4 of 4')).toBeVisible();
    await act(async () => publication.resolve(true));
    expect(screen.queryByRole('meter')).toBeNull();
    await waitFor(() => expect(screen.queryByText('Preparing analysis…')).toBeNull());
  });

  it('hides protected content when a held publication check reports revocation', async () => {
    await readySession();
    const analysis = deferred<{ report: unknown }>();
    runLocalAnalysis.mockReturnValueOnce(analysis.promise);
    const publication = deferred<boolean>();
    fireEvent.click(screen.getByRole('button', { name: 'Analyze this position' }));
    await waitFor(() => expect(runLocalAnalysis).toHaveBeenCalledTimes(1));
    recoveryAuthorizationCurrent.mockReturnValueOnce(publication.promise);
    await act(async () => analysis.resolve({ report: report(2) }));
    // The post-search authorization check is now held; the run is still pending.
    expect(screen.getByText('Preparing analysis…')).toBeVisible();
    await act(async () => publication.resolve(false));
    expect(
      screen.getByText('Offline analysis authorization has ended. Reconnect to revalidate.'),
    ).toBeVisible();
    expect(screen.queryByRole('meter')).toBeNull();
    expect(screen.queryByRole('grid')).toBeNull();
  });

  it('a successful delayed check cannot resurrect a revoked surface', async () => {
    await readySession();
    const revalidation = deferred<boolean>();
    recoveryAuthorizationCurrent.mockReturnValueOnce(revalidation.promise);
    await act(async () => {
      fireEvent(window, new Event('focus'));
    });
    await act(async () => invalidationHandler?.('recovery-account', 4));
    await act(async () => revalidation.resolve(true));
    expect(
      screen.getByText('Offline analysis authorization has ended. Reconnect to revalidate.'),
    ).toBeVisible();
    expect(screen.queryByRole('grid')).toBeNull();
  });

  it('never publishes a result prepared for a replaced recovery session', async () => {
    recoveryAuthorizationCurrent.mockResolvedValue(true);
    const { rerender } = render(<OfflineRecovery session={session()} />);
    await screen.findByRole('grid');
    const analysis = deferred<{ report: unknown }>();
    runLocalAnalysis.mockReturnValueOnce(analysis.promise);
    const publication = deferred<boolean>();
    fireEvent.click(screen.getByRole('button', { name: 'Analyze this position' }));
    await waitFor(() => expect(runLocalAnalysis).toHaveBeenCalledTimes(1));
    recoveryAuthorizationCurrent.mockReturnValueOnce(publication.promise);
    await act(async () => analysis.resolve({ report: report(2) }));
    // The post-search authorization check is now held; the run is still pending.
    expect(screen.getByText('Preparing analysis…')).toBeVisible();
    rerender(<OfflineRecovery session={session({ preparedCursor: 1, version: 4 })} />);
    await act(async () => publication.resolve(true));
    expect(screen.queryByRole('meter')).toBeNull();
    await waitFor(() => expect(screen.queryByText('Preparing analysis…')).toBeNull());
  });

  it('cannot publish after the recovery surface unmounts', async () => {
    recoveryAuthorizationCurrent.mockResolvedValue(true);
    const { unmount } = render(<OfflineRecovery session={session()} />);
    await screen.findByRole('grid');
    const analysis = deferred<{ report: unknown }>();
    runLocalAnalysis.mockReturnValueOnce(analysis.promise);
    const publication = deferred<boolean>();
    fireEvent.click(screen.getByRole('button', { name: 'Analyze this position' }));
    await waitFor(() => expect(runLocalAnalysis).toHaveBeenCalledTimes(1));
    recoveryAuthorizationCurrent.mockReturnValueOnce(publication.promise);
    await act(async () => analysis.resolve({ report: report(2) }));
    // The post-search authorization check is now held; the run is still pending.
    expect(screen.getByText('Preparing analysis…')).toBeVisible();
    unmount();
    await act(async () => publication.resolve(true));
    expect(screen.queryByRole('meter')).toBeNull();
  });
});

describe('offline recovery lifecycle and monotonic expiry', () => {
  it('cannot restore protected content from a check that was pending while hidden', async () => {
    recoveryAuthorizationCurrent.mockResolvedValueOnce(true);
    render(<OfflineRecovery session={session()} />);
    await screen.findByRole('grid');
    const revalidation = deferred<boolean>();
    recoveryAuthorizationCurrent.mockReturnValueOnce(revalidation.promise);
    await act(async () => {
      fireEvent(window, new Event('focus'));
    });
    expect(screen.queryByRole('grid')).toBeNull();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => revalidation.resolve(true));
    expect(screen.queryByRole('grid')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Checking offline authorization…');
  });

  it('requires a fresh successful foreground validation before presenting content', async () => {
    recoveryAuthorizationCurrent.mockResolvedValueOnce(true);
    render(<OfflineRecovery session={session()} />);
    await screen.findByRole('grid');
    const foreground = deferred<boolean>();
    recoveryAuthorizationCurrent.mockReturnValueOnce(foreground.promise);
    await act(async () => {
      fireEvent(window, new Event('focus'));
    });
    // Existing protected content is hidden immediately while the check is pending.
    expect(screen.queryByRole('grid')).toBeNull();
    await act(async () => foreground.resolve(true));
    expect(await screen.findByRole('grid')).toBeVisible();
  });

  it('ignores an older check that resolves after a newer validation began', async () => {
    recoveryAuthorizationCurrent.mockResolvedValueOnce(true);
    render(<OfflineRecovery session={session()} />);
    await screen.findByRole('grid');
    const older = deferred<boolean>();
    const newer = deferred<boolean>();
    recoveryAuthorizationCurrent.mockReturnValueOnce(older.promise);
    await act(async () => {
      fireEvent(window, new Event('focus'));
    });
    recoveryAuthorizationCurrent.mockReturnValueOnce(newer.promise);
    await act(async () => {
      fireEvent(window, new Event('focus'));
    });
    await act(async () => older.resolve(true));
    expect(screen.queryByRole('grid')).toBeNull();
    await act(async () => newer.resolve(false));
    expect(
      screen.getByText('Offline analysis authorization has ended. Reconnect to revalidate.'),
    ).toBeVisible();
    expect(screen.queryByRole('grid')).toBeNull();
  });

  it('enforces elapsed expiry after a backward wall-clock change', async () => {
    recoveryAuthorizationCurrent.mockResolvedValue(true);
    const wall = Date.now();
    const mono = performance.now();
    vi.spyOn(Date, 'now').mockReturnValue(wall);
    vi.spyOn(performance, 'now').mockReturnValue(mono);
    render(
      <OfflineRecovery session={session({ expiresAt: Math.floor((wall + 60_000) / 1000) })} />,
    );
    await screen.findByRole('grid');
    // The wall clock moves backwards while real elapsed time passes the signed
    // expiry; the monotonic anchor must still end the authorization.
    vi.spyOn(Date, 'now').mockReturnValue(wall - 3_600_000);
    vi.spyOn(performance, 'now').mockReturnValue(mono + 120_000);
    await act(async () => {
      fireEvent(window, new Event('focus'));
    });
    expect(
      screen.getByText('Offline analysis authorization has ended. Reconnect to revalidate.'),
    ).toBeVisible();
    expect(screen.queryByRole('grid')).toBeNull();
  });

  it('ignores a pending authorization check from a replaced session', async () => {
    recoveryAuthorizationCurrent.mockResolvedValueOnce(true);
    const { rerender } = render(<OfflineRecovery session={session()} />);
    await screen.findByRole('grid');
    const stale = deferred<boolean>();
    recoveryAuthorizationCurrent.mockReturnValueOnce(stale.promise);
    await act(async () => {
      fireEvent(window, new Event('focus'));
    });
    recoveryAuthorizationCurrent.mockResolvedValueOnce(true);
    rerender(<OfflineRecovery session={session({ preparedCursor: 1, version: 5 })} />);
    await act(async () => stale.resolve(true));
    // The replaced session's own check succeeds; the stale one cannot present
    // the previous session's content.
    expect(await screen.findByRole('grid')).toBeVisible();
    expect(screen.getByText('Position 2 of 4')).toBeVisible();
  });
});
