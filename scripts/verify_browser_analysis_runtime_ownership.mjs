/**
 * Production-browser runtime ownership, eviction and pin-publication probe.
 *
 * Runs against the real FastAPI application, the real production build, a real
 * service worker, real Cache Storage and real Web Locks. Two genuinely distinct
 * compatible runtime identities are staged through the existing runtime tooling;
 * the probe never invents identities or bypasses manifest/integrity checks.
 *
 *   A. Active victim protection: runtime A is prepared and fully cached in tab A
 *      and holds its shared runtime lease. Runtime B is then activated through the
 *      existing CLI workflow and prepared in tab B. With A holding most of the
 *      64 MiB aggregate runtime cache, B cannot be admitted; A's bytes are never
 *      evicted, B degrades to verified online execution and no offline-ready
 *      record is written for B.
 *   B. Genuine retirement and eviction: A is retired through the application
 *      lifecycle while a real Cache Storage write is outstanding. Caller-facing
 *      disposal is bounded while the exact lease stays held, a competing B
 *      preparation is refused protection until the write settles, and only then
 *      is A evicted and B fully cached, ready and executable.
 *   C. Concurrent pin publication: two clients publish compatible trusted
 *      inventories through the real service-worker protocol concurrently; both
 *      are acknowledged, every admitted entry is present, a conflicting immutable
 *      claim is rejected without corrupting the inventory, served executable bytes
 *      match the pinned digest, and the active runtime's pins remain available.
 *
 * Usage (BROWSER_ANALYSIS_PASSWORD holds the fixture password):
 *   node scripts/verify_browser_analysis_runtime_ownership.mjs \
 *     --base-url <url> --dist <dir> --data-dir <fixture> \
 *     --control-dir <dir> [--profile <dir>] --output <report.json>
 */
import { execFileSync } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  assertDistinctDirectories,
  assertProbeTarget,
  prepareProbeDirectory,
  probePassword,
  rejectUnknownArguments,
  removeProbeDirectory,
} from './browser_probe_safety.mjs';

const PROBE = 'verify_browser_analysis_runtime_ownership';
rejectUnknownArguments([
  'base-url',
  'dist',
  'output',
  'profile',
  'control-dir',
  'data-dir',
  'asset-cache',
  'python',
  'ruleset',
]);

function argument(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const baseUrl = argument('base-url', 'http://127.0.0.1:8823').replace(/\/$/, '');
const dist = resolve(argument('dist', 'frontend/dist'));
const output = argument('output');
const controlArgument = argument('control-dir');
const dataArgument = argument('data-dir');
if (!controlArgument || !dataArgument) {
  throw new Error('--control-dir and --data-dir are required for a validated probe target');
}
const dataDir = resolve(dataArgument);
const controlDir = resolve(controlArgument);
const assetCache = argument('asset-cache');
const python = resolve(argument('python', join(root, '.venv/bin/python')));
const ruleset = argument('ruleset', 'brandubh');
const password = probePassword();
if (ruleset !== 'brandubh') throw new Error('The runtime ownership probe uses brandubh');
const target = await assertProbeTarget({ baseUrl, dataDir, controlDir, probe: PROBE });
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
const RUNTIME_CACHE = 'hnefatafl-analysis-runtime-v1';

const { chromium } = await import(
  pathToFileURL(resolve('frontend/node_modules/playwright/index.mjs')).href
);
const manifest = JSON.parse(await readFile(resolve(dist, '.vite', 'manifest.json'), 'utf8'));
const integrationChunk = manifest['src/browserAnalysis/integration.ts']?.file;
if (!integrationChunk) throw new Error('The integration chunk is not in the build');
const integrationPath = `/${integrationChunk}`;
const entryChunk = manifest['src/browserAnalysis/entry.ts']?.file;
if (!entryChunk) throw new Error('The analysis entry chunk is not in the build');
const entryPath = `/${entryChunk}`;

const report = {
  schema: 1,
  scenario: 'runtime ownership, eviction and concurrent pin publication',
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
    python,
    platform: `${process.platform}-${process.arch}`,
    chromium: null,
  },
  runtimes: {},
  scenarioA: {},
  scenarioB: {},
  scenarioC: {},
  checks: [],
  measurements: {},
  requests: { online: [] },
};
const failures = [];
report.command = process.argv.map((value, index) => (index === 0 ? 'node' : value)).join(' ');

function check(name, ok, detail = null) {
  report.checks.push({ name, ok: Boolean(ok), detail: detail ?? null });
  if (!ok) failures.push(name);
  return Boolean(ok);
}

function require_(name, ok, detail = null) {
  check(name, ok, detail);
  if (!ok)
    throw new Error(`${name}${detail === null ? '' : `: ${JSON.stringify(detail).slice(0, 700)}`}`);
}

const log = (...values) => console.error('[runtime-ownership]', ...values);

/* ------------------------------------------------------------------- tooling */

function cli(args, { json = false } = {}) {
  const stdout = execFileSync(python, args, {
    cwd: root,
    env: { ...process.env, PYTHONPATH: root },
    encoding: 'utf8',
    timeout: 300_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!json) return null;
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`Expected JSON from ${args.join(' ')}: ${stdout.slice(0, 400)}`);
  }
}

function activateRuntime(runtimeId) {
  const started = Date.now();
  const manifestPayload = cli(
    [
      '-m',
      'hnefatafl.browser_runtime',
      '--data-dir',
      dataDir,
      'activate',
      join(dataDir, 'browser_runtime', runtimeId),
      '--development',
    ],
    { json: true },
  );
  return { ...manifestPayload, activationMs: Date.now() - started };
}

function stageRuntimeIdentity(variant) {
  const started = Date.now();
  const payload = cli(
    [
      join(root, 'scripts', 'stage_browser_runtime_identity.py'),
      '--data-dir',
      dataDir,
      ...(assetCache ? ['--asset-cache', resolve(assetCache)] : []),
      '--variant',
      variant,
    ],
    { json: true },
  );
  return { ...payload, stagingMs: Date.now() - started };
}

const baseFilesOf = (manifestPayload) =>
  (manifestPayload?.files ?? []).filter(
    (file) => !file.path.startsWith('ort/') && !file.path.startsWith('neural-'),
  );

