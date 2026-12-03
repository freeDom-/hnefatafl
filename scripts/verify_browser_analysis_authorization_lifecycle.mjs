/**
 * Production authorization-lifecycle probe (GG01/GG02 group A).
 *
 * Runs against the real production build, real service worker and a disposable
 * fixture served by the validated launcher. It drives the actual authentication
 * login path and the production invalidation module:
 *
 *  A1. A valid offline grant is prepared. The persisted invalidation transaction
 *      is forced to fail through a deterministic in-page IndexedDB barrier, the
 *      fail-closed marker survives and the obsolete grant remains persisted.
 *      After the barrier is removed the account genuinely re-authenticates
 *      through the login form, which repeats the invalidation and clears the
 *      marker only after the epoch advance/deletion commits. An offline restart
 *      before fresh authorization shows no recovery surface; a fresh online
 *      preparation creates a new grant and a later offline restart restores it.
 *      An unrelated scoped denial survives the fresh applicable authorization.
 *
 * Usage (password from BROWSER_ANALYSIS_PASSWORD):
 *   node scripts/verify_browser_analysis_authorization_lifecycle.mjs \
 *     --base-url <url> --dist <dir> --data-dir <fixture> \
 *     --control-dir <dir> --output <report.json>
 */
import { readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  assertProbeTarget,
  prepareProbeDirectory,
  probePassword,
  rejectUnknownArguments,
  removeProbeDirectory,
} from './browser_probe_safety.mjs';

const PROBE = 'verify_browser_analysis_authorization_lifecycle';
rejectUnknownArguments([
  'base-url',
  'dist',
  'output',
  'profile',
  'control-dir',
  'data-dir',
  'ruleset',
]);

function argument(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const baseUrl = argument('base-url', 'http://127.0.0.1:8823').replace(/\/$/, '');
const dist = resolve(argument('dist', 'frontend/dist'));
const output = argument('output');
const controlArgument = argument('control-dir');
const dataArgument = argument('data-dir');
const ruleset = argument('ruleset', 'brandubh');
const password = probePassword();
if (!controlArgument || !dataArgument) {
  throw new Error('--control-dir and --data-dir are required for a validated probe target');
}
const controlDir = resolve(controlArgument);
const dataDir = resolve(dataArgument);
if (ruleset !== 'brandubh') throw new Error('The lifecycle probe uses the brandubh fixture');
const target = await assertProbeTarget({ baseUrl, dataDir, controlDir, probe: PROBE });
const requestedProfile = argument('profile');
const profileHandle = await prepareProbeDirectory({
  requested: requestedProfile,
  probe: PROBE,
  role: 'profile',
  label: 'the probe profile',
});
const profile = profileHandle.path;

const { chromium } = await import(
  pathToFileURL(resolve('frontend/node_modules/playwright/index.mjs')).href
);
const manifest = JSON.parse(await readFile(resolve(dist, '.vite', 'manifest.json'), 'utf8'));
const invalidationChunk = manifest['src/browserAnalysis/sessionInvalidation.ts']?.file;
if (!invalidationChunk) throw new Error('The sessionInvalidation chunk is not in the build');
const invalidationPath = `/${invalidationChunk}`;

const report = {
  schema: 1,
  scenario: 'authorization lifecycle: failed invalidation, reauthorization and recovery (A1)',
  baseUrl,
  dataDir,
  target: {
    port: target.port,
    fixtureDir: target.fixtureDir,
    launcher: target.launcher,
  },
  build: JSON.parse(await readFile(resolve(dist, 'arena-build.json'), 'utf8')),
  environment: {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    chromium: null,
  },
  phases: {},
  checks: [],
  measurements: {},
};
report.command = process.argv.map((value, index) => (index === 0 ? 'node' : value)).join(' ');
const failures = [];

function check(name, ok, detail = null) {
  report.checks.push({ name, ok: Boolean(ok), detail: detail ?? null });
  if (!ok) failures.push(name);
  return Boolean(ok);
}
function require_(name, ok, detail = null) {
  check(name, ok, detail);
  if (!ok) throw new Error(`${name}: ${JSON.stringify(detail).slice(0, 700)}`);
}
const log = (...values) => console.error('[authorization-lifecycle]', ...values);

let context = null;
let session = null;

function headers() {
  return {
    Origin: baseUrl,
    'Content-Type': 'application/json',
    'X-CSRF-Token': session.csrf_token,
  };
}

async function loginApi() {
  const response = await context.request.post(`${baseUrl}/api/auth/login`, {
    data: { identity: 'Odin', password },
    headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
  });
  if (response.status() !== 200) throw new Error(`login failed: ${await response.text()}`);
  session = await response.json();
  return session;
}

const getJson = async (path) => {
  const response = await context.request.get(`${baseUrl}${path}`, { headers: headers() });
  if (!response.ok()) throw new Error(`GET ${path} -> ${response.status()}`);
  return response.json();
};

async function createGame() {
  const created = await context.request.post(`${baseUrl}/api/games`, {
    data: {
      ruleset,
      mode: 'human-ai',
      human_side: 'attackers',
      players: { defenders: { profile_id: 'baseline' } },
    },
    headers: headers(),
  });
  require_('account game is created', created.status() === 201, await created.text());
  const game = await created.json();
  const moved = await context.request.post(`${baseUrl}/api/games/${game.id}/moves`, {
    data: { ...game.legal_moves[0], version: game.version },
    headers: headers(),
  });
  require_('replay has a second authorized position', moved.status() === 200, await moved.text());
  const saved = await context.request.put(`${baseUrl}/api/games/${game.id}/analytics`, {
    data: {
      advisor: {
        name: 'Jarl advisor',
        profile_id: 'alpha_beta',
        config: { algorithm: 'alpha_beta', depth: 3, time_limit: 1, heuristic: 'shield_maiden' },
      },
      time_limit: 5,
      show_win_chances: true,
    },
    headers: headers(),
  });
  require_('Jarl analytics settings are saved', saved.status() === 200, await saved.text());
  // Let the disposable game's gameplay AI evaluation settle.
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const current = await getJson(`/api/games/${game.id}`);
    const metrics = await getJson('/api/analysis/metrics');
    if ((metrics.counters.active ?? 0) === 0) return current;
    await new Promise((done) => setTimeout(done, 100));
  }
  return getJson(`/api/games/${game.id}`);
}

