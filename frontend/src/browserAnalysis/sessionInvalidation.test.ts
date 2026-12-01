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
  invalidateOfflineSession,
  offlineRecoveryDenied,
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
    localStorage.removeItem('hnefatafl-analysis-denial-v1:denied-account');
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
