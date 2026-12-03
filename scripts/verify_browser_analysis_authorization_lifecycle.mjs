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
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
const probeFile = fileURLToPath(import.meta.url);
report.probe = {
  file: probeFile.split('/').pop(),
  sha256: createHash('sha256').update(await readFile(probeFile)).digest('hex'),
};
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
    const contexts = await readStore('contexts');
    const metadata = await readStore('metadata');
    const epoch = metadata.find((entry) => entry.key === `epoch:${accountId}`);
    const catalogue = metadata.find((entry) => entry.key === `models:${accountId}`);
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
        key: String(grant.key ?? ''),
        gameId: grant.grant?.game_id ?? grant.grant?.gameId ?? null,
      })),
      contexts: contexts.map((context) => ({
        key: String(context.key ?? ''),
        account: context.account ?? null,
        epoch: typeof context.epoch === 'number' ? context.epoch : null,
        gameId: context.gameId ?? null,
        version: context.version ?? null,
        revision: context.revision ?? null,
        cursor: context.cursor ?? null,
      })),
      catalogue: Array.isArray(catalogue?.models)
        ? catalogue.models.map((model) => model?.onnx_sha256 ?? null)
        : [],
      markers,
    };
  }, account);

const installIndexedDbFailure = (page) =>
  page.evaluate(() => {
    const original = IDBDatabase.prototype.transaction;
    window.__ggInjected = 0;
    IDBDatabase.prototype.transaction = function (...args) {
      window.__ggInjected += 1;
      throw new Error('Injected IndexedDB transaction failure');
    };
    window.__ggRestoreIndexedDb = () => {
      IDBDatabase.prototype.transaction = original;
    };
  });

const restoreIndexedDb = (page) => page.evaluate(() => window.__ggRestoreIndexedDb?.());
const injectedCount = (page) => page.evaluate(() => window.__ggInjected ?? 0);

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

const holdProbe = () => {
  const state = { holding: false, searches: 0, held: 0, workers: 0, actions: [], pending: [] };
  window.__iiLocal = state;
  const Native = window.Worker;
  if (typeof Native !== 'function') return;
  const nativePost = Native.prototype.postMessage;
  window.Worker = class extends Native {
    constructor(...args) {
      super(...args);
      state.workers += 1;
      this.postMessage = (message, ...rest) => {
        let action = null;
        try {
          const request = message?.request;
          action = typeof request === 'string' ? JSON.parse(request)?.action : request?.action;
        } catch {
          action = null;
        }
        if (typeof action === 'string') state.actions.push(action);
        if (action === 'analysis') {
          state.searches += 1;
          if (state.holding) {
            state.held += 1;
            state.pending.push(() => nativePost.apply(this, [message, ...rest]));
            return;
          }
        }
        return nativePost.apply(this, [message, ...rest]);
      };
    }
  };
  window.__iiRelease = () => {
    state.holding = false;
    const pending = state.pending.splice(0);
    for (const send of pending) send();
    return pending.length;
  };
};

