/**
 * Genuine server-receipt lifecycle production-browser probe (EE03).
 *
 * Runs against the real FastAPI application, the real production frontend build,
 * real CSP, a real service worker, the verified staged runtime and Chromium with
 * a persistent profile. Unlike the seeded restart regression in
 * verify_browser_analysis_offline.mjs --retirement-pending, every receipt,
 * ownership record, admission and retirement here is produced by the application:
 *
 *   A. a real eligible local technical failure falls back through the production
 *      workflow, the server issues a receipt, the client persists the exact
 *      ownership record and the server admits real computation;
 *   B. a second tab cannot execute equivalent local work while that receipt is
 *      outstanding and no duplicate computation is admitted;
 *   C. the complete browser process restarts, the origin is unreachable and the
 *      persisted ownership still blocks equivalent local work;
 *   D. after the server task completes, the application reconciles the exact
 *      receipt as authoritative retirement and equivalent local work succeeds;
 *   E. an active local execution prevents a competing server-fallback admission
 *      at the same position (inverse ownership race).
 *
 * The backend is served by scripts/browser_analysis_receipt_probe_server.py, a
 * test-only launcher that holds the admitted advisor evaluation until this probe
 * creates the release file. Local search invocations are observed at the real
 * worker boundary (worker creation and the analysis request posted to the Jarl
 * worker), never inferred from a UI warning.
 *
 * Usage (the password is read from BROWSER_ANALYSIS_PASSWORD):
 *   BROWSER_ANALYSIS_PASSWORD=<fixture password> \
 *   node scripts/verify_browser_analysis_receipt.mjs --base-url <url> \
 *     --dist <dir> --control-dir <dir> --output <report.json> \
 *     [--profile <user-data-dir>] [--data-dir <dir>]
 *
 * Profile and control directories are created and owned by this probe; an
 * existing directory without this probe's marker is rejected, never deleted.
 */
import { readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  assertControlFile,
  assertDistinctDirectories,
  assertProbeTarget,
  prepareProbeDirectory,
  probePassword,
  rejectUnknownArguments,
  removeProbeDirectory,
} from './browser_probe_safety.mjs';

const PROBE = 'verify_browser_analysis_receipt';
rejectUnknownArguments([
  'base-url',
  'dist',
  'output',
  'profile',
  'control-dir',
  'release-file',
  'barrier-log',
  'data-dir',
  'ruleset',
]);

