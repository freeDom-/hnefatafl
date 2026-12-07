import { defineConfig } from '@playwright/test';

/**
 * Chromium integration coverage for probe-only WASM capacity observation.
 *
 * The spec launches its own disposable persistent profiles with an ephemeral
 * DevTools endpoint, so it needs no application server. It runs after
 * `npx playwright install chromium` and is not part of the application e2e
 * matrix.
 */
export default defineConfig({
  testDir: './tests/observation',
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  retries: 0,
  reporter: [['list']],
});
