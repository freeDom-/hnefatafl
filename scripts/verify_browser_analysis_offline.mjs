/**
 * Phase 6 production-browser offline verification.
 *
 * Runs against the real FastAPI-served production frontend, real CSP, real
 * service worker, verified staged runtime and published model. It authenticates,
 * prepares one eligible replay, issues a real signed offline grant, closes the
 * complete browser process, disables the backend, restarts the same profile and
 * executes local Jarl (and neural MCTS when requested) at a different authorized
 * cursor before reconnecting.
 *
 * Usage:
 *   node scripts/verify_browser_analysis_offline.mjs --base-url <url>
 *     --dist <dir> --password <admin password> --output <report.json>
 *     [--profile <user-data-dir>] [--neural]
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function argument(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const baseUrl = (argument('base-url', 'http://127.0.0.1:8811')).replace(/\/$/, '');
const dist = resolve(argument('dist', 'frontend/dist'));
const password = argument('password', process.env.BROWSER_ANALYSIS_PASSWORD);
const output = argument('output');
const profile = resolve(argument('profile', '/tmp/hnefatafl-p6-profile'));
const neural = process.argv.includes('--neural');
const crossTabLogout = process.argv.includes('--cross-tab-logout');
const ruleset = argument('ruleset', 'brandubh');
if (neural && ruleset !== 'brandubh') throw new Error('The staged smoke model is brandubh only');
if (!password) throw new Error('Provide --password or BROWSER_ANALYSIS_PASSWORD');

const { chromium } = await import(
  pathToFileURL(resolve('frontend/node_modules/playwright/index.mjs')).href
);
const manifest = JSON.parse(await readFile(resolve(dist, '.vite', 'manifest.json'), 'utf8'));
const integration = manifest['src/browserAnalysis/integration.ts']?.file;
const recoveryEntry = manifest['src/OfflineRecoveryEntry.tsx']?.file;
if (!integration || !recoveryEntry) throw new Error('Required deferred chunks are not in the build');

const report = {
  schema: 1,
  baseUrl,
  build: JSON.parse(await readFile(resolve(dist, 'arena-build.json'), 'utf8')),
  browser: null,
  checks: [],
  measurements: {},
  requests: { online: [], offline: [] },
};
const failures = [];
function check(name, ok, detail = null) {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) failures.push(name);
  return Boolean(ok);
}
function record(page, bucket) {
  page.on('request', (request) => {
    report.requests[bucket].push({ url: request.url(), method: request.method() });
  });
  return page;
}

await rm(profile, { recursive: true, force: true });
await mkdir(profile, { recursive: true });

let context = await chromium.launchPersistentContext(profile, { headless: true });
report.browser = context.browser()?.version() ?? 'unknown';

async function login() {
  const response = await context.request.post(`${baseUrl}/api/auth/login`, {
    data: { identity: 'Odin', password },
    headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
  });
  if (response.status() !== 200) throw new Error(`login failed: ${await response.text()}`);
  return response.json();
}

const session = await login();
const headers = {
  Origin: baseUrl,
  'Content-Type': 'application/json',
  'X-CSRF-Token': session.csrf_token,
};
const accountId = session.account.id;

const created = await context.request.post(`${baseUrl}/api/games`, {
  data: {
    ruleset,
    mode: 'human-ai',
    human_side: ruleset === 'tablut' ? 'defenders' : 'attackers',
    players:
      ruleset === 'tablut'
        ? { attackers: { profile_id: 'baseline' } }
        : { defenders: { profile_id: 'baseline' } },
  },
  headers,
});
check('account game is created', created.status() === 201, await created.text());
let game = await created.json();
const moved = await context.request.post(`${baseUrl}/api/games/${game.id}/moves`, {
  data: { ...game.legal_moves[0], version: game.version },
  headers,
});
check('replay has a second authorized position', moved.status() === 200, await moved.text());
game = await (await context.request.get(`${baseUrl}/api/games/${game.id}`, { headers })).json();

const advisor = {
  name: 'Jarl advisor',
  profile_id: 'alpha_beta',
  config: { algorithm: 'alpha_beta', depth: 3, time_limit: 1, heuristic: 'shield_maiden' },
};
let settingsResponse = await context.request.put(`${baseUrl}/api/games/${game.id}/analytics`, {
  data: { advisor, time_limit: 5, show_win_chances: true },
  headers,
});
check('Jarl analytics settings are saved', settingsResponse.status() === 200);

let published = null;
if (neural) {
  const models = await (await context.request.get(`${baseUrl}/api/browser-analysis/models`, {
    headers,
  })).json();
  published = models.models[0];
  if (!published) throw new Error('No published model is available for the neural probe');
  const registeredId = published.registered_model_ids?.[0];
  settingsResponse = await context.request.put(`${baseUrl}/api/games/${game.id}/analytics`, {
    data: {
      advisor: {
        name: published.display_name,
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
    },
    headers,
  });
  check('neural analytics settings are saved', settingsResponse.status() === 200);
}

const page = record(await context.newPage(), 'online');
page.on('console', (message) => {
  if (process.env.P6_DEBUG) console.error('console:', message.type(), message.text());
});
page.on('pageerror', (error) => {
  if (process.env.P6_DEBUG) console.error('pageerror:', error.message);
});
page.on('requestfailed', (request) => {
  if (process.env.P6_DEBUG) console.error('requestfailed:', request.url(), request.failure()?.errorText);
});
await page.goto(`${baseUrl}/games/${game.id}`, { waitUntil: 'load' });
// Authenticated application shell; Auth has installed the session CSRF token
// before the analysis integration is imported.
await page.waitForFunction(() => Boolean(document.documentElement.dataset.workspace), {
  timeout: 120_000,
});

const data = async () => ({
  game: await (await context.request.get(`${baseUrl}/api/games/${game.id}`, { headers })).json(),
  settings: await (await context.request.get(`${baseUrl}/api/games/${game.id}/analytics`, {
    headers,
  })).json(),
});

const online = await data();
const preparedCursor = online.game.cursor;
check('prepared cursor is an interior replay position', preparedCursor >= 1, preparedCursor);
const started = Date.now();
// Drive the production UI: opening Analytics on the eligible replay runs the
// deployment-owned local analysis and issues the persistent grant.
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
report.measurements.onlinePreparationMs = Date.now() - started;
check('online Jarl executes through the production UI', true);
const metricsBefore = await (
  await context.request.get(`${baseUrl}/api/analysis/metrics`, { headers })
).json();

const prepared = await page.evaluate(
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
    const cache = await caches.open('hnefatafl-analysis-runtime-v1');
    const runtimeEntries = await Promise.all(
      (await cache.keys()).map(async (request) => {
        const response = await cache.match(request);
        return Number(response?.headers.get('content-length') ?? 0);
      }),
    );
    const estimate = navigator.storage?.estimate ? await navigator.storage.estimate() : null;
    return {
      controlled,
      scope: registration.scope,
      grants: grants.length,
      contexts: contexts.length,
      pinnedKeys: keys.filter((entry) => entry.key === 'grant-keys').length,
      runtimeCacheBytes: runtimeEntries.reduce((sum, bytes) => sum + bytes, 0),
      contextBytes: contexts.reduce((sum, entry) => sum + Number(entry.bytes ?? 0), 0),
      quotaBytes: estimate?.quota ?? null,
      usageBytes: estimate?.usage ?? null,
    };
  },
  { recoveryPath: `/${recoveryEntry}` },
);
check('service worker controls the preparing page', prepared.controlled === true);
check('a signed grant was persisted', prepared.grants >= 1, prepared.grants);
check('the canonical context was persisted', prepared.contexts >= 1, prepared.contexts);
check('public verification keys were pinned', prepared.pinnedKeys === 1, prepared.pinnedKeys);
report.measurements.runtimeCacheBytes = prepared.runtimeCacheBytes;
report.measurements.contextBytes = prepared.contextBytes;
report.measurements.storageQuotaBytes = prepared.quotaBytes;
report.measurements.storageUsageBytes = prepared.usageBytes;
if (!prepared.controlled || prepared.grants < 1 || prepared.contexts < 1) {
  if (output) await writeFile(output, JSON.stringify(report, null, 2));
  console.error(JSON.stringify(report.checks.slice(-6), null, 2));
  await context.close();
  await rm(profile, { recursive: true, force: true });
  process.exit(3);
}
if (crossTabLogout) {
  // A second tab performs an explicit invalidation; the preparing tab must clear
  // its persisted grant through cross-tab coordination even though no logout
  // button was used in that tab.
  const other = await context.newPage();
  await other.goto(`${baseUrl}/`, { waitUntil: 'load' });
  await other.evaluate(async ({ accountId }) => {
    const channel = new BroadcastChannel('hnefatafl-analysis-invalidation-v1');
    channel.postMessage({
      schema: 1,
      account: accountId,
      nonce: 'cross-tab-probe',
      origin: 'probe-other-tab',
      epoch: 99,
      at: Date.now(),
    });
    channel.close();
  }, { accountId });
  await other.close();
  await page.waitForTimeout(1500);
  const remaining = await page.evaluate(
    () =>
      new Promise((resolvePromise) => {
        const open = indexedDB.open('hnefatafl-browser-analysis');
        open.onsuccess = () => {
          const request = open.result.transaction('grants', 'readonly').objectStore('grants').getAll();
          request.onsuccess = () => resolvePromise(request.result.length);
          request.onerror = () => resolvePromise(-1);
        };
        open.onerror = () => resolvePromise(-1);
      }),
  );
  check('cross-tab invalidation removed the persisted grant', remaining === 0, remaining);
}

await page.waitForTimeout(500);

await context.close();

// Disable all external network reachability, then restart the same profile.
context = await chromium.launchPersistentContext(profile, { headless: true });
context.setDefaultTimeout(120_000);
await context.setOffline(true);
const offlinePage = record(await context.newPage(), 'offline');
offlinePage.on('console', (message) => console.error('offline console:', message.type(), message.text()));
offlinePage.on('pageerror', (error) => console.error('offline pageerror:', error.message));
offlinePage.on('requestfailed', (request) =>
  console.error('offline requestfailed:', request.url(), request.failure()?.errorText),
);
const offlineResponses = [];
offlinePage.on('response', (response) => {
  if (response.url().includes('/api/') && response.ok()) offlineResponses.push(response.url());
});
await offlinePage.goto(`${baseUrl}/games/${game.id}`, { waitUntil: 'load' });
await offlinePage.waitForSelector('h1', { timeout: 120_000 });
const heading = await offlinePage.locator('h1').first().textContent();
if (crossTabLogout) {
  check(
    'a logged-out account cannot restore offline authorization',
    !/Offline analysis recovery/.test(heading ?? ''),
    heading,
  );
  if (output) await writeFile(output, JSON.stringify(report, null, 2));
  await context.close();
  await rm(profile, { recursive: true, force: true });
  console.log(JSON.stringify({ checks: report.checks, failures }, null, 2));
  process.exit(failures.length ? 1 : 0);
}
check('offline restart enters the recovery surface', /Offline analysis recovery/.test(heading ?? ''), heading);
if (!/Offline analysis recovery/.test(heading ?? '')) {
  const body = await offlinePage.locator('body').innerText();
  report.offlineBody = body.slice(0, 2000);
  report.offlineRequests = report.requests.offline;
  if (output) await writeFile(output, JSON.stringify(report, null, 2));
  console.error(JSON.stringify({ heading, body: body.slice(0, 1000) }, null, 2));
  await context.close();
  await rm(profile, { recursive: true, force: true });
  process.exit(2);
}

// Move to a different authorized historical position than the prepared one.
await offlinePage.getByRole('button', { name: 'Previous position' }).click();
await offlinePage.waitForTimeout(200);
const restartAnalyze = Date.now();
await offlinePage.getByRole('button', { name: 'Analyze this position' }).click();
await offlinePage
  .waitForSelector('.agent-estimate', { timeout: 180_000 })
  .catch(async () => {
    const text = await offlinePage.locator('main').innerText();
    const alerts = await offlinePage.locator('[role="alert"]').allInnerTexts();
    throw new Error(
      `offline analysis did not produce a result: ${text.slice(0, 1500)} alerts=${JSON.stringify(alerts)}`,
    );
  });
report.measurements.coldRestartAnalysisMs = Date.now() - restartAnalyze;
const resultText = await offlinePage.locator('.agent-analysis').innerText();
check(
  neural
    ? 'cold offline neural MCTS completes at a different cursor with the authorized model'
    : 'cold offline Jarl completes at a different cursor',
  neural
    ? /Neural search estimate/.test(resultText) && /Phase 6 smoke/.test(resultText)
    : /Heuristic estimate/.test(resultText),
  resultText.slice(0, 400),
);
check(
  'no API response was needed during offline recovery and analysis',
  offlineResponses.length === 0,
  offlineResponses.slice(0, 5),
);

// Genuine reconnection returns to normal authentication and revalidation, and
// successful local analysis must not increment any optional server computation.
await context.setOffline(false);
await offlinePage.reload({ waitUntil: 'load' });
await offlinePage.waitForFunction(() => Boolean(document.documentElement.dataset.workspace), {
  timeout: 120_000,
});
const revalidatedHeading = await offlinePage.locator('h1').first().textContent();
check(
  'reconnection restores normal online authentication instead of recovery',
  !/Offline analysis recovery/.test(revalidatedHeading ?? ''),
  revalidatedHeading,
);
const metricsAfter = await (
  await context.request.get(`${baseUrl}/api/analysis/metrics`, { headers })
).json();
check(
  'cold offline analysis added zero optional server computation',
  JSON.stringify(metricsBefore) === JSON.stringify(metricsAfter),
  { before: metricsBefore, after: metricsAfter },
);

// Return to the disconnected profile for cancellation and corruption probes.
await context.setOffline(true);
await offlinePage.reload({ waitUntil: 'load' });
await offlinePage.waitForSelector('h1', { timeout: 120_000 });
check(
  'a second cold restart still restores the same authorization',
  /Offline analysis recovery/.test((await offlinePage.locator('h1').first().textContent()) ?? ''),
);

// Cancellation and restart of the same recovered runtime.
await offlinePage.getByRole('button', { name: 'Analyze this position' }).click();
await offlinePage.getByRole('button', { name: 'Cancel analysis' }).click({ timeout: 60_000 });
await offlinePage.getByRole('button', { name: 'Analyze this position' }).click();
await offlinePage.waitForSelector('.agent-estimate', { timeout: 180_000 });
check('cancellation and restart complete offline analysis', true, null);

// A corrupted required runtime resource must fail explicitly, never execute
// substituted bytes or silently use another resource.
const removed = await offlinePage.evaluate(async () => {
  const cache = await caches.open('hnefatafl-analysis-runtime-v1');
  const requests = await cache.keys();
  const victim = requests.find((request) => request.url.endsWith('pyodide.asm.wasm'));
  if (!victim) return false;
  await cache.delete(victim);
  return true;
});
check('a runtime resource was removed for the corruption probe', removed === true);
if (removed) {
  await offlinePage.reload({ waitUntil: 'load' });
  await offlinePage.waitForSelector('h1', { timeout: 120_000 });
  await offlinePage.getByRole('button', { name: 'Analyze this position' }).click();
  await offlinePage
    .waitForFunction(
      () => {
        const text = document.body.innerText;
        return (
          /could not be completed|unavailable|required offline/i.test(text) &&
          !/Preparing analysis|Starting the analysis engine|Downloading required/i.test(text)
        );
      },
      { timeout: 180_000 },
    )
    .catch(() => undefined);
  const corruptedText = await offlinePage.locator('main').innerText();
  check(
    'a missing offline runtime resource is reported instead of executed',
    /unavailable|could not be completed|required/i.test(corruptedText),
    corruptedText.slice(0, 500),
  );
}

if (output) await writeFile(output, JSON.stringify(report, null, 2));
await context.close();
await rm(profile, { recursive: true, force: true });
console.log(JSON.stringify({ checks: report.checks, failures }, null, 2));
if (failures.length) process.exitCode = 1;