function argument(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const baseUrl = argument('base-url', 'http://127.0.0.1:8823').replace(/\/$/, '');
const dist = resolve(argument('dist', 'frontend/dist'));
const password = probePassword();
const output = argument('output');
const controlArgument = argument('control-dir');
const dataArgument = argument('data-dir');
if (!controlArgument || !dataArgument) {
  throw new Error('--control-dir and --data-dir are required for a validated probe target');
}
const controlDir = resolve(controlArgument);
const dataDir = resolve(dataArgument);
const ruleset = argument('ruleset', 'brandubh');
if (ruleset !== 'brandubh')
  throw new Error('The receipt lifecycle probe uses the brandubh fixture');
const target = await assertProbeTarget({ baseUrl, dataDir, controlDir, probe: PROBE });
const releaseFile = await assertControlFile({
  controlDir,
  filePath: resolve(argument('release-file', `${controlDir}/release`)),
  role: 'release file',
});
const barrierLog = await assertControlFile({
  controlDir,
  filePath: resolve(argument('barrier-log', `${controlDir}/barrier.jsonl`)),
  role: 'barrier log',
  sibling: releaseFile,
});
const requestedProfile = argument('profile');
if (requestedProfile) {
  const profilePath = resolve(requestedProfile);
  assertDistinctDirectories(profilePath, 'The probe profile', controlDir, 'the control directory');
  assertDistinctDirectories(profilePath, 'The probe profile', dataDir, 'the disposable fixture');
}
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
const integrationChunk = manifest['src/browserAnalysis/integration.ts']?.file;
const recoveryEntry = manifest['src/OfflineRecoveryEntry.tsx']?.file;
if (!integrationChunk || !recoveryEntry)
  throw new Error('Required deferred chunks are not in the build');
const integrationPath = `/${integrationChunk}`;

const report = {
  schema: 1,
  scenario: 'genuine server receipt lifecycle (EE03)',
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
  checks: [],
  measurements: {},
  observations: {
    receipts: {},
    records: {},
    metrics: {},
    localSearchInvocations: {},
    requests: {},
    restarts: [],
    barrier: [],
  },
  requests: { online: [], offline: [] },
};
const failures = [];
report.command = process.argv
  .map((value, index, all) => {
    if (index === 0) return 'node';
    if (all[index - 1] === '--password') return '<redacted>';
    return value;
  })
  .join(' ');

function check(name, ok, detail = null) {
  report.checks.push({ name, ok: Boolean(ok), detail: detail ?? null });
  if (!ok) failures.push(name);
  return Boolean(ok);
}

function require_(name, ok, detail = null) {
  check(name, ok, detail);
  if (!ok)
    throw new Error(
      `${name}${detail === null || detail === undefined ? '' : `: ${JSON.stringify(detail).slice(0, 800)}`}`,
    );
}

const log = (...values) => console.error('[receipt-probe]', ...values);

/* ------------------------------------------------------------------ browser */

await rm(releaseFile, { force: true });
await rm(barrierLog, { force: true });

/**
 * Deterministic worker-boundary observation and test-only local execution
 * barrier. Counts actual Jarl analysis requests posted to the runtime worker
 * and, when holding is enabled, withholds them until the probe releases.
 */
const workerProbe = () => {
  const state = {
    workers: 0,
    searches: 0,
    actions: [],
    holding: false,
    held: 0,
    pending: [],
    completed: 0,
  };
  window.__p6Local = state;
  const Native = window.Worker;
  if (typeof Native !== 'function') return;
  const nativePost = Native.prototype.postMessage;
  window.Worker = class P6ObservedWorker extends Native {
    constructor(...args) {
      super(...args);
      state.workers += 1;
      this.postMessage = (message, ...rest) => {
        let action = null;
        try {
          const request = message?.request;
          if (typeof request === 'string') action = JSON.parse(request)?.action ?? null;
          else if (request && typeof request === 'object') action = request.action ?? null;
        } catch {
          action = null;
        }
        if (typeof action === 'string') {
          state.actions.push({ action, at: Date.now() });
          if (action === 'analysis') {
            state.searches += 1;
            if (state.holding) {
              state.held += 1;
              state.pending.push(() => {
                try {
                  nativePost.apply(this, [message, ...rest]);
                  state.completed += 1;
                } catch {
                  /* Worker already terminated. */
                }
              });
              return;
            }
          }
        }
        return nativePost.apply(this, [message, ...rest]);
      };
    }
  };
};

const capabilityBarrier = () => {
  // Deterministic technical local failure: the production runtime reports the
  // required WebAssembly capability as unavailable in this page only.
  try {
    Object.defineProperty(window, 'WebAssembly', {
      configurable: true,
      get: () => undefined,
    });
  } catch {
    /* Reported by the probe assertion. */
  }
};

async function launch() {
  const context = await chromium.launchPersistentContext(profile, {
    headless: true,
  });
  context.setDefaultTimeout(120_000);
  if (!report.environment.chromium)
    report.environment.chromium = context.browser()?.version() ?? 'unknown';
  return context;
}

let context = null;

function track(page, bucket) {
  const requests = [];
  const responses = [];
  const bodies = [];
  page.on('request', (request) => {
    // Evidence keeps only the analysis-relevant headers; session cookies and
    // CSRF tokens are never written to a committed report.
    const rawHeaders = request.headers();
    const headers = {};
    for (const name of ['x-analysis-fallback', 'x-analysis-receipt', 'content-type']) {
      if (rawHeaders[name] !== undefined) headers[name] = rawHeaders[name];
    }
    let postData = null;
    try {
      const parsed = request.postDataJSON();
      if (parsed && JSON.stringify(parsed).length <= 2048) postData = parsed;
    } catch {
      postData = null;
    }
    requests.push({
      url: request.url(),
      method: request.method(),
      headers,
      postData,
      at: Date.now(),
    });
    report.requests[bucket].push({
      url: request.url(),
      method: request.method(),
    });
  });
  page.on('response', (response) => {
    const url = response.url();
    if (!url.includes('/api/')) return;
    const entry = {
      url,
      status: response.status(),
      method: response.request().method(),
    };
    responses.push(entry);
    if (entry.method === 'POST' && url.includes('/analysis-receipt')) {
      bodies.push(
        response
          .json()
          .then((body) => {
            entry.body = body;
          })
          .catch(() => undefined),
      );
    }
  });
  return { requests, responses, bodies };
}

async function openPage(options = {}) {
  const page = await context.newPage();
  await page.addInitScript(workerProbe);
  if (options.capabilityBarrier) await page.addInitScript(capabilityBarrier);
  const tracked = track(page, options.bucket ?? 'online');
  if (process.env.P6_DEBUG) {
    page.on('console', (message) => console.error('console:', message.type(), message.text()));
    page.on('pageerror', (error) => console.error('pageerror:', error.message));
  }
  return { page, ...tracked };
}

async function authenticated(page) {
  await page.waitForFunction(() => Boolean(document.documentElement.dataset.workspace), {
    timeout: 120_000,
  });
}

async function openAnalytics(page, { expectEstimate = true } = {}) {
  await page.waitForSelector('.agent-analysis', {
    state: 'attached',
    timeout: 120_000,
  });
  const tabs = page.getByRole('tab', { name: 'Analytics' });
  for (let index = 0; index < (await tabs.count()); index += 1) {
    const candidate = tabs.nth(index);
    if (await candidate.isVisible()) {
      await candidate.click();
      break;
    }
  }
  if (expectEstimate) await page.waitForSelector('.agent-estimate', { timeout: 180_000 });
}

/* ------------------------------------------------------------------- server */

function sessionHeaders() {
  return {
    Origin: baseUrl,
    'Content-Type': 'application/json',
    'X-CSRF-Token': session.csrf_token,
  };
}

let session;
async function login() {
  const response = await context.request.post(`${baseUrl}/api/auth/login`, {
    data: { identity: 'Odin', password },
    headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
  });
  if (response.status() !== 200) throw new Error(`login failed: ${await response.text()}`);
  session = await response.json();
  return session;
}

const getJson = async (path) => {
  const response = await context.request.get(`${baseUrl}${path}`, {
    headers: sessionHeaders(),
  });
  if (!response.ok())
    throw new Error(`GET ${path} failed ${response.status()}: ${await response.text()}`);
  return response.json();
};

const metrics = () => getJson('/api/analysis/metrics');
const receiptStatus = (receipt) => getJson(`/api/analysis/receipts/${encodeURIComponent(receipt)}`);
const analysisStatus = (gameId, data, receipt) => {
  const query = new URLSearchParams({
    version: String(data.game.version),
    cursor: String(data.game.cursor),
    revision: String(data.settings.revision),
    receipt,
  });
  return getJson(`/api/games/${gameId}/analysis-status?${query}`);
};

const counters = (snapshot) => ({
  admitted: snapshot.counters.admitted ?? 0,
  fallbackRequest: snapshot.counters.fallback_request ?? 0,
  released: snapshot.counters.released ?? 0,
  active: snapshot.counters.active ?? 0,
  receiptsActive: snapshot.receipts.active ?? 0,
  receiptsSequence: snapshot.receipts.sequence ?? 0,
});

async function createGameWithPosition() {
  const created = await context.request.post(`${baseUrl}/api/games`, {
    data: {
      ruleset,
      mode: 'human-ai',
      human_side: 'attackers',
      players: { defenders: { profile_id: 'baseline' } },
    },
    headers: sessionHeaders(),
  });
  require_('account game is created', created.status() === 201, await created.text());
  let game = await created.json();
  const moved = await context.request.post(`${baseUrl}/api/games/${game.id}/moves`, {
    data: { ...game.legal_moves[0], version: game.version },
    headers: sessionHeaders(),
  });
  require_('replay has a second authorized position', moved.status() === 200, await moved.text());
  return game.id;
}

async function writeJarlAdvisor(gameId) {
  const saved = await context.request.put(`${baseUrl}/api/games/${gameId}/analytics`, {
    data: {
      advisor: {
        name: 'Jarl advisor',
        profile_id: 'alpha_beta',
        config: {
          algorithm: 'alpha_beta',
          depth: 3,
          time_limit: 1,
          heuristic: 'shield_maiden',
        },
      },
      time_limit: 5,
      show_win_chances: true,
    },
    headers: sessionHeaders(),
  });
  require_('Jarl analytics settings are saved', saved.status() === 200, await saved.text());
  return saved.json();
}

async function gameData(gameId) {
  return {
    game: await getJson(`/api/games/${gameId}`),
    settings: await getJson(`/api/games/${gameId}/analytics`),
  };
}

const workKeyFor = (accountId, gameId, data) =>
  `${accountId}:/games:${gameId}:${data.game.version}:${data.game.cursor}:${data.settings.revision}`;

/* -------------------------------------------------------------- persistence */

async function readRetirements(page) {
  const raw = await page.evaluate(() => {
    const prefix = 'hnefatafl-analysis-retirement-v2:';
    const records = [];
    const settled = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const name = localStorage.key(index);
      if (!name || !name.startsWith(prefix)) continue;
      const value = localStorage.getItem(name);
      if (name.endsWith(':settled')) settled.push({ name, value });
      else records.push({ name, value });
    }
    return { records, settled };
  });
  const parse = (entries) =>
    entries.map((entry) => {
      let parsed = null;
      try {
        parsed = JSON.parse(entry.value ?? '');
      } catch {
        parsed = null;
      }
      return { name: entry.name, value: parsed };
    });
  return { records: parse(raw.records), settled: parse(raw.settled) };
}

