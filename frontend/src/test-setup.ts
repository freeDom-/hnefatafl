import '@testing-library/jest-dom/vitest';
import { configure } from '@testing-library/dom';
import { afterEach, vi } from 'vitest';
import { clearNotifications } from './notifications';

// The suite runs many component tests in parallel. A loaded CI machine can delay
// a single requestAnimationFrame or microtask past the default one-second
// waitFor budget, so give asynchronous assertions a little more room without
// weakening what they check.
configure({ asyncUtilTimeout: 5000 });

// jsdom does not implement object-URL revocation. A component may schedule the
// revocation from a timer that fires after its test file has finished, so provide
// a no-op to keep teardown deterministic when the full suite runs in parallel.
if (typeof URL.revokeObjectURL !== 'function') {
  (URL as { revokeObjectURL: (url: string) => void }).revokeObjectURL = () => {};
}

// Existing component regressions render an authenticated administrator. Auth.test
// explicitly unmocks this hook to exercise real session restoration and login.
vi.mock('./Auth', async (original) => {
  const observeVerification = () => () => {};
  return {
    ...(await original<typeof import('./Auth')>()),
    useAuth: () => ({
      account: {
        id: 'fixture',
        username: 'Odin',
        email: 'odin@example.test',
        role: 'ADMIN',
        permissions: ['play', 'profile', 'training', 'tournaments', 'models', 'all_data'],
      },
      logout: async () => {},
      observeVerification,
    }),
  };
});

afterEach(() => {
  clearNotifications();
});

// jsdom does not implement Web Locks. Provide an exclusive, ifAvailable-aware
// stand-in so cross-tab ownership logic is exercised deterministically.
if (typeof navigator !== 'undefined' && !('locks' in navigator)) {
  const held = new Set<string>();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: async <T>(
        name: string,
        optionsOrTask: { ifAvailable?: boolean } | ((lock: unknown) => Promise<T> | T),
        maybeTask?: (lock: unknown) => Promise<T> | T,
      ): Promise<T> => {
        const options = typeof optionsOrTask === 'function' ? undefined : optionsOrTask;
        const task = typeof optionsOrTask === 'function' ? optionsOrTask : maybeTask!;
        if (options?.ifAvailable && held.has(name)) return task(null);
        while (held.has(name)) await new Promise((resolve) => setTimeout(resolve, 0));
        held.add(name);
        try {
          return await task({});
        } finally {
          held.delete(name);
        }
      },
    },
  });
}
