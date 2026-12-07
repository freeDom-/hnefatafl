import { afterEach, describe, expect, it, vi } from 'vitest';

const invalidateAccount = vi.fn(async () => 4);
vi.mock('./persistence', () => ({
  AnalysisPersistence: class {
    invalidateAccount = invalidateAccount;
  },
}));

import { ApiError } from '../api';
import {
  ANALYSIS_INVALIDATION_KEY,
  handleAuthenticationFailure,
  awaitOfflineInvalidation,
  invalidateAuth,
  reconcileAccountAuthorization,
  invalidateOfflineSession,
  offlineRecoveryDenied,
  offlineDenialVersion,
  offlineGlobalDenied,
  denyOfflineRecovery,
  clearOfflineDenial,
  onOfflineInvalidation,
} from './sessionInvalidation';

function event(message: Record<string, unknown>) {
  window.dispatchEvent(
    new StorageEvent('storage', {
      key: ANALYSIS_INVALIDATION_KEY,
      newValue: JSON.stringify({ schema: 1, at: Date.now(), ...message }),
    }),
  );
}

afterEach(() => {
  invalidateAccount.mockClear();
});

describe('authentication lifecycle fail-closed invalidation', () => {
  it('commits denial evidence before the persisted deletion and clears it on success', async () => {
    let finish!: (epoch: number) => void;
    invalidateAccount.mockImplementationOnce(
      () => new Promise<number>((resolve) => (finish = resolve)),
    );
    const pending = invalidateAuth('auth-lifecycle-a');
    // Proof of the marker is available before the asynchronous deletion settles.
    expect(offlineRecoveryDenied('auth-lifecycle-a')).toBe(true);
    finish(7);
    await expect(pending).resolves.toBe(7);
    expect(offlineRecoveryDenied('auth-lifecycle-a')).toBe(false);
  });

  it('keeps the marker when the persisted invalidation fails', async () => {
    invalidateAccount.mockResolvedValueOnce(-1);
    await expect(invalidateAuth('auth-lifecycle-failed')).resolves.toBe(-1);
    expect(offlineRecoveryDenied('auth-lifecycle-failed')).toBe(true);
    clearOfflineDenial('auth-lifecycle-failed');
  });

  it('clears retained evidence only when a later authentication invalidation succeeds', async () => {
    invalidateAccount.mockResolvedValueOnce(-1);
    await invalidateAuth('auth-lifecycle-repair');
    expect(offlineRecoveryDenied('auth-lifecycle-repair')).toBe(true);
    invalidateAccount.mockClear();
    invalidateAccount.mockResolvedValueOnce(9);
    await expect(reconcileAccountAuthorization('auth-lifecycle-repair')).resolves.toBe(9);
    expect(invalidateAccount).toHaveBeenCalledWith('auth-lifecycle-repair');
    expect(offlineRecoveryDenied('auth-lifecycle-repair')).toBe(false);
  });

  it('does not invalidate again when no retained global evidence remains', async () => {
    invalidateAccount.mockClear();
    await expect(reconcileAccountAuthorization('auth-lifecycle-clean')).resolves.toBe(0);
    expect(invalidateAccount).not.toHaveBeenCalled();
  });

  it('keeps a concurrent newer denial when an older authentication snapshot clears', async () => {
    let finish!: (epoch: number) => void;
    invalidateAccount.mockImplementationOnce(
      () => new Promise<number>((resolve) => (finish = resolve)),
    );
    const pending = invalidateAuth('auth-lifecycle-race');
    denyOfflineRecovery('auth-lifecycle-race');
    finish(3);
    await pending;
    expect(offlineRecoveryDenied('auth-lifecycle-race')).toBe(true);
    clearOfflineDenial('auth-lifecycle-race');
  });
});