const storedRecord = (state, key) => {
  const entry = state.records.find(
    (candidate) => candidate.name === `hnefatafl-analysis-retirement-v2:${encodeURIComponent(key)}`,
  );
  if (!entry) return null;
  // Persisted envelope: {schema, key, record}. Return the ownership record.
  return entry.value?.record ?? entry.value ?? null;
};

async function localState(page) {
  return page.evaluate(() => {
    const state = window.__p6Local;
    if (!state) return null;
    return {
      workers: state.workers,
      searches: state.searches,
      actions: state.actions.slice(),
      held: state.held,
      pending: state.pending.length,
      holding: state.holding,
      completed: state.completed,
    };
  });
}

async function heldLockNames(page, key) {
  return page.evaluate(
    async ({ key }) => {
      if (!navigator.locks?.query) return null;
      const snapshot = await navigator.locks.query();
      const names = [
        ...(snapshot.held ?? []).map((lock) => lock.name),
        ...(snapshot.pending ?? []).map((lock) => lock.name),
      ];
      return names.filter((name) => name === `hnefatafl-analysis-local-owner:${key}`);
    },
    { key },
  );
}

async function runLocal(page, { accountId, data }) {
  const started = Date.now();
  const result = await page.evaluate(
    async ({ integrationPath, accountId, game, settings }) => {
      const integration = await import(integrationPath);
      await integration.setAnalysisAccount(accountId);
      const policy = integration.normalizeExecutionPolicy(settings.execution);
      await integration.setAnalysisPolicy(policy, accountId);
      const controller = new AbortController();
      const start = performance.now();
      try {
        const outcome = await integration.runLocalAnalysis({
          accountId,
          game,
          basePath: '/games',
          cursor: game.cursor,
          settings,
          policy,
          signal: controller.signal,
          offline: navigator.onLine === false,
          onStage: () => undefined,
        });
        return {
          ok: true,
          ms: performance.now() - start,
          report: outcome.report,
          provider: outcome.provider,
          offline: outcome.offline,
          model: outcome.model,
          searches: window.__p6Local?.searches ?? null,
        };
      } catch (error) {
        return {
          ok: false,
          ms: performance.now() - start,
          category: error?.category ?? null,
          code: error?.code ?? null,
          fallbackEligible: error?.fallbackEligible ?? null,
          message: error?.message ?? String(error),
          searches: window.__p6Local?.searches ?? null,
        };
      }
    },
    { integrationPath, accountId, game: data.game, settings: data.settings },
  );
  return { ...result, wallMs: Date.now() - started };
}

/** Retry only the transient overlap with the page's own visible analysis. */
async function runLocalEventually(page, options, attempts = 5) {
  let result = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    result = await runLocal(page, options);
    if (result.ok || result.category !== 'busy') return result;
    await page.waitForTimeout(600);
  }
  return result;
}

