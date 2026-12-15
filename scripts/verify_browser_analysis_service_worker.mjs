/**
 * Deploy clean production source/build snapshots at one disposable origin. The
 * browser profile survives deployment and Chromium process restarts.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { chromium } from "../frontend/node_modules/playwright/index.mjs";
import { fingerprintDirectory } from "../frontend/benchmarks/buildRevision.mjs";
import {
  assertDistinctDirectories,
  assertProbeTarget,
  prepareProbeDirectory,
  probePassword,
  rejectUnknownArguments,
  removeProbeDirectory,
} from "./browser_probe_safety.mjs";
import {
  inspectAnalysisCaches,
  inspectAnalysisState,
  inspectServiceWorkers,
  observeBrowserAnalysis,
} from "./browser_analysis_probe_observation.mjs";

const PROBE = "verify_browser_analysis_service_worker";
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const options = [
  "build-a",
  "build-b",
  "phase5",
  "data-dir",
  "phase5-data-dir",
  "output",
  "port",
];
rejectUnknownArguments(options);
function argument(name, fallback) {
  const index = process.argv.indexOf("--" + name);
  if (
    index >= 0 &&
    process.argv[index + 1] &&
    !process.argv[index + 1].startsWith("--")
  ) {
    return process.argv[index + 1];
  }
  if (fallback !== undefined) return fallback;
  throw new Error("Missing --" + name);
}
const port = Number(argument("port", "8836"));
assert(
  Number.isInteger(port) && port > 1024 && port < 65536,
  "Use an unreserved loopback port",
);
const origin = "http://127.0.0.1:" + port;
const data = resolve(argument("data-dir"));
const rollbackData = resolve(argument("phase5-data-dir"));
const output = resolve(argument("output"));
assertDistinctDirectories(
  data,
  "Phase 6 fixture",
  rollbackData,
  "Phase 5 fixture",
);
const password = probePassword();
const checksum = (bytes) => createHash("sha256").update(bytes).digest("hex");
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

async function buildFrom(option, offline) {
  const directory = resolve(argument(option));
  const dist = join(directory, "frontend/dist");
  const build = await readJson(join(dist, "arena-build.json"));
  assert(
    build.git && build.dirty === false && /^[0-9a-f]{40}$/.test(build.revision),
  );
  // The production writer creates analysis-recovery.json after the build record.
  const actual = await fingerprintDirectory(dist, {
    exclude: ["arena-build.json", "analysis-recovery.json"],
  });
  assert.equal(actual, build.fingerprint, option + " production bytes");
  const manifest = await readJson(join(dist, ".vite/manifest.json"));
  const entry = "/" + manifest["index.html"].file;
  const inventory = offline
    ? await readJson(join(dist, "analysis-recovery.json"))
    : null;
  if (inventory) assert.equal(inventory.buildId, entry.split("/").pop());
  const assets = Object.fromEntries(
    await Promise.all(
      (inventory?.urls ?? []).map(async (url) => {
        assert.match(url, /^\/assets\/[A-Za-z0-9._/-]+$/);
        assert(!url.includes(".."));
        return [url, checksum(await readFile(join(dist, url)))];
      }),
    ),
  );
  return {
    directory,
    build,
    entry,
    inventory,
    assets,
    indexSha256: checksum(await readFile(join(dist, "index.html"))),
    workerSha256: offline
      ? checksum(await readFile(join(dist, "analysis-sw.js")))
      : null,
    deferred: Object.fromEntries(
      ["AccountForms", "OfflineRecoveryEntry", "StatisticsPage"].map((name) => [
        name,
        manifest["src/" + name + ".tsx"]?.file ?? null,
      ]),
    ),
  };
}
const a = await buildFrom("build-a", true);
const b = await buildFrom("build-b", true);
const phase5 = await buildFrom("phase5", false);
assert.notEqual(a.build.revision, b.build.revision);
assert.notEqual(a.build.fingerprint, b.build.fingerprint);
assert.notEqual(a.entry, b.entry);
assert.notEqual(a.inventory.buildId, b.inventory.buildId);
assert.notEqual(phase5.build.fingerprint, b.build.fingerprint);

const report = {
  schema: 1,
  scenario:
    "Production service-worker lifecycle on a persistent Chromium profile",
  command: process.argv.slice(1),
  environment: {
    node: process.version,
    os: process.platform,
    arch: process.arch,
    browser: null,
  },
  sources: {},
  builds: { a, b, phase5 },
  deployments: [],
  phases: {},
  checks: [],
};
for (const name of [
  PROBE + ".mjs",
  "browser_analysis_probe_observation.mjs",
  "browser_analysis_probe_server.py",
  "browser_probe_safety.mjs",
]) {
  report.sources[name] = checksum(await readFile(join(ROOT, "scripts", name)));
}
const log = (message) => console.error("[service-worker] " + message);
const writeReport = () =>
  writeFile(
    output,
    JSON.stringify(
      report,
      (key, value) =>
        key === "sig" && typeof value === "string" ? checksum(value) : value,
      2,
    ) + "\n",
  );
function check(name, passed, detail = null) {
  report.checks.push({ name, passed: Boolean(passed), detail });
  if (!passed) log("FAILED " + name);
  return Boolean(passed);
}
function expect(name, passed, detail) {
  if (!check(name, passed, detail)) throw new Error(name);
}
async function poll(observe, accepts, description, ms = 30000) {
  const until = Date.now() + ms;
  let result;
  do {
    result = await observe();
    if (accepts(result)) return result;
    await delay(200);
  } while (Date.now() < until);
  throw new Error(
    description + " did not complete: " + JSON.stringify(result).slice(0, 1000),
  );
}
async function phase(name, run) {
  log(name);
  report.phases[name] = {};
  try {
    await run(report.phases[name]);
  } catch (error) {
    report.phases[name].error = error.stack ?? String(error);
    check(name + " completed", false, error.message);
  } finally {
    await writeReport();
  }
}

const control = await prepareProbeDirectory({ probe: PROBE, role: "control" });
const profile = await prepareProbeDirectory({ probe: PROBE, role: "profile" });
const faultPath = join(control.path, "asset-fault.json");
let listener;
let browser;
let requests;
let session;
let deployment;
const controllerBuild = (state) =>
  state.controller
    ? new URL(state.controller.script).searchParams.get("build")
    : null;
const scope = (state) =>
  state.registrations.find((reg) => reg.scope === origin + "/");
const shellName = (build) =>
  "hnefatafl-analysis-shell-" + build.inventory.buildId;
const ownCaches = (caches) =>
  Object.keys(caches).filter((name) => name.startsWith("hnefatafl-analysis-"));
const recoveryReady = (state, build) =>
  state.readiness.find(
    (record) =>
      record.group === "recovery" && record.buildId === build.inventory.buildId,
  );
const localResults = (state) =>
  state.events.filter(
    ({ type, action, ok }) =>
      type === "received" &&
      (action === "analysis" || action === "begin" || action === "step") &&
      ok,
  );
const relevant = (url) =>
  /^\/(?:analysis-sw\.js|index\.html|assets\/|browser-analysis\/|api\/.+\/analysis$|api\/auth\/me$|api\/browser-analysis\/)/.test(
    url.pathname,
  );

async function stop() {
  if (!listener) return;
  const child = listener;
  listener = null;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const result = await Promise.race([
    exited,
    delay(8000, null, { ref: false }),
  ]);
  if (result === null) {
    child.kill("SIGKILL");
    await exited;
  }
}

async function deploy(release, mode = "browser_preferred", dataDir = data) {
  await stop();
  await rm(faultPath, { force: true });
  const commands = [
    join(ROOT, ".venv/bin/python"),
    join(ROOT, "scripts/browser_analysis_probe_server.py"),
    "--data-dir",
    dataDir,
    "--port",
    String(port),
    "--control-dir",
    control.path,
    "--probe",
    PROBE,
    "--analysis-mode",
    mode,
  ];
  let stderr = "";
  listener = spawn(commands[0], commands.slice(1), {
    cwd: release.directory,
    env: {
      ...process.env,
      PYTHONPATH: release.directory,
      OMP_NUM_THREADS: "2",
      MKL_NUM_THREADS: "2",
      OPENBLAS_NUM_THREADS: "2",
      NUMEXPR_NUM_THREADS: "2",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  listener.stderr.on("data", (text) => {
    stderr = (stderr + text).slice(-6000);
  });
  await poll(
    async () => {
      if (listener.exitCode !== null)
        throw new Error("Fixture launcher exited: " + stderr);
      try {
        return await assertProbeTarget({
          baseUrl: origin,
          dataDir,
          controlDir: control.path,
          probe: PROBE,
        });
      } catch (error) {
        return error.message;
      }
    },
    (result) => Boolean(result?.launcher),
    "HMAC listener handshake",
  ).then((verified) => {
    deployment = {
      ...verified,
      mode,
      revision: release.build.revision,
      commands,
    };
    report.deployments.push(deployment);
  });
  if (browser) await browser.setOffline(false);
  const shell = await fetch(origin + "/login");
  assert.equal(
    checksum(Buffer.from(await shell.arrayBuffer())),
    release.indexSha256,
    "live unauthenticated application entry",
  );
}
async function verifyLive(release) {
  const running = await readJsonResponse(await direct("/arena-build.json"));
  assert.equal(
    running.fingerprint,
    release.build.fingerprint,
    "live application fingerprint",
  );
  if (release.inventory) {
    const inventory = await readJsonResponse(
      await direct("/analysis-recovery.json"),
    );
    assert.deepEqual(
      inventory,
      release.inventory,
      "live mandatory recovery inventory",
    );
    const script = await direct("/analysis-sw.js?build=" + inventory.buildId);
    assert.equal(checksum(await script.body()), release.workerSha256);
  }
  deployment.liveBuildVerified = true;
}

async function openBrowser(offline = false) {
  await browser?.close();
  browser = await chromium.launchPersistentContext(profile.path, {
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    args: ["--disable-dev-shm-usage", "--renderer-process-limit=3"],
    viewport: { width: 1440, height: 900 },
  });
  report.environment.browser = await browser
    .pages()[0]
    .evaluate(() => navigator.userAgent);
  browser.setDefaultTimeout(25000);
  await browser.addInitScript(observeBrowserAnalysis);
  await browser.setOffline(offline);
  requests = [];
  browser.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === origin && relevant(url)) {
      requests.push({
        path: url.pathname + url.search,
        method: request.method(),
        fromWorker: Boolean(request.serviceWorker()),
        status: null,
        request,
      });
    }
  });
  browser.on("response", (response) => {
    const tracked = requests.findLast(
      (event) => event.request === response.request(),
    );
    if (tracked) tracked.status = response.status();
  });
}

async function readJsonResponse(response) {
  if (typeof response.ok === "function") {
    assert(
      response.ok(),
      "HTTP " + response.status() + " for " + response.url(),
    );
  } else {
    assert(response.ok, "HTTP " + response.status + " for " + response.url);
  }
  return response.json();
}
async function direct(path, method = "GET", body) {
  return browser.request.fetch(origin + path, {
    method,
    headers: { Origin: origin, "X-CSRF-Token": session?.csrf_token ?? "" },
    data: body,
  });
}
async function metrics() {
  const response = await direct("/api/analysis/metrics");
  return response.ok()
    ? response.json()
    : { status: response.status(), counters: null };
}
function serverDelta(before, after, offset) {
  return {
    before,
    after,
    browserAnalysisRequests: requests
      .slice(offset)
      .filter(({ path }) => /^\/api\/.+\/analysis$/.test(path))
      .map(({ path, method, status }) => ({ path, method, status })),
  };
}
function countersUnchanged(evidence) {
  const { before, after, browserAnalysisRequests } = evidence;
  return Boolean(
    before.counters &&
      after.counters &&
      (before.counters.admitted ?? null) ===
        (after.counters.admitted ?? null) &&
      (before.counters.fallback_request ?? null) ===
        (after.counters.fallback_request ?? null) &&
      browserAnalysisRequests.length === 0,
  );
}
async function login() {
  const page = await browser.newPage();
  await page.goto(origin + "/dashboard");
  const identity = page.getByLabel("Username or email");
  if (
    (await identity.isVisible().catch(() => false)) ||
    !(await direct("/api/auth/me")).ok()
  ) {
    await identity.fill("Odin");
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Log in", exact: true }).click();
  }
  await authenticated(page);
  session = await readJsonResponse(await direct("/api/auth/me"));
  return page;
}
const authenticated = async (page) =>
  page.waitForFunction(() =>
    Boolean(document.documentElement.dataset.workspace),
  );
async function game({ play = false } = {}) {
  const created = await direct("/api/games", "POST", {
    ruleset: "brandubh",
    mode: "human-ai",
    human_side: "attackers",
    players: { defenders: { profile_id: "baseline" } },
  });
  const result = await readJsonResponse(created);
  let moveEvidence;
  if (play) {
    const page = await browser.newPage();
    await page.goto(origin + "/games/" + result.id);
    await authenticated(page);
    const cells = page.getByRole("gridcell");
    const move = result.legal_moves[0];
    const xy = (value) =>
      Array.isArray(value)
        ? Number(value[0]) * result.size + Number(value[1])
        : Number(value);
    const finished = page.waitForResponse(
      (response) =>
        response.url() === origin + "/api/games/" + result.id + "/moves" &&
        response.request().method() === "POST",
    );
    await cells.nth(xy(move.source)).click();
    await cells.nth(xy(move.target)).click();
    const response = await finished;
    moveEvidence = {
      status: response.status(),
      move,
      version: (await response.json()).version,
    };
    await page.close();
  } else {
    await readJsonResponse(
      await direct("/api/games/" + result.id + "/moves", "POST", {
        ...result.legal_moves[0],
        version: result.version,
      }),
    );
  }
  await readJsonResponse(
    await direct("/api/games/" + result.id + "/analytics", "PUT", {
      advisor: {
        name: "Jarl advisor",
        profile_id: "alpha_beta",
        config: {
          algorithm: "alpha_beta",
          depth: 3,
          time_limit: 1,
          heuristic: "shield_maiden",
        },
      },
      time_limit: 5,
      show_win_chances: true,
    }),
  );
  return { id: result.id, moveEvidence };
}
async function gamePage(id) {
  const page = await browser.newPage();
  await page.goto(origin + "/games/" + id);
  await authenticated(page);
  return page;
}
async function seekOpening(page) {
  const moves = page
    .getByRole("tab", { name: /^Moves \d+$/ })
    .filter({ visible: true });
  if (await moves.count()) await moves.first().click();
  const start = page.getByRole("button", { name: /Starting position/ });
  await start.waitFor();
  if (await start.isEnabled()) await start.click();
}
async function analytics(page, wait = true, opening = true) {
  await page.locator(".agent-analysis").waitFor({ state: "attached" });
  if (opening) await seekOpening(page);
  const tab = page
    .getByRole("tab", { name: "Analytics", exact: true })
    .filter({ visible: true });
  if (await tab.count()) await tab.first().click();
  if (!wait) return;
  const result = page.locator(".agent-estimate").first();
  const retry = page.getByRole("button", { name: "Retry evaluation" });
  try {
    await result.or(retry).first().waitFor({ timeout: 45000 });
    if (await retry.isVisible()) {
      const state = await page.locator(".agent-analysis").innerText();
      (report.retries ??= []).push({
        route: new URL(page.url()).pathname,
        state,
      });
      await retry.click();
    }
    await result.waitFor({ timeout: 45000 });
  } catch (error) {
    error.message +=
      "\n" + (await page.locator(".agent-analysis").innerText()).slice(0, 1000);
    throw error;
  }
}
const advisorEstimate = (page) =>
  page.locator(".agent-estimate").filter({ hasText: "Jarl advisor" });
async function snapshot(page, builds = [a, b]) {
  const inventory = [
    ...new Set(builds.flatMap((build) => build.inventory?.urls ?? [])),
  ];
  const workers = await inspectServiceWorkers(page);
  return {
    workers,
    actualLocalComputations: localResults(workers).length,
    storage: await inspectAnalysisState(page),
    caches: await inspectAnalysisCaches(page, inventory),
    status: await page.getByRole("status").allTextContents(),
    alerts: await page.getByRole("alert").allTextContents(),
  };
}
async function unrelatedResource(page) {
  return page.evaluate(async () => {
    const registration = await navigator.serviceWorker.register(
      "/probe-unrelated/worker.js",
    );
    await caches
      .open("probe-unrelated")
      .then((cache) =>
        cache.put("/probe-unrelated/marker", new Response("keep")),
      );
    return registration.scope;
  });
}
const preservedUnrelated = (state, other) =>
  state.workers.registrations.some(({ scope }) => scope === other) &&
  state.caches["probe-unrelated"]?.some(
    ({ path }) => path === "/probe-unrelated/marker",
  );
function exactGraph(state, build) {
  const readiness = recoveryReady(state.storage, build);
  const runtime = state.storage.readiness.find(
    (record) =>
      record.group === "base" &&
      record.buildId === build.inventory.buildId &&
      record.runtimeId === readiness?.runtimeId &&
      record.complete === true,
  );
  const runtimeEntries = (
    state.caches["hnefatafl-analysis-runtime-v1"] ?? []
  ).filter(({ path }) =>
    path.startsWith("/browser-analysis/runtime/" + runtime?.runtimeId + "/"),
  );
  const entries = state.caches[shellName(build)] ?? [];
  const mandatory = entries.find(
    ({ path }) => path === "/__analysis_mandatory__",
  )?.inventory;
  const paths = [...build.inventory.urls].sort();
  return (
    controllerBuild(state.workers) === build.inventory.buildId &&
    readiness?.complete === true &&
    readiness.files === paths.length &&
    runtime?.files > 0 &&
    runtimeEntries.length >= runtime.files &&
    same([...readiness.urls].sort(), paths) &&
    mandatory?.build === build.inventory.buildId &&
    same([...mandatory.urls].sort(), paths) &&
    entries.find(({ path }) => path === "/index.html")?.sha256 ===
      build.indexSha256 &&
    paths.every((url) =>
      entries.some(
        ({ path, sha256 }) => path === url && sha256 === build.assets[url],
      ),
    )
  );
}
async function offlineRestore(id, build) {
  await stop();
  await openBrowser(true);
  const page = await browser.newPage();
  const response = await page.goto(origin + "/games/" + id, {
    waitUntil: "load",
  });
  await page.locator(".analysis-recovery-board").waitFor({ timeout: 60000 });
  await page.getByRole("button", { name: "Analyze this position" }).click();
  await page.locator(".agent-estimate").waitFor({ timeout: 120000 });
  return {
    navigation: {
      status: response.status(),
      offline: response.headers()["x-hnefatafl-offline-recovery"],
    },
    ...(await snapshot(page, [build])),
    estimate: await page.locator(".agent-analysis").innerText(),
    apiSuccesses: requests.filter(
      ({ path, status }) =>
        path.startsWith("/api/") && status < 400 && status !== null,
    ).length,
  };
}
const closePages = async () => {
  for (const page of browser.pages())
    if (page.url() !== "about:blank") await page.close();
};

let recordA;
let recordB;
let old;
let waiting;
let current;

try {
  await phase("B1_initial_build_a", async (evidence) => {
    await deploy(a);
    await openBrowser();
    await (await login()).close();
    await verifyLive(a);
    recordA = await game({ play: true });
    expect(
      "Build A accepts an authenticated gameplay move",
      recordA.moveEvidence.status === 200,
      recordA.moveEvidence,
    );
    const before = await metrics();
    const offset = requests.length;
    old = await gamePage(recordA.id);
    await analytics(old);
    evidence.online = await snapshot(old);
    evidence.counters = serverDelta(before, await metrics(), offset);
    expect(
      "A controls the page and stores its exact mandatory recovery graph",
      exactGraph(evidence.online, a),
    );
    check(
      "A completes local worker computation with unchanged optional server counters",
      localResults(evidence.online.workers).length > 0 &&
        countersUnchanged(evidence.counters),
    );
    evidence.offline = await offlineRestore(recordA.id, a);
    check(
      "A cold offline restart serves its own shell and computes locally",
      evidence.offline.navigation.offline === "1" &&
        exactGraph(evidence.offline, a) &&
        localResults(evidence.offline.workers).length > 0 &&
        evidence.offline.apiSuccesses === 0,
    );
    const page = browser
      .pages()
      .find((candidate) => candidate.url().includes("/games/"));
    await deploy(a);
    await page
      .getByRole("alert")
      .filter({ hasText: "A network connection is available again" })
      .waitFor();
    await page.getByRole("button", { name: "Reload" }).click();
    await authenticated(page);
    // Finish A's restarted search before B requests the same exclusive local
    // slot. Keep A open so it still controls the worker update.
    await analytics(page, true, false);
    await page.getByText("Analysis completed on this device.", { exact: true }).first().waitFor();
    evidence.reconnected = await inspectServiceWorkers(page);
    old = page;
  });

  await phase("B2_B3_install_and_waiting", async (evidence) => {
    assert(recordA && old, "Build A must already control an open tab");
    await deploy(b);
    await verifyLive(b);
    await writeFile(faultPath, JSON.stringify({ paths: ["/index.html"] }));
    waiting = await gamePage(recordA.id);
    const offset = requests.length;
    await analytics(waiting, false);
    await poll(
      () => inspectServiceWorkers(waiting),
      ({ events }) =>
        events.some(
          ({ type, script, state }) =>
            type === "workerState" &&
            script.includes(b.inventory.buildId) &&
            state === "redundant",
        ),
      "interrupted installation",
    );
    evidence.interrupted = await snapshot(waiting);
    evidence.installationFailures = requests
      .slice(offset)
      .filter(({ path, status }) => path === "/index.html" && status === 503)
      .map(({ path, fromWorker, status }) => ({ path, fromWorker, status }));
    check(
      "Interrupted B installation leaves A in control with no B recovery readiness",
      controllerBuild(evidence.interrupted.workers) === a.inventory.buildId &&
        !recoveryReady(evidence.interrupted.storage, b),
    );
    await rm(faultPath, { force: true });
    await waiting.reload();
    await authenticated(waiting);
    await analytics(waiting, false);
    await poll(
      () => inspectServiceWorkers(waiting),
      (state) => scope(state)?.waiting?.script.includes(b.inventory.buildId),
      "actual B waiting worker",
    );
    // Installation and the visible analysis request progress independently.
    // Observe the pending UI before collecting the slower storage snapshots.
    const pending = /Preparing analysis|Evaluating|Starting the analysis engine/;
    await waiting.getByRole("status").filter({ hasText: pending }).first().waitFor();
    evidence.waiting = await snapshot(waiting);
    evidence.old = await snapshot(old);
    check(
      "B requests its matching worker and waits under A control while A is open",
      controllerBuild(evidence.waiting.workers) === a.inventory.buildId &&
        evidence.waiting.workers.entry === b.entry &&
        evidence.waiting.workers.events.some(
          ({ type, script }) =>
            type === "register" && script.includes(b.inventory.buildId),
        ),
    );
    check(
      "Both documents report their actual identities and B has no persisted readiness",
      evidence.old.workers.entry === a.entry &&
        controllerBuild(evidence.old.workers) === a.inventory.buildId &&
        !recoveryReady(evidence.waiting.storage, b) &&
        exactGraph(evidence.old, a),
    );
    check(
      "the B document announces the pending preparation while the old worker retains control",
      evidence.waiting.status.some((status) => pending.test(status)),
    );
    await waiting
      .getByText("Analysis completed on this device.", { exact: true })
      .first()
      .waitFor();
    evidence.localWhileWaiting = await snapshot(waiting);
    const completed = evidence.localWhileWaiting;
    check(
      "B completes local analysis while its update waits without claiming offline readiness",
      controllerBuild(completed.workers) === a.inventory.buildId &&
        scope(completed.workers)?.waiting?.script.includes(b.inventory.buildId) &&
        completed.actualLocalComputations > 0 &&
        !recoveryReady(completed.storage, b),
    );
    evidence.onlineMoveDuringUpdate = (await game({ play: true })).moveEvidence;
    check(
      "authenticated gameplay remains available with a worker update waiting",
      evidence.onlineMoveDuringUpdate?.status === 200,
      evidence.onlineMoveDuringUpdate,
    );
    // The previous document performs a normal lazy link transition after the
    // old asset URLs have disappeared from the new deployment.
    const stale = "/" + a.deferred.StatisticsPage;
    const staleRequest = old
      .waitForResponse(
        (response) => new URL(response.url()).pathname === stale,
        { timeout: 5000 },
      )
      .catch(() => null);
    const link = old
      .getByRole("link", { name: "Statistics", exact: true })
      .filter({ visible: true });
    if (await link.count()) await link.first().click();
    const staleResponse = await staleRequest;
    if (staleResponse?.status() === 404) {
      await old
        .getByRole("alert")
        .filter({ hasText: "This page could not be loaded." })
        .waitFor();
    }
    evidence.staleDependency = {
      path: stale,
      status: staleResponse?.status() ?? null,
      availableInB: Object.hasOwn(b.assets, stale),
      alerts: await old.getByRole("alert").allTextContents(),
    };
    check(
      "A tab experiences an actual obsolete deferred dependency after deploying B",
      evidence.staleDependency.availableInB === false &&
        staleResponse?.status() === 404 &&
        evidence.staleDependency.alerts.some((alert) =>
          alert.includes("Reload the application"),
        ),
    );
    await old.close();
    evidence.afterOldTabClosed = await inspectServiceWorkers(waiting);
    check(
      "B remains waiting until the remaining client of the old controller leaves",
      scope(evidence.afterOldTabClosed)?.waiting?.script.includes(
        b.inventory.buildId,
      ) && controllerBuild(evidence.afterOldTabClosed) === a.inventory.buildId,
    );
    await closePages();
  });

  await phase(
    "B3_controller_replacement_and_graph_repair",
    async (evidence) => {
      await closePages();
      recordB = await game();
      current = await gamePage(recordB.id);
      await poll(
        () => inspectServiceWorkers(current),
        (state) => controllerBuild(state) === b.inventory.buildId,
        "actual B control",
      );
      evidence.afterReplacement = await snapshot(current);
      expect(
        "B controls its own new document after the older clients close",
        evidence.afterReplacement.workers.entry === b.entry &&
          controllerBuild(evidence.afterReplacement.workers) ===
            b.inventory.buildId,
      );
      check(
        "The previous shell remains retained and controller replacement alone has no B readiness",
        Object.hasOwn(evidence.afterReplacement.caches, shellName(a)) &&
          !recoveryReady(evidence.afterReplacement.storage, b),
      );
      // Interrupt immediately after the actual controller replacement and before
      // local preparation. A real offline restart must fail at the recovery
      // entry until B's complete dependency graph exists.
      await stop();
      await openBrowser(true);
      const incompleteEntry = await browser.newPage();
      const incompleteResponse = await incompleteEntry.goto(
        origin + "/games/" + recordB.id,
      );
      const loadAlert = incompleteEntry
        .getByRole("alert")
        .filter({ hasText: "This page could not be loaded." });
      await loadAlert.waitFor();
      evidence.restartBeforePreparation = {
        navigation: incompleteResponse.status(),
        alert: await loadAlert.innerText(),
        workers: await inspectServiceWorkers(incompleteEntry),
      };
      check(
        "an offline restart before preparation gives a definitive load failure without protected content",
        (await incompleteEntry.locator(".analysis-recovery-board").count()) ===
          0 &&
          controllerBuild(evidence.restartBeforePreparation.workers) ===
            b.inventory.buildId,
      );
      await deploy(b);
      await loadAlert.getByRole("button", { name: "Retry" }).click();
      await authenticated(incompleteEntry);
      current = incompleteEntry;
      const missing = "/" + b.deferred.OfflineRecoveryEntry;
      assert(b.inventory.urls.includes(missing));
      await writeFile(faultPath, JSON.stringify({ paths: [missing] }));
      const offset = requests.length;
      const before = await metrics();
      await analytics(current, true, false);
      evidence.incomplete = await snapshot(current);
      evidence.incompleteCounters = serverDelta(
        before,
        await metrics(),
        offset,
      );
      expect(
        "A missing mandatory chunk leaves B without a recovery claim despite local online analysis",
        !recoveryReady(evidence.incomplete.storage, b) &&
          !evidence.incomplete.caches[shellName(b)]?.some(
            ({ path }) => path === missing,
          ) &&
          localResults(evidence.incomplete.workers).length > 0 &&
          countersUnchanged(evidence.incompleteCounters),
        missing,
      );
      await rm(faultPath, { force: true });
      const beforeRepair = await metrics();
      const repairOffset = requests.length;
      // Keep the genuine in-document authorization lease. Move just past the
      // bounded shell-repair interval, within the grant's immutable deadline,
      // and request another position through the normal replay controls.
      await current.evaluate(() => {
        const readTime = Date.now.bind(Date);
        Date.now = () => readTime() + 301000;
      });
      await seekOpening(current);
      await analytics(current, false, false);
      await poll(
        () => inspectAnalysisState(current),
        (state) => Boolean(recoveryReady(state, b)),
        "recovery graph repair within the existing lease",
      );
      await current.locator(".agent-estimate").first().waitFor();
      evidence.repaired = await snapshot(current);
      evidence.repairCounters = serverDelta(
        beforeRepair,
        await metrics(),
        repairOffset,
      );
      expect(
        "B repairs the missing graph and stores exactly the controlling build bytes",
        exactGraph(evidence.repaired, b) &&
          countersUnchanged(evidence.repairCounters),
      );
      evidence.repairGrantRequests = requests
        .slice(repairOffset)
        .filter(
          ({ path }) => path === "/api/browser-analysis/offline-grant",
        ).length;
      check(
        "graph repair preserves the exact signed grant and makes no new grant request",
        evidence.repairGrantRequests === 0 &&
          same(
            evidence.incomplete.storage.grants,
            evidence.repaired.storage.grants,
          ),
      );
      evidence.offline = await offlineRestore(recordB.id, b);
      check(
        "B cold offline restart restores its exact graph and executes locally",
        evidence.offline.navigation.offline === "1" &&
          exactGraph(evidence.offline, b) &&
          localResults(evidence.offline.workers).length > 0 &&
          evidence.offline.apiSuccesses === 0,
      );
      check(
        "A complete offline restart and offline use leave the B signed grant unchanged",
        same(evidence.offline.storage.grants, evidence.repaired.storage.grants),
      );
    },
  );

  await phase("B4_phase5_rollback_and_upgrade", async (evidence) => {
    await deploy(b);
    const addUnrelated = await gamePage(recordB.id);
    const unrelated = await unrelatedResource(addUnrelated);
    evidence.phase6BeforeRollback = await snapshot(addUnrelated);
    // Close Phase 6 documents before replacing the listener. A late auth
    // request against the independent fixture can otherwise revoke the old
    // account and obscure this worker-only rollback check.
    await closePages();
    await deploy(phase5, "browser_preferred", rollbackData);
    const loginPage = await login();
    await verifyLive(phase5);
    evidence.beforeAnalysis = await snapshot(loginPage);
    const rollback = await game({ play: true });
    check(
      "Phase 5 returns its own application entry and plays an authenticated move",
      evidence.beforeAnalysis.workers.entry === phase5.entry &&
        rollback.moveEvidence?.status === 200,
      rollback.moveEvidence,
    );
    check(
      "Phase 5 starts without eager browser-worker execution",
      evidence.beforeAnalysis.workers.events.every(
        ({ type }) => type !== "worker" && type !== "register",
      ),
    );
    const before = await metrics();
    const offset = requests.length;
    const page = await gamePage(rollback.id);
    await analytics(page);
    evidence.afterAnalysis = await snapshot(page);
    evidence.counters = serverDelta(before, await metrics(), offset);
    check(
      "Phase 5 analysis completes in its existing local engine",
      localResults(evidence.afterAnalysis.workers).length > 0 &&
        countersUnchanged(evidence.counters),
    );
    check(
      "Known online rollback detaches the Phase 6 recovery worker",
      !scope(evidence.afterAnalysis.workers) &&
        controllerBuild(evidence.afterAnalysis.workers) === null,
    );
    check(
      "Phase 5 leaves the older grant records inert and preserves unrelated resources",
      preservedUnrelated(evidence.afterAnalysis, unrelated) &&
        !ownCaches(evidence.afterAnalysis.caches).length &&
        same(
          evidence.afterAnalysis.storage.grants,
          evidence.phase6BeforeRollback.storage.grants,
        ),
    );
    await stop();
    await openBrowser(true);
    const rolledBack = await browser.newPage();
    evidence.offlineRollback = await rolledBack
      .goto(origin + "/games/" + recordB.id)
      .then((response) => ({ status: response.status() }))
      .catch((error) => ({ error: error.message.split("\n")[0] }));
    check(
      "cold offline restart during rollback cannot restore the Phase 6 shell",
      Boolean(evidence.offlineRollback.error),
    );
    await deploy(b);
    await closePages();
    await (await login()).close();
    await verifyLive(b);
    recordB = await game();
    current = await gamePage(recordB.id);
    await analytics(current);
    evidence.upgradedAgain = await snapshot(current);
    expect(
      "A subsequent genuine Phase 6 deployment can prepare B again",
      exactGraph(evidence.upgradedAgain, b),
    );
  });

  for (const mode of ["server_only", "disabled"]) {
    await phase("B5_" + mode, async (evidence) => {
      if (!current || current.isClosed()) {
        await deploy(b);
        await (await login()).close();
        recordB = await game();
        current = await gamePage(recordB.id);
        await analytics(current);
      }
      const unrelated = await unrelatedResource(current);
      evidence.prepared = await snapshot(current);
      await deploy(b, mode);
      const older = current;
      await verifyLive(b);
      const before = await metrics();
      const offset = requests.length;
      current = await gamePage(recordB.id);
      await analytics(current, mode === "server_only", false);
      evidence.knownPolicy = await metrics();
      evidence.newTab = await snapshot(current);
      evidence.counters = serverDelta(before, evidence.knownPolicy, offset);
      check(
        mode + " activates its explicit deployment policy",
        evidence.knownPolicy.policy?.mode === mode,
      );
      check(
        mode + " uses no eager local runtime or fresh grant",
        evidence.newTab.workers.events.every(
          ({ type }) => type !== "worker" && type !== "register",
        ),
      );
      check(
        mode +
          " navigation retires the obsolete registration without a reconnect event from older tabs",
        !scope(evidence.newTab.workers) &&
          !ownCaches(evidence.newTab.caches).length &&
          preservedUnrelated(evidence.newTab, unrelated),
      );
      // Existing older document: the visible analysis effect revalidates on a
      // genuine browser online transition.
      await browser.setOffline(true);
      await browser.setOffline(false);
      await poll(
        () => inspectServiceWorkers(older),
        (state) => !scope(state),
        mode + " analysis registration retirement",
      ).catch((error) => {
        evidence.retirementWait = error.message;
      });
      evidence.olderTab = await snapshot(older);
      check(
        mode +
          " retires the analysis registration and caches without touching unrelated data",
        !scope(evidence.olderTab.workers) &&
          !ownCaches(evidence.olderTab.caches).length &&
          preservedUnrelated(evidence.olderTab, unrelated),
      );
      check(
        mode +
          " retirement leaves no newer recovery readiness after the older document reconnects",
        same(
          evidence.prepared.storage.readiness,
          evidence.olderTab.storage.readiness,
        ) && !ownCaches(evidence.olderTab.caches).length,
      );
      await current.reload();
      await authenticated(current);
      evidence.reloaded = await inspectServiceWorkers(current);
      check(
        mode + " reload leaves the analysis controller retired",
        controllerBuild(evidence.reloaded) === null &&
          !scope(evidence.reloaded),
      );
      if (mode === "server_only") {
        check(
          "Server-only still computes the applicable advisor evaluation",
          evidence.knownPolicy.counters?.admitted >
            (before.counters?.admitted ?? 0) &&
            evidence.counters.browserAnalysisRequests.some(
              ({ status }) => status >= 200 && status < 300,
            ),
        );
      } else {
        check(
          "Disabled produces neither an optional advisor evaluation nor an admission request",
          (await advisorEstimate(current).count()) === 0 &&
            countersUnchanged(evidence.counters),
        );
      }
      await stop();
      await openBrowser(true);
      const offline = await browser.newPage();
      const attempt = await offline
        .goto(origin + "/games/" + recordB.id)
        .then((response) => ({
          status: response.status(),
          offline: response.headers()["x-hnefatafl-offline-recovery"],
        }))
        .catch((error) => ({ error: error.message.split("\n")[0] }));
      evidence.offlineRestart = attempt;
      check(
        mode +
          " leaves no recovery shell available after a complete offline restart",
        Boolean(attempt.error),
      );
      current = null;
    });
  }
} finally {
  try {
    await browser?.close();
  } finally {
    await stop();
  }
  await removeProbeDirectory(profile, PROBE);
  await removeProbeDirectory(control, PROBE);
  await writeReport();
}
const passed = report.checks.filter(({ passed }) => passed).length;
log(passed + "/" + report.checks.length + " checks passed");
if (passed !== report.checks.length) process.exitCode = 1;
