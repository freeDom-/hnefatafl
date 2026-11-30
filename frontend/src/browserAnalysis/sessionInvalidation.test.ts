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
  it('advances the epoch and broadcasts once for concurrent logical invalidations', async () => {
    const account = `account-${Math.random()}`;
    const [first, second] = await Promise.all([
      invalidateOfflineSession(account),
      invalidateOfflineSession(account),
    ]);
    expect(first).toBe(4);
    expect(second).toBe(4);
    expect(invalidateAccount).toHaveBeenCalledTimes(1);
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