async function runCompetingFallback(page, request) {
  return page.evaluate(
    async ({ integrationPath, request }) => {
      const integration = await import(integrationPath);
      await integration.setAnalysisAccount(request.account);
      const controller = new AbortController();
      const stages = [];
      try {
        const outcome = await integration.runServerFallback(request, {
          signal: controller.signal,
          onStage: (stage) => stages.push(stage),
          onWaiting: () => stages.push('waiting'),
        });
        return { outcome, stages };
      } catch (error) {
        return {
          error: {
            message: error?.message ?? String(error),
            code: error?.code ?? null,
            status: error?.status ?? null,
          },
          stages,
        };
      }
    },
    { integrationPath, request },
  );
}

/* ----------------------------------------------------------------- scenarios */

let receipt = null;
let record = null;
let recordKey = null;
let failingPage = null;
let gameId = null;
let gameTwoId = null;
let onlineMetricsBefore = null;

try {
  context = await launch();
  log('phase A: authenticate and prepare the eligible replay');
  await login();
  const accountId = session.account.id;
  try {
    const availability = await getJson('/api/browser-analysis/availability');
    const models = await getJson('/api/browser-analysis/models');
    report.fixture = {
      analysisMode: availability.analysis_mode,
      runtimeAvailable: availability.runtime_available,
      runtimeId: availability.runtime?.runtime_id ?? null,
      runtimeBytes: availability.runtime?.total_bytes ?? null,
      publishedModels: (models.models ?? []).map((model) => ({
        publicationId: model.publication_id,
        displayName: model.display_name,
        onnxSha256: model.onnx_sha256,
        ruleset: model.ruleset,
        registeredModelIds: model.registered_model_ids,
      })),
    };
  } catch (error) {
    report.fixture = { error: error?.message ?? String(error) };
  }
  gameId = await createGameWithPosition();
  await writeJarlAdvisor(gameId);

  const preparation = await openPage();
  await preparation.page.goto(`${baseUrl}/games/${gameId}`, {
    waitUntil: 'load',
  });
  await authenticated(preparation.page);
  const preparationStart = Date.now();
  await openAnalytics(preparation.page);
  report.measurements.onlinePreparationMs = Date.now() - preparationStart;
  const prepared = await preparation.page.evaluate(
    async ({ recoveryPath }) => {
      const registration = await navigator.serviceWorker.ready;
      const controlled = Boolean(navigator.serviceWorker.controller);
      try {
        await import(recoveryPath);
      } catch {
        /* Reported by the checks below. */
      }
      const read = (store) =>
        new Promise((resolvePromise) => {
          const open = indexedDB.open('hnefatafl-browser-analysis');
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction(store, 'readonly');
            const request = tx.objectStore(store).getAll();
            request.onsuccess = () => resolvePromise(request.result);
            request.onerror = () => resolvePromise([]);
          };
          open.onerror = () => resolvePromise([]);
        });
      const grants = await read('grants');
      const contexts = await read('contexts');
      const keys = await read('metadata');
      const readiness = keys.filter((entry) => String(entry.key ?? '').startsWith('ready:'));
      return {
        controlled,
        scope: registration.scope,
        grants: grants.length,
        contexts: contexts.length,
        pinnedKeys: keys.filter((entry) => entry.key === 'grant-keys').length,
        readiness: readiness.map((entry) => ({
          key: entry.key,
          buildId: entry.buildId,
          urls: entry.urls?.length ?? 0,
          complete: entry.complete,
        })),
      };
    },
    { recoveryPath: `/${recoveryEntry}` },
  );
  check('the service worker controls the preparing page', prepared.controlled === true);
  check('a signed grant was persisted', prepared.grants >= 1, prepared.grants);
  check('the canonical context was persisted', prepared.contexts >= 1, prepared.contexts);
  check('public verification keys were pinned', prepared.pinnedKeys === 1, prepared.pinnedKeys);
  check(
    'recovery readiness covers this build',
    prepared.readiness.some((entry) => entry.complete === true && entry.urls >= 3),
    prepared.readiness,
  );
  report.measurements.readiness = prepared.readiness;
  const preparedState = await readRetirements(preparation.page);
  check(
    'no fallback ownership exists before the eligible local failure',
    preparedState.records.length === 0,
    preparedState.records.map((entry) => entry.name),
  );
  report.observations.localSearchInvocations.preparation = await localState(preparation.page);
  await preparation.page.close();

  log('phase A: deterministic eligible local technical failure and server admission');
  // Stabilise the disposable game first: its gameplay AI evaluation is separate
  // work, and the measured window below must contain only the fallback.
  let data = await gameData(gameId);
  let stableVersion = null;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const candidate = await gameData(gameId);
    const current = await metrics();
    if (candidate.game.version === stableVersion && (current.counters.active ?? 0) === 0) {
      data = candidate;
      break;
    }
    stableVersion = candidate.game.version;
    data = candidate;
    await new Promise((done) => setTimeout(done, 100));
  }
  recordKey = workKeyFor(accountId, gameId, data);
  report.observations.records.expectedKey = recordKey;
  report.observations.context = {
    account: accountId,
    gameId,
    version: data.game.version,
    cursor: data.game.cursor,
    revision: data.settings.revision,
    basePath: '/games',
  };

  const before = await metrics();
  onlineMetricsBefore = counters(before);
  report.observations.metrics.beforeAdmission = onlineMetricsBefore;

  failingPage = await openPage({ capabilityBarrier: true });
  await failingPage.page.goto(`${baseUrl}/games/${gameId}`, {
    waitUntil: 'load',
  });
  await authenticated(failingPage.page);
  await openAnalytics(failingPage.page, { expectEstimate: false });

  let storedState = null;
  const admissionDeadline = Date.now() + 90_000;
  while (Date.now() < admissionDeadline) {
    storedState = await readRetirements(failingPage.page);
    if (storedState.records.length > 0) break;
    await failingPage.page.waitForTimeout(250);
  }
  require_(
    'the client persisted one genuine ownership record',
    storedState?.records.length === 1,
    storedState?.records ?? null,
  );
  record = storedRecord(storedState, recordKey);
  require_(
    'the persisted ownership record matches the exact work identity',
    Boolean(record) &&
      record.account === accountId &&
      record.gameId === gameId &&
      record.basePath === '/games' &&
      record.version === data.game.version &&
      record.cursor === data.game.cursor &&
      record.revision === data.settings.revision &&
      typeof record.receipt === 'string' &&
      record.receipt.length > 0 &&
      typeof record.epoch === 'string' &&
      record.epoch.length > 0 &&
      Number.isSafeInteger(record.sequence) &&
      record.sequence > 0,
    record,
  );
  receipt = record.receipt;
  report.observations.records.persisted = record;

  const receiptFields = await receiptStatus(receipt);
  const contextFields = await analysisStatus(gameId, data, receipt);
  report.observations.receipts.issued = receiptFields;
  report.observations.receipts.context = contextFields;
  const fallbackPosts = failingPage.requests.filter(
    (entry) => entry.method === 'POST' && entry.url.endsWith(`/api/games/${gameId}/analysis`),
  );
  report.observations.requests.admission = fallbackPosts.map((entry) => ({
    url: entry.url,
    method: entry.method,
    headers: entry.headers,
  }));
  check(
    'the fallback submitted exactly one computation with this receipt',
    fallbackPosts.length === 1 &&
      fallbackPosts[0].headers['x-analysis-fallback'] === '1' &&
      fallbackPosts[0].headers['x-analysis-receipt'] === receipt,
    fallbackPosts,
  );
  await Promise.all(failingPage.bodies);
  const receiptCreations = failingPage.responses.filter(
    (entry) =>
      entry.method === 'POST' && entry.url.includes(`/api/games/${gameId}/analysis-receipt`),
  );
  check(
    'the server issued the receipt through the production receipt endpoint',
    receiptCreations.length === 1 &&
      receiptCreations[0].status === 200 &&
      receiptCreations[0].body?.receipt === receipt &&
      receiptCreations[0].body?.epoch === record.epoch &&
      receiptCreations[0].body?.sequence === record.sequence,
    receiptCreations,
  );
  check(
    'the receipt identity, account, context, epoch and sequence match the admitted operation',
    receiptFields.receipt === receipt &&
      receiptFields.epoch === record.epoch &&
      receiptFields.sequence === record.sequence &&
      receiptFields.state !== 'prepared' &&
      receiptFields.terminal === false &&
      contextFields.active === true &&
      contextFields.position_key === record.positionKey &&
      contextFields.receipt_epoch === record.epoch &&
      contextFields.receipt_terminal === false &&
      ['submitted', 'active'].includes(contextFields.receipt_state),
    { receiptFields, contextFields, record },
  );
  check(
    'admitted server computation is actually outstanding',
    ['submitted', 'active'].includes(receiptFields.state),
    receiptFields.state,
  );
  const after = await metrics();
  const afterAdmission = counters(after);
  report.observations.metrics.afterAdmission = afterAdmission;
  const gameplayAdmissions = failingPage.requests.filter((entry) => entry.url.includes('/ai-move'));
  check(
    'the measured admission window contains no gameplay AI computation',
    gameplayAdmissions.length === 0,
    gameplayAdmissions,
  );
  // The fallback-specific counters are exact. Aggregate `admitted` also counts
  // the disposable human-vs-AI game's playing-agent evaluation scheduled by the
  // same analysis request, so only the fallback delta is asserted exactly.
  check(
    'the server admitted exactly one fallback computation',
    afterAdmission.fallbackRequest === onlineMetricsBefore.fallbackRequest + 1 &&
      afterAdmission.receiptsSequence === onlineMetricsBefore.receiptsSequence + 1 &&
      afterAdmission.admitted >= onlineMetricsBefore.admitted + 1 &&
      afterAdmission.active >= 1,
    {
      before: onlineMetricsBefore,
      after: afterAdmission,
      aggregateDelta: afterAdmission.admitted - onlineMetricsBefore.admitted,
    },
  );
  check(
    'the failing page executed no local search',
    (await localState(failingPage.page))?.searches === 0,
    await localState(failingPage.page),
  );

  log('phase B: concurrent tab ownership exclusion');
  const competitor = await openPage();
  await competitor.page.goto(`${baseUrl}/games/${gameId}`, {
    waitUntil: 'load',
  });
  await authenticated(competitor.page);
  const sameTabData = { game: data.game, settings: data.settings };
  const blocked = await runLocal(competitor.page, {
    accountId,
    data: sameTabData,
  });
  report.observations.localSearchInvocations.crossTab = await localState(competitor.page);
  check(
    'the outstanding server receipt prevents equivalent local execution in another tab',
    blocked.ok === false &&
      blocked.category === 'retirement-pending' &&
      blocked.code === 'retirement-pending',
    blocked,
  );
  check(
    'the blocked tab executed zero local searches',
    (await localState(competitor.page))?.searches === 0 &&
      (await localState(competitor.page))?.workers === 0,
    await localState(competitor.page),
  );
  check(
    'the blocked tab submitted no duplicate server computation',
    !competitor.requests.some(
      (entry) => entry.method === 'POST' && entry.url.endsWith(`/api/games/${gameId}/analysis`),
    ),
    competitor.requests.filter((entry) => entry.method === 'POST'),
  );
  const afterCrossTab = counters(await metrics());
  check(
    'no duplicate server admission occurred from the second tab',
    afterCrossTab.fallbackRequest === afterAdmission.fallbackRequest &&
      afterCrossTab.receiptsSequence === afterAdmission.receiptsSequence &&
      afterCrossTab.active >= 1,
    { before: afterAdmission, after: afterCrossTab },
  );
  check(
    'the ownership record was not settled while the computation is outstanding',
    Boolean(storedRecord(await readRetirements(competitor.page), recordKey)),
    await readRetirements(competitor.page),
  );
  await competitor.page.close();

  log('phase C: complete browser restart with the origin unreachable');
  report.observations.restarts.push({
    phase: 'before-offline-restart',
    at: Date.now(),
  });
  await context.close();
  context = await launch();
  const stillOutstanding = await receiptStatus(receipt);
  check(
    'closing the complete browser process did not retire the server computation',
    stillOutstanding.terminal === false && ['submitted', 'active'].includes(stillOutstanding.state),
    stillOutstanding,
  );
  await context.route('**/api/**', (route) => route.abort('connectionfailed'));
  const offline = await openPage({ bucket: 'offline' });
  const offlineResponses = [];
  offline.page.on('response', (response) => {
    if (response.url().includes('/api/') && response.ok()) offlineResponses.push(response.url());
  });
  await offline.page.goto(`${baseUrl}/games/${gameId}`, { waitUntil: 'load' });
  await offline.page.waitForSelector('h1', { timeout: 120_000 });
  const heading = (await offline.page.locator('h1').first().textContent()) ?? '';
  require_(
    'the restarted browser enters the offline recovery surface',
    /Offline analysis recovery/.test(heading),
    heading,
  );
  const restartedState = await readRetirements(offline.page);
  const restartedRecord = storedRecord(restartedState, recordKey);
  report.observations.records.afterRestart = restartedRecord;
  check(
    'the genuine receipt ownership survived the complete browser restart',
    Boolean(restartedRecord) &&
      restartedRecord.receipt === receipt &&
      restartedRecord.epoch === record.epoch &&
      restartedRecord.sequence === record.sequence &&
      restartedRecord.positionKey === record.positionKey,
    restartedRecord,
  );
  await offline.page.getByRole('button', { name: 'Analyze this position' }).click();
  await offline.page
    .waitForFunction(
      () =>
        /previous server analysis|retirement/i.test(document.body.innerText) &&
        !/Preparing analysis/i.test(document.body.innerText),
      { timeout: 120_000 },
    )
    .catch(() => undefined);
  const offlineText = await offline.page.locator('main').innerText();
  const offlineLocal = await localState(offline.page);
  report.observations.localSearchInvocations.afterRestart = offlineLocal;
  check(
    'persisted server ownership prevents equivalent local execution after the restart',
    /previous server analysis|retirement/i.test(offlineText) &&
      !/Heuristic estimate|Neural search estimate/.test(offlineText),
    offlineText.slice(0, 500),
  );
  check(
    'the restarted offline page executed zero local searches',
    offlineLocal?.searches === 0 && offlineLocal?.workers === 0,
    offlineLocal,
  );
  check(
    'the unavailable origin served no API response during the blocked attempt',
    offlineResponses.length === 0,
    offlineResponses.slice(0, 5),
  );
  check(
    'the ownership record remains outstanding after the blocked offline attempt',
    Boolean(storedRecord(await readRetirements(offline.page), recordKey)),
    await readRetirements(offline.page),
  );

  log('phase D: authoritative retirement and subsequent local execution');
  report.observations.restarts.push({
    phase: 'before-online-restart',
    at: Date.now(),
  });
  await context.close();
  await writeFile(releaseFile, `released ${new Date().toISOString()}\n`, 'utf8');
  report.measurements.releasedAt = Date.now();

  context = await launch();
  const evidence = await openPage();
  await evidence.page.goto(`${baseUrl}/favicon.svg`, { waitUntil: 'load' });
  const preRetirement = await readRetirements(evidence.page);
  check(
    'the ownership record is still persisted before authoritative evidence arrives',
    Boolean(storedRecord(preRetirement, recordKey)),
    preRetirement,
  );
  await evidence.page.close();

  let terminal = null;
  const retirementDeadline = Date.now() + 90_000;
  while (Date.now() < retirementDeadline) {
    terminal = await receiptStatus(receipt);
    if (terminal.terminal === true && terminal.state === 'completed') break;
    await new Promise((done) => setTimeout(done, 250));
  }
  report.observations.receipts.retired = terminal;
  check(
    'the real server operation completed and the receipt is authoritatively terminal',
    terminal?.terminal === true && terminal?.state === 'completed',
    terminal,
  );

  const retirement = await openPage();
  await retirement.page.goto(`${baseUrl}/games/${gameId}`, {
    waitUntil: 'load',
  });
  await authenticated(retirement.page);
  let settledState = null;
  const settlementDeadline = Date.now() + 60_000;
  while (Date.now() < settlementDeadline) {
    settledState = await readRetirements(retirement.page);
    if (!storedRecord(settledState, recordKey)) break;
    await retirement.page.waitForTimeout(250);
  }
  report.observations.records.settled = settledState;
  const settledTombstone = settledState?.settled.find(
    (entry) =>
      entry.name === `hnefatafl-analysis-retirement-v2:${encodeURIComponent(recordKey)}:settled`,
  )?.value;
  check(
    'the application settles exactly the authoritative receipt',
    !storedRecord(settledState ?? { records: [] }, recordKey) &&
      settledTombstone?.receipt === receipt &&
      typeof settledTombstone?.settledAt === 'number',
    { settledState, settledTombstone },
  );

  const afterSettlementData = await gameData(gameId);
  const settledKey = workKeyFor(accountId, gameId, afterSettlementData);
  check(
    'authoritative retirement settled the same work identity it admitted',
    settledKey === recordKey &&
      settledKey === report.observations.records.expectedKey &&
      storedRecord(settledState ?? { records: [] }, settledKey) === null,
    {
      admittedKey: recordKey,
      settledKey,
      version: afterSettlementData.game.version,
      cursor: afterSettlementData.game.cursor,
      revision: afterSettlementData.settings.revision,
    },
  );
  const searchesBeforeSuccess = (await localState(retirement.page))?.searches ?? 0;
  const resumed = await runLocalEventually(retirement.page, {
    accountId,
    data: afterSettlementData,
  });
  const retirementLocal = await localState(retirement.page);
  report.observations.localSearchInvocations.afterRetirement = retirementLocal;
  report.observations.localSuccess = resumed;
  check(
    'equivalent local analysis now succeeds',
    resumed.ok === true &&
      resumed.report?.status === 'complete' &&
      resumed.report?.evaluations?.[0]?.source === 'heuristic' &&
      resumed.report?.evaluations?.[0]?.config?.algorithm === 'alpha_beta',
    resumed,
  );
  check(
    'the successful local analysis performed a real local search',
    Number(retirementLocal?.searches ?? 0) >= searchesBeforeSuccess + 1 &&
      retirementLocal.actions.some((entry) => entry.action === 'analysis'),
    { searchesBeforeSuccess, retirementLocal },
  );
  const postRetirementPosts = retirement.requests.filter(
    (entry) => entry.method === 'POST' && entry.url.endsWith(`/api/games/${gameId}/analysis`),
  );
  check(
    'the successful local analysis submitted no server computation',
    postRetirementPosts.length === 0 &&
      counters(await metrics()).fallbackRequest === afterAdmission.fallbackRequest &&
      counters(await metrics()).receiptsSequence === afterAdmission.receiptsSequence,
    { postRetirementPosts, metrics: counters(await metrics()) },
  );
  await retirement.page.close();

  log('phase E: inverse ownership race (active local execution vs server fallback)');
  gameTwoId = await createGameWithPosition();
  await writeJarlAdvisor(gameTwoId);

  const holder = await openPage();
  await holder.page.goto(`${baseUrl}/games/${gameTwoId}`, {
    waitUntil: 'load',
  });
  await authenticated(holder.page);
  // Let the visible surface apply its own AI move and finish its analysis
  // before the deterministic worker barrier is armed.
  await openAnalytics(holder.page).catch(() => undefined);
  let inverseData = null;
  let previousData = null;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const candidate = await gameData(gameTwoId);
    if (
      previousData &&
      candidate.game.version === previousData.game.version &&
      candidate.game.cursor === previousData.game.cursor
    ) {
      inverseData = candidate;
      break;
    }
    previousData = candidate;
    await holder.page.waitForTimeout(300);
  }
  require_('the inverse scenario position is stable', Boolean(inverseData), previousData);
  const inverseKey = workKeyFor(accountId, gameTwoId, inverseData);
  report.observations.inverse = { key: inverseKey };
  // Wait until the visible surface releases its claim for the settled position.
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const locks = await holder.page.evaluate(async () => {
      if (!navigator.locks?.query) return [];
      const snapshot = await navigator.locks.query();
      return [...(snapshot.held ?? []), ...(snapshot.pending ?? [])]
        .map((lock) => lock.name)
        .filter((name) => name.startsWith('hnefatafl-analysis-local-owner:'));
    });
    if (locks.length === 0) break;
    await holder.page.waitForTimeout(250);
  }
  const inverseBefore = counters(await metrics());
  await holder.page.evaluate(() => {
    if (window.__p6Local) window.__p6Local.holding = true;
  });
  const localPromise = (async () => {
    let pending = null;
    let settled = null;
    const attempts = [];
    for (let attempt = 0; attempt < 12; attempt += 1) {
      pending = runLocal(holder.page, { accountId, data: inverseData });
      settled = null;
      void pending.then((result) => {
        settled = result;
      });
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const state = await localState(holder.page);
        if (state && state.held >= 1) return pending;
        if (settled) break;
        await holder.page.waitForTimeout(100);
      }
      const result = settled ?? (await pending);
      attempts.push(result);
      if (result?.category !== 'busy') return result;
      await holder.page.waitForTimeout(800);
    }
    return settled ?? pending;
  })().catch((error) => ({ ok: false, category: 'exception', message: String(error) }));
  let heldState = null;
  const holdDeadline = Date.now() + 180_000;
  while (Date.now() < holdDeadline) {
    heldState = await localState(holder.page);
    if (heldState && heldState.held >= 1) break;
    await holder.page.waitForTimeout(100);
  }
  report.observations.localSearchInvocations.inverseHeld = heldState;
  if (!heldState || heldState.held < 1) {
    const settled = await Promise.race([
      localPromise,
      new Promise((done) => setTimeout(() => done({ pending: true }), 5000)),
    ]);
    report.observations.inverse.failedAttempt = settled;
  }
  require_(
    'one real local search is active and withheld at the worker boundary',
    heldState?.held === 1,
    heldState,
  );
  const heldLocks = await heldLockNames(holder.page, inverseKey);
  check(
    'the active local execution holds the production per-position ownership lock',
    Array.isArray(heldLocks) && heldLocks.length === 1,
    heldLocks,
  );

  const competing = await openPage();
  await competing.page.goto(`${baseUrl}/games/${gameTwoId}`, {
    waitUntil: 'load',
  });
  await authenticated(competing.page);
  const competingOutcome = await runCompetingFallback(competing.page, {
    key: inverseKey,
    account: accountId,
    basePath: '/games',
    gameId: gameTwoId,
    version: inverseData.game.version,
    cursor: inverseData.game.cursor,
    revision: inverseData.settings.revision,
    background: false,
    historical: false,
  });
  report.observations.inverse.competing = competingOutcome;
  check(
    'an active local execution prevents the competing server fallback admission',
    competingOutcome?.outcome?.kind === 'failed' &&
      competingOutcome?.outcome?.category === 'server-busy',
    competingOutcome,
  );
  await Promise.all(competing.bodies);
  const competingRequests = competing.requests.filter((entry) => entry.method === 'POST');
  report.observations.requests.inverse = competingRequests.map((entry) => ({
    url: entry.url,
    method: entry.method,
    headers: entry.headers,
  }));
  const competingReceipts = competing.responses.filter(
    (entry) =>
      entry.method === 'POST' && entry.url.includes(`/api/games/${gameTwoId}/analysis-receipt`),
  );
  check(
    'the competing fallback requested a receipt but submitted no computation',
    competingReceipts.length === 1 &&
      !competing.requests.some(
        (entry) =>
          entry.method === 'POST' && entry.url.endsWith(`/api/games/${gameTwoId}/analysis`),
      ),
    { competingRequests, competingReceipts },
  );
  const competingReceipt = competingReceipts[0]?.body?.receipt ?? null;
  require_(
    'the competing fallback obtained a genuine prepared receipt',
    typeof competingReceipt === 'string' && competingReceipt.length > 0,
    competingReceipts,
  );
  const competingStatus = await receiptStatus(competingReceipt);
  report.observations.inverse.competingReceipt = competingStatus;
  check(
    'the refused competing reservation never admitted computation',
    competingStatus.receipt === competingReceipt &&
      competingStatus.state === 'prepared' &&
      competingStatus.terminal === false,
    competingStatus,
  );
  const inverseAfter = counters(await metrics());
  report.observations.metrics.inverse = {
    before: inverseBefore,
    after: inverseAfter,
  };
  check(
    'the inverse race added no server admission',
    inverseAfter.fallbackRequest === inverseBefore.fallbackRequest &&
      inverseAfter.receiptsSequence === inverseBefore.receiptsSequence + 1 &&
      inverseAfter.admitted >= inverseBefore.admitted,
    { before: inverseBefore, after: inverseAfter },
  );
  const stillHeld = await localState(holder.page);
  check(
    'the local computation was still active while the competing admission was refused',
    stillHeld?.held === 1 && (await heldLockNames(holder.page, inverseKey)).length === 1,
    stillHeld,
  );

  const released = await holder.page.evaluate(() => {
    const state = window.__p6Local;
    state.holding = false;
    const pending = state.pending.splice(0);
    for (const send of pending) send();
    return { released: pending.length };
  });
  report.observations.inverse.released = released;
  const inverseLocal = await localPromise;
  report.observations.localSearchInvocations.inverseComplete = await localState(holder.page);
  check(
    'the released local execution completes one real local search',
    inverseLocal.ok === true &&
      inverseLocal.report?.status === 'complete' &&
      inverseLocal.searches >= 1,
    inverseLocal,
  );
  check(
    'the local ownership lock is released when the local execution finishes',
    (await heldLockNames(holder.page, inverseKey)).length === 0,
    await heldLockNames(holder.page, inverseKey),
  );
  await competing.page.close();
  await holder.page.close();

  // Document the deterministic local failure classification with production
  // integration code at a cursor the visible surface does not analyze.
  log('classification: eligible local technical failure');
  const classificationData = await gameData(gameId);
  const classification = await openPage({ capabilityBarrier: true });
  await classification.page.goto(`${baseUrl}/games/${gameId}`, {
    waitUntil: 'load',
  });
  await authenticated(classification.page);
  const earlyCursor = {
    game: { ...classificationData.game, cursor: 0 },
    settings: classificationData.settings,
  };
  const technical = await runLocalEventually(classification.page, {
    accountId,
    data: earlyCursor,
  });
  await classification.page.close();
  report.observations.technicalFailure = technical;
  check(
    'the production integration classifies the unavailable capability as an eligible local technical failure',
    technical.ok === false &&
      technical.category === 'browser-unsupported' &&
      technical.code === 'capability-missing' &&
      technical.fallbackEligible === true &&
      technical.searches === 0,
    technical,
  );
} catch (error) {
  report.error = { message: error?.message ?? String(error) };
  log('aborted:', report.error.message);
} finally {
  log('teardown');
  try {
    await context.close();
  } catch {
    /* Already closed. */
  }
  try {
    await writeFile(releaseFile, `released ${new Date().toISOString()}\n`, 'utf8');
  } catch {
    /* The control directory may be removed. */
  }
  // Wait for the launcher to observe the release before reading its evidence.
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const text = await readFile(barrierLog, 'utf8');
      if (/"event": "(released|completed)"/.test(text)) break;
    } catch {
      /* Not written yet. */
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  try {
    const lines = (await readFile(barrierLog, 'utf8')).trim();
    report.observations.barrier = lines ? lines.split('\n').map((line) => JSON.parse(line)) : [];
  } catch {
    report.observations.barrier = [];
  }
  const barrierHeld = report.observations.barrier.some((entry) => entry.event === 'held');
  const barrierSettled = report.observations.barrier.some(
    (entry) => entry.event === 'released' || entry.event === 'completed',
  );
  report.checks.push({
    name: 'the server-side execution barrier held and released admitted work',
    ok: barrierHeld && barrierSettled,
    detail: report.observations.barrier,
  });
  if (!(barrierHeld && barrierSettled))
    failures.push('the server-side execution barrier held and released admitted work');
  if (output) await writeFile(output, JSON.stringify(report, null, 2));
  await removeProbeDirectory(profileHandle, PROBE);
  console.log(
    JSON.stringify(
      {
        scenario: report.scenario,
        checks: report.checks.map((entry) => ({
          name: entry.name,
          ok: entry.ok,
        })),
        failures,
      },
      null,
      2,
    ),
  );
  if (failures.length) process.exitCode = 1;
}
