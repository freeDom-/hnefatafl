import { afterEach, describe, expect, it, vi } from 'vitest';

const invalidateAccount = vi.fn(async () => 4);
vi.mock('./persistence', () => ({
  AnalysisPersistence: class {
    invalidateAccount = invalidateAccount;
  },
}));

import {
  ANALYSIS_INVALIDATION_KEY,
  invalidateOfflineSession,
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