/* ------------------------------------------------------------------- browser */

await rm(join(controlDir, 'probe-state.json'), { force: true });

const workerProbe = () => {
  const state = { workers: 0, searches: 0, actions: [] };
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
        if (typeof action === 'string') state.actions.push({ action, at: Date.now() });
        if (action === 'analysis') state.searches += 1;
        return nativePost.apply(this, [message, ...rest]);
      };
    }
  };
};

/** Deterministic barrier at the real Cache Storage write boundary. */
const cacheWriteBarrier = (match) => {
  const state = {
    match,
    calls: 0,
    gated: 0,
    started: 0,
    released: 0,
    pendingRelease: null,
  };
  window.__p6Cache = state;
  const original = Cache.prototype.put;
  Cache.prototype.put = function (request, response) {
    const url = typeof request === 'string' ? request : (request?.url ?? '');
    state.calls += 1;
    if (state.pendingRelease === null && String(url).includes(match)) {
      state.gated += 1;
      state.started += 1;
      return new Promise((resolvePut) => {
        state.pendingRelease = () => {
          state.pendingRelease = null;
          state.released += 1;
          resolvePut(original.call(this, request, response));
        };
      });
    }
    return original.call(this, request, response);
  };
  window.__p6ReleaseCacheWrite = () => {
    const release = state.pendingRelease;
    if (release) release();
    return Boolean(release);
  };
};

let context = null;

function track(page) {
  page.on('request', (request) => {
    report.requests.online.push({ url: request.url(), method: request.method() });
  });
}

async function launch() {
  context = await chromium.launchPersistentContext(profile, { headless: true });
  context.setDefaultTimeout(120_000);
  report.environment.chromium = context.browser()?.version() ?? 'unknown';
  return context;
}

async function openPage({ cacheGate } = {}) {
  const page = await context.newPage();
  await page.addInitScript(workerProbe);
  if (cacheGate) await page.addInitScript(cacheWriteBarrier, cacheGate);
  track(page);
  return page;
}

async function authenticated(page) {
  await page.waitForFunction(() => Boolean(document.documentElement.dataset.workspace), {
    timeout: 120_000,
  });
}

async function openAnalytics(page, { expectEstimate = true } = {}) {
  await page.waitForSelector('.agent-analysis', { state: 'attached', timeout: 120_000 });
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

/* -------------------------------------------------------------------- server */

let session;
const headers = () => ({
  Origin: baseUrl,
  'Content-Type': 'application/json',
  'X-CSRF-Token': session.csrf_token,
});
const getJson = async (path) => {
  const response = await context.request.get(`${baseUrl}${path}`, { headers: headers() });
  if (!response.ok())
    throw new Error(`GET ${path} -> ${response.status()}: ${await response.text()}`);
  return response.json();
};
const putJson = async (path, data) => {
  const response = await context.request.put(`${baseUrl}${path}`, {
    data,
    headers: headers(),
  });
  if (!response.ok())
    throw new Error(`PUT ${path} -> ${response.status()}: ${await response.text()}`);
  return response.json();
};
const postJson = async (path, data) => {
  const response = await context.request.post(`${baseUrl}${path}`, {
    data,
    headers: headers(),
  });
  if (!response.ok())
    throw new Error(`POST ${path} -> ${response.status()}: ${await response.text()}`);
  return response.json();
};

async function login() {
  const response = await context.request.post(`${baseUrl}/api/auth/login`, {
    data: { identity: 'Odin', password },
    headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
  });
  if (response.status() !== 200) throw new Error(`login failed: ${await response.text()}`);
  session = await response.json();
  return session;
}

const availability = () => getJson('/api/browser-analysis/availability');

async function waitForActiveRuntime(runtimeId, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await availability();
    if (last.runtime?.runtime_id === runtimeId) return last;
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error(
    `Server did not activate runtime ${runtimeId}: ${JSON.stringify(last?.runtime?.runtime_id)}`,
  );
}

async function gameData(gameId) {
  return {
    game: await getJson(`/api/games/${gameId}`),
    settings: await getJson(`/api/games/${gameId}/analytics`),
  };
}

async function settleGame(gameId) {
  let previous = null;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const candidate = await getJson(`/api/games/${gameId}`);
    const counters = (await getJson('/api/analysis/metrics')).counters;
    if (
      previous &&
      candidate.version === previous.version &&
      candidate.cursor === previous.cursor &&
      (counters.active ?? 0) === 0
    ) {
      return candidate;
    }
    previous = candidate;
    await new Promise((done) => setTimeout(done, 100));
  }
  return previous;
}

const jarlAdvisor = {
  name: 'Jarl advisor',
  profile_id: 'alpha_beta',
  config: { algorithm: 'alpha_beta', depth: 3, time_limit: 1, heuristic: 'shield_maiden' },
};

const setJarl = (gameId) =>
  putJson(`/api/games/${gameId}/analytics`, {
    advisor: jarlAdvisor,
    time_limit: 5,
    show_win_chances: true,
  });

async function setNeural(gameId, model) {
  const registeredId = model.registered_model_ids?.[0];
  if (!registeredId) throw new Error('The published model has no registered model id');
  return putJson(`/api/games/${gameId}/analytics`, {
    advisor: {
      name: model.display_name,
      profile_id: 'neural',
      config: {
        algorithm: 'neural',
        model_id: registeredId,
        search_wrapper: 'mcts',
        iterations: 32,
        time_limit: 1,
        temperature: 0,
      },
    },
    time_limit: 5,
    show_win_chances: true,
  });
}

/* ----------------------------------------------------------------- page data */

const localState = (page) =>
  page.evaluate(() => {
    const state = window.__p6Local;
    return state
      ? { workers: state.workers, searches: state.searches, actions: state.actions }
      : null;
  });

