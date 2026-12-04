/**
 * Production authorization-lifecycle probe (group A and residual scope checks).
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
 *      An unrelated scoped denial survives the fresh applicable authorization;
 *      the denied replay is then genuinely reauthorized and restored offline.
 *
 * Usage (password from BROWSER_ANALYSIS_PASSWORD):
 *   node scripts/verify_browser_analysis_authorization_lifecycle.mjs \
 *     --base-url <url> --dist <dir> --data-dir <fixture> \
 *     --control-dir <dir> --output <report.json>
 */
import { createHash } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  assertControlFile,
  assertProbeTarget,
  prepareProbeDirectory,
  probePassword,
  rejectUnknownArguments,
  removeProbeDirectory,
} from './browser_probe_safety.mjs';
import { observeBrowserAnalysis } from './browser_analysis_probe_observation.mjs';

const PROBE = 'verify_browser_analysis_authorization_lifecycle';
rejectUnknownArguments([
  'base-url',
  'dist',
  'output',
  'profile',
  'control-dir',
  'data-dir',
  'ruleset',
  'account-mail',
  'residual-only',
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
const faultFile = await assertControlFile({
  controlDir,
  filePath: resolve(controlDir, 'asset-fault.json'),
  role: 'asset fault',
});
const accountMail = argument('account-mail');
const residualOnly = process.argv.includes('--residual-only');
if (accountMail) {
  await assertControlFile({ controlDir, filePath: resolve(accountMail), role: 'account mail' });
}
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
const launchBrowser = () =>
  chromium.launchPersistentContext(profile, {
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    args: ['--disable-dev-shm-usage', '--renderer-process-limit=3'],
    ignoreDefaultArgs: ['--disable-back-forward-cache'],
  });
const manifest = JSON.parse(await readFile(resolve(dist, '.vite', 'manifest.json'), 'utf8'));
const invalidationChunk = manifest['src/browserAnalysis/sessionInvalidation.ts']?.file;
if (!invalidationChunk) throw new Error('The sessionInvalidation chunk is not in the build');
const invalidationPath = `/${invalidationChunk}`;
const formsPath = `/${manifest['src/AccountForms.tsx'].file}`;

const report = {
  schema: 1,
  scenario: 'Production authorization lifecycle and deferred authentication',
  residualOnly,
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
  observationSha256: createHash('sha256')
    .update(await readFile(new URL('./browser_analysis_probe_observation.mjs', import.meta.url)))
    .digest('hex'),
};
const failures = [];

function check(name, ok, detail = null) {
  report.checks.push({ name, ok: Boolean(ok), detail: detail ?? null });
  if (!ok) failures.push(name);
  return Boolean(ok);
}
function require_(name, ok, detail = null) {
  check(name, ok, detail);
  if (!ok) throw new Error(name);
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
  const replay = await moved.json();
  if (!replay.winner && replay.players[replay.turn]?.kind === 'ai') {
    const reply = await context.request.post(`${baseUrl}/api/games/${game.id}/ai-move`, {
      data: { version: replay.version },
      headers: headers(),
    });
    if (!reply.ok()) throw new Error(`Gameplay reply failed: ${reply.status()}`);
  }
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
  // Wait for the settled replay before mounting the production analysis UI.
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
  const result = page.locator('.agent-estimate').first();
  const retry = page.getByRole('button', { name: 'Retry evaluation' });
  try {
    await result.or(retry).first().waitFor({ timeout: 45000 });
    if (await retry.isVisible()) {
      const state = await page.locator('.agent-analysis').innerText();
      const observed = { route: new URL(page.url()).pathname, state };
      (report.retries ??= []).push(observed);
      if (state.includes('Analysis is already running on this device.')) {
        observed.locksBefore = await page.evaluate(() => navigator.locks.query());
        observed.locksAfter = await page.evaluate(async () => {
          let lastOwner = performance.now();
          const deadline = lastOwner + 30_000;
          while (performance.now() < deadline) {
            const locks = await navigator.locks.query();
            if ([...locks.held, ...locks.pending].some(
              ({ name }) => name.startsWith('hnefatafl-analysis-local-owner:'),
            )) lastOwner = performance.now();
            if (performance.now() - lastOwner >= 250) return locks;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          throw new Error('Analysis ownership did not settle before the retry');
        });
      }
      if (!(await result.isVisible())) await retry.click();
    }
    await result.waitFor({ timeout: 45000 });
  } catch (error) {
    error.message += '\n' + (await page.locator('.agent-analysis').innerText()).slice(0, 1000);
    throw error;
  }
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
        gameId: grant.gameId ?? null,
        issuedAt: grant.issuedAt ?? null,
        expiresAt: grant.expiresAt ?? null,
        signature: grant.grant?.sig ?? null,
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
      const [stores, mode] = args;
      if (
        this.name === 'hnefatafl-browser-analysis' && mode === 'readwrite' &&
        Array.isArray(stores) && stores.length === 3 &&
        ['metadata', 'grants', 'contexts'].every((name) => stores.includes(name))
      ) {
        window.__ggInjected += 1;
        throw new Error('Injected IndexedDB invalidation transaction failure');
      }
      return original.apply(this, args);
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

async function prepareGame(id) {
  const page = await context.newPage();
  await page.addInitScript(observeBrowserAnalysis);
  await page.goto(`${baseUrl}/games/${id}`);
  await authenticated(page);
  await page.locator('.agent-analysis').waitFor({ state: 'attached' });
  const moves = page.getByRole('tab', { name: /^Moves \d+$/ }).filter({ visible: true });
  if (await moves.count()) await moves.first().click();
  const opening = page.getByRole('button', { name: /Starting position/ }).filter({ visible: true });
  await opening.first().waitFor();
  if (await opening.first().isEnabled()) await opening.first().click();
  await openAnalytics(page);
  await page.waitForFunction(() => window.__analysisProbeEvents.some(
    ({ type, action, ok }) => type === 'received' && action === 'analysis' && ok),
    undefined, { timeout: 45000 });
  return page;
}

async function verifyExactScope(accountId) {
  const unrelated = (await createGame()).id;
  const unrelatedPage = await prepareGame(unrelated);
  const gameId = (await createGame()).id;
  const page = await prepareGame(gameId);
  const prepared = await readState(page, accountId);
  const original = prepared.grants.find((grant) => grant.gameId === gameId);
  const other = prepared.grants.find((grant) => grant.gameId === unrelated);
  require_('two exact replay scopes have genuine signed grants', original?.signature && other?.signature, prepared);
  await addScopedDenial(page, accountId, original.key);
  await unrelatedPage.close();
  await context.close();
  context = await launchBrowser();
  context.setDefaultTimeout(30000);
  await context.setOffline(true);
  const negative = await context.newPage();
  const negativeResponse = await negative.goto(`${baseUrl}/games/${gameId}`);
  await negative.getByLabel('Username or email').waitFor();
  const denied = await readState(negative, accountId);
  check('the denied genuine replay reaches a definitive negative recovery decision after restart',
    negativeResponse.headers()['x-hnefatafl-offline-recovery'] === '1' &&
      await recoveryBoard(negative).count() === 0 && denied.markers.length > 0, denied);
  await context.setOffline(false);
  await loginApi();
  const owner = await context.newPage();
  await owner.goto(baseUrl + '/dashboard');
  await authenticated(owner);
  await addScopedDenial(owner, accountId, other.key);
  const before = await readState(owner, accountId);
  const beforeMetrics = (await getJson('/api/analysis/metrics')).counters;
  const freshPage = await prepareGame(gameId);
  const after = await readState(freshPage, accountId);
  const fresh = after.grants.find((grant) => grant.key === original.key);
  report.phases.exactScope = { prepared, denied, before, after };
  require_('the previously denied exact scope receives a fresh signed grant and clears its marker',
    fresh?.epoch === after.epoch && fresh?.signature && fresh.signature !== original.signature &&
      fresh.issuedAt >= original.issuedAt && fresh.expiresAt > fresh.issuedAt &&
      !(await scopedDenied(freshPage, accountId, original.key)), { fresh, original });
  check('the newer unrelated marker survives exact-scope reauthorization',
    await scopedDenied(freshPage, accountId, other.key) &&
      after.markers.length === 1 && before.markers.includes(after.markers[0]), after.markers);

  await context.close();
  context = await launchBrowser();
  context.setDefaultTimeout(30000);
  await context.setOffline(true);
  const restarted = await context.newPage();
  await restarted.addInitScript(observeBrowserAnalysis);
  const requests = [];
  restarted.on('request', (request) => {
    if (/\/api\/.+\/analysis$/.test(new URL(request.url()).pathname)) requests.push(request.url());
  });
  await restarted.goto(`${baseUrl}/games/${gameId}`);
  await recoveryBoard(restarted).waitFor();
  await analyzeButton(restarted).click();
  await restarted.locator('.agent-estimate').first().waitFor();
  const afterRestart = await readState(restarted, accountId);
  const workerTrace = await events(restarted);
  await context.setOffline(false);
  const afterMetrics = (await getJson('/api/analysis/metrics')).counters;
  report.phases.exactScope.restart = { afterRestart, workerTrace, requests, beforeMetrics, afterMetrics };
  check('the formerly denied scope restores immediately and computes locally with its unchanged signed expiry',
    workerTrace.some(({ type, action, ok }) => type === 'received' && action === 'analysis' && ok) &&
      requests.length === 0 && afterRestart.grants.some((grant) => grant.key === fresh.key &&
        grant.signature === fresh.signature && grant.expiresAt === fresh.expiresAt));
  check('exact-scope reauthorization and offline analysis preserve optional server counters',
    (beforeMetrics.admitted ?? null) === (afterMetrics.admitted ?? null) &&
      (beforeMetrics.fallback_request ?? null) === (afterMetrics.fallback_request ?? null));
  // Subsequent tests need a new replay, with no younger competing tab work.
  await restarted.close();
}

const recoveryBoard = (page) => page.locator('.analysis-recovery-board');
const analyzeButton = (page) => page.getByRole('button', { name: 'Analyze this position' });
const authorizationEnded = (page) =>
  page.getByRole('alert').filter({ hasText: 'Offline analysis authorization has ended' });
const activeOwnership = (page) => page.evaluate(async () =>
  (await navigator.locks.query()).held
    .map(({ name }) => name).filter((name) => name.startsWith('hnefatafl-analysis-')),
);
const executionOwned = (locks) =>
  locks.some((name) => name.startsWith('hnefatafl-analysis-local-owner:'));
const events = (page) => page.evaluate(() => window.__analysisProbeEvents);

async function recoveryPage(gameId, configure) {
  const page = await context.newPage();
  await page.addInitScript(observeBrowserAnalysis);
  if (configure) await configure(page);
  // Only this reader loses API reachability. Other tabs can perform actual
  // authenticated transitions against the same origin and persistent state.
  await page.route('**/api/**', (route) => route.abort('connectionfailed'));
  await page.goto(`${baseUrl}/games/${gameId}`);
  await recoveryBoard(page).waitFor();
  return page;
}

async function warmAndAdvance(page) {
  await analyzeButton(page).click();
  await page.locator('.agent-estimate').first().waitFor();
  const previous = page.getByRole('button', { name: 'Previous position' });
  if (await previous.isEnabled()) await previous.click();
  else await page.getByRole('button', { name: 'Next position' }).click();
}

async function holdInsideComputation(page) {
  const worker = page.workers().find((candidate) => new URL(candidate.url()).pathname.endsWith('/worker.js'));
  if (!worker) throw new Error('The initialized production classical worker was not found');
  await worker.evaluate(() => {
    // The marker is emitted from the Python analyze_position call frame, after
    // native Worker delivery and Pyodide dispatch. Hold that frame briefly so
    // a separate tab or the test clock can cross the authorization boundary.
    const gate = new Int32Array(new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }).buffer);
    runtime.globals.set('_probe_computing', () => {
      self.postMessage({ probeComputing: true });
      Atomics.wait(gate, 0, 0, 5000);
    });
    const run = runtime.runPython.bind(runtime);
    run([
      'def _probe_profile(frame, event, _arg):',
      '    if event == "call" and frame.f_code.co_name == "analyze_position":',
      '        sys.setprofile(None)',
      '        _probe_computing()',
    ].join('\n'));
    runtime.runPython = (code, ...rest) => {
      if (code !== 'dispatch(spike_request)') return run(code, ...rest);
      run('sys.setprofile(_probe_profile)');
      try {
        return run(code, ...rest);
      } finally {
        run('sys.setprofile(None)');
      }
    };
  });
}

async function waitForExecutionSettlement(page) {
  await page.waitForFunction(async () => !(await navigator.locks.query()).held.some(
    ({ name }) => name.startsWith('hnefatafl-analysis-local-owner:'),
  ), undefined, { timeout: 30_000 });
  return activeOwnership(page);
}

async function verifyWorkerExpiry(accountId, gameId, boundaryType) {
  const phases = {
    insideComputation: 'expiryInsideActualComputation',
    heldResult: 'expiryWithActualResultHeld',
    heldInitialization: 'expiryWhileAwaitingActualInitialization',
  };
  const phase = phases[boundaryType];
  const beforeMetrics = (await getJson('/api/analysis/metrics')).counters;
  const page = await recoveryPage(gameId);
  const optionalRequests = [];
  page.on('request', (request) => {
    if (/\/api\/.+\/analysis$/.test(new URL(request.url()).pathname)) optionalRequests.push(request.url());
  });
  if (boundaryType !== 'heldInitialization') await warmAndAdvance(page);
  const before = await readState(page, accountId);
  if (boundaryType === 'insideComputation') await holdInsideComputation(page);
  else {
    await page.evaluate((type) => {
      if (type === 'heldResult') window.__analysisProbeHoldResult = true;
      else window.__analysisProbeHoldInitialization = true;
    }, boundaryType);
  }
  await analyzeButton(page).click();
  await page.waitForFunction(
    (type) => window.__analysisProbeEvents.some((event) => event.type === type),
    boundaryType,
    { timeout: 30000 },
  );
  const outstanding = await activeOwnership(page);
  const beforeExpiry = await events(page);
  const boundary = beforeExpiry.findLastIndex(({ type }) => type === boundaryType);
  const signedExpiry = before.grants.find((grant) => grant.gameId === gameId)?.expiresAt;
  require_(phase + ' reaches the immutable signed deadline with genuine work owned',
    Boolean(signedExpiry) && executionOwned(outstanding), { signedExpiry, outstanding, beforeExpiry });
  await page.evaluate((expiresAt) => {
    const real = Date.now.bind(Date);
    const advance = Math.max(1, expiresAt * 1000 - real() + 10);
    Date.now = () => real() + advance;
    window.dispatchEvent(new Event('focus'));
  }, signedExpiry);
  await authorizationEnded(page).waitFor();
  const settled = await waitForExecutionSettlement(page);
  if (boundaryType !== 'insideComputation') {
    await page.evaluate(() => window.__analysisProbeReleaseResults());
  }
  const after = await readState(page, accountId);
  const afterMetrics = (await getJson('/api/analysis/metrics')).counters;
  const trace = await events(page);
  report.phases[phase] = { outstanding, settled, trace, before, after, beforeMetrics, afterMetrics, optionalRequests };
  check(phase + ' retires the actual worker and releases the execution lock',
    trace.slice(boundary + 1).some(({ type }) => type === 'terminated') && !executionOwned(settled));
  check(phase + ' suppresses stale publication and never renews authorization or falls back',
    (await recoveryBoard(page).count()) === 0 && (await page.locator('.agent-estimate').count()) === 0 &&
      optionalRequests.length === 0 && JSON.stringify(before.grants) === JSON.stringify(after.grants) &&
      (beforeMetrics.admitted ?? null) === (afterMetrics.admitted ?? null) &&
      (beforeMetrics.fallback_request ?? null) === (afterMetrics.fallback_request ?? null));
  await page.close();
}

async function verifyOriginatingLogout(accountId, gameId) {
  const missed = await recoveryPage(gameId, (page) => page.addInitScript(() => {
    const channelName = 'hnefatafl-analysis-invalidation-v1';
    window.__missedInvalidations = [];
    window.BroadcastChannel = class extends window.BroadcastChannel {
      constructor(name) {
        super(name);
        if (name !== channelName) return;
        this.addEventListener('message', (event) => {
          window.__missedInvalidations.push('broadcast');
          event.stopImmediatePropagation();
        });
      }
    };
    window.addEventListener('storage', (event) => {
      if (event.key === channelName) {
        window.__missedInvalidations.push('storage');
        event.stopImmediatePropagation();
      }
    });
  }));
  const revoker = await context.newPage();
  await revoker.goto(baseUrl + '/dashboard');
  await authenticated(revoker);
  await revoker.getByRole('button', { name: /Account menu for/ }).click();
  const running = await recoveryPage(gameId);
  await warmAndAdvance(running);
  await holdInsideComputation(running);
  const before = await readState(running, accountId);
  const beforeMetrics = (await getJson('/api/analysis/metrics')).counters;
  const requests = [];
  running.on('request', (request) => {
    if (/\/api\/.+\/analysis$/.test(new URL(request.url()).pathname)) requests.push(request.url());
  });
  await analyzeButton(running).click();
  await running.waitForFunction(() => window.__analysisProbeEvents.some(
    ({ type }) => type === 'insideComputation'), undefined, { timeout: 30000 });
  const occupied = await activeOwnership(running);
  const loginResponse = revoker.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/auth/logout' &&
      response.request().method() === 'POST',
  );
  await revoker.getByRole('menuitem', { name: 'Log out' }).click();
  const logoutStatus = (await loginResponse).status();
  await revoker.getByLabel('Username or email').waitFor();
  const committed = await waitForState(revoker, accountId, (state) =>
    state.epoch > before.epoch && state.grants.every((grant) => grant.account !== accountId), 30000);
  await missed.waitForFunction(() => window.__missedInvalidations.length > 0);
  await authorizationEnded(running).waitFor();
  const settled = await waitForExecutionSettlement(running);
  const runningTrace = await events(running);
  const missedMessages = await missed.evaluate(() => window.__missedInvalidations);
  report.phases.originatingLogout = { before, committed, logoutStatus, occupied, settled,
    runningTrace, missedMessages, requests, beforeMetrics };
  check('a second tab commits genuine logout and advances the stored account epoch',
    logoutStatus === 200 && committed.epoch > before.epoch && committed.grants.length === 0 &&
      committed.contexts.length === 0);
  check('genuine revocation during computation removes the recovery UI and settles its work',
    executionOwned(occupied) && !executionOwned(settled) &&
      runningTrace.some(({ type }) => type === 'terminated') &&
      await recoveryBoard(running).count() === 0 && requests.length === 0);

  await context.close();
  context = await launchBrowser();
  context.setDefaultTimeout(30000);
  const restarted = await context.newPage();
  await context.setOffline(true);
  const offlineShell = await restarted.goto(`${baseUrl}/games/${gameId}`);
  await restarted.getByLabel('Username or email').waitFor();
  const restartedState = await readState(restarted, accountId);
  report.phases.originatingLogout.afterRestart = restartedState;
  check('a reader that missed coordination cannot restore the committed obsolete grant after restart',
    missedMessages.length > 0 && restartedState.grants.length === 0 &&
      restartedState.epoch === committed.epoch && await recoveryBoard(restarted).count() === 0 &&
      offlineShell.headers()['x-hnefatafl-offline-recovery'] === '1');
  await context.setOffline(false);
  await loginApi();
  const afterMetrics = (await getJson('/api/analysis/metrics')).counters;
  report.phases.originatingLogout.afterMetrics = afterMetrics;
  check('genuine revocation preserves optional server counters',
    (afterMetrics.admitted ?? null) === (beforeMetrics.admitted ?? null) &&
      (afterMetrics.fallback_request ?? null) === (beforeMetrics.fallback_request ?? null));
  const authorized = await prepareGame(gameId);
  const fresh = await readState(authorized, accountId);
  const recovered = await recoveryPage(gameId);
  await analyzeButton(recovered).click();
  await recovered.locator('.agent-estimate').first().waitFor();
  report.phases.originatingLogout.restored = { fresh, local: await events(recovered) };
  check('subsequent genuine applicable authorization restores real local analysis',
    fresh.grants.some((grant) => grant.gameId === gameId && grant.epoch === committed.epoch) &&
      (await events(recovered)).some(({ type, action, ok }) => type === 'received' && action === 'analysis' && ok));
  await recovered.close();
  await authorized.close();
}

async function verifyBrowserLifecycle(gameId) {
  const page = await recoveryPage(gameId);
  const cdp = await context.newCDPSession(page);
  const denied = [];
  cdp.on('Page.backForwardCacheNotUsed', ({ notRestoredExplanations }) => {
    denied.push(...notRestoredExplanations.map(({ reason }) => reason));
  });
  try {
    await cdp.send('Page.enable');
    await page.evaluate(() => {
      document.addEventListener('freeze', () => sessionStorage.setItem('probe-freeze', 'true'));
      document.addEventListener('resume', () => sessionStorage.setItem('probe-resume', 'true'));
      window.addEventListener('pageshow', (event) => {
        sessionStorage.setItem('probe-pageshow-persisted', String(event.persisted));
      });
    });
    await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
    await cdp.send('Page.setWebLifecycleState', { state: 'active' });
    await recoveryBoard(page).waitFor();
    const lifecycle = await page.evaluate(() => ({
      freeze: sessionStorage.getItem('probe-freeze') === 'true',
      resume: sessionStorage.getItem('probe-resume') === 'true',
    }));
    await page.goto(baseUrl + '/favicon.svg');
    const navigationFailure = await page.goBack({ waitUntil: 'commit', timeout: 8000 })
      .then(() => null, (error) => error.message);
    await page.waitForURL(`${baseUrl}/games/${gameId}`, { waitUntil: 'commit' });
    await recoveryBoard(page).waitFor();
    const restored = await page.evaluate(() => sessionStorage.getItem('probe-pageshow-persisted') === 'true');
    report.phases.chromiumLifecycle = {
      ...lifecycle, backForwardCacheRestored: restored, reasons: denied, navigationFailure,
    };
    check('Chromium restores and revalidates the recovery document from the back-forward cache',
      restored && await recoveryBoard(page).isVisible());
  } finally {
    await cdp.detach();
    await page.close();
  }
}

async function verifyRegistrationAndReset() {
  const username = 'Lifecycle' + Date.now().toString(36);
  const email = username.toLowerCase() + '@example.test';
  const replacementPassword = password + '-reset';
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    args: ['--disable-dev-shm-usage', '--renderer-process-limit=3'],
  });
  const isolated = await browser.newContext();
  const page = await isolated.newPage();
  const registration = [];
  page.on('response', (response) => {
    const route = new URL(response.url()).pathname;
    if (route === formsPath || route.startsWith('/api/auth/')) {
      registration.push({ route, status: response.status() });
    }
  });
  const getMail = async (purpose) => {
    const until = Date.now() + 20000;
    do {
      const entries = (await readFile(accountMail, 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
      const message = entries.find((entry) => entry.recipient === email && entry.purpose === purpose);
      if (message) {
        if (new URL(message.link).origin !== new URL(baseUrl).origin) {
          throw new Error('Captured fixture mail does not target the validated origin');
        }
        return message.link;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    } while (Date.now() < until);
    throw new Error('The fixture did not deliver account mail for ' + purpose);
  };
  try {
    await page.goto(baseUrl + '/register');
    await page.getByLabel('Username', { exact: true }).fill(username);
    await page.getByLabel('Email address').fill(email);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByLabel('Confirm password').fill(password);
    await page.getByRole('button', { name: 'Create account' }).click();
    await page.getByRole('heading', { name: 'Verify your email' }).waitFor();
    await page.goto(await getMail('verify'));
    await page.getByRole('button', { name: 'Verify email', exact: true }).click();
    await page.getByRole('status').filter({ hasText: 'Email verified' }).waitFor();
    const olderSession = await isolated.request.post(baseUrl + '/api/auth/login', {
      headers: { Origin: baseUrl },
      data: { identity: username, password },
    });
    await page.goto(baseUrl + '/forgot-password');
    await page.getByLabel('Email address').fill(email);
    await page.getByRole('button', { name: 'Send email' }).click();
    await page.getByRole('status').filter({ hasText: 'If the address is eligible' }).waitFor();
    await page.goto(await getMail('reset'));
    await page.getByLabel('Password', { exact: true }).fill(replacementPassword);
    await page.getByLabel('Confirm password').fill(replacementPassword);
    await page.getByRole('button', { name: 'Set new password' }).click();
    await page.getByRole('status').filter({ hasText: 'Password reset.' }).waitFor();
    const oldSessionStatus = (await isolated.request.get(baseUrl + '/api/auth/me')).status();
    report.phases.deferredRegistrationAndReset = { requests: registration, oldSessionStatus };
    check('the production AccountForms chunk handles registration, confirmation and password reset',
      olderSession.ok() && registration.some(({ route, status }) => route === formsPath && status === 200) &&
      oldSessionStatus === 401, report.phases.deferredRegistrationAndReset);
    return { identity: username, password: replacementPassword };
  } finally {
    await browser.close();
  }
}

async function verifyDeferredAuthentication(accountId, gameId, otherAccount) {
  for (const page of context.pages()) if (page.url() !== 'about:blank') await page.close();
  const current = await context.newPage();
  await current.goto(baseUrl + '/favicon.svg');
  const prepared = await readState(current, accountId);
  await current.close();
  const loggedOut = await context.request.post(baseUrl + '/api/auth/logout', { headers: headers(), data: {} });
  await writeFile(faultFile, JSON.stringify({ paths: [invalidationPath] }));
  const startup = await context.newPage();
  const cdp = await context.newCDPSession(startup);
  await cdp.send('Network.setBypassServiceWorker', { bypass: true });
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  const failures = [];
  const unexpected = [];
  startup.on('pageerror', (error) => unexpected.push(error.message));
  startup.on('response', (response) => {
    if (new URL(response.url()).pathname === invalidationPath && response.status() === 503) {
      failures.push(invalidationPath);
    }
  });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  await startup.route('**/api/auth/me', async (route) => {
    await gate;
    await route.continue();
  });
  const rejection = startup.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/auth/me');
  try {
    await startup.goto(baseUrl + '/login', { waitUntil: 'commit' });
    await startup.getByRole('status').filter({ hasText: 'Loading your session' }).waitFor();
  } finally {
    release();
  }
  const startupStatus = (await rejection).status();
  await startup.getByLabel('Username or email').waitFor();
  const known = await readState(startup, accountId);
  report.phases.deferredStartupRejection = { startupStatus, known, prepared, failures: [...failures], unexpected };
  require_('known startup rejection persists eager denial when the deferred module fails',
    loggedOut.status() === 200 && startupStatus === 401 && failures.includes(invalidationPath) &&
    known.markers.length > prepared.markers.length &&
    known.grants.some((grant) => grant.gameId === gameId) && known.epoch === prepared.epoch,
    report.phases.deferredStartupRejection);
  check('a missing startup invalidation module completes loading without an uncaught error',
    unexpected.length === 0, unexpected);

  const missing = await context.newPage();
  const missingSession = await context.newCDPSession(missing);
  await missingSession.send('Network.setBypassServiceWorker', { bypass: true });
  await missingSession.send('Network.setCacheDisabled', { cacheDisabled: true });
  await writeFile(faultFile, JSON.stringify({ paths: [invalidationPath, formsPath] }));
  let formsFailures = 0;
  missing.on('response', (response) => {
    if (new URL(response.url()).pathname === formsPath && response.status() === 503) {
      formsFailures += 1;
    }
  });
  await missing.goto(baseUrl + '/login');
  const loadFailure = missing.getByRole('alert').filter({ hasText: 'This page could not be loaded.' });
  await loadFailure.waitFor();
  report.phases.missingAccountForms = { chunk: formsPath, alert: await loadFailure.innerText(), formsFailures };
  await writeFile(faultFile, JSON.stringify({ paths: [invalidationPath] }));
  await loadFailure.getByRole('button', { name: 'Retry' }).click();
  await missing.getByLabel('Username or email').waitFor();
  check('missing AccountForms announces failure and reload restores the deferred form', formsFailures > 0);
  await missing.close();

  if (otherAccount) {
    const beforeSwap = await readState(startup, accountId);
    const switched = await context.request.post(baseUrl + '/api/auth/login', {
      data: otherAccount,
      headers: { Origin: baseUrl },
    });
    require_('the registered account signs in with its reset password', switched.status() === 200);
    const incoming = await switched.json();
    await startup.goto(baseUrl + '/dashboard');
    await authenticated(startup);
    const afterSwap = await readState(startup, accountId);
    const owner = await startup.evaluate(() => localStorage.getItem('hnefatafl-account-cache'));
    report.phases.deferredAccountReplacement = { owner, beforeSwap, afterSwap, failures: [...failures] };
    check('account replacement eagerly denies the departing account while the invalidation chunk is missing',
      owner === incoming.account.id && owner !== accountId &&
      afterSwap.markers.length > beforeSwap.markers.length && afterSwap.epoch === beforeSwap.epoch);
    session = incoming;
    await context.request.post(baseUrl + '/api/auth/logout', { headers: headers(), data: {} });
  }
  await startup.close();
  await rm(faultFile, { force: true });

  await context.close();
  context = await launchBrowser();
  context.setDefaultTimeout(30000);
  const denied = await context.newPage();
  await context.setOffline(true);
  const response = await denied.goto(`${baseUrl}/games/${gameId}`);
  await denied.getByLabel('Username or email').waitFor();
  check('the eager denial survives an offline browser restart without restoring protected content',
    response.headers()['x-hnefatafl-offline-recovery'] === '1' && await recoveryBoard(denied).count() === 0);
  await context.setOffline(false);
  await denied.goto(baseUrl + '/login');
  await denied.getByLabel('Username or email').fill('Odin');
  await denied.getByLabel('Password', { exact: true }).fill(password);
  await denied.getByRole('button', { name: 'Log in', exact: true }).click();
  await authenticated(denied);
  session = await getJson('/api/auth/me');
  const next = await prepareGame(gameId);
  const fresh = await readState(next, accountId);
  report.phases.deferredAuthenticationRepaired = { fresh };
  check('fresh authenticated preparation settles eager denial and commits a new signed grant',
    fresh.epoch > known.epoch && fresh.markers.length === 0 &&
      fresh.grants.some((grant) => grant.gameId === gameId && grant.signature &&
        !known.grants.some((old) => old.signature === grant.signature)));
}

async function verifyPriorRegression(accountId) {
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
  const afterFailure = await readState(page, accountId);
  await restoreIndexedDb(page);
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
  context = await launchBrowser();
  context.setDefaultTimeout(120_000);
  await context.route('**/api/**', (route) => route.abort('connectionfailed'));
  let offline = await context.newPage();
  await offline.goto(`${baseUrl}/games/${gameId}`, { waitUntil: 'load' });
  await offline.getByLabel('Username or email').waitFor({ timeout: 120_000 });
  const deniedHeading = (await offline.locator('h1').first().textContent()) ?? '';
  report.phases.offlineBeforeFresh = { heading: deniedHeading };
  check(
    'no obsolete offline authorization is restored before fresh preparation',
    !/Offline analysis recovery/.test(deniedHeading),
    deniedHeading,
  );
  await context.close();

  log('A1: fresh applicable authorization with an immediate offline restart');
  context = await launchBrowser();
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
  context = await launchBrowser();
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
  context = await launchBrowser();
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
  context = await launchBrowser();
  context.setDefaultTimeout(120_000);
  await context.route('**/api/**', (route) => route.abort('connectionfailed'));
  const deniedPage = await context.newPage();
  await deniedPage.goto(`${baseUrl}/games/${secondGameId}`, { waitUntil: 'load' });
  await deniedPage.getByLabel('Username or email').waitFor({ timeout: 120_000 });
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
  context = await launchBrowser();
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
  await thirdPage.waitForFunction(() => (window.__ggInjected ?? 0) > 0, undefined, { timeout: 30_000 });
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
  const afterFailedLogin = await readState(thirdPage, accountId);
  await restoreIndexedDb(thirdPage);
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
  context = await launchBrowser();
  context.setDefaultTimeout(120_000);
  await context.route('**/api/**', (route) => route.abort('connectionfailed'));
  const deferredOffline = await context.newPage();
  await deferredOffline.goto(`${baseUrl}/games/${thirdGameId}`, { waitUntil: 'load' });
  await recoveryBoard(deferredOffline).or(deferredOffline.getByLabel('Username or email')).first()
    .waitFor({ timeout: 120_000 });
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
  context = await launchBrowser();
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
  await neuralPage.waitForFunction(() => (window.__ggInjected ?? 0) > 0, undefined, { timeout: 30_000 });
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
  const neuralAfterFailure = await readState(neuralPage, accountId);
  await restoreIndexedDb(neuralPage);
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
  context = await launchBrowser();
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
  context = await launchBrowser();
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
  // A2 regression: the outgoing request is held before native worker dispatch.
  await context.close();
  context = await launchBrowser();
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
  report.phases.expiryWithDispatchPending = { text: expiredText.slice(0, 400), local: expiredLocal };
  check(
    'expiry while local dispatch is pending hides protected content',
    /authorization has ended|expired/i.test(expiredText) &&
      (await lifecyclePage.locator('.analysis-recovery-board').count()) === 0,
    expiredText.slice(0, 300),
  );
  check(
    'releasing the held outbound request after expiry publishes no result',
    (await lifecyclePage.locator('.agent-estimate').count()) === 0,
    null,
  );
  // A2 controlled notification response. The invented message is not durable revocation.
  await context.close();
  context = await launchBrowser();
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
  report.phases.controlledInvalidationNotification = { text: revokedText.slice(0, 400) };
  check(
    'a controlled invalidation notification removes visible protected recovery content',
    /authorization has ended/i.test(revokedText) &&
      (await lifecyclePage.locator('.analysis-recovery-board').count()) === 0,
    revokedText.slice(0, 300),
  );

  // A3: controlled visibility events and clock injection.
  await context.close();
  context = await launchBrowser();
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
}

try {
  context = await launchBrowser();
  context.setDefaultTimeout(30000);
  report.environment.chromium = await context.pages()[0].evaluate(() => navigator.userAgent);
  await loginApi();
  const accountId = session.account.id;
  if (!residualOnly) {
    context.setDefaultTimeout(120_000);
    await verifyPriorRegression(accountId);
    await context.close();
    context = await launchBrowser();
    context.setDefaultTimeout(30000);
    await loginApi();
  }
  log('KK03: genuine reauthorization of the previously denied exact scope');
  await verifyExactScope(accountId);
  log('KK02: expiry inside real Python computation and with a completed result held');
  const lifecycleGame = (await createGame()).id;
  await (await prepareGame(lifecycleGame)).close();
  await verifyWorkerExpiry(accountId, lifecycleGame, 'insideComputation');
  await verifyWorkerExpiry(accountId, lifecycleGame, 'heldResult');
  await verifyWorkerExpiry(accountId, lifecycleGame, 'heldInitialization');
  log('KK01: originating cross-tab logout, settlement and browser restart');
  await verifyOriginatingLogout(accountId, lifecycleGame);
  log('Chromium freeze, resume and history restoration');
  await verifyBrowserLifecycle(lifecycleGame);
  log('B6: deferred forms, known startup rejection and account replacement');
  const otherAccount = accountMail ? await verifyRegistrationAndReset() : null;
  await verifyDeferredAuthentication(accountId, lifecycleGame, otherAccount);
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
  await rm(faultFile, { force: true });
  if (output) {
    // Record exact signature equality without publishing a usable grant artifact.
    const redactSignature = (key, value) =>
      key === 'signature' && typeof value === 'string'
        ? createHash('sha256').update(value).digest('hex')
        : value;
    await writeFile(output, JSON.stringify(report, redactSignature, 2) + '\n');
  }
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
