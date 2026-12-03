import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import Auth, { useAuth } from './Auth';

vi.unmock('./Auth');
vi.mock('./OfflineRecovery', () => ({
  default: () => <h1>Offline analysis recovery</h1>,
}));

const invalidateAccountAuthorization = vi.fn(async () => 0);
const reauthorizeOfflineAccount = vi.fn(async () => 0);
const resolveStartupFailure = vi.fn(
  () =>
    new Promise((resolve) => {
      resolveStartup = resolve;
    }),
);
let resolveStartup!: (value: unknown) => void;
vi.mock('./browserAnalysis/sessionInvalidation', () => ({
  invalidateOfflineSession: vi.fn(),
  invalidateAccountAuthorization,
  reauthorizeOfflineAccount,
  resolveStartupFailure,
}));

afterEach(() => {
  cleanup();
  invalidateAccountAuthorization.mockClear();
  reauthorizeOfflineAccount.mockClear();
  resolveStartupFailure.mockClear();
});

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

it('commits the authentication lifecycle invalidation on logout', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string) =>
      path === '/api/auth/logout'
        ? Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({ logged_out: true }),
          } as Response)
        : Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              account: { id: 'logout-account', username: 'Odin', permissions: ['play'] },
              csrf_token: 'csrf',
            }),
          } as Response),
    ),
  );
  function Protected() {
    const { account, logout } = useAuth();
    return (
      <>
        <p>Protected application for {account?.username}</p>
        <button onClick={() => void logout()}>Log out</button>
      </>
    );
  }
  render(
    <Auth>
      <Protected />
    </Auth>,
  );
  expect(await screen.findByText('Protected application for Odin')).toBeVisible();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Log out' }));
  });
  await vi.waitFor(() =>
    expect(invalidateAccountAuthorization).toHaveBeenCalledWith('logout-account'),
  );
});

it('retries a retained authentication invalidation after interactive login', async () => {
  resolveStartupFailure.mockResolvedValueOnce(null);
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string) =>
      path === '/api/auth/login'
        ? Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              account: { id: 'login-account', username: 'Raven', permissions: ['play'] },
              csrf_token: 'csrf',
            }),
          } as Response)
        : Promise.resolve({
            ok: false,
            status: 401,
            json: async () => ({ detail: 'Authentication required' }),
          } as Response),
    ),
  );
  render(
    <Auth>
      <p>Protected application</p>
    </Auth>,
  );
  await screen.findByRole('heading', { name: 'HNEFATAFL' });
  fireEvent.change(screen.getByLabelText('Username or email'), {
    target: { value: 'Raven' },
  });
  fireEvent.change(screen.getByLabelText('Password'), {
    target: { value: 'reauthorization-password' },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }));
  });
  await vi.waitFor(() => expect(reauthorizeOfflineAccount).toHaveBeenCalledWith('login-account'));
});