const cacheSnapshot = (page) =>
  page.evaluate(async (cacheName) => {
    const names = await caches.keys();
    if (!names.includes(cacheName)) return { entries: [], total: 0 };
    const cache = await caches.open(cacheName);
    const entries = [];
    for (const request of await cache.keys()) {
      const response = await cache.match(request);
      const match = /\/browser-analysis\/runtime\/([0-9a-f]{16})\//.exec(request.url);
      entries.push({
        url: request.url,
        identity: match?.[1] ?? null,
        bytes: Number(response?.headers.get('x-hnefatafl-bytes') ?? 0),
        sha256: response?.headers.get('x-content-sha256') ?? null,
        contentType: response?.headers.get('content-type') ?? null,
      });
    }
    return { entries, total: entries.reduce((sum, entry) => sum + entry.bytes, 0) };
  }, RUNTIME_CACHE);

const identitiesIn = (snapshot) => {
  const groups = new Map();
  for (const entry of snapshot.entries) {
    if (!entry.identity) continue;
    const group = groups.get(entry.identity) ?? { entries: [], total: 0 };
    group.entries.push(entry);
    group.total += entry.bytes;
    groups.set(entry.identity, group);
  }
  return groups;
};

const readinessKeys = (page) =>
  page.evaluate(
    () =>
      new Promise((resolveKeys) => {
        const open = indexedDB.open('hnefatafl-browser-analysis');
        open.onsuccess = () => {
          const request = open.result
            .transaction('metadata', 'readonly')
            .objectStore('metadata')
            .getAll();
          request.onsuccess = () =>
            resolveKeys(
              (request.result ?? [])
                .filter((entry) => String(entry.key ?? '').startsWith('ready:'))
                .map((entry) => ({
                  key: entry.key,
                  buildId: entry.buildId,
                  complete: entry.complete,
                })),
            );
          request.onerror = () => resolveKeys([]);
        };
        open.onerror = () => resolveKeys([]);
      }),
  );

const heldLocks = (page) =>
  page.evaluate(async () => {
    if (!navigator.locks?.query) return { held: [], pending: [] };
    const snapshot = await navigator.locks.query();
    return {
      held: (snapshot.held ?? []).map((entry) => entry.name),
      pending: (snapshot.pending ?? []).map((entry) => entry.name),
    };
  });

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
          searches: window.__p6Local?.searches ?? null,
        };
      } catch (error) {
        return {
          ok: false,
          ms: performance.now() - start,
          category: error?.category ?? null,
          code: error?.code ?? null,
          message: error?.message ?? String(error),
          searches: window.__p6Local?.searches ?? null,
        };
      }
    },
    { integrationPath, accountId, game: data.game, settings: data.settings },
  );
  return { ...result, wallMs: Date.now() - started };
}

async function disposeAnalysis(page) {
  const started = Date.now();
  await page.evaluate(async (path) => {
    const integration = await import(path);
    await integration.disposeLocalAnalysis();
  }, integrationPath);
  return Date.now() - started;
}

async function runLocalEventually(page, options, attempts = 6) {
  let result = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    result = await runLocal(page, options);
    if (result.ok || result.category !== 'busy') return result;
    await page.waitForTimeout(700);
  }
  return result;
}

const putGateState = (page) =>
  page.evaluate(() => {
    const state = window.__p6Cache;
    return state
      ? {
          calls: state.calls,
          gated: state.gated,
          started: state.started,
          released: state.released,
        }
      : null;
  });

const releasePutGate = (page) => page.evaluate(() => window.__p6ReleaseCacheWrite());

/* ------------------------------------------------------------- service worker */

/** Publish one trusted inventory through the real service-worker protocol. */
async function publishPins(page, runtimeId, files) {
  return page.evaluate(
    ({ runtimeId, files }) =>
      new Promise((resolvePublication) => {
        const controller = navigator.serviceWorker.controller;
        if (!controller) return resolvePublication({ ack: false, reason: 'no-controller' });
        let build = null;
        try {
          build = new URL(controller.scriptURL, location.href).searchParams.get('build');
        } catch {
          build = null;
        }
        if (!build) return resolvePublication({ ack: false, reason: 'no-build' });
        const requestId = crypto.randomUUID();
        const channel = new MessageChannel();
        const timer = setTimeout(
          () => resolvePublication({ ack: false, reason: 'timeout' }),
          10_000,
        );
        channel.port1.onmessage = (event) => {
          if (event.data?.type !== 'PIN_RUNTIME_ACK' || event.data?.requestId !== requestId) return;
          clearTimeout(timer);
          channel.port1.close();
          resolvePublication({ ack: event.data.ok === true, build });
        };
        controller.postMessage({ type: 'PIN_RUNTIME', runtimeId, files, requestId, build }, [
          channel.port2,
        ]);
      }),
    { runtimeId, files },
  );
}

const readPins = (page) =>
  page.evaluate(async () => {
    const names = (await caches.keys()).filter((name) =>
      name.startsWith('hnefatafl-analysis-shell-'),
    );
    const pins = [];
    for (const name of names) {
      const cache = await caches.open(name);
      const response = await cache.match('/__analysis_runtime_pins__');
      if (!response) continue;
      pins.push({ cache: name, value: await response.json() });
    }
    return pins;
  });

/* ------------------------------------------------------------------- scenario */

let gameId = null;
let accountId = null;
let runtimeA = null;
let runtimeB = null;
let runtimeC = null;
let tabA = null;

async function createGameWithPosition() {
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
  return game.id;
}