describe('concurrent authentication invalidation semantics', () => {
  it('covers both markers of two concurrent authentication callers', async () => {
    let finishFirst!: (epoch: number) => void;
    invalidateAccount.mockImplementationOnce(
      () => new Promise<number>((resolve) => (finishFirst = resolve)),
    );
    const first = invalidateAuth('gg01-concurrent');
    const second = invalidateAuth('gg01-concurrent');
    expect(offlineRecoveryDenied('gg01-concurrent')).toBe(true);
    finishFirst(6);
    await Promise.all([first, second]);
    expect(offlineRecoveryDenied('gg01-concurrent')).toBe(false);
    // A genuinely newer marker is serialized rather than silently coalesced.
    expect(invalidateAccount.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('coalesces an integration cleanup path that observes the auth marker', async () => {
    invalidateAccount.mockClear();
    const authentication = invalidateAuth('gg01-shared-event');
    const integration = invalidateOfflineSession('gg01-shared-event');
    await Promise.all([authentication, integration]);
    expect(invalidateAccount).toHaveBeenCalledTimes(1);
    expect(offlineRecoveryDenied('gg01-shared-event')).toBe(false);
  });

  it('serializes a newer scoped denial behind an older invalidation', async () => {
    let finishFirst!: (epoch: number) => void;
    invalidateAccount.mockImplementationOnce(
      () => new Promise<number>((resolve) => (finishFirst = resolve)),
    );
    const older = invalidateAuth('gg01-newer');
    denyOfflineRecovery('gg01-newer', 'grant-scope');
    const newer = invalidateOfflineSession('gg01-newer');
    finishFirst(3);
    await Promise.all([older, newer]);
    expect(offlineRecoveryDenied('gg01-newer', 'grant-scope')).toBe(false);
  });

  it('keeps a marker after a failed pass and clears it on a successful retry', async () => {
    invalidateAccount.mockResolvedValueOnce(-1);
    await expect(invalidateAuth('gg01-retry')).resolves.toBe(-1);
    expect(offlineRecoveryDenied('gg01-retry')).toBe(true);
    invalidateAccount.mockResolvedValueOnce(8);
    await expect(invalidateAuth('gg01-retry')).resolves.toBe(8);
    expect(offlineRecoveryDenied('gg01-retry')).toBe(false);
  });

  it('waits for every queued pass before fresh grant issuance', async () => {
    let finish!: (epoch: number) => void;
    invalidateAccount.mockImplementationOnce(
      () => new Promise<number>((resolve) => (finish = resolve)),
    );
    const invalidation = invalidateAuth('gg01-await');
    let settled = false;
    const awaiting = awaitOfflineInvalidation('gg01-await').then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    finish(5);
    await Promise.all([invalidation, awaiting]);
    expect(settled).toBe(true);
    expect(offlineRecoveryDenied('gg01-await')).toBe(false);
  });

  it('clears a retained marker across an A to B to A transition', async () => {
    invalidateAccount.mockResolvedValueOnce(-1);
    await invalidateAuth('gg01-transition-a');
    expect(offlineRecoveryDenied('gg01-transition-a')).toBe(true);
    await invalidateAuth('gg01-transition-b');
    expect(offlineRecoveryDenied('gg01-transition-a')).toBe(true);
    expect(offlineRecoveryDenied('gg01-transition-b')).toBe(false);
    await invalidateAuth('gg01-transition-a');
    expect(offlineRecoveryDenied('gg01-transition-a')).toBe(false);
  });
});

describe('fail-closed deferred invalidation and settlement', () => {
  it('waits for more than eight queued passes instead of treating a limit as settlement', async () => {
    const resolvers: Array<(epoch: number) => void> = [];
    invalidateAccount.mockImplementation(
      () => new Promise<number>((resolve) => resolvers.push(resolve)),
    );
    const calls = Array.from({ length: 10 }, () => invalidateAuth('hh01-chain'));
    let settled = false;
    const awaiting = awaitOfflineInvalidation('hh01-chain').then((ok) => {
      settled = ok === 'settled';
      return ok;
    });
    // Resolve eight passes; the ninth and tenth are still pending.
    for (let index = 0; index < 8 && index < resolvers.length; index += 1) {
      resolvers[index](index + 1);
      await Promise.resolve();
    }
    await new Promise((done) => setTimeout(done, 10));
    expect(settled).toBe(false);
    while (resolvers.length) {
      const resolve = resolvers.shift();
      resolve?.(20);
      await new Promise((done) => setTimeout(done, 0));
    }
    await Promise.all(calls);
    expect(await awaiting).toBe('settled');
    expect(offlineRecoveryDenied('hh01-chain')).toBe(false);
    invalidateAccount.mockResolvedValue(4);
  });

  it('does not request a database deletion when local evidence cannot be written', async () => {
    const deleteDatabase = vi.fn();
    vi.stubGlobal('indexedDB', { deleteDatabase });
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    invalidateAccount.mockClear();
    invalidateAccount.mockResolvedValueOnce(6);
    await expect(invalidateAuth('ii01-storage')).resolves.toBe(6);
    setItem.mockRestore();
    // The account-scoped transaction is the durable invalidation; a
    // database-wide delete would be blocked by other connections and is never
    // requested. No false durable-evidence claim is made.
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(invalidateAccount).toHaveBeenCalledWith('ii01-storage');
    expect(offlineRecoveryDenied('ii01-storage')).toBe(false);
    vi.unstubAllGlobals();
  });

  it('claims no durable guarantee when both evidence and the transaction fail', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    invalidateAccount.mockResolvedValueOnce(-1);
    await expect(invalidateAuth('ii01-combined')).resolves.toBe(-1);
    setItem.mockRestore();
    expect(offlineRecoveryDenied('ii01-combined')).toBe(false);
    // A later successful retry still commits and clears nothing incorrectly.
    invalidateAccount.mockResolvedValueOnce(9);
    await expect(invalidateAuth('ii01-combined')).resolves.toBe(9);
  });

  it('interrupts a pending caller wait without releasing transaction ownership', async () => {
    let finish!: (epoch: number) => void;
    invalidateAccount.mockImplementationOnce(
      () => new Promise<number>((resolve) => (finish = resolve)),
    );
    const invalidation = invalidateAuth('ii02-pending');
    const controller = new AbortController();
    const waiting = awaitOfflineInvalidation('ii02-pending', controller.signal);
    const started = Date.now();
    controller.abort();
    await expect(waiting).resolves.toBe('cancelled');
    expect(Date.now() - started).toBeLessThan(1000);
    // The underlying transaction is still owned and settles later.
    finish(11);
    await expect(invalidation).resolves.toBe(11);
    await expect(awaitOfflineInvalidation('ii02-pending')).resolves.toBe('settled');
    expect(offlineRecoveryDenied('ii02-pending')).toBe(false);
  });

  it('stops waiting across multiple queued passes on cancellation', async () => {
    const resolvers: Array<(epoch: number) => void> = [];
    invalidateAccount.mockImplementation(
      () => new Promise<number>((resolve) => resolvers.push(resolve)),
    );
    const calls = [
      invalidateAuth('ii02-multi'),
      invalidateAuth('ii02-multi'),
      invalidateAuth('ii02-multi'),
    ];
    const controller = new AbortController();
    const waiting = awaitOfflineInvalidation('ii02-multi', controller.signal);
    controller.abort();
    await expect(waiting).resolves.toBe('cancelled');
    while (resolvers.length) {
      const resolve = resolvers.shift();
      resolve?.(5);
      await new Promise((done) => setTimeout(done, 0));
    }
    await Promise.all(calls);
    invalidateAccount.mockResolvedValue(4);
  });

  it('does not claim settlement when the waiter is aborted', async () => {
    let finish!: (epoch: number) => void;
    invalidateAccount.mockImplementationOnce(
      () => new Promise<number>((resolve) => (finish = resolve)),
    );
    const call = invalidateAuth('hh01-abort');
    const controller = new AbortController();
    controller.abort();
    await expect(awaitOfflineInvalidation('hh01-abort', controller.signal)).resolves.toBe(
      'cancelled',
    );
    finish(4);
    await call;
    invalidateAccount.mockResolvedValue(4);
  });
});

describe('scoped reauthorization and bounded waits', () => {
  it('separates a scoped denial from unresolved global invalidation', () => {
    denyOfflineRecovery('jj01-scoped', 'grant-scope');
    expect(offlineGlobalDenied('jj01-scoped')).toBe(false);
    expect(offlineRecoveryDenied('jj01-scoped', 'grant-scope')).toBe(true);
    clearOfflineDenial('jj01-scoped');
    denyOfflineRecovery('jj01-global');
    expect(offlineGlobalDenied('jj01-global')).toBe(true);
    clearOfflineDenial('jj01-global');
    localStorage.setItem('hnefatafl-analysis-denial-v1:jj01-bad:global:x', '{bad');
    expect(offlineGlobalDenied('jj01-bad')).toBe(true);
    localStorage.removeItem('hnefatafl-analysis-denial-v1:jj01-bad:global:x');
  });

  it('removes abort listeners when a wait settles and bounds the deadline', async () => {
    const add = vi.spyOn(AbortSignal.prototype, 'addEventListener');
    const remove = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
    let finish!: (epoch: number) => void;
    invalidateAccount.mockImplementationOnce(
      () => new Promise<number>((resolve) => (finish = resolve)),
    );
    const controller = new AbortController();
    const call = invalidateAuth('jj03-listener');
    const wait = awaitOfflineInvalidation('jj03-listener', controller.signal);
    finish(4);
    await expect(wait).resolves.toBe('settled');
    await call;
    expect(add.mock.calls.length).toBeGreaterThan(0);
    expect(remove.mock.calls.length).toBeGreaterThan(0);
    add.mockRestore();
    remove.mockRestore();

    let unresolved!: (epoch: number) => void;
    invalidateAccount.mockImplementationOnce(
      () => new Promise<number>((resolve) => (unresolved = resolve)),
    );
    const timed = invalidateAuth('jj03-deadline');
    await expect(awaitOfflineInvalidation('jj03-deadline', undefined, 5)).resolves.toBe('timeout');
    unresolved(7);
    await timed;
    await expect(awaitOfflineInvalidation('jj03-deadline')).resolves.toBe('settled');
    invalidateAccount.mockResolvedValue(4);
  });
});

describe('cross-tab invalidation coordination', () => {
  it('delivers one accepted event to every subscriber exactly once', () => {
    const first: Array<[string, number]> = [];
    const second: Array<[string, number]> = [];
    const unsubscribeFirst = onOfflineInvalidation((account, epoch) =>
      first.push([account, epoch]),
    );
    const unsubscribeSecond = onOfflineInvalidation((account, epoch) =>
      second.push([account, epoch]),
    );
    event({ account: 'account-shared', origin: 'other-tab', epoch: 12, nonce: 'shared-1' });
    event({ account: 'account-shared', origin: 'storage-fallback', epoch: 12, nonce: 'shared-1' });
    expect(first).toEqual([['account-shared', 12]]);
    expect(second).toEqual([['account-shared', 12]]);
    unsubscribeFirst();
    unsubscribeSecond();
  });

  it('startup 401/403 invalidates the cached account, transport failure does not', async () => {
    localStorage.setItem('hnefatafl-account-cache', 'persisted-account');
    handleAuthenticationFailure(new ApiError(401, 'denied'));
    await Promise.resolve();
    expect(invalidateAccount).toHaveBeenCalledWith('persisted-account');
    invalidateAccount.mockClear();
    handleAuthenticationFailure(new TypeError('network unavailable'));
    await Promise.resolve();
    expect(invalidateAccount).not.toHaveBeenCalled();
    localStorage.removeItem('hnefatafl-account-cache');
  });

  it('fails closed with an account-bound denial marker even when deletion fails', async () => {
    localStorage.setItem('hnefatafl-account-cache', 'denied-account');
    invalidateAccount.mockResolvedValueOnce(-1);
    await handleAuthenticationFailure(new ApiError(403, 'denied'));
    expect(offlineRecoveryDenied('denied-account')).toBe(true);
    expect(offlineRecoveryDenied('another-account')).toBe(false);
    clearOfflineDenial('denied-account');
    localStorage.removeItem('hnefatafl-account-cache');
  });

  it('scopes a new grant clearance so an unrelated denied grant stays blocked', () => {
    denyOfflineRecovery('account-scoped', 'grant-a');
    expect(offlineRecoveryDenied('account-scoped')).toBe(false);
    expect(offlineRecoveryDenied('account-scoped', 'grant-a')).toBe(true);
    clearOfflineDenial('account-scoped', 'grant-b');
    expect(offlineRecoveryDenied('account-scoped', 'grant-a')).toBe(true);
    clearOfflineDenial('account-scoped', 'grant-a');
    expect(offlineRecoveryDenied('account-scoped', 'grant-a')).toBe(false);
  });

  it('does not erase a newer scoped denial after an older account snapshot', () => {
    denyOfflineRecovery('account-race', 'scope-old');
    const snapshot = offlineDenialVersion('account-race');
    denyOfflineRecovery('account-race', 'scope-new');
    clearOfflineDenial('account-race', undefined, snapshot);
    expect(offlineRecoveryDenied('account-race', 'scope-old')).toBe(false);
    expect(offlineRecoveryDenied('account-race', 'scope-new')).toBe(true);
    clearOfflineDenial('account-race');
  });

  it('keeps distinct same-scope denials until the newer identity is cleared', () => {
    denyOfflineRecovery('account-same', 'scope');
    const first = offlineDenialVersion('account-same', 'scope');
    denyOfflineRecovery('account-same', 'scope');
    const second = offlineDenialVersion('account-same', 'scope');
    expect(second).not.toBe(first);
    clearOfflineDenial('account-same', 'scope', first);
    expect(offlineRecoveryDenied('account-same', 'scope')).toBe(true);
    clearOfflineDenial('account-same', 'scope', second);
    expect(offlineRecoveryDenied('account-same', 'scope')).toBe(false);
  });

  it('treats an empty account snapshot as authorization to clear nothing', () => {
    const empty = offlineDenialVersion('account-empty');
    expect(empty).toBe('');
    denyOfflineRecovery('account-empty', 'scope-new');
    clearOfflineDenial('account-empty', undefined, empty);
    expect(offlineRecoveryDenied('account-empty', 'scope-new')).toBe(true);
    denyOfflineRecovery('account-empty');
    clearOfflineDenial('account-empty', undefined, empty);
    expect(offlineRecoveryDenied('account-empty')).toBe(true);
    clearOfflineDenial('account-empty');
  });

  it('never clears malformed evidence through an uncomparable snapshot', () => {
    localStorage.setItem('hnefatafl-analysis-denial-v1:account-bad:global:bad', '{not-json');
    const version = offlineDenialVersion('account-bad');
    expect(version).toBe('malformed');
    clearOfflineDenial('account-bad', undefined, version);
    expect(offlineRecoveryDenied('account-bad')).toBe(true);
    clearOfflineDenial('account-bad');
    localStorage.removeItem('hnefatafl-analysis-denial-v1:account-bad:global:bad');
  });

  it('advances the epoch and broadcasts once for concurrent logical invalidations', async () => {
    const account = `account-${Math.random()}`;
    const [first, second] = await Promise.all([
      invalidateOfflineSession(account),
      invalidateOfflineSession(account),
    ]);
    expect(first).toBe(4);
    expect(second).toBe(4);
    expect(invalidateAccount).toHaveBeenCalledTimes(1);
    // A later genuine revocation is not coalesced by an elapsed-time window.
    await invalidateOfflineSession(account);
    expect(invalidateAccount).toHaveBeenCalledTimes(2);
  });

  it('applies a committed invalidation without broadcasting or advancing again', async () => {
    const seen: Array<[string, number]> = [];
    const unsubscribe = onOfflineInvalidation((account, epoch) => seen.push([account, epoch]));
    event({ account: 'account-a', origin: 'other-tab', epoch: 7, nonce: 'n1' });
    expect(seen).toEqual([['account-a', 7]]);
    expect(invalidateAccount).not.toHaveBeenCalled();
    // A delayed older message for the same account is ignored.
    event({ account: 'account-a', origin: 'other-tab', epoch: 6, nonce: 'n2' });
    expect(seen).toEqual([['account-a', 7]]);
    unsubscribe();
  });
});
