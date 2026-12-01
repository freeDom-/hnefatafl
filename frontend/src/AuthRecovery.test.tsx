import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import Auth from './Auth';

vi.unmock('./Auth');
vi.mock('./OfflineRecovery', () => ({
  default: () => <h1>Offline analysis recovery</h1>,
}));

let resolveStartup!: (value: unknown) => void;
vi.mock('./browserAnalysis/sessionInvalidation', () => ({
  invalidateOfflineSession: vi.fn(),
  resolveStartupFailure: vi.fn(
    () =>
      new Promise((resolve) => {
        resolveStartup = resolve;
      }),
  ),
}));

afterEach(cleanup);

it('stays pending instead of flashing login before the recovery decision', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new TypeError('origin unreachable'))),
  );
  render(
    <Auth>
      <p>Authenticated application</p>
    </Auth>,
  );
  expect(await screen.findByRole('status')).toHaveTextContent('Loading your session…');
  expect(screen.queryByRole('heading', { name: 'HNEFATAFL' })).toBeNull();
  await act(async () => resolveStartup({ accountId: 'odin' }));
  expect(await screen.findByRole('heading', { name: 'Offline analysis recovery' })).toBeVisible();
  expect(screen.queryByText('Authenticated application')).toBeNull();
  expect(screen.queryByRole('heading', { name: 'HNEFATAFL' })).toBeNull();
});

it('shows ordinary login only after recovery is definitively unavailable', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new TypeError('origin unreachable'))),
  );
  render(
    <Auth>
      <p>Authenticated application</p>
    </Auth>,
  );
  await screen.findByRole('status');
  await act(async () => resolveStartup(null));
  expect(await screen.findByRole('heading', { name: 'HNEFATAFL' })).toBeVisible();
  expect(screen.queryByRole('heading', { name: 'Offline analysis recovery' })).toBeNull();
});