try {
  await launch();
  await login();
  accountId = session.account.id;

  log('setup: stage three genuine runtime identities through the runtime tooling');
  const fixture = await availability();
  require_(
    'the fixture deployment enables browser analysis',
    fixture.enabled === true && fixture.analysis_mode === 'browser_preferred',
    fixture,
  );
  const stagedA = stageRuntimeIdentity('a');
  const activationAInitial = activateRuntime(stagedA.runtime_id);
  const activeBefore = await waitForActiveRuntime(stagedA.runtime_id);
  runtimeA = {
    runtimeId: activeBefore.runtime.runtime_id,
    totalBytes: activeBefore.runtime.total_bytes,
    files: activeBefore.runtime.files,
    stagingMs: stagedA.stagingMs,
    activationMs: activationAInitial.activationMs,
  };
  const stagedB = stageRuntimeIdentity('b');
  runtimeB = {
    runtimeId: stagedB.runtime_id,
    totalBytes: stagedB.total_bytes,
    files: stagedB.files,
    stagingMs: stagedB.stagingMs,
    annotation: stagedB.fixture_only_annotation,
  };
  const stagedC = stageRuntimeIdentity('c');
  runtimeC = {
    runtimeId: stagedC.runtime_id,
    totalBytes: stagedC.total_bytes,
    files: stagedC.files,
    stagingMs: stagedC.stagingMs,
    annotation: stagedC.fixture_only_annotation,
  };
  report.runtimes.A = runtimeA;
  report.runtimes.B = runtimeB;
  report.runtimes.C = runtimeC;
  require_(
    'the staged runtime identities are distinct and verified',
    new Set([runtimeA.runtimeId, runtimeB.runtimeId, runtimeC.runtimeId]).size === 3 &&
      runtimeA.totalBytes > 0 &&
      runtimeB.totalBytes > 0 &&
      runtimeC.totalBytes > 0 &&
      runtimeA.files.length > 10 &&
      runtimeB.files.length > 10 &&
      runtimeC.files.length > 10,
    {
      runtimeA: runtimeA.runtimeId,
      runtimeB: runtimeB.runtimeId,
      runtimeC: runtimeC.runtimeId,
    },
  );
  const aggregateLimit = 64 * 1024 * 1024;
  const protectedProjection =
    runtimeA.totalBytes +
    baseFilesOf(runtimeC).reduce((sum, file) => sum + file.bytes, 0) +
    baseFilesOf(runtimeB).reduce((sum, file) => sum + file.bytes, 0);
  check(
    'complete A plus the protected base groups exceed the aggregate persistent budget',
    protectedProjection > aggregateLimit,
    {
      runtimeABytes: runtimeA.totalBytes,
      runtimeCBaseBytes: baseFilesOf(runtimeC).reduce((sum, file) => sum + file.bytes, 0),
      runtimeBBaseBytes: baseFilesOf(runtimeB).reduce((sum, file) => sum + file.bytes, 0),
      aggregateLimit,
    },
  );
  await waitForActiveRuntime(runtimeA.runtimeId);

  gameId = await createGameWithPosition();
  await settleGame(gameId);
  await setJarl(gameId);

  log('scenario A: prepare runtime A and hold its real lease in tab A');
  const models = await getJson('/api/browser-analysis/models');
  const published = models.models?.[0] ?? null;
  require_(
    'a published model is available for full runtime preparation',
    Boolean(published),
    models,
  );
  tabA = await openPage();
  await tabA.goto(`${baseUrl}/games/${gameId}`, { waitUntil: 'load' });
  await authenticated(tabA);
  const startedA = Date.now();
  await openAnalytics(tabA);
  report.measurements.runtimeAPrepareMs = Date.now() - startedA;
  const prepJarl = await localState(tabA);
  await setNeural(gameId, published);
  await tabA.reload({ waitUntil: 'load' });
  await authenticated(tabA);
  const startedNeural = Date.now();
  await openAnalytics(tabA);
  report.measurements.runtimeANeuralPrepareMs = Date.now() - startedNeural;
  const prepNeural = await localState(tabA);
  await setJarl(gameId);
  await settleGame(gameId);
  // Establish the current revision's authorization lease while A is still the
  // active runtime, so the later usability check does not cross the runtime
  // authorization boundary and adopt B.
  const warmData = await gameData(gameId);
  const warmA = await runLocal(tabA, { accountId, data: warmData });
  check('runtime A executes before the storage-pressure scenario', warmA.ok === true, warmA);

  const leaseA = `hnefatafl-analysis-active-runtime-v1:${runtimeA.runtimeId}`;
  const locksA = await heldLocks(tabA);
  check(
    'tab A holds the shared runtime lease for identity A',
    locksA.held.includes(leaseA),
    locksA,
  );
  const snapshotA1 = await cacheSnapshot(tabA);
  const groupA1 = identitiesIn(snapshotA1).get(runtimeA.runtimeId);
  const allAPaths = runtimeA.files.map((file) => file.path).sort();
  const cachedAPaths = (groupA1?.entries ?? [])
    .map((entry) => entry.url.split(`/browser-analysis/runtime/${runtimeA.runtimeId}/`)[1])
    .sort();
  check(
    'runtime A is fully stored and verified in Cache Storage',
    Boolean(groupA1) &&
      cachedAPaths.length === allAPaths.length &&
      allAPaths.every((path, index) => cachedAPaths[index] === path),
    { expected: allAPaths, cached: cachedAPaths },
  );
  report.scenarioA.cacheA = {
    entries: groupA1?.entries.length ?? 0,
    bytes: groupA1?.total ?? 0,
    identityBytes: runtimeA.totalBytes,
  };
  const readyA1 = await readinessKeys(tabA);
  check(
    'runtime A persists complete base and neural offline readiness',
    readyA1.some(
      (entry) =>
        entry.complete === true && String(entry.key).endsWith(`:${runtimeA.runtimeId}:base`),
    ) &&
      readyA1.some(
        (entry) =>
          entry.complete === true && String(entry.key).endsWith(`:${runtimeA.runtimeId}:neural`),
      ),
    readyA1,
  );
  report.scenarioA.readinessA = readyA1;
  check(
    'initial preparation performed real local Jarl and neural work',
    (prepJarl?.searches ?? 0) >= 1 &&
      prepJarl.actions.some((entry) => entry.action === 'analysis') &&
      (prepNeural?.workers ?? 0) >= 1 &&
      prepNeural.actions.some((entry) => entry.action === 'inferCompact'),
    { prepJarl, prepNeural },
  );

  log('scenario A: cache the protected base group of a second runtime C');
  const activationC = activateRuntime(runtimeC.runtimeId);
  report.runtimes.C.activationMs = activationC.activationMs;
  await waitForActiveRuntime(runtimeC.runtimeId);
  const tabC = await openPage();
  await tabC.goto(`${baseUrl}/games/${gameId}`, { waitUntil: 'load' });
  await authenticated(tabC);
  await openAnalytics(tabC);
  const leaseC = `hnefatafl-analysis-active-runtime-v1:${runtimeC.runtimeId}`;
  const groupC1 = identitiesIn(await cacheSnapshot(tabC)).get(runtimeC.runtimeId);
  const locksC = await heldLocks(tabC);
  check(
    'runtime C is prepared and holds its own shared runtime lease',
    Boolean(groupC1) && groupC1.entries.length > 0 && locksC.held.includes(leaseC),
    { entries: groupC1?.entries.length ?? 0, locks: locksC },
  );
  report.scenarioA.cacheC = {
    entries: groupC1?.entries.length ?? 0,
    bytes: groupC1?.total ?? 0,
    baseBytes: baseFilesOf(runtimeC).reduce((sum, file) => sum + file.bytes, 0),
  };
  const protectedBytes = (groupA1?.total ?? 0) + (groupC1?.total ?? 0);
  const incomingB = baseFilesOf(runtimeB).reduce((sum, file) => sum + file.bytes, 0);
  check(
    'the protected runtime identities leave insufficient aggregate capacity for B',
    protectedBytes + incomingB > 64 * 1024 * 1024,
    { protectedBytes, incomingB, aggregate: 64 * 1024 * 1024 },
  );

  log('scenario A: introduce runtime B under aggregate pressure');
  const activationB = activateRuntime(runtimeB.runtimeId);
  report.runtimes.B.activationMs = activationB.activationMs;
  await waitForActiveRuntime(runtimeB.runtimeId);
  const tabB = await openPage();
  await tabB.goto(`${baseUrl}/games/${gameId}`, { waitUntil: 'load' });
  await authenticated(tabB);
  const startedB = Date.now();
  await openAnalytics(tabB);
  report.measurements.runtimeBDegradedMs = Date.now() - startedB;
  const stateB = await localState(tabB);
  check(
    'runtime B executes locally while persistence is unavailable',
    (stateB?.searches ?? 0) >= 1,
    stateB,
  );
  const snapshotB = await cacheSnapshot(tabB);
  const groupB = identitiesIn(snapshotB).get(runtimeB.runtimeId);
  check(
    'runtime B obtained no incomplete persistent resource set',
    !groupB || groupB.entries.length === 0,
    { entries: groupB?.entries.length ?? 0 },
  );
  const readyB = await readinessKeys(tabB);
  check(
    'incomplete runtime resources are not declared offline-ready for B',
    !readyB.some(
      (entry) =>
        String(entry.key).includes(runtimeB.runtimeId) &&
        (String(entry.key).endsWith(':base') || String(entry.key).endsWith(':neural')),
    ),
    readyB,
  );
  const groupsAfterPressure = identitiesIn(await cacheSnapshot(tabB));
  const groupA2 = groupsAfterPressure.get(runtimeA.runtimeId);
  const groupC2 = groupsAfterPressure.get(runtimeC.runtimeId);
  check(
    'runtime A was not evicted while its lease remained active',
    Boolean(groupA2) && groupA2.entries.length === (groupA1?.entries.length ?? -1),
    { before: groupA1?.entries.length, after: groupA2?.entries.length },
  );
  check(
    'runtime C was not evicted while its lease remained active',
    Boolean(groupC2) && groupC2.entries.length === (groupC1?.entries.length ?? -1),
    { before: groupC1?.entries.length, after: groupC2?.entries.length },
  );
  const locksA2 = await heldLocks(tabA);
  check(
    'runtime A still holds its lease during B preparation',
    locksA2.held.includes(leaseA),
    locksA2,
  );
  const { game, settings } = await gameData(gameId);
  const searchesBefore = (await localState(tabA))?.searches ?? 0;
  const usableA = await runLocal(tabA, {
    accountId,
    data: { game, settings },
  });
  const searchesAfter = (await localState(tabA))?.searches ?? 0;
  const locksAfterUsable = await heldLocks(tabA);
  check(
    'runtime A remains usable with real local execution and no identity switch',
    usableA.ok === true &&
      searchesAfter >= searchesBefore + 1 &&
      locksAfterUsable.held.includes(leaseA),
    { usableA, searchesBefore, searchesAfter, locksAfterUsable },
  );
  report.scenarioA.summary = {
    aEntriesBefore: groupA1?.entries.length ?? 0,
    aEntriesAfter: groupA2?.entries.length ?? 0,
    cEntriesBefore: groupC1?.entries.length ?? 0,
    cEntriesAfter: groupC2?.entries.length ?? 0,
    bEntries: groupB?.entries.length ?? 0,
    aReady: readyA1.length,
    bReady: readyB.filter((entry) => String(entry.key).includes(runtimeB.runtimeId)).length,
    bSearches: stateB?.searches ?? 0,
    aUsable: usableA.ok === true,
    protectedBytes,
    incomingB,
  };
  await tabB.close();

  log('scenario B: re-activate A, retire it, hold a persistent write outstanding');
  const activationA = activateRuntime(runtimeA.runtimeId);
  report.runtimes.A.reactivationMs = activationA.activationMs;
  await waitForActiveRuntime(runtimeA.runtimeId);
  const retireAStarted = Date.now();
  const disposalA = await disposeAnalysis(tabA);
  report.measurements.runtimeADisposeMs = disposalA;
  let releasedA = null;
  const releaseDeadline = Date.now() + 30_000;
  while (Date.now() < releaseDeadline) {
    const locks = await heldLocks(tabA);
    if (!locks.held.includes(leaseA)) {
      releasedA = Date.now() - retireAStarted;
      break;
    }
    await tabA.waitForTimeout(150);
  }
  check(
    'the first retirement released the exact runtime A lease after its bounded disposal',
    releasedA !== null,
    { disposalA, releasedA },
  );
  // Remove one real executable entry from A's identity so a fresh preparation
  // must verify and rewrite it; the bytes are re-downloaded from the verified
  // server asset, never substituted.
  log(
    'debug after disposal',
    Object.fromEntries(
      [...identitiesIn(await cacheSnapshot(tabA))].map(([id, group]) => [id, group.entries.length]),
    ),
  );
  const deletion = await tabA.evaluate(
    async ({ cacheName, runtimeId }) => {
      const cache = await caches.open(cacheName);
      const requests = await cache.keys();
      const victim = requests.find(
        (request) =>
          request.url.includes(`/browser-analysis/runtime/${runtimeId}/`) &&
          request.url.endsWith('/analysis-client.js'),
      );
      if (!victim) return null;
      return { url: victim.url, removed: await cache.delete(victim) };
    },
    { cacheName: RUNTIME_CACHE, runtimeId: runtimeA.runtimeId },
  );
  require_(
    'a verified runtime A executable was removed for the pending-write barrier',
    deletion?.removed === true,
    deletion,
  );
  await tabA.close();
  tabA = null;

  log('scenario B: hold the rewrite at the real Cache Storage boundary');
  const pendingTab = await openPage({ cacheGate: '/analysis-client.js' });
  await pendingTab.goto(`${baseUrl}/games/${gameId}`, { waitUntil: 'load' });
  await authenticated(pendingTab);
  let gateState = null;
  const gateDeadline = Date.now() + 120_000;
  while (Date.now() < gateDeadline) {
    gateState = await putGateState(pendingTab);
    if (gateState?.started >= 1) break;
    await pendingTab.waitForTimeout(100);
  }
  require_(
    'the persistent rewrite is genuinely pending at the Cache Storage boundary',
    gateState?.started >= 1,
    gateState,
  );
  const locksPending = await heldLocks(pendingTab);
  require_(
    'the pending preparation holds runtime A lease before retirement',
    locksPending.held.includes(leaseA),
    locksPending,
  );
  const snapshotPending = await cacheSnapshot(pendingTab);
  const groupPending = identitiesIn(snapshotPending).get(runtimeA.runtimeId);
  const pendingStarted = Date.now();
  const disposalPending = await disposeAnalysis(pendingTab);
  report.measurements.pendingDisposalMs = Date.now() - pendingStarted;
  check(
    'caller-facing disposal completes within its bounded window',
    disposalPending < 15_000,
    disposalPending,
  );
  const locksAfterDispose = await heldLocks(pendingTab);
  check(
    'bounded disposal did not prematurely release the active runtime lease',
    locksAfterDispose.held.includes(leaseA),
    locksAfterDispose,
  );
  const stillPresent = identitiesIn(await cacheSnapshot(pendingTab)).get(runtimeA.runtimeId);
  check(
    'outstanding cache work keeps the remaining runtime A entries protected',
    (stillPresent?.entries.length ?? 0) === (groupPending?.entries.length ?? 1),
    { pending: groupPending?.entries.length, afterDispose: stillPresent?.entries.length },
  );
  check(
    'the outstanding operation has not settled yet',
    (await putGateState(pendingTab))?.released === 0,
    await putGateState(pendingTab),
  );

  log('scenario B: attempt B preparation while A is still settling');
  const activationBAgain = activateRuntime(runtimeB.runtimeId);
  report.runtimes.B.secondActivationMs = activationBAgain.activationMs;
  await waitForActiveRuntime(runtimeB.runtimeId);
  // A neutral same-origin document drives the production runtime API directly:
  // this attempts a genuine B preparation without the visible surface's local
  // execution claim or effect lifecycle, so only the runtime admission boundary
  // can protect A.
  const blockedPage = await openPage();
  await blockedPage.goto(`${baseUrl}/favicon.svg`, { waitUntil: 'load' });
  await blockedPage.waitForFunction(() => Boolean(navigator.serviceWorker.controller), {
    timeout: 60_000,
  });
  const blockedInitialize = blockedPage.evaluate(async (entryPath) => {
    const entry = await import(entryPath);
    const api = await entry.createBrowserAnalysis();
    const started = performance.now();
    try {
      const status = await api.initialize();
      return {
        ok: true,
        ms: performance.now() - started,
        state: status.state,
        runtimeId: status.runtimeId,
      };
    } catch (error) {
      return {
        ok: false,
        ms: performance.now() - started,
        code: error?.code ?? null,
        message: error?.message ?? String(error),
      };
    }
  }, entryPath);
  await blockedPage.waitForTimeout(2500);
  const locksProtecting = await heldLocks(pendingTab);
  check(
    'the settling runtime A lease still protects A while B preparation is attempted',
    locksProtecting.held.includes(leaseA),
    locksProtecting,
  );
  const protectedGroups = identitiesIn(await cacheSnapshot(blockedPage));
  const protectedA = protectedGroups.get(runtimeA.runtimeId);
  const protectedC = protectedGroups.get(runtimeC.runtimeId);
  check(
    'A entries remain intact during the blocked B preparation attempt',
    (protectedA?.entries.length ?? 0) >= (groupPending?.entries.length ?? 0) - 1,
    { pending: groupPending?.entries.length, protecting: protectedA?.entries.length },
  );
  check(
    'the protected runtime C remains intact during the blocked B preparation attempt',
    (protectedC?.entries.length ?? 0) === (groupC1?.entries.length ?? -1),
    { before: groupC1?.entries.length, protecting: protectedC?.entries.length },
  );
  const locksBlocked = await heldLocks(blockedPage);
  check(
    'B preparation waits on the shared admission boundary instead of evicting A',
    locksBlocked.pending.includes('hnefatafl-analysis-runtime-admission-v1'),
    locksBlocked,
  );

  log('scenario B: allow the outstanding operation to settle');
  const settlementStarted = Date.now();
  await releasePutGate(pendingTab);
  let leaseSettledAt = null;
  const settleDeadline = Date.now() + 60_000;
  while (Date.now() < settleDeadline) {
    const locks = await heldLocks(pendingTab);
    if (!locks.held.includes(leaseA)) {
      leaseSettledAt = Date.now() - settlementStarted;
      break;
    }
    await pendingTab.waitForTimeout(150);
  }
  report.measurements.leaseSettlementAfterWriteMs = leaseSettledAt;
  check(
    "A's exact lease is released only after the pending write genuinely settles",
    leaseSettledAt !== null && leaseSettledAt > 0,
    { leaseSettledAt, gate: await putGateState(pendingTab) },
  );
  check(
    'the retired preparation settled after its pending write',
    (await putGateState(pendingTab))?.released === 1,
    await putGateState(pendingTab),
  );
  await pendingTab.close();

  log('scenario B: retry admission; B becomes complete and executable');
  const blockedOutcome = await blockedInitialize;
  report.scenarioB.blockedPreparation = blockedOutcome;
  if (!blockedOutcome.ok) log('blocked preparation diagnostics', blockedOutcome);
  check(
    'the blocked B preparation succeeds after A genuinely settles',
    blockedOutcome.ok === true && blockedOutcome.state === 'ready',
    blockedOutcome,
  );
  let resumedEviction = false;
  const settleWindow = Date.now() + 20_000;
  while (Date.now() < settleWindow) {
    const groups = identitiesIn(await cacheSnapshot(blockedPage));
    const aGroup = groups.get(runtimeA.runtimeId);
    const bGroup = groups.get(runtimeB.runtimeId);
    if ((!aGroup || aGroup.entries.length === 0) && (bGroup?.entries.length ?? 0) > 0) {
      resumedEviction = true;
      break;
    }
    await blockedPage.waitForTimeout(250);
  }
  report.scenarioB.resumedEviction = resumedEviction;
  await blockedPage.close();

  log('scenario B: explicit admission retry after settlement');
  const blockedGameId = await createGameWithPosition();
  await settleGame(blockedGameId);
  await setJarl(blockedGameId);
  const retryTab = await openPage();
  await retryTab.goto(`${baseUrl}/games/${blockedGameId}`, { waitUntil: 'load' });
  await authenticated(retryTab);
  const retryStarted = Date.now();
  await openAnalytics(retryTab);
  report.measurements.runtimeBRetryMs = Date.now() - retryStarted;
  const evictDeadline = Date.now() + 90_000;
  const evictionStarted = Date.now();
  let evicted = false;
  let evictionMs = null;
  let finalSnapshot = null;
  while (Date.now() < evictDeadline) {
    finalSnapshot = await cacheSnapshot(retryTab);
    const groups = identitiesIn(finalSnapshot);
    const aGroup = groups.get(runtimeA.runtimeId);
    const bGroup = groups.get(runtimeB.runtimeId);
    evicted = (!aGroup || aGroup.entries.length === 0) && (bGroup?.entries.length ?? 0) > 0;
    if (evicted) {
      evictionMs = Date.now() - evictionStarted;
      break;
    }
    await retryTab.waitForTimeout(250);
  }
  const finalGroups = identitiesIn(finalSnapshot ?? { entries: [] });
  check('runtime A is evicted once it is genuinely retired', evicted, {
    a: finalGroups.get(runtimeA.runtimeId)?.entries.length ?? 0,
    b: finalGroups.get(runtimeB.runtimeId)?.entries.length ?? 0,
  });
  const bGroup = finalGroups.get(runtimeB.runtimeId);
  const bBaseFiles = baseFilesOf(runtimeB);
  const bCachedPaths = (bGroup?.entries ?? [])
    .map((entry) => entry.url.split(`/browser-analysis/runtime/${runtimeB.runtimeId}/`)[1])
    .sort();
  const expectedBasePaths = bBaseFiles.map((file) => file.path).sort();
  check(
    "runtime B's complete verified base resource set is stored",
    expectedBasePaths.every((path, index) => bCachedPaths[index] === path) &&
      bCachedPaths.length === expectedBasePaths.length,
    { expected: expectedBasePaths, cached: bCachedPaths },
  );
  const finalC = finalGroups.get(runtimeC.runtimeId);
  check(
    'the protected runtime C was retained through eviction of A',
    Boolean(finalC) && finalC.entries.length === (groupC1?.entries.length ?? -1),
    { before: groupC1?.entries.length, after: finalC?.entries.length },
  );
  const readyB2 = await readinessKeys(retryTab);
  check(
    'runtime B persists complete offline readiness after eviction',
    readyB2.some(
      (entry) =>
        entry.complete === true && String(entry.key).endsWith(`:${runtimeB.runtimeId}:base`),
    ),
    readyB2,
  );
  const leaseB = `hnefatafl-analysis-active-runtime-v1:${runtimeB.runtimeId}`;
  const locksB = await heldLocks(retryTab);
  check('runtime B holds its own runtime lease', locksB.held.includes(leaseB), locksB);
  const secondRun = await runLocal(retryTab, {
    accountId,
    data: await gameData(blockedGameId),
  });
  check(
    'runtime B executes successfully with the complete verified resource set',
    secondRun.ok === true &&
      secondRun.report?.status === 'complete' &&
      secondRun.report?.evaluations?.[0]?.source === 'heuristic',
    secondRun,
  );
  check(
    'the successful local execution submitted no server computation',
    !report.requests.online.some(
      (entry) =>
        entry.method === 'POST' && entry.url.endsWith(`/api/games/${blockedGameId}/analysis`),
    ),
    report.requests.online.filter((entry) => entry.method === 'POST'),
  );
  report.scenarioB.summary = {
    aEvicted: evicted,
    resumedEviction,
    evictionMs,
    bEntries: bGroup?.entries.length ?? 0,
    bBytes: bGroup?.total ?? 0,
    bExpectedBase: expectedBasePaths.length,
    cachedBytesAfterSettlement: finalSnapshot?.total ?? 0,
    cEntries: finalC?.entries.length ?? 0,
    cBytes: finalC?.total ?? 0,
    bReadiness: readyB2.filter((entry) => String(entry.key).includes(runtimeB.runtimeId)).length,
    disposalMs: disposalPending,
    leaseSettlementMs: leaseSettledAt,
    retryMs: report.measurements.runtimeBRetryMs,
    bExecutionMs: secondRun.wallMs,
    bSearches: secondRun.searches,
  };
  await retryTab.close();
  await tabC.close();

  log('scenario C: concurrent trusted pin publication');
  const pinsPageOne = await openPage();
  await pinsPageOne.goto(`${baseUrl}/games/${gameId}`, { waitUntil: 'load' });
  await authenticated(pinsPageOne);
  const pinsPageTwo = await openPage();
  await pinsPageTwo.goto(`${baseUrl}/games/${gameId}`, { waitUntil: 'load' });
  await authenticated(pinsPageTwo);
  await pinsPageOne.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await pinsPageTwo.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  const beforePins = await readPins(pinsPageOne);
  const shellCache = beforePins[0]?.cache ?? null;
  check(
    'the service worker exposes the admitted pin inventory',
    beforePins.length === 1 && beforePins[0]?.value?.schema === 2,
    beforePins,
  );
  report.scenarioC.shellCache = shellCache;
  report.scenarioC.beforePins = {
    runtimes: Object.keys(beforePins[0]?.value?.runtimes ?? {}),
    fileCounts: Object.fromEntries(
      Object.entries(beforePins[0]?.value?.runtimes ?? {}).map(([id, entry]) => [
        id,
        Object.keys(entry?.files ?? {}).length,
      ]),
    ),
  };
  // Rebuild the inventory from scratch so concurrent publications must merge
  // rather than merely re-confirm existing entries.
  await pinsPageOne.evaluate(async (cacheName) => {
    const cache = await caches.open(cacheName);
    await cache.delete('/__analysis_runtime_pins__');
  }, shellCache);
  const runtimeBFiles = runtimeB.files;
  const runtimeAFiles = runtimeA.files;
  const half = Math.ceil(runtimeBFiles.length / 2);
  const halfA = Math.ceil(runtimeAFiles.length / 2);
  const publications = await Promise.all([
    publishPins(pinsPageOne, runtimeB.runtimeId, runtimeBFiles.slice(0, half)),
    publishPins(pinsPageTwo, runtimeB.runtimeId, runtimeBFiles.slice(half)),
  ]);
  const secondPublications = await Promise.all([
    publishPins(pinsPageOne, runtimeA.runtimeId, runtimeAFiles.slice(0, halfA)),
    publishPins(pinsPageTwo, runtimeA.runtimeId, runtimeAFiles.slice(halfA)),
  ]);
  report.scenarioC.publications = [...publications, ...secondPublications];
  check(
    'two concurrent clients publishing compatible inventories both succeed',
    publications.every((entry) => entry.ack === true) &&
      secondPublications.every((entry) => entry.ack === true),
    [...publications, ...secondPublications],
  );
  const merged = (await readPins(pinsPageOne))[0]?.value;
  const mergedB = merged?.runtimes?.[runtimeB.runtimeId]?.files ?? {};
  const mergedA = merged?.runtimes?.[runtimeA.runtimeId]?.files ?? {};
  check(
    'the final inventory contains every admitted compatible entry for both runtimes',
    runtimeBFiles.every(
      (file) =>
        mergedB?.[file.path]?.sha256 === file.sha256 && mergedB?.[file.path]?.bytes === file.bytes,
    ) &&
      runtimeAFiles.every(
        (file) =>
          mergedA?.[file.path]?.sha256 === file.sha256 &&
          mergedA?.[file.path]?.bytes === file.bytes,
      ),
    {
      runtimeB: Object.keys(mergedB).length,
      runtimeA: Object.keys(mergedA).length,
    },
  );
  // Conflicting immutable claims are rejected and must not corrupt the inventory.
  const victim = runtimeB.files.find((file) => file.path === 'analysis-client.js');
  require_('the pin conflict target exists in the verified manifest', Boolean(victim), victim);
  const conflicts = await Promise.all([
    publishPins(pinsPageOne, runtimeB.runtimeId, [
      { path: victim.path, sha256: '0'.repeat(64), bytes: victim.bytes },
    ]),
    publishPins(pinsPageTwo, runtimeB.runtimeId, [
      { path: victim.path, sha256: victim.sha256, bytes: victim.bytes + 1 },
    ]),
  ]);
  report.scenarioC.conflicts = conflicts;
  check(
    'conflicting immutable digest and byte-size claims are rejected',
    conflicts.every((entry) => entry.ack === false),
    conflicts,
  );
  const afterConflict = (await readPins(pinsPageOne))[0]?.value;
  const afterConflictB = afterConflict?.runtimes?.[runtimeB.runtimeId]?.files ?? {};
  const afterConflictA = afterConflict?.runtimes?.[runtimeA.runtimeId]?.files ?? {};
  check(
    'previously admitted pins remain unchanged after rejection',
    afterConflictB?.[victim.path]?.sha256 === victim.sha256 &&
      afterConflictB?.[victim.path]?.bytes === victim.bytes &&
      Object.keys(afterConflictB).length === Object.keys(mergedB).length &&
      Object.keys(afterConflictA).length === Object.keys(mergedA).length,
    {
      pinned: afterConflictB?.[victim.path] ?? null,
      expected: { sha256: victim.sha256, bytes: victim.bytes },
    },
  );
  check(
    "the active runtime's pins remain available throughout",
    runtimeBFiles.every((file) => Boolean(afterConflictB?.[file.path])),
    Object.keys(afterConflictB).length,
  );
  // Executable delivery must match the trusted digest, not the conflicting one.
  const served = await pinsPageTwo.evaluate(
    async ({ url, expectedDigest }) => {
      const response = await fetch(url, { cache: 'no-store' });
      const bytes = await response.arrayBuffer();
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
      return {
        status: response.status,
        digest,
        expectedDigest,
        contentType: response.headers.get('content-type'),
        bytes: bytes.byteLength,
      };
    },
    {
      url: `/browser-analysis/runtime/${runtimeB.runtimeId}/${victim.path}`,
      expectedDigest: victim.sha256,
    },
  );
  report.scenarioC.served = served;
  check(
    'executable assets are served only against the correct trusted digest',
    served.status === 200 &&
      served.digest === victim.sha256 &&
      served.contentType?.includes('javascript') &&
      served.bytes === victim.bytes,
    served,
  );
  const finalRun = await runLocalEventually(pinsPageTwo, {
    accountId,
    data: await gameData(blockedGameId),
  });
  check(
    'the active runtime remains executable after concurrent pin publication',
    finalRun.ok === true &&
      finalRun.report?.status === 'complete' &&
      finalRun.report?.evaluations?.[0]?.source === 'heuristic',
    finalRun,
  );
  report.scenarioC.summary = {
    shellCache,
    mergedRuntimeB: Object.keys(mergedB).length,
    mergedRuntimeA: Object.keys(mergedA).length,
    conflictsRejected: conflicts.every((entry) => entry.ack === false),
    servedDigestMatches: served.digest === victim.sha256,
    activeExecution: finalRun.ok === true,
  };
  await pinsPageOne.close();
  await pinsPageTwo.close();
} catch (error) {
  report.error = { message: error?.message ?? String(error) };
  check('the probe completed every scenario', false, report.error);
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