async function authenticated(page) {
  await page.waitForFunction(
    () => Boolean(document.documentElement.dataset.workspace),
    { timeout: 120_000 },
  );
}

async function openAnalytics(page) {
  await page.waitForSelector('.agent-analysis', { state: 'attached', timeout: 120_000 });
  const tabs = page.getByRole('tab', { name: 'Analytics' });
  for (let index = 0; index < (await tabs.count()); index += 1) {
    const candidate = tabs.nth(index);
    if (await candidate.isVisible()) {
      await candidate.click();
      break;
    }
  }
  await page.waitForSelector('.agent-estimate', { timeout: 180_000 });
}

const readState = (page, account) =>
  page.evaluate(async (accountId) => {
    const readStore = (store) =>
      new Promise((resolve) => {
        const open = indexedDB.open('hnefatafl-browser-analysis');
        open.onsuccess = () => {
          try {
            const request = open.result.transaction(store, 'readonly').objectStore(store).getAll();
            request.onsuccess = () => resolve(request.result ?? []);
            request.onerror = () => resolve([]);
          } catch {
            resolve([]);
          }
        };
        open.onerror = () => resolve([]);
      });
    const grants = await readStore('grants');
    const metadata = await readStore('metadata');
    const epoch = metadata.find((entry) => entry.key === `epoch:${accountId}`);
    const markers = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key && key.startsWith(`hnefatafl-analysis-denial-v1:${accountId}`))
        markers.push(key);
    }
    return {
      epoch: typeof epoch?.epoch === 'number' ? epoch.epoch : 0,
      grants: grants.map((grant) => ({
        account: grant.account ?? null,
        epoch: grant.epoch ?? null,
        key: String(grant.key ?? '').slice(0, 24),
      })),
      markers,
    };
  }, account);