async function waitForState(page, account, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let state = null;
  while (Date.now() < deadline) {
    state = await readState(page, account);
    if (predicate(state)) return state;
    await page.waitForTimeout(100);
  }
  return state;
}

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

  log('A1: logout with the persisted invalidation transaction forced to fail');
  await page.goto(`${baseUrl}/`, { waitUntil: 'load' });
  await authenticated(page);
  await installIndexedDbFailure(page);
  await page.getByRole('button', { name: /Account menu for/ }).click();
  await page.getByRole('menuitem', { name: 'Log out' }).click();
  await page.getByLabel('Username or email').waitFor({ timeout: 120_000 });
  await page.waitForTimeout(800);
  const injected = await injectedCount(page);
  await restoreIndexedDb(page);
  const afterFailure = await readState(page, accountId);
  report.phases.failedInvalidation = { injected };
  check('the deterministic IndexedDB barrier fired', injected > 0, { injected });
  check(
    'the fail-closed denial marker survives the failed logout invalidation',
    afterFailure.markers.length >= 1,
    afterFailure,
  );
  check(
    'the obsolete offline grant and epoch remain persisted after the failed logout',
    afterFailure.grants.length >= 1 && afterFailure.epoch === oldEpoch,
    afterFailure,
  );
  report.phases.afterFailure = afterFailure;

  log('A1: genuine re-authentication through the production login form');
  await page.getByLabel('Username or email').fill('Odin');
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Log in' }).click();
  await authenticated(page);
  const loginState = await waitForState(
    page,
    accountId,
    (state) => state.markers.length === 0 && state.epoch > oldEpoch && state.grants.length === 0,
    30_000,
  );
  report.phases.afterLogin = loginState;
  check(
    'interactive login committed the fail-closed invalidation and cleared its marker',
    loginState.markers.length === 0 && loginState.epoch > oldEpoch,
    { loginState, oldEpoch },
  );
  check(
    'the obsolete grant was removed by the committed login invalidation',
    loginState.grants.length === 0,
    loginState,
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

  log('A1: fresh applicable authorization with an immediate offline restart');
  context = await chromium.launchPersistentContext(profile, { headless: true });
  context.setDefaultTimeout(120_000);
  await loginApi();
  page = await context.newPage();
  await page.goto(`${baseUrl}/games/${gameId}`, { waitUntil: 'load' });
  await authenticated(page);
  const freshStarted = Date.now();
  await openAnalytics(page);
  report.measurements.freshPreparationMs = Date.now() - freshStarted;
  const fresh = await readState(page, accountId);
  const currentGame = await getJson(`/api/games/${gameId}`);
  report.phases.fresh = fresh;
  check(
    'fresh preparation left no retained invalidation evidence',
    fresh.markers.length === 0,
    fresh.markers,
  );
  check(
    'fresh canonical context and grant bind to the same current account epoch',
    fresh.contexts.length >= 1 &&
      fresh.contexts.every(
        (context) =>
          context.epoch === fresh.epoch &&
          context.gameId === gameId &&
          context.version === currentGame.version,
      ) &&
      fresh.grants.length >= 1 &&
      fresh.grants.every((grant) => grant.epoch === fresh.epoch),
    {
      epoch: fresh.epoch,
      contexts: fresh.contexts,
      grants: fresh.grants,
    },
  );
  const metricsBefore = (await getJson('/api/analysis/metrics')).counters;
  check(
    'the fresh canonical context is committed for the prepared game',
    fresh.contexts.some(
      (context) => context.gameId === gameId && context.key.length > 0 && context.cursor >= 0,
    ),
    fresh.contexts,
  );
  // No reload, analysis request or preparation between this preparation and the
  // restart: the first fresh preparation itself must survive.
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
    'the first fresh preparation restores the offline recovery surface immediately',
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
      'recovery analysis succeeds with the first fresh authorization',
      /Heuristic estimate/.test(text),
      text.slice(0, 300),
    );
    check(
      'the fresh offline analysis needed no successful API response',
      offlineResponses.length === 0,
      offlineResponses.slice(0, 5),
    );
  }
  await context.close();

  log('A1: second prepared replay and unrelated denied scope');
  context = await chromium.launchPersistentContext(profile, { headless: true });
  context.setDefaultTimeout(120_000);
  await loginApi();
  const secondGame = await createGame();
  const secondGameId = secondGame.id;
  page = await context.newPage();
  await page.goto(`${baseUrl}/games/${secondGameId}`, { waitUntil: 'load' });
  await authenticated(page);
  await openAnalytics(page);
  const secondState = await readState(page, accountId);
  report.phases.second = secondState;
  const secondKeys = secondState.grants
    .map((grant) => grant.key)
    .filter((key) => !fresh.grants.some((grant) => grant.key === key));
  check(
    'a genuinely prepared second grant exists for the second replay',
    secondKeys.length >= 1 && secondState.contexts.some((c) => c.gameId === secondGameId),
    { secondKeys, contexts: secondState.contexts },
  );
  for (const key of secondKeys) await addScopedDenial(page, accountId, key);
  check(
    'the second replay grant is denied for offline recovery',
    (await Promise.all(secondKeys.map((key) => scopedDenied(page, accountId, key)))).every(
      Boolean,
    ),
  );
  const firstGamePage = await context.newPage();
  await firstGamePage.goto(`${baseUrl}/games/${gameId}`, { waitUntil: 'load' });
  await authenticated(firstGamePage);
  await openAnalytics(firstGamePage);
  const reauthorized = await readState(firstGamePage, accountId);
  report.phases.reauthorized = reauthorized;
  check(
    'reauthorizing the first replay leaves the unrelated denied scope unavailable',
    (await Promise.all(secondKeys.map((key) => scopedDenied(firstGamePage, accountId, key)))).every(
      Boolean,
    ),
    secondKeys,
  );
  const metricsAfter = (await getJson('/api/analysis/metrics')).counters;
  check(
    'the offline recovery and fresh preparations added no server analysis computation',
    (metricsAfter.admitted ?? 0) === (metricsBefore.admitted ?? 0) &&
      (metricsAfter.fallback_request ?? 0) === (metricsBefore.fallback_request ?? 0),
    { metricsBefore, metricsAfter },
  );

  log('A1: neural grant and model catalogue consistency');
  const models = await getJson('/api/browser-analysis/models');
  const published = models.models?.[0];
  if (published?.registered_model_ids?.[0]) {
    await context.request.put(`${baseUrl}/api/games/${gameId}/analytics`, {
      data: {
        advisor: {
          name: published.display_name,
          profile_id: 'neural',
          config: {
            algorithm: 'neural',
            model_id: published.registered_model_ids[0],
            search_wrapper: 'mcts',
            iterations: 32,
            time_limit: 1,
            temperature: 0,
          },
        },
        time_limit: 5,
        show_win_chances: true,
      },
      headers: headers(),
    });
    await firstGamePage.reload({ waitUntil: 'load' });
    await authenticated(firstGamePage);
    await openAnalytics(firstGamePage);
    const neuralState = await readState(firstGamePage, accountId);
    report.phases.neural = neuralState;
    check(
      'the neural preparation persisted the required model catalogue for the current epoch',
      neuralState.catalogue.includes(published.onnx_sha256) &&
        neuralState.grants.length >= 1 &&
        neuralState.grants.every((grant) => grant.epoch === neuralState.epoch) &&
        neuralState.contexts.every((context) => context.epoch === neuralState.epoch),
      { catalogue: neuralState.catalogue, expected: published.onnx_sha256, epoch: neuralState.epoch },
    );
  } else {
    check('a published neural model is available for catalogue verification', false, models);
  }

  log('A1c: unrelated denied replay across a complete browser restart');
  await context.close();
  context = await chromium.launchPersistentContext(profile, { headless: true });
  context.setDefaultTimeout(120_000);
  await context.route('**/api/**', (route) => route.abort('connectionfailed'));
  const deniedPage = await context.newPage();
  await deniedPage.goto(`${baseUrl}/games/${secondGameId}`, { waitUntil: 'load' });
  await deniedPage.waitForSelector('h1', { timeout: 120_000 });
  const deniedReplayHeading = (await deniedPage.locator('h1').first().textContent()) ?? '';
  report.phases.deniedReplayRestart = {
    heading: deniedReplayHeading,
    protected: await deniedPage.locator('.analysis-recovery-board').count(),
  };
  check(
    'the denied second replay restores no protected recovery content after restart',
    !/Offline analysis recovery/.test(deniedReplayHeading) &&
      (await deniedPage.locator('.analysis-recovery-board').count()) === 0,
    report.phases.deniedReplayRestart,
  );
  const allowedPage = await context.newPage();
  await allowedPage.goto(`${baseUrl}/games/${gameId}`, { waitUntil: 'load' });
  await allowedPage.waitForSelector('h1', { timeout: 120_000 });
  const allowedHeading = (await allowedPage.locator('h1').first().textContent()) ?? '';
  report.phases.allowedReplayRestart = { heading: allowedHeading };
  check(
    'the appropriately authorized first replay remains recoverable',
    /Offline analysis recovery/.test(allowedHeading),
    allowedHeading,
  );
  await context.close();

  log('A1a: deferred reconciliation after a failed login invalidation');
  context = await chromium.launchPersistentContext(profile, { headless: true });
  context.setDefaultTimeout(120_000);
  await loginApi();
  const thirdGame = await createGame();
  const thirdGameId = thirdGame.id;
  const thirdPage = await context.newPage();
  await thirdPage.goto(`${baseUrl}/games/${thirdGameId}`, { waitUntil: 'load' });
  await authenticated(thirdPage);
  await openAnalytics(thirdPage);
  const thirdPrepared = await readState(thirdPage, accountId);
  const thirdEpoch = thirdPrepared.epoch;
  require_(
    'a valid grant and context exist before the failed lifecycle invalidation',
    thirdPrepared.grants.length >= 1 &&
      thirdPrepared.contexts.some((context) => context.gameId === thirdGameId),
    thirdPrepared,
  );
  await installIndexedDbFailure(thirdPage);
  await thirdPage.getByRole('button', { name: /Account menu for/ }).click();
  await thirdPage.getByRole('menuitem', { name: 'Log out' }).click();
  await thirdPage.getByLabel('Username or email').waitFor({ timeout: 120_000 });
  await thirdPage.waitForFunction(() => (window.__ggInjected ?? 0) > 0, { timeout: 30_000 });
  const injectedLogout = await injectedCount(thirdPage);
  await thirdPage.getByLabel('Username or email').fill('Odin');
  await thirdPage.getByLabel('Password').fill(password);
  await thirdPage.getByRole('button', { name: 'Log in' }).click();
  await authenticated(thirdPage);
  await thirdPage
    .waitForFunction(
      (previous) => (window.__ggInjected ?? 0) > previous,
      injectedLogout,
      { timeout: 30_000 },
    )
    .catch(() => undefined);
  const injectedLogin = await injectedCount(thirdPage);
  await restoreIndexedDb(thirdPage);
  const afterFailedLogin = await readState(thirdPage, accountId);
  report.phases.failedLoginInvalidation = { injectedLogout, injectedLogin, afterFailedLogin };
  check(
    'logout and login invalidation both failed under the deterministic barrier',
    injectedLogin > injectedLogout,
    { injectedLogout, injectedLogin },
  );
  check(
    'durable denial evidence and the old epoch remain after the failed login',
    afterFailedLogin.markers.length >= 1 &&
      afterFailedLogin.epoch === thirdEpoch &&
      afterFailedLogin.grants.length >= 1,
    afterFailedLogin,
  );
  await thirdPage.goto(`${baseUrl}/games/${thirdGameId}`, { waitUntil: 'load' });
  await authenticated(thirdPage);
  await openAnalytics(thirdPage);
  const reconciledState = await readState(thirdPage, accountId);
  const currentThird = await getJson(`/api/games/${thirdGameId}`);
  report.phases.deferredReconciliation = reconciledState;
  check(
    'the first fresh preparation reconciles the deferred invalidation',
    reconciledState.markers.length === 0 && reconciledState.epoch > thirdEpoch,
    { thirdEpoch, reconciledState },
  );
  check(
    'the reconciled context and grant bind to the same new epoch and current game version',
    reconciledState.contexts.length >= 1 &&
      reconciledState.contexts.every(
        (context) =>
          context.epoch === reconciledState.epoch &&
          context.gameId === thirdGameId &&
          context.version === currentThird.version,
      ) &&
      reconciledState.grants.length >= 1 &&
      reconciledState.grants.every((grant) => grant.epoch === reconciledState.epoch),
    {
      epoch: reconciledState.epoch,
      contexts: reconciledState.contexts,
      grants: reconciledState.grants,
    },
  );
  await context.close();
  context = await chromium.launchPersistentContext(profile, { headless: true });
  context.setDefaultTimeout(120_000);
  await context.route('**/api/**', (route) => route.abort('connectionfailed'));
  const deferredOffline = await context.newPage();
  await deferredOffline.goto(`${baseUrl}/games/${thirdGameId}`, { waitUntil: 'load' });
  await deferredOffline.waitForSelector('h1', { timeout: 120_000 });
  const deferredHeading = (await deferredOffline.locator('h1').first().textContent()) ?? '';
  report.phases.deferredOfflineRestart = { heading: deferredHeading };
  check(
    'the reconciled first preparation survives an immediate offline restart',
    /Offline analysis recovery/.test(deferredHeading),
    deferredHeading,
  );
  if (/Offline analysis recovery/.test(deferredHeading)) {
    await deferredOffline.getByRole('button', { name: 'Analyze this position' }).click();
    await deferredOffline
      .waitForSelector('.agent-estimate', { timeout: 180_000 })
      .catch(() => undefined);
    const text = await deferredOffline.locator('.agent-analysis').innerText();
    check(
      'deferred-reconciliation recovery analysis succeeds offline',
      /Heuristic estimate/.test(text),
      text.slice(0, 300),
    );
  }

  log('A1b: neural failed-invalidation restart');
  await context.close();
  context = await chromium.launchPersistentContext(profile, { headless: true });
  context.setDefaultTimeout(120_000);
  await loginApi();
  const neuralModels = await getJson('/api/browser-analysis/models');
  const neuralPublished = neuralModels.models?.[0];
  require_('a published neural smoke model is available', Boolean(neuralPublished?.registered_model_ids?.[0]), neuralModels);
  const neuralGame = await createGame();
  const neuralGameId = neuralGame.id;
  await context.request.put(`${baseUrl}/api/games/${neuralGameId}/analytics`, {
    data: {
      advisor: {
        name: neuralPublished.display_name,
        profile_id: 'neural',
        config: {
          algorithm: 'neural',
          model_id: neuralPublished.registered_model_ids[0],
          search_wrapper: 'mcts',
          iterations: 32,
          time_limit: 1,
          temperature: 0,
        },
      },
      time_limit: 5,
      show_win_chances: true,
    },
    headers: headers(),
  });
  const neuralPage = await context.newPage();
  await neuralPage.goto(`${baseUrl}/games/${neuralGameId}`, { waitUntil: 'load' });
  await authenticated(neuralPage);
  await openAnalytics(neuralPage);
  const neuralPrepared = await readState(neuralPage, accountId);
  const neuralEpoch = neuralPrepared.epoch;
  report.phases.neuralPrepared = neuralPrepared;
  check(
    'a valid neural canonical context and catalogue exist',
    neuralPrepared.contexts.some((context) => context.gameId === neuralGameId) &&
      neuralPrepared.catalogue.includes(neuralPublished.onnx_sha256),
    neuralPrepared,
  );
  await installIndexedDbFailure(neuralPage);
  await neuralPage.getByRole('button', { name: /Account menu for/ }).click();
  await neuralPage.getByRole('menuitem', { name: 'Log out' }).click();
  await neuralPage.getByLabel('Username or email').waitFor({ timeout: 120_000 });
  await neuralPage.waitForFunction(() => (window.__ggInjected ?? 0) > 0, { timeout: 30_000 });
  const neuralLogoutInjected = await injectedCount(neuralPage);
  await neuralPage.getByLabel('Username or email').fill('Odin');
  await neuralPage.getByLabel('Password').fill(password);
  await neuralPage.getByRole('button', { name: 'Log in' }).click();
  await authenticated(neuralPage);
  await neuralPage
    .waitForFunction(
      (previous) => (window.__ggInjected ?? 0) > previous,
      neuralLogoutInjected,
      { timeout: 30_000 },
    )
    .catch(() => undefined);
  const neuralLoginInjected = await injectedCount(neuralPage);
  await restoreIndexedDb(neuralPage);
  const neuralAfterFailure = await readState(neuralPage, accountId);
  report.phases.neuralAfterFailure = { neuralLogoutInjected, neuralLoginInjected, neuralAfterFailure };
  check(
    'neural logout and login invalidation both failed under the barrier',
    neuralLoginInjected > neuralLogoutInjected &&
      neuralAfterFailure.markers.length >= 1 &&
      neuralAfterFailure.epoch === neuralEpoch,
    { neuralLogoutInjected, neuralLoginInjected, neuralEpoch },
  );
  await neuralPage.goto(`${baseUrl}/games/${neuralGameId}`, { waitUntil: 'load' });
  await authenticated(neuralPage);
  await openAnalytics(neuralPage);
  const neuralReconciled = await readState(neuralPage, accountId);
  report.phases.neuralReconciled = neuralReconciled;
  const neuralGrant = neuralReconciled.grants.find(
    (grant) =>
      grant.key.includes(neuralGameId) &&
      grant.key.includes(neuralPublished.onnx_sha256),
  );
  check(
    'the first fresh neural preparation reconciles and persists an epoch-bound exact neural grant',
    neuralReconciled.markers.length === 0 &&
      neuralReconciled.epoch > neuralEpoch &&
      Boolean(neuralGrant) &&
      neuralGrant.epoch === neuralReconciled.epoch &&
      neuralReconciled.catalogue.includes(neuralPublished.onnx_sha256) &&
      neuralReconciled.contexts.some(
        (context) =>
          context.gameId === neuralGameId && context.epoch === neuralReconciled.epoch,
      ),
    {
      epoch: neuralReconciled.epoch,
      grant: neuralGrant,
      catalogue: neuralReconciled.catalogue,
      expected: neuralPublished.onnx_sha256,
    },
  );
  const neuralMetricsBefore = (await getJson('/api/analysis/metrics')).counters;
  await context.close();
  context = await chromium.launchPersistentContext(profile, { headless: true });
  context.setDefaultTimeout(120_000);
  await context.route('**/api/**', (route) => route.abort('connectionfailed'));
  const neuralOffline = await context.newPage();
  await neuralOffline.addInitScript(holdProbe);
  const neuralResponses = [];
  neuralOffline.on('response', (response) => {
    if (response.url().includes('/api/') && response.ok()) neuralResponses.push(response.url());
  });
  await neuralOffline.goto(`${baseUrl}/games/${neuralGameId}`, { waitUntil: 'load' });
  await neuralOffline.waitForSelector('h1', { timeout: 120_000 });
  const neuralHeading = (await neuralOffline.locator('h1').first().textContent()) ?? '';
  report.phases.neuralOffline = { heading: neuralHeading };
  check(
    'the reconciled neural preparation restores recovery immediately',
    /Offline analysis recovery/.test(neuralHeading),
    neuralHeading,
  );
  if (/Offline analysis recovery/.test(neuralHeading)) {
    await neuralOffline.getByRole('button', { name: 'Analyze this position' }).click();
    await neuralOffline
      .waitForSelector('.agent-estimate', { timeout: 180_000 })
      .catch(() => undefined);
    const text = await neuralOffline.locator('.agent-analysis').innerText();
    const local = await neuralOffline.evaluate(() => window.__iiLocal);
    report.phases.neuralExecution = { text: text.slice(0, 400), local };
    check(
      'offline neural MCTS executes with the exact published model',
      /Neural search estimate/.test(text) && /32 simulations/.test(text),
      text.slice(0, 300),
    );
    check(
      'the neural search actually executed locally',
      (local?.searches ?? 0) >= 1 ||
        (local?.held ?? 0) >= 1 ||
        (local?.actions ?? []).some((action) => /infer|analysis/i.test(action)),
      local,
    );
    check(
      'the neural recovery analysis needed no successful API response',
      neuralResponses.length === 0,
      neuralResponses.slice(0, 5),
    );
  }
  await context.close();
  context = await chromium.launchPersistentContext(profile, { headless: true });
  context.setDefaultTimeout(120_000);
  await loginApi();
  const neuralMetricsAfter = (await getJson('/api/analysis/metrics')).counters;
  check(
    'the neural lifecycle added no optional server analysis computation',
    (neuralMetricsAfter.admitted ?? 0) === (neuralMetricsBefore.admitted ?? 0) &&
      (neuralMetricsAfter.fallback_request ?? 0) === (neuralMetricsBefore.fallback_request ?? 0),
    { neuralMetricsBefore, neuralMetricsAfter },
  );

  log('A2/A3: live expiry, revocation and lifecycle transitions');
  // A1b's reconciliation invalidated every account grant, including the earlier
  // Jarl replays. Prepare a fresh Jarl replay for the lifecycle scenarios.
  const lifecycleRecord = await createGame();
  const lifecycleGame = lifecycleRecord.id;
  const lifecyclePrepare = await context.newPage();
  await lifecyclePrepare.goto(`${baseUrl}/games/${lifecycleGame}`, { waitUntil: 'load' });
  await authenticated(lifecyclePrepare);
  await openAnalytics(lifecyclePrepare);
  await lifecyclePrepare.close();
  // A2: expiry during active search and delayed publication.
  await context.close();
  context = await chromium.launchPersistentContext(profile, { headless: true });
  context.setDefaultTimeout(120_000);
  await context.route('**/api/**', (route) => route.abort('connectionfailed'));
  let lifecyclePage = await context.newPage();
  await lifecyclePage.addInitScript(holdProbe);
  await lifecyclePage.goto(`${baseUrl}/games/${lifecycleGame}`, { waitUntil: 'load' });
  await lifecyclePage.waitForSelector('h1', { timeout: 120_000 });
  await lifecyclePage.evaluate(() => {
    window.__iiLocal.holding = true;
  });
  await lifecyclePage.getByRole('button', { name: 'Analyze this position' }).click();
  await lifecyclePage.waitForFunction(
    () => (window.__iiLocal?.held ?? 0) >= 1,
    { timeout: 120_000 },
  );
  await lifecyclePage.evaluate(() => {
    const real = Date.now.bind(Date);
    Date.now = () => real() + 2 * 60 * 60 * 1000;
  });
  await lifecyclePage.evaluate(() => window.dispatchEvent(new Event('focus')));
  await lifecyclePage.waitForFunction(
    () => /authorization has ended|expired/i.test(document.body.innerText),
    { timeout: 60_000 },
  );
  const expiredText = await lifecyclePage.locator('main').innerText();
  const expiredLocal = await lifecyclePage.evaluate(() => window.__iiLocal);
  await lifecyclePage.evaluate(() => window.__iiRelease?.());
  await lifecyclePage.waitForTimeout(500);
  report.phases.expiryDuringSearch = { text: expiredText.slice(0, 400), local: expiredLocal };
  check(
    'expiry during active search hides protected content',
    /authorization has ended|expired/i.test(expiredText) &&
      (await lifecyclePage.locator('.analysis-recovery-board').count()) === 0,
    expiredText.slice(0, 300),
  );
  check(
    'a delayed result after expiry is not published',
    (await lifecyclePage.locator('.agent-estimate').count()) === 0,
    null,
  );
  // A2: known revocation while protected content is visible.
  await context.close();
  context = await chromium.launchPersistentContext(profile, { headless: true });
  context.setDefaultTimeout(120_000);
  await context.route('**/api/**', (route) => route.abort('connectionfailed'));
  lifecyclePage = await context.newPage();
  await lifecyclePage.addInitScript(holdProbe);
  await lifecyclePage.goto(`${baseUrl}/games/${lifecycleGame}`, { waitUntil: 'load' });
  await lifecyclePage.waitForSelector('h1', { timeout: 120_000 });
  check(
    'the Jarl recovery content is visible before revocation',
    /Offline analysis recovery/.test((await lifecyclePage.locator('h1').first().textContent()) ?? ''),
  );
  const revoker = await context.newPage();
  await revoker.goto(`${baseUrl}/`, { waitUntil: 'load' });
  await revoker.waitForTimeout(500);
  await revoker.evaluate(
    ({ account }) => {
      const channel = new BroadcastChannel('hnefatafl-analysis-invalidation-v1');
      channel.postMessage({
        schema: 1,
        account,
        nonce: `ii-${Date.now()}`,
        origin: 'ii-probe-revoker',
        epoch: 99,
        at: Date.now(),
      });
      channel.close();
    },
    { account: accountId },
  );
  await revoker.close();
  await lifecyclePage.waitForFunction(
    () => /authorization has ended/i.test(document.body.innerText),
    { timeout: 60_000 },
  );
  const revokedText = await lifecyclePage.locator('main').innerText();
  report.phases.revocationWhileVisible = { text: revokedText.slice(0, 400) };
  check(
    'a known revocation removes visible protected recovery content',
    /authorization has ended/i.test(revokedText) &&
      (await lifecyclePage.locator('.analysis-recovery-board').count()) === 0,
    revokedText.slice(0, 300),
  );

  // A3: hidden/foreground transitions and backward-clock expiry.
  await context.close();
  context = await chromium.launchPersistentContext(profile, { headless: true });
  context.setDefaultTimeout(120_000);
  await context.route('**/api/**', (route) => route.abort('connectionfailed'));
  lifecyclePage = await context.newPage();
  await lifecyclePage.goto(`${baseUrl}/games/${lifecycleGame}`, { waitUntil: 'load' });
  await lifecyclePage.waitForSelector('h1', { timeout: 120_000 });
  await lifecyclePage.waitForSelector('.analysis-recovery-board', { timeout: 120_000 });
  await lifecyclePage.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await lifecyclePage.waitForFunction(
    () => !document.querySelector('.analysis-recovery-board'),
    { timeout: 30_000 },
  );
  const hiddenGone = (await lifecyclePage.locator('.analysis-recovery-board').count()) === 0;
  await lifecyclePage.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await lifecyclePage.waitForSelector('.analysis-recovery-board', { timeout: 60_000 });
  report.phases.visibilityTransition = { hiddenGone };
  check(
    'hidden recovery content is hidden and only returns after foreground validation',
    hiddenGone && (await lifecyclePage.locator('.analysis-recovery-board').count()) === 1,
    { hiddenGone },
  );
  await lifecyclePage.evaluate(() => {
    const realDate = Date.now.bind(Date);
    Date.now = () => realDate() - 2 * 60 * 60 * 1000;
    const realPerf = performance.now.bind(performance);
    performance.now = () => realPerf() + 3 * 60 * 60 * 1000;
  });
  await lifecyclePage.evaluate(() => window.dispatchEvent(new Event('focus')));
  await lifecyclePage.waitForFunction(
    () => /authorization has ended|expired/i.test(document.body.innerText),
    { timeout: 60_000 },
  );
  const clockText = await lifecyclePage.locator('main').innerText();
  report.phases.backwardClockExpiry = { text: clockText.slice(0, 400) };
  check(
    'elapsed monotonic time enforces expiry across a backward wall-clock change',
    /authorization has ended|expired/i.test(clockText) &&
      (await lifecyclePage.locator('.analysis-recovery-board').count()) === 0,
    clockText.slice(0, 300),
  );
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