async function injectAndInvalidate(page, account) {
  return page.evaluate(
    async ({ accountId, invalidationPath }) => {
      const original = IDBDatabase.prototype.transaction;
      let injected = false;
      IDBDatabase.prototype.transaction = function (...args) {
        injected = true;
        throw new Error('Injected IndexedDB transaction failure');
      };
      let epoch = null;
      let error = null;
      try {
        const module = await import(invalidationPath);
        epoch = await module.invalidateAccountAuthorization(accountId);
      } catch (failure) {
        error = String(failure);
      } finally {
        IDBDatabase.prototype.transaction = original;
      }
      const module = await import(invalidationPath);
      return {
        injected,
        epoch,
        error,
        denied: module.offlineRecoveryDenied(accountId),
      };
    },
    { accountId: account, invalidationPath },
  );
}

async function addScopedDenial(page, account, scope) {
  await page.evaluate(
    async ({ accountId, scopeKey, invalidationPath }) => {
      const module = await import(invalidationPath);
      module.denyOfflineRecovery(accountId, scopeKey);
    },
    { accountId: account, scopeKey: scope, invalidationPath },
  );
}

const scopedDenied = (page, account, scope) =>
  page.evaluate(
    async ({ accountId, scopeKey, invalidationPath }) => {
      const module = await import(invalidationPath);
      return module.offlineRecoveryDenied(accountId, scopeKey);
    },
    { accountId: account, scopeKey: scope, invalidationPath },
  );

try {
  context = await chromium.launchPersistentContext(profile, { headless: true });
  context.setDefaultTimeout(120_000);
  report.environment.chromium = context.browser()?.version() ?? 'unknown';
  await loginApi();
  const accountId = session.account.id;
  const game = await createGame();
  const gameId = game.id;

  log('A1: prepare a valid offline grant through the production UI');
  let page = await context.newPage();
  await page.goto(`${baseUrl}/games/${gameId}`, { waitUntil: 'load' });
  await authenticated(page);
  const prepareStarted = Date.now();
  await openAnalytics(page);
  report.measurements.preparationMs = Date.now() - prepareStarted;
  const prepared = await readState(page, accountId);
  report.phases.prepared = prepared;
  require_(
    'a valid offline grant and canonical context were persisted',
    prepared.grants.length >= 1,
    prepared,
  );
  const oldGrantKeys = prepared.grants.map((grant) => grant.key);
  const oldEpoch = prepared.epoch;

  log('A1: force the persisted invalidation transaction to fail');
  const failed = await injectAndInvalidate(page, accountId);
  report.phases.failedInvalidation = failed;
  check('the deterministic IndexedDB barrier fired', failed.injected === true, failed);
  check(
    'the forced invalidation failed instead of committing',
    typeof failed.epoch === 'number' && failed.epoch <= 0,
    failed,
  );
  check('the fail-closed denial marker survives the failed transaction', failed.denied === true, failed);
  const afterFailure = await readState(page, accountId);
  report.phases.afterFailure = afterFailure;
  check(
    'the obsolete offline grant remained persisted after the failed invalidation',
    afterFailure.grants.length >= 1 && afterFailure.epoch === oldEpoch,
    afterFailure,
  );

  log('A1: genuine re-authentication through the production login form');
  await context.clearCookies();
  await page.close();
  page = await context.newPage();
  await page.goto(`${baseUrl}/`, { waitUntil: 'load' });
  await page.getByLabel('Username or email').waitFor({ timeout: 120_000 });
  await page.getByLabel('Username or email').fill('Odin');
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Log in' }).click();
  await authenticated(page);
  await page.waitForTimeout(1000);
  const afterLogin = await readState(page, accountId);
  report.phases.afterLogin = afterLogin;
  check(
    're-authentication preserves fail-closed evidence until fresh preparation reconciles it',
    afterLogin.markers.length >= 1 && afterLogin.epoch === oldEpoch,
    afterLogin,
  );
  check(
    'the obsolete grant is still present but denied after re-authentication',
    afterLogin.grants.some((grant) => oldGrantKeys.includes(grant.key)),
    { oldEpoch, afterLogin },
  );

  log('A1: offline restart before fresh authorization must not restore recovery');
  await context.close();
  context = await chromium.launchPersistentContext(profile, { headless: true });
  context.setDefaultTimeout(120_000);
  await context.route('**/api/**', (route) => route.abort('connectionfailed'));
  let offline = await context.newPage();
  await offline.goto(`${baseUrl}/games/${gameId}`, { waitUntil: 'load' });
  await offline.waitForSelector('h1', { timeout: 120_000 });
  const deniedHeading = (await offline.locator('h1').first().textContent()) ?? '';
  report.phases.offlineBeforeFresh = { heading: deniedHeading };
  check(
    'no obsolete offline authorization is restored before fresh preparation',
    !/Offline analysis recovery/.test(deniedHeading),
    deniedHeading,
  );
  await context.close();

  log('A1: fresh applicable authorization and prepared recovery');
  context = await chromium.launchPersistentContext(profile, { headless: true });
  context.setDefaultTimeout(120_000);
  page = await context.newPage();
  await page.goto(`${baseUrl}/games/${gameId}`, { waitUntil: 'load' });
  await authenticated(page);
  const freshStarted = Date.now();
  await openAnalytics(page);
  report.measurements.freshPreparationMs = Date.now() - freshStarted;
  const fresh = await readState(page, accountId);
  report.phases.fresh = fresh;
  check(
    'fresh preparation reconciles the retained invalidation before issuing a grant',
    fresh.markers.length === 0 &&
      fresh.epoch > oldEpoch &&
      fresh.grants.every((grant) => !oldGrantKeys.includes(grant.key)),
    { fresh, oldEpoch },
  );
  check(
    'fresh applicable authorization persisted an epoch-bound grant with no obsolete-epoch record',
    fresh.grants.length >= 1 &&
      fresh.grants.every((grant) => grant.epoch === fresh.epoch) &&
      fresh.grants.every((grant) => grant.epoch !== oldEpoch) &&
      fresh.epoch > oldEpoch,
    { fresh, oldEpoch },
  );
  await addScopedDenial(page, accountId, 'unrelated-obsolete-scope');
  await page.reload({ waitUntil: 'load' });
  await authenticated(page);
  await openAnalytics(page);
  check(
    'a later applicable authorization leaves an unrelated scoped denial enforced',
    await scopedDenied(page, accountId, 'unrelated-obsolete-scope'),
  );
  await context.close();

  context = await chromium.launchPersistentContext(profile, { headless: true });
  context.setDefaultTimeout(120_000);
  await context.route('**/api/**', (route) => route.abort('connectionfailed'));
  offline = await context.newPage();
  const offlineResponses = [];
  offline.on('response', (response) => {
    if (response.url().includes('/api/') && response.ok()) offlineResponses.push(response.url());
  });
  await offline.goto(`${baseUrl}/games/${gameId}`, { waitUntil: 'load' });
  await offline.waitForSelector('h1', { timeout: 120_000 });
  const restoredHeading = (await offline.locator('h1').first().textContent()) ?? '';
  report.phases.offlineFresh = { heading: restoredHeading };
  check(
    'the newly prepared authorization restores the offline recovery surface',
    /Offline analysis recovery/.test(restoredHeading),
    restoredHeading,
  );
  if (/Offline analysis recovery/.test(restoredHeading)) {
    await offline.getByRole('button', { name: 'Analyze this position' }).click();
    await offline
      .waitForSelector('.agent-estimate', { timeout: 180_000 })
      .catch(() => undefined);
    const text = await offline.locator('.agent-analysis').innerText();
    check(
      'recovery analysis succeeds with the fresh authorization',
      /Heuristic estimate/.test(text),
      text.slice(0, 300),
    );
    check(
      'the fresh offline analysis needed no successful API response',
      offlineResponses.length === 0,
      offlineResponses.slice(0, 5),
    );
  }
} catch (error) {
  report.error = { message: error?.message ?? String(error) };
  check('the authorization lifecycle probe completed every phase', false, report.error);
  log('aborted:', report.error.message);
} finally {
  log('teardown');
  try {
    await context?.close();
  } catch {
    /* Already closed. */
  }
  if (output) await writeFile(output, JSON.stringify(report, null, 2));
  await removeProbeDirectory(profileHandle, PROBE);
  console.log(
    JSON.stringify(
      {
        scenario: report.scenario,
        checks: report.checks.map((entry) => ({ name: entry.name, ok: entry.ok })),
        failures,
      },
      null,
      2,
    ),
  );
  if (failures.length) process.exitCode = 1;
}
