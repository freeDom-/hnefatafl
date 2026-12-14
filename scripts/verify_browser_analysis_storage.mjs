/** Storage faults against a fingerprinted production build at a disposable loopback origin. */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { availableParallelism, cpus, totalmem } from "node:os";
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

const PROBE = "verify_browser_analysis_storage";
const root = fileURLToPath(new URL("../", import.meta.url));
rejectUnknownArguments([
  "build",
  "data-dir",
  "output",
  "port",
  "groups",
  "asset-cache",
  "ui-output",
  "observation",
]);
const options = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, argument, index, arguments_) => {
    if (index % 2 === 0) pairs.push([argument.slice(2), arguments_[index + 1]]);
    return pairs;
  }, []),
);
const memoryGroups = options.groups?.split(",") ?? [];
const observation = options.observation ?? "full";
assert(
  ["full", "minimal", "off"].includes(observation),
  "Use --observation full, minimal or off for memory diagnostics",
);
const memoryDiagnostics = memoryGroups.includes("memory-diagnostic")
  ? await import("./browser_analysis_memory_diagnostics.mjs")
  : null;
const memoryCapacity = memoryGroups.some((group) =>
  group.startsWith("memory-"),
)
  ? await import("./browser_analysis_wasm_capacity.mjs")
  : null;
assert(options["data-dir"] && options.output, "Supply --data-dir and --output");
const release = resolve(options.build ?? root);
const dataDir = resolve(options["data-dir"]);
const output = resolve(options.output);
const port = Number(options.port ?? "8837");
assert(
  Number.isInteger(port) && port > 1024 && port < 65536,
  "Use an unreserved loopback port",
);
const origin = "http://127.0.0.1:" + port;
const python = join(root, ".venv/bin/python");
const password = probePassword();
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const digest = (data) => createHash("sha256").update(data).digest("hex");
const dist = join(release, "frontend/dist");
const build = await readJson(join(dist, "arena-build.json"));
assert(
  build.git && build.dirty === false && /^[0-9a-f]{40}$/.test(build.revision),
);
assert.equal(
  await fingerprintDirectory(dist, {
    exclude: ["arena-build.json", "analysis-recovery.json"],
  }),
  build.fingerprint,
);
const inventory = await readJson(join(dist, "analysis-recovery.json"));
const manifest = await readJson(join(dist, ".vite/manifest.json"));
assert.equal("assets/" + inventory.buildId, manifest["index.html"].file);
const integrationPath =
  "/" + manifest["src/browserAnalysis/integration.ts"].file;
const recoveryChunk = "/" + manifest["src/OfflineRecoveryEntry.tsx"].file;
const shell = "hnefatafl-analysis-shell-" + inventory.buildId;
const runtime = "hnefatafl-analysis-runtime-v1";
const pins = "/__analysis_runtime_pins__";
const mandatory = "/__analysis_mandatory__";
const runtimeWasm = "/runtime/pyodide.asm.wasm";
const analysisRequest = /^\/api\/(?:games|history\/online)\/[^/]+\/analysis$/;
const sources = {};
for (const name of [
  PROBE + ".mjs",
  "browser_analysis_probe_observation.mjs",
  "browser_analysis_probe_server.py",
  "browser_probe_safety.mjs",
]) {
  sources[name] = digest(await readFile(join(root, "scripts", name)));
}
const report = {
  schema: 1,
  build,
  workerSha256: digest(await readFile(join(dist, "analysis-sw.js"))),
  shellSha256: digest(await readFile(join(dist, "index.html"))),
  sourceDigests: sources,
  command: ["node", ...process.argv.slice(1)],
  environment: {
    node: process.version,
    python: execFileSync(python, ["--version"], { encoding: "utf8" }).trim(),
    playwright: (
      await readJson(
        join(root, "frontend/node_modules/playwright/package.json"),
      )
    ).version,
    browser: null,
    platform: process.platform + "-" + process.arch,
  },
  deployments: [],
  launches: [],
  scenarios: {},
  checks: [],
  requests: [],
  requestLedger: { limit: 8192, observed: 0, dropped: 0 },
};
const save = () =>
  writeFile(
    output,
    JSON.stringify(report, (key, value) =>
      key === "sig" && typeof value === "string" ? digest(value) : value,
    ) + "\n",
  );
const log = (message) => console.error("[storage] " + message);

let listener;
let browser;
let session;
let profile;
let control;
let runtimeId;
let model;
let requests = new Map();
const requestScopes = new Set();
let blocked = false;
let processNumber = 0;
let wasmCapacity = null;

async function poll(observe, ready, description, milliseconds = 25_000) {
  const end = Date.now() + milliseconds;
  let result;
  while (Date.now() < end) {
    result = await observe();
    if (ready(result)) return result;
    await delay(100);
  }
  throw new Error(
    description + " timed out: " + JSON.stringify(result).slice(0, 900),
  );
}

function check(label, passed, details = null) {
  report.checks.push({ label, passed: Boolean(passed), details });
  if (!passed) log("FAILED " + label);
  return Boolean(passed);
}

async function scenario(name, kind, execute) {
  log(name);
  const evidence = { kind, startedAt: new Date().toISOString() };
  report.scenarios[name] = evidence;
  try {
    await execute(evidence);
  } catch (error) {
    evidence.error = String(error.stack ?? error);
    check(name + " completed", false);
  }
  evidence.finishedAt = new Date().toISOString();
  await save();
}

async function stop() {
  const child = listener;
  listener = null;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  if (!(await Promise.race([exited, delay(8_000, null, { ref: false })]))) {
    child.kill("SIGKILL");
    await exited;
  }
}

async function deploy(mode = "browser_preferred") {
  await stop();
  const args = [
    join(root, "scripts/browser_analysis_probe_server.py"),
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
  listener = spawn(python, args, {
    cwd: release,
    env: {
      ...process.env,
      PYTHONPATH: release,
      ...(options.groups === "completed-online" ? { HNEFATAFL_ONLINE_ENABLED: "true" } : {}),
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
        throw new Error("Production fixture launcher exited: " + stderr);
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
    "disposable listener challenge",
  );
  const response = await fetch(origin + "/login");
  assert.equal(
    digest(Buffer.from(await response.arrayBuffer())),
    report.shellSha256,
  );
  const policyHeader = response.headers.get("x-hnefatafl-analysis-worker");
  assert.equal(policyHeader, mode === "browser_preferred" ? "1" : null);
  report.deployments.push({
    command: [python, ...args],
    mode,
    policyHeader,
    revision: build.revision,
  });
  if (browser && session) await verifyLive();
}

async function launch(offline = false) {
  await wasmCapacity?.close().catch(() => undefined);
  wasmCapacity = null;
  if (browser) await browser.close();
  browser = await chromium.launchPersistentContext(profile.path, {
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    args: [
      "--disable-dev-shm-usage",
      "--renderer-process-limit=3",
      // A disposable probe profile exposes an ephemeral DevTools endpoint so
      // the memory profiles can observe live WebAssembly capacity in worker
      // realms before their first script runs. It changes no page behaviour.
      ...(memoryCapacity ? ["--remote-debugging-port=0"] : []),
    ],
    viewport: { width: 1440, height: 900 },
  });
  processNumber++;
  const sustained = options.groups
    ?.split(",")
    .some((group) => group.startsWith("memory-"));
  if (memoryCapacity)
    wasmCapacity = await memoryCapacity.attachWasmCapacity({
      userDataDir: profile.path,
      label: "sustained-" + processNumber,
    });
  await browser.addInitScript(observeBrowserAnalysis, {
    maxEvents: sustained ? 512 : 0,
  });
  if (memoryDiagnostics) {
    await browser.addInitScript(memoryDiagnostics.observeMemoryIO);
    await browser.addInitScript(memoryDiagnostics.observeDeliveryMessages);
  }
  await browser.addInitScript(installFaultControls);
  await browser.setOffline(offline);
  browser.setDefaultTimeout(30_000);
  const userAgent = await browser
    .pages()[0]
    .evaluate(() => navigator.userAgent);
  report.environment.browser = {
    userAgent,
    version: browser.browser()?.version() ?? null,
  };
  const cdp = await browser.browser()?.newBrowserCDPSession();
  const processes = cdp ? await cdp.send("SystemInfo.getProcessInfo") : null;
  await cdp?.detach();
  report.launches.push({
    processNumber,
    pid:
      processes?.processInfo.find((process) => process.type === "browser")
        ?.id ?? null,
    offline,
    startupPages: browser.pages().map((page) => page.url()),
    startedAt: new Date().toISOString(),
  });
  requests = new Map();
  browser.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.origin !== origin ||
      !/^\/(?:api\/|browser-analysis\/|assets\/|analysis-sw)/.test(url.pathname)
    )
      return;
    const event = {
      processNumber,
      path: url.pathname,
      method: request.method(),
      worker: Boolean(request.serviceWorker()),
      status: null,
      failure: null,
      finished: false,
    };
    requests.set(request, event);
    report.requestLedger.observed++;
    if (report.requests.length < report.requestLedger.limit)
      report.requests.push(event);
    else report.requestLedger.dropped++;
    for (const scope of requestScopes) {
      if (analysisRequest.test(event.path)) {
        scope.analysisCount++;
        if (scope.analysisRequests.length < 64)
          scope.analysisRequests.push(event);
      }
      if (event.path === "/api/browser-analysis/offline-grant") {
        scope.grantCount++;
        if (scope.grantRequests.length < 64) scope.grantRequests.push(event);
      }
    }
  });
  browser.on("response", (response) => {
    const event = requests.get(response.request());
    if (event) event.status = response.status();
  });
  browser.on("requestfinished", (request) => {
    const event = requests.get(request);
    if (event) event.finished = true;
    requests.delete(request);
  });
  browser.on("requestfailed", (request) => {
    const event = requests.get(request);
    if (event) {
      event.failure = request.failure()?.errorText ?? null;
      event.finished = true;
    }
    requests.delete(request);
  });
}

async function direct(path, method = "GET", body) {
  const response = await browser.request.fetch(origin + path, {
    method,
    headers: { Origin: origin, "X-CSRF-Token": session?.csrf_token ?? "" },
    data: body,
  });
  assert(response.ok(), method + " " + path + " returned " + response.status());
  return response.json();
}

async function verifyLive() {
  const live = await direct("/arena-build.json");
  assert.equal(live.fingerprint, build.fingerprint);
  assert.deepEqual(await direct("/analysis-recovery.json"), inventory);
  const worker = await browser.request.get(
    origin + "/analysis-sw.js?build=" + inventory.buildId,
  );
  assert.equal(digest(await worker.body()), report.workerSha256);
}

async function login() {
  session = await direct("/api/auth/login", "POST", {
    identity: "Odin",
    password,
  });
  await verifyLive();
  const availability = await direct("/api/browser-analysis/availability");
  assert(availability.enabled && availability.runtime?.runtime_id);
  runtimeId = availability.runtime.runtime_id;
  const catalog = await direct("/api/browser-analysis/models");
  model = catalog.models.find(
    (item) => item.ruleset === "brandubh" && item.registered_model_ids?.length,
  );
  assert(
    model,
    "The fixture must include the published structural Brandubh model",
  );
  const fixture = await readJson(join(dataDir, ".hnefatafl-fixture.json"));
  report.fixture = {
    schema: fixture.schema,
    markerSha256: digest(
      await readFile(join(dataDir, ".hnefatafl-fixture.json")),
    ),
    runtimeId,
    model: { publication: model.publication_id, sha256: model.onnx_sha256 },
  };
}

async function createGame(neural = false, ruleset = "brandubh") {
  const game = await direct("/api/games", "POST", {
    ruleset,
    mode: "human-ai",
    human_side: ruleset === "tablut" ? "defenders" : "attackers",
    players:
      ruleset === "tablut"
        ? { attackers: { profile_id: "baseline" } }
        : { defenders: { profile_id: "baseline" } },
  });
  await direct("/api/games/" + game.id + "/moves", "POST", {
    ...game.legal_moves[0],
    version: game.version,
  });
  const replay = await direct("/api/games/" + game.id);
  assert(
    replay.cursor >= 1,
    "The fixture replay needs two authorized positions",
  );
  await direct("/api/games/" + game.id + "/analytics", "PUT", {
    advisor: neural
      ? {
          name: model.display_name,
          profile_id: "neural",
          config: {
            algorithm: "neural",
            model_id: model.registered_model_ids[0],
            search_wrapper: "mcts",
            iterations: 32,
            time_limit: 1,
            temperature: 0,
          },
        }
      : {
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
  });
  return game.id;
}

async function openGame(id) {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text().slice(0, 250));
  });
  await page.goto(origin + (id ? "/games/" + id : "/dashboard"), {
    waitUntil: "load",
  });
  await page.waitForFunction(() =>
    Boolean(document.documentElement.dataset.workspace),
  );
  page.probeErrors = errors;
  return page;
}

async function ensureController(page) {
  const current = await page.evaluate(async () => {
    // Bootstrap the production worker and shell before a targeted storage fault.
    // The test never publishes any application readiness or authorization.
    const build = new URL(
      document.querySelector('script[type="module"][src]').src,
    ).pathname
      .split("/")
      .pop();
    if (navigator.serviceWorker.controller)
      return navigator.serviceWorker.controller.scriptURL;
    const registration = await navigator.serviceWorker.register(
      "/analysis-sw.js?build=" + build,
    );
    return (
      registration.installing ??
      registration.waiting ??
      registration.active
    )?.scriptURL;
  });
  assert(current && new URL(current).pathname === "/analysis-sw.js");
  await page.waitForFunction(
    () => navigator.serviceWorker.controller?.state === "activated",
  );
  return poll(
    () =>
      browser
        .serviceWorkers()
        .find((worker) => new URL(worker.url()).pathname === "/analysis-sw.js"),
    Boolean,
    "production worker execution context",
  );
}

async function waitForReactivation(page, retiredGeneration) {
  return poll(
    () => storagePolicy(page),
    (state) => state && !state.retired && state.generation > retiredGeneration,
    "genuine browser-analysis storage reactivation",
  );
}

async function loadReactivatedController(page, generation) {
  const expected = (script, generation) => {
    if (!script) return false;
    const url = new URL(script);
    return (
      url.pathname === "/analysis-sw.js" &&
      Number(url.searchParams.get("generation") ?? 0) === generation
    );
  };
  const controller = () =>
    page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? null);
  const before = await controller();
  if (!expected(before, generation)) {
    const url = page.url();
    // A client still owned by an unregistered worker may need a new document
    // before Chromium can assign the installed registration to this scope.
    await page.goto("about:blank");
    await page.goto(url);
  }
  return {
    before,
    after: await poll(
      controller,
      (script) => expected(script, generation),
      "current generation controls a fresh document",
    ),
  };
}

async function selectAnalytics(page) {
  await page.locator(".agent-analysis").waitFor({ state: "attached" });
  const moves = page
    .getByRole("tab", { name: /^Moves \d+$/ })
    .filter({ visible: true });
  if (await moves.count()) await moves.first().click();
  const start = page.getByRole("button", { name: /Starting position/ });
  await start.waitFor();
  if (await start.isEnabled()) await start.click();
  const tab = page
    .getByRole("tab", { name: "Analytics", exact: true })
    .filter({ visible: true });
  if (await tab.count()) await tab.first().click();
}

async function estimate(page) {
  const result = page.locator(".agent-estimate").first();
  const retry = page.getByRole("button", { name: "Retry evaluation" });
  await result.or(retry).first().waitFor({ timeout: 50_000 });
  if (await retry.isVisible())
    await retry.click({ timeout: 1_500 }).catch(() => undefined);
  await result.waitFor({ timeout: 50_000 });
  return (await page.locator(".agent-analysis").innerText()).slice(0, 900);
}

async function localInput(id, cursor = 0) {
  const game = await direct("/api/games/" + id);
  const settings = await direct("/api/games/" + id + "/analytics");
  if (game.cursor !== cursor) {
    const replay = await direct("/api/games/" + id + "/replay");
    const state = replay.states[cursor];
    assert(
      state?.board && state.turn,
      "Use an existing canonical replay position",
    );
    Object.assign(game, { cursor, board: state.board, turn: state.turn });
  }
  return {
    integrationPath,
    game,
    settings,
    accountId: session.account.id,
    cursor,
  };
}

async function runLocal(page, id, cursor = 0) {
  return runPrepared(page, await localInput(id, cursor));
}

async function runPrepared(page, input, progressOnly = false) {
  return page.evaluate(
    async ({ integrationPath, game, settings, accountId, cursor, progressOnly }) => {
      const application = await import(integrationPath);
      globalThis.__storageProbeActivity =
        application.__testing?.storageActivity;
      await application.setAnalysisAccount(accountId);
      const policy = application.normalizeExecutionPolicy(settings.execution);
      await application.setAnalysisPolicy(policy, accountId);
      const stages = [];
      const stageTimes = [];
      const started = performance.now();
      const source = new AbortController();
      globalThis.__storageProbeCancel = () => source.abort();
      try {
        const result = await application.runLocalAnalysis({
          accountId,
          game,
          basePath: "/games",
          cursor,
          settings,
          policy,
          signal: source.signal,
          offline: navigator.onLine === false,
          onStage: (stage) => {
            stages.push(stage);
            stageTimes.push(Math.round(performance.now() - started));
          },
        });
        return {
          ok: true,
          stages,
          stageTimes,
          provider: result.provider,
          report: progressOnly ? { status: result.report.status } : result.report,
        };
      } catch (error) {
        return {
          ok: false,
          stages,
          category: error.category,
          code: error.code,
          error: error.message,
        };
      }
    },
    { ...input, progressOnly },
  );
}

async function configureFault(target, settings) {
  await target.evaluate(installFaultControls);
  await target.evaluate(
    (settings) => globalThis.__storageProbe.arm(settings),
    settings,
  );
}

async function faultState(target) {
  return target.evaluate(() => globalThis.__storageProbe?.events ?? []);
}

function installFaultControls() {
  if (globalThis.__storageProbe) return;
  const state = {
    events: [],
    settings: [],
    releases: [],
    neuralResults: [],
    cacheOperations: 0,
    arm(settings) {
      this.settings = settings;
      this.events.length = 0;
    },
    release() {
      for (const release of this.releases.splice(0)) release();
    },
  };
  globalThis.__storageProbe = state;
  const Worker = globalThis.Worker;
  if (typeof Worker === "function") {
    globalThis.Worker = class extends Worker {
      constructor(url, options) {
        super(url, options);
        const script = new URL(url, location.href).pathname;
        if (!script.endsWith("/search-worker.js")) return;
        this.addEventListener("message", ({ data }) => {
          try {
            const message =
              typeof data?.value === "string"
                ? JSON.parse(data.value)
                : data?.value;
            const result = data?.event ?? message?.event;
            if (result?.kind === "complete") {
              if (state.neuralResults.length === 256)
                state.neuralResults.splice(0, 128);
              state.neuralResults.push({
                script,
                id: data.id ?? null,
                searchId: data.search_id ?? null,
                time: performance.now(),
                kind: result.kind,
              });
            }
          } catch {
            // Other worker protocol events need no result observation.
          }
        });
      }
    };
  }

  const name = (input) =>
    typeof input === "string" ? input : (input?.url ?? "");
  const rule = (operation, target) =>
    state.settings.find(
      (entry) => entry.operation === operation && target.includes(entry.match),
    );

  function event(operation, target, phase, extra = {}) {
    state.events.push({
      operation,
      target,
      phase,
      time: performance.now(),
      ...extra,
    });
  }

  function gate() {
    return new Promise((release) => state.releases.push(release));
  }

  const put = Cache.prototype.put;
  Cache.prototype.put = async function (request, response) {
    const target = name(request);
    const fault = rule("Cache.put", target);
    if (fault) event("Cache.put", target, "entered");
    state.cacheOperations++;
    try {
      if (fault?.kind === "fail")
        throw new DOMException(
          "Controlled probe write failure",
          "UnknownError",
        );
      if (fault?.kind === "hold") {
        const original = response;
        const permit = gate();
        const reader = original.body.getReader();
        const body = new ReadableStream({
          async pull(controller) {
            await permit;
            const chunk = await reader.read();
            if (chunk.done) controller.close();
            else controller.enqueue(chunk.value);
          },
          cancel(reason) {
            return reader.cancel(reason);
          },
        });
        response = new Response(body, {
          status: original.status,
          statusText: original.statusText,
          headers: original.headers,
        });
        event("Cache.put", target, "native-started");
      }
      const result = await put.call(this, request, response);
      if (fault) event("Cache.put", target, "settled");
      return result;
    } catch (error) {
      if (fault || error.name === "QuotaExceededError") {
        event("Cache.put", target, "rejected", {
          name: error.name,
          message: error.message,
          controlled: fault?.kind === "fail",
        });
      }
      throw error;
    } finally {
      state.cacheOperations--;
    }
  };

  const open = CacheStorage.prototype.open;
  CacheStorage.prototype.open = async function (name) {
    const fault = rule("CacheStorage.open", name);
    if (fault?.kind === "hold") {
      event("CacheStorage.open", name, "entered");
      await gate();
    }
    const result = await open.call(this, name);
    if (fault) event("CacheStorage.open", name, "settled");
    return result;
  };

  const cacheDelete = CacheStorage.prototype.delete;
  CacheStorage.prototype.delete = async function (name) {
    const fault = rule("CacheStorage.delete", name);
    if (fault?.kind === "fail") {
      event("CacheStorage.delete", name, "rejected", {
        controlled: true,
        name: "UnknownError",
      });
      throw new DOMException(
        "Controlled probe deletion failure",
        "UnknownError",
      );
    }
    if (fault?.kind === "hold") {
      event("CacheStorage.delete", name, "entered");
      await gate();
    }
    const result = await cacheDelete.call(this, name);
    if (fault) event("CacheStorage.delete", name, "settled", { result });
    return result;
  };

  const fetch = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    const target = name(args[0]);
    const fault = rule("fetch", target);
    if (fault?.kind !== "hold") return fetch(...args);
    event("fetch", target, "entered");
    const permit = gate();
    const response = await fetch(...args);
    event("fetch", target, "native-started", { status: response.status });
    await permit;
    event("fetch", target, "settled");
    return response;
  };

  const idbPut = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (value, ...args) {
    const target = this.name + "/" + String(value?.key);
    const fault = rule("IDBObjectStore.put", target);
    const request = idbPut.call(this, value, ...args);
    if (!fault) return request;
    event("IDBObjectStore.put", target, "native-started");
    const transaction = this.transaction;
    transaction.addEventListener(
      "abort",
      () =>
        event("IDBObjectStore.put", target, "rejected", {
          name: transaction.error?.name ?? "AbortError",
          controlled: true,
        }),
      { once: true },
    );
    transaction.addEventListener(
      "complete",
      () => event("IDBObjectStore.put", target, "settled"),
      { once: true },
    );
    request.addEventListener(
      "success",
      () => {
        if (fault.kind === "fail") {
          transaction.abort();
        } else if (fault.kind === "hold") {
          let released = false;
          state.releases.push(() => {
            released = true;
          });
          const startedAt = performance.now();
          const keepPending = () => {
            if (released) return;
            if (performance.now() - startedAt > 20_000) {
              transaction.abort();
              return;
            }
            this.get(value.key).addEventListener("success", keepPending, {
              once: true,
            });
          };
          keepPending();
          event("IDBObjectStore.put", target, "held-before-commit");
        }
      },
      { once: true },
    );
    return request;
  };

  if (globalThis.registration?.unregister) {
    const registration = globalThis.registration;
    const unregister = registration.unregister.bind(registration);
    registration.unregister = async function () {
      const fault = rule("unregister", this.scope);
      if (fault?.kind === "fail") {
        event("unregister", this.scope, "rejected", {
          controlled: true,
          name: "UnknownError",
        });
        throw new DOMException(
          "Controlled probe unregistration failure",
          "UnknownError",
        );
      }
      return unregister();
    };
  }
}

async function snapshot(page) {
  const workers = await inspectServiceWorkers(page);
  const stores = await inspectAnalysisState(page);
  const browserStorage = await page.evaluate(async () => {
    const locks = await navigator.locks.query();
    const cacheNames = await caches.keys();
    const runtimeEntries = [];
    if (cacheNames.includes("hnefatafl-analysis-runtime-v1")) {
      const bucket = await caches.open("hnefatafl-analysis-runtime-v1");
      for (const request of await bucket.keys()) {
        const response = await bucket.match(request);
        runtimeEntries.push({
          path: new URL(request.url).pathname,
          bytes: response.headers.get("x-hnefatafl-bytes"),
          sha256: response.headers.get("x-content-sha256"),
          mime: response.headers.get("content-type"),
        });
      }
    }
    const databases = await indexedDB.databases();
    const found = databases.find(
      (item) => item.name === "hnefatafl-browser-analysis",
    );
    const metadata = [];
    let artifacts = [];
    if (found) {
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open(found.name);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const read = (store, method) =>
        new Promise((resolve, reject) => {
          const request = db.transaction(store).objectStore(store)[method]();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      if (db.objectStoreNames.contains("metadata")) {
        for (const row of await read("metadata", "getAll")) {
          if (row.key === "storage-policy") metadata.push(row);
          if (row.key.startsWith("models:"))
            metadata.push({
              key: row.key,
              models: row.models.map((model) => ({
                publication: model.publication_id,
                sha256: model.onnx_sha256,
              })),
            });
        }
      }
      artifacts = await read("artifacts", "getAllKeys");
      db.close();
    }
    return {
      estimate: await navigator.storage.estimate(),
      locks,
      cacheNames,
      runtimeEntries,
      persistedRuntimeBytes: runtimeEntries.reduce(
        (sum, entry) => sum + Number(entry.bytes ?? 0),
        0,
      ),
      databaseVersion: found?.version ?? null,
      metadata,
      artifacts,
    };
  });
  const resultEvents = workers.events.filter(
    ({ type, action, ok }) =>
      type === "received" && action === "analysis" && ok,
  );
  const neuralResults = await page.evaluate(
    () => globalThis.__storageProbe?.neuralResults ?? [],
  );
  return {
    workers,
    stores,
    browserStorage,
    caches: await inspectAnalysisCaches(page),
    localResults: resultEvents.length + neuralResults.length,
    localResultEvents: [...resultEvents, ...neuralResults],
    faults: await faultState(page),
    status: (await page.getByRole("status").allTextContents()).slice(0, 20),
    alerts: (await page.getByRole("alert").allTextContents()).slice(0, 20),
    runtimeErrors: page.probeErrors ?? [],
  };
}

const readiness = (state, group) =>
  state.stores.readiness.some(
    (row) =>
      row.group === group &&
      row.buildId === inventory.buildId &&
      row.runtimeId === runtimeId &&
      row.complete,
  );
const gameGrant = (state, id) =>
  state.stores.grants.find((row) => row.grant?.payload?.game_id === id) ?? null;
const metrics = () => direct("/api/analysis/metrics");

async function observeServers(evidence, observe) {
  const before = await metrics();
  const scope = {
    analysisCount: 0,
    grantCount: 0,
    analysisRequests: [],
    grantRequests: [],
  };
  requestScopes.add(scope);
  try {
    await observe();
  } finally {
    requestScopes.delete(scope);
    const after = await metrics();
    evidence.server = {
      before: before.counters,
      after: after.counters,
      ...scope,
    };
  }
}

function noOptionalServer(evidence) {
  const { before, after, analysisCount } = evidence.server;
  return (
    analysisCount === 0 &&
    (before.admitted ?? null) === (after.admitted ?? null) &&
    (before.fallback_request ?? null) === (after.fallback_request ?? null)
  );
}

async function nativeQuota(evidence) {
  const id = await createGame();
  const page = await openGame(id);
  await ensureController(page);
  const cdp = await browser.newCDPSession(page);
  const quota = () => cdp.send("Storage.getUsageAndQuota", { origin });
  evidence.nativeQuota = { before: await quota() };
  const quotaSize = Math.ceil(evidence.nativeQuota.before.usage) + 360_000;
  await cdp.send("Storage.overrideQuotaForOrigin", { origin, quotaSize });
  evidence.nativeQuota.override = await quota();
  try {
    await observeServers(evidence, async () => {
      await selectAnalytics(page);
      try {
        evidence.estimate = await estimate(page);
      } catch (error) {
        evidence.uiError = String(error);
      }
      evidence.pressure = await snapshot(page);
      evidence.nativeQuota.pressure = await quota();
    });
    const quotaErrors = evidence.pressure.faults.filter(
      (event) => event.name === "QuotaExceededError" && !event.controlled,
    );
    check(
      "Chromium enforced an origin quota on native runtime Cache.put",
      evidence.nativeQuota.override.overrideActive &&
        quotaErrors.some((event) =>
          event.target.includes("/browser-analysis/runtime/"),
        ),
      quotaErrors,
    );
    check(
      "Quota failure leaves the base runtime unprepared",
      !readiness(evidence.pressure, "base"),
    );
    check(
      "Local execution is available during optional native storage failure",
      evidence.pressure.localResults > 0 && Boolean(evidence.estimate),
    );
    check(
      "Quota failure sends no advisor request and does not increase server computation",
      noOptionalServer(evidence),
    );
  } finally {
    await cdp.send("Storage.overrideQuotaForOrigin", { origin });
    evidence.nativeQuota.removed = await quota();
    await cdp.detach();
  }
  await page.close();
  const repaired = await openGame(id);
  await selectAnalytics(repaired);
  evidence.repairEstimate = await estimate(repaired);
  evidence.repaired = await snapshot(repaired);
  check(
    "Restoring quota repairs base and recovery readiness and executes locally",
    readiness(evidence.repaired, "base") &&
      readiness(evidence.repaired, "recovery") &&
      Boolean(gameGrant(evidence.repaired, id)) &&
      evidence.repaired.localResults > 0,
  );
  await repaired.close();
}

async function currentWorker(page) {
  const script = await page.evaluate(
    () => navigator.serviceWorker.controller?.scriptURL,
  );
  assert(script, "The page must have a production controller");
  await workerMessage(page, { type: "SHELL_STATUS_REQUEST" });
  return poll(
    () =>
      browser.serviceWorkers().find((candidate) => candidate.url() === script),
    Boolean,
    "actual worker execution context",
  );
}

async function workerMessage(page, message) {
  return page.evaluate(
    (message) =>
      new Promise((resolve) => {
        const controller = navigator.serviceWorker.controller;
        if (!controller) return resolve(null);
        const { port1, port2 } = new MessageChannel();
        const timeout = setTimeout(() => {
          port1.close();
          resolve(null);
        }, 7500);
        port1.onmessage = ({ data }) => {
          clearTimeout(timeout);
          port1.close();
          resolve(data);
        };
        controller.postMessage(message, [port2]);
      }),
    message,
  );
}

async function changeStorage(page, operations) {
  return page.evaluate(async (operations) => {
    const changes = [];
    for (const { cache, path, mime, store, key, incomplete } of operations) {
      if (cache) {
        const bucket = await caches.open(cache);
        if (!mime) {
          changes.push({ cache, path, removed: await bucket.delete(path) });
          continue;
        }
        const original = await bucket.match(path);
        if (!original)
          throw new Error("Replacement fixture has no previous Cache entry");
        const headers = new Headers(original.headers);
        headers.set("content-type", mime);
        await bucket.put(path, new Response(original.body, { headers }));
        changes.push({
          cache,
          path,
          mime,
          sha256: headers.get("x-content-sha256"),
        });
        continue;
      }
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open("hnefatafl-browser-analysis");
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      try {
        await new Promise((resolve, reject) => {
          const transaction = db.transaction(store, "readwrite");
          const bucket = transaction.objectStore(store);
          const get = bucket.get(key);
          get.onsuccess = () => {
            if (get.result) {
              if (incomplete) bucket.put({ ...get.result, complete: false });
              else bucket.delete(key);
            }
            changes.push({ store, key, existed: Boolean(get.result) });
          };
          transaction.oncomplete = resolve;
          transaction.onabort = transaction.onerror = () =>
            reject(transaction.error);
        });
      } finally {
        db.close();
      }
    }
    return changes;
  }, operations);
}

const runtimePath = () =>
  "/browser-analysis/runtime/" + runtimeId + runtimeWasm;
const readyKey = (group) =>
  "ready:" + inventory.buildId + ":" + runtimeId + ":" + group;
const dropReadiness = (...groups) =>
  groups.map((group) => ({ store: "metadata", key: readyKey(group) }));
const noPinFor = (state) =>
  !state.caches[shell]?.find((entry) => entry.path === pins)?.runtimes?.[
    runtimeId
  ];

async function prepareGame(id) {
  const page = await openGame(id);
  await selectAnalytics(page);
  await estimate(page);
  return page;
}

async function controlledWrites(evidence) {
  const seedId = await createGame();
  const seed = await prepareGame(seedId);
  evidence.pristine = await snapshot(seed);
  assert(
    readiness(evidence.pristine, "base") &&
      readiness(evidence.pristine, "recovery"),
    "Seed must have a genuinely ready runtime and shell",
  );
  await seed.close();
  evidence.cases = {};
  const cases = [
    {
      name: "runtime-insert",
      fault: { operation: "Cache.put", match: runtimeWasm },
      changes: [
        { cache: runtime, path: runtimePath() },
        ...dropReadiness("base"),
      ],
      valid: (state) =>
        !readiness(state, "base") &&
        !state.browserStorage.runtimeEntries.some(
          (entry) => entry.path === runtimePath(),
        ),
    },
    {
      name: "runtime-replacement",
      fault: { operation: "Cache.put", match: runtimeWasm },
      changes: [
        {
          cache: runtime,
          path: runtimePath(),
          mime: "application/octet-stream",
        },
      ],
      valid: (state, mutations) =>
        state.browserStorage.runtimeEntries.some(
          (entry) =>
            entry.path === runtimePath() &&
            entry.mime === "application/octet-stream" &&
            entry.sha256 === mutations[0].sha256,
        ),
    },
    {
      name: "mandatory-shell-asset",
      fault: { operation: "Cache.put", match: recoveryChunk },
      changes: [
        { cache: shell, path: recoveryChunk },
        ...dropReadiness("recovery"),
      ],
      worker: true,
      valid: (state) =>
        !readiness(state, "recovery") &&
        !state.caches[shell]?.some((entry) => entry.path === recoveryChunk),
    },
    {
      name: "runtime-pin-inventory",
      fault: { operation: "Cache.put", match: pins },
      changes: [{ cache: shell, path: pins }, ...dropReadiness("base")],
      worker: true,
      valid: (state) => noPinFor(state) && !readiness(state, "base"),
    },
    {
      name: "readiness-record",
      fault: { operation: "IDBObjectStore.put", match: "metadata/ready:" },
      changes: dropReadiness("base", "recovery"),
      valid: (state) =>
        !readiness(state, "base") && !readiness(state, "recovery"),
    },
    {
      name: "canonical-context",
      fault: { operation: "IDBObjectStore.put", match: "contexts/" },
      changes: [],
      valid: (state, _mutations, id) =>
        !gameGrant(state, id) &&
        !state.stores.contexts.some((entry) => entry.gameId === id),
    },
    {
      name: "model-catalogue",
      fault: { operation: "IDBObjectStore.put", match: "metadata/models:" },
      changes: [{ store: "metadata", key: "models:" + session.account.id }],
      neural: true,
      valid: (state, _mutations, id) =>
        !gameGrant(state, id) &&
        !state.browserStorage.metadata.some((entry) =>
          entry.key.startsWith("models:"),
        ),
    },
    {
      name: "offline-grant",
      fault: { operation: "IDBObjectStore.put", match: "grants/" },
      changes: [],
      valid: (state, _mutations, id) => !gameGrant(state, id),
    },
  ];
  for (const spec of cases) {
    log("C2 " + spec.name);
    const row = { method: spec.fault };
    evidence.cases[spec.name] = row;
    let page;
    let target;
    try {
      if (spec.name === "runtime-replacement") {
        await (await prepareGame(seedId)).close();
      }
      const id = await createGame(spec.neural);
      page = await openGame(id);
      row.mutations = await changeStorage(page, spec.changes);
      target = spec.worker ? await currentWorker(page) : page;
      await configureFault(target, [{ ...spec.fault, kind: "fail" }]);
      await observeServers(row, async () => {
        await selectAnalytics(page);
        try {
          row.estimate = await estimate(page);
        } catch (error) {
          row.uiError = String(error);
        }
        row.state = await snapshot(page);
        row.failures = (await faultState(target)).filter(
          (event) => event.phase === "rejected",
        );
      });
      check(
        spec.name + " reaches the controlled native boundary",
        row.failures.length > 0 &&
          row.failures.every(({ controlled }) => controlled),
        row.failures,
      );
      check(
        spec.name + " retains only applicable persistent state",
        spec.valid(row.state, row.mutations, id),
      );
      check(
        spec.name +
          " finishes local analysis with bounded write failures and no server computation",
        row.failures.length <= 8 &&
          row.state.localResults > 0 &&
          Boolean(row.estimate) &&
          noOptionalServer(row),
      );
    } catch (error) {
      row.error = String(error.stack ?? error);
      check(spec.name + " completed", false);
    } finally {
      if (target && spec.worker)
        await configureFault(target, []).catch(() => undefined);
      await page?.close();
      await save();
    }
  }
}

async function offlineGame(
  id,
  analyze = true,
  cutOrigin = false,
  reuseAfterRecovery,
  observeBeforeResume,
) {
  if (cutOrigin) await stop();
  await launch(true);
  const page = await browser.newPage();
  const attempt = {
    navigation: null,
    error: null,
    ui: null,
    recoveredBoard: false,
    estimate: false,
    originUnreachable: cutOrigin
      ? await fetch(origin + "/api/health", {
          signal: AbortSignal.timeout(2_000),
        }).then(
          () => false,
          () => true,
        )
      : null,
  };
  page.setDefaultTimeout(12_000);
  try {
    const response = await page.goto(origin + "/games/" + id, {
      waitUntil: "load",
    });
    attempt.navigation = {
      status: response.status(),
      recovery: response.headers()["x-hnefatafl-offline-recovery"] ?? null,
    };
    const board = page.locator(".analysis-recovery-board");
    const login = page.getByLabel("Username or email");
    await board
      .or(login)
      .first()
      .waitFor({ timeout: 10_000 })
      .catch(() => undefined);
    attempt.recoveredBoard = await board.isVisible();
    attempt.loginVisible = await login.isVisible();
    if (analyze && attempt.recoveredBoard) {
      await page.getByRole("button", { name: "Analyze this position" }).click();
      const result = page.locator(".agent-estimate").first();
      const retry = page.getByRole("button", { name: "Retry evaluation" });
      await result
        .or(retry)
        .first()
        .waitFor({ timeout: 35_000 })
        .catch(() => undefined);
      attempt.estimate = await result.isVisible();
    }
    attempt.ui = (await page.locator("body").innerText()).slice(0, 1000);
    attempt.state = await snapshot(page);
    if (observeBeforeResume) await observeBeforeResume();
  } catch (error) {
    attempt.error = String(error).split("\n")[0];
  } finally {
    if (!reuseAfterRecovery) await page.close();
    await browser.setOffline(false);
    if (cutOrigin) await deploy();
    if (reuseAfterRecovery) await reuseAfterRecovery(page);
  }
  return attempt;
}

async function missingResources(evidence, selectedCase) {
  const jarl = await createGame();
  const cases = [
    {
      name: "mandatory-shell-chunk",
      path: inventory.urls.find((url) => /ArenaTopBar-/.test(url)),
      cache: shell,
    },
    { name: "deferred-recovery-chunk", path: recoveryChunk, cache: shell },
    { name: "mandatory-runtime-wasm", path: runtimePath(), cache: runtime },
    {
      name: "neural-artifact",
      store: "artifacts",
      key: "model:" + model.onnx_sha256,
      neural: true,
    },
    { name: "missing-readiness", store: "metadata", key: readyKey("recovery") },
    {
      name: "inconsistent-readiness",
      store: "metadata",
      key: readyKey("recovery"),
      incomplete: true,
    },
    { name: "missing-canonical-context", context: true },
    { name: "missing-applicable-grant", grant: true },
  ];
  const activeCases = selectedCase
    ? cases.filter(({ name }) => name === selectedCase)
    : cases;
  const neural = activeCases.some(({ neural }) => neural)
    ? await createGame(true)
    : null;
  evidence.cases = {};
  for (const spec of activeCases) {
    log("C3 " + spec.name);
    const row = {};
    evidence.cases[spec.name] = row;
    const id = spec.neural ? neural : jarl;
    let page;
    try {
      page = await prepareGame(id);
      const before = await snapshot(page);
      const grant = gameGrant(before, id);
      assert(grant, "A genuine applicable grant is required before eviction");
      if (spec.context) {
        spec.store = "contexts";
        spec.key = before.stores.contexts.find(
          (context) => context.gameId === id,
        )?.key;
      } else if (spec.grant) {
        spec.store = "grants";
        spec.key = grant.key;
      }
      assert(spec.path || spec.key, "The intended persisted record exists");
      row.identity = {
        key: grant.key,
        expiry: grant.expiresAt,
        signature: digest(grant.grant.sig),
      };
      row.mutations = await changeStorage(page, [spec]);
      assert(
        row.mutations.some((change) => change.removed || change.existed),
        "Selection removed a genuine object",
      );
      await page.close();
      page = null;
      if (spec.cache) {
        // Chromium can refill an evicted immutable chunk from its HTTP cache.
        // Clear that independent store in the disposable profile before restart.
        const observer = await browser.newPage();
        const cdp = await browser.newCDPSession(observer);
        try {
          await cdp.send("Network.clearBrowserCache");
          row.httpCacheCleared = true;
        } finally {
          await cdp.detach();
          await observer.close();
        }
      }
      await observeServers(row, async () => {
        row.interrupted = await offlineGame(id, true, true);
      });
      check(
        spec.name +
          " permits no incomplete local or unauthorized server execution",
        !row.interrupted.estimate &&
          row.interrupted.originUnreachable === true &&
          (Boolean(row.interrupted.error) ||
            row.interrupted.state?.localResults === 0) &&
          noOptionalServer(row),
      );
      if (
        spec.context ||
        spec.grant ||
        spec.cache === shell ||
        spec.store === "metadata"
      ) {
        check(
          spec.name + " cannot display a protected replay",
          !row.interrupted.recoveredBoard,
        );
      }
      page = await prepareGame(id);
      row.repaired = await snapshot(page);
      const restored = gameGrant(row.repaired, id);
      check(
        spec.name + " repairs production local analysis",
        row.repaired.localResults > 0 && Boolean(restored),
      );
      if (!spec.grant) {
        row.repairedGrant = restored && {
          key: restored.key,
          expiry: restored.expiresAt,
          signature: digest(restored.grant.sig),
        };
        check(
          spec.name + " keeps the exact applicable grant and expiry",
          JSON.stringify(row.identity) === JSON.stringify(row.repairedGrant),
        );
      }
      if (selectedCase === "mandatory-shell-chunk") {
        check(
          "Missing a mandatory shell resource presents sign-in without the protected replay",
          row.interrupted.loginVisible && !row.interrupted.recoveredBoard,
        );
        await page.close();
        page = null;
        row.offlineAfterRepair = await offlineGame(id, true, true);
        check(
          "Repair restores the read-only replay and a real offline estimate with the origin stopped",
          row.offlineAfterRepair.originUnreachable &&
            row.offlineAfterRepair.recoveredBoard &&
            row.offlineAfterRepair.estimate,
        );
      }
    } catch (error) {
      row.error = String(error.stack ?? error);
      check(spec.name + " completed", false);
    } finally {
      await page?.close();
      await save();
    }
  }
}

async function pendingFault(
  target,
  operation,
  phases = ["native-started", "held-before-commit"],
  page,
) {
  let retried = false;
  const retry = page?.getByRole("button", { name: "Retry evaluation" });
  return poll(
    async () => {
      const events = await faultState(target);
      if (!retried && !events.length && retry && (await retry.isVisible())) {
        retried = true;
        await retry.click({ timeout: 1_500 }).catch(() => undefined);
      }
      return events;
    },
    (events) =>
      events.some(
        (event) =>
          event.operation === operation && phases.includes(event.phase),
      ),
    operation + " actual boundary",
    35_000,
  );
}

async function interruptedPreparation(evidence, selectedCase) {
  const seedId = await createGame();
  const seed = await prepareGame(seedId);
  evidence.pristine = await snapshot(seed);
  await seed.close();
  const cases = [
    {
      name: "runtime-download",
      operation: "fetch",
      match: runtimeWasm,
      changes: [
        { cache: runtime, path: runtimePath() },
        ...dropReadiness("base"),
      ],
    },
    {
      name: "verified-cache-admission",
      operation: "Cache.put",
      match: runtimeWasm,
      changes: [
        { cache: runtime, path: runtimePath() },
        ...dropReadiness("base"),
      ],
    },
    {
      name: "mandatory-shell-preparation",
      operation: "Cache.put",
      match: mandatory,
      worker: true,
      changes: [
        { cache: shell, path: mandatory },
        ...dropReadiness("recovery"),
      ],
    },
    {
      name: "pin-publication",
      operation: "Cache.put",
      match: pins,
      worker: true,
      changes: [{ cache: shell, path: pins }, ...dropReadiness("base")],
    },
    {
      name: "canonical-context",
      operation: "IDBObjectStore.put",
      match: "contexts/",
      changes: [],
    },
    {
      name: "model-catalogue",
      operation: "IDBObjectStore.put",
      match: "metadata/models:",
      neural: true,
      changes: [{ store: "metadata", key: "models:" + session.account.id }],
    },
    {
      name: "offline-grant",
      operation: "IDBObjectStore.put",
      match: "grants/",
      changes: [],
    },
    {
      name: "readiness-publication",
      operation: "IDBObjectStore.put",
      match: ":base",
      changes: dropReadiness("base"),
      neural: true,
    },
  ];
  evidence.cases = {};
  for (const spec of selectedCase
    ? cases.filter(({ name }) => name === selectedCase)
    : cases) {
    log("C4 " + spec.name);
    const row = {
      operation: spec.operation,
      match: spec.match,
      neural: Boolean(spec.neural),
    };
    evidence.cases[spec.name] = row;
    let page;
    let target;
    try {
      const id = await createGame(spec.neural);
      page = await openGame(id);
      row.mutations = await changeStorage(page, spec.changes);
      target = spec.worker ? await currentWorker(page) : page;
      await configureFault(target, [
        { operation: spec.operation, match: spec.match, kind: "hold" },
      ]);
      await observeServers(row, async () => {
        await selectAnalytics(page);
        const phases =
          spec.operation === "IDBObjectStore.put"
            ? ["held-before-commit"]
            : ["native-started"];
        row.pending = await pendingFault(target, spec.operation, phases, page);
        row.pendingLocks = await page.evaluate(() => navigator.locks.query());
        row.pendingExecutions = await page.evaluate(
          () => globalThis.__analysisProbeEvents,
        );
        row.interruptedProcess = processNumber;
        row.interrupted = await offlineGame(id);
        row.restartedProcess = processNumber;
        page = null;
        target = null;
      });
      check(
        spec.name +
          " interrupted a real operation across Chromium process restart",
        row.interruptedProcess !== row.restartedProcess &&
          report.launches.find(
            (launch) => launch.processNumber === row.interruptedProcess,
          )?.pid !==
            report.launches.find(
              (launch) => launch.processNumber === row.restartedProcess,
            )?.pid &&
          row.pending.every((event) => event.phase !== "settled") &&
          noOptionalServer(row),
      );
      check(
        spec.name +
          " leaves no eligible fresh grant or local computation after restart",
        !row.interrupted.recoveredBoard &&
          !row.interrupted.estimate &&
          (Boolean(row.interrupted.error) ||
            row.interrupted.state?.localResults === 0),
      );
      if (selectedCase === "offline-grant") {
        check(
          "Interrupted preparation returns to ordinary sign-in without recovery controls",
          row.interrupted.loginVisible &&
            !row.interrupted.recoveredBoard &&
            !row.interrupted.estimate,
        );
      }
      page = await openGame(id);
      row.durableAfterRestart = await snapshot(page);
      check(
        spec.name + " has no durable grant for the incomplete preparation",
        !gameGrant(row.durableAfterRestart, id),
      );
      const preserved = evidence.pristine.browserStorage.runtimeEntries.filter(
        (entry) =>
          !spec.changes.some(
            (change) => change.cache === runtime && change.path === entry.path,
          ),
      );
      check(
        spec.name + " preserves previously complete compatible runtime entries",
        preserved.every((entry) =>
          row.durableAfterRestart.browserStorage.runtimeEntries.some(
            (actual) =>
              entry.path === actual.path &&
              entry.sha256 === actual.sha256 &&
              entry.bytes === actual.bytes,
          ),
        ),
      );
      if (spec.changes.some((change) => change.key === readyKey("base"))) {
        check(
          spec.name + " cannot publish obsolete base readiness",
          !readiness(row.durableAfterRestart, "base"),
        );
      }
      await selectAnalytics(page);
      row.estimate = await estimate(page);
      row.repaired = await snapshot(page);
      check(
        spec.name +
          " repairs the exact authorized method and stays within the runtime budget",
        row.repaired.localResults > 0 &&
          readiness(row.repaired, "base") &&
          row.repaired.browserStorage.persistedRuntimeBytes <=
            64 * 1024 * 1024 &&
          Boolean(gameGrant(row.repaired, id)) &&
          (!spec.neural ||
            (readiness(row.repaired, "neural") &&
              gameGrant(row.repaired, id)?.grant.payload.model
                ?.publication_id === model.publication_id)),
      );
    } catch (error) {
      row.error = String(error.stack ?? error);
      check(spec.name + " completed", false);
    } finally {
      if (target) {
        await target
          .evaluate(() => globalThis.__storageProbe?.release())
          .catch(() => undefined);
        if (spec.worker)
          await configureFault(target, []).catch(() => undefined);
      }
      await page?.close();
      await save();
    }
  }
}

async function storagePolicy(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("hnefatafl-browser-analysis");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const get = db
          .transaction("metadata")
          .objectStore("metadata")
          .get("storage-policy");
        get.onsuccess = () => resolve(get.result ?? null);
        get.onerror = () => reject(get.error);
      });
    } finally {
      db.close();
    }
  });
}

async function pressureRepair(evidence, page, id) {
  const first = await snapshot(page);
  const grant = gameGrant(first, id);
  assert(grant && readiness(first, "base") && readiness(first, "recovery"));
  const identity = (stored) =>
    stored && [
      stored.key,
      stored.epoch,
      stored.expiresAt,
      digest(stored.grant.sig),
    ];
  evidence.before = identity(grant);
  evidence.mutations = await changeStorage(page, [
    { cache: shell, path: recoveryChunk },
    { cache: runtime, path: runtimePath() },
  ]);
  const cdp = await browser.newCDPSession(page);
  const clockCheckpoint = await page.evaluate(() =>
    localStorage.getItem("hnefatafl-analysis-clock-v1"),
  );
  const measure = () => cdp.send("Storage.getUsageAndQuota", { origin });
  evidence.nativeQuota = { before: await measure() };
  const quotaSize = Math.ceil(evidence.nativeQuota.before.usage) + 360_000;
  await cdp.send("Storage.overrideQuotaForOrigin", { origin, quotaSize });
  evidence.nativeQuota.override = await measure();
  const advanceClock = (milliseconds) =>
    page.evaluate((milliseconds) => {
      const readTime = globalThis.__storageProbeTime ?? Date.now.bind(Date);
      globalThis.__storageProbeTime = readTime;
      Date.now = () => readTime() + milliseconds;
    }, milliseconds);
  try {
    await observeServers(evidence, async () => {
      await advanceClock(301_000);
      evidence.firstAttempt = await runLocal(page, id);
      evidence.repeatedAttempt = await runLocal(page, id, 1);
      evidence.pressure = await snapshot(page);
      evidence.nativeQuota.pressure = await measure();
      await cdp.send("Storage.overrideQuotaForOrigin", { origin });
      evidence.nativeQuota.removed = await measure();
      await advanceClock(602_000);
      evidence.repairedEstimate = await runLocal(page, id);
      evidence.repaired = await snapshot(page);
    });
    evidence.after = identity(gameGrant(evidence.repaired, id));
    check(
      "Pressure repair observes a native browser quota failure and bounded retry activity",
      evidence.pressure.faults.some(
        (event) => event.name === "QuotaExceededError" && !event.controlled,
      ) &&
        evidence.pressure.faults.filter(
          (event) => event.name === "QuotaExceededError",
        ).length <= 8,
    );
    check(
      "Repair preserves the exact signed grant and expiry without requesting another grant",
      JSON.stringify(evidence.before) === JSON.stringify(evidence.after) &&
        evidence.server.grantRequests.length === 0 &&
        evidence.repairedEstimate.ok &&
        noOptionalServer(evidence),
    );
    check(
      "Recovered storage contains the repaired mandatory shell and runtime resources",
      evidence.repaired.caches[shell]?.some(
        (entry) => entry.path === recoveryChunk,
      ) &&
        evidence.repaired.browserStorage.runtimeEntries.some(
          (entry) => entry.path === runtimePath(),
        ) &&
        readiness(evidence.repaired, "base") &&
        readiness(evidence.repaired, "recovery"),
    );
  } finally {
    await cdp
      .send("Storage.overrideQuotaForOrigin", { origin })
      .catch(() => undefined);
    await cdp.detach();
    await advanceClock(0);
    await page.evaluate((clockCheckpoint) => {
      const key = "hnefatafl-analysis-clock-v1";
      if (clockCheckpoint === null) localStorage.removeItem(key);
      else localStorage.setItem(key, clockCheckpoint);
    }, clockCheckpoint);
  }
}

async function retirementWithPendingOperations(evidence) {
  const id = await createGame();
  const warm = await prepareGame(id);
  const pending = await openGame(await createGame());
  let worker;
  let shellWrite;
  let publications;
  try {
    worker = await currentWorker(warm);
    const availability = await direct("/api/browser-analysis/availability");
    const files = availability.runtime.files.map(({ path, sha256, bytes }) => ({
      path,
      sha256,
      bytes,
    }));
    await changeStorage(warm, [
      { cache: runtime, path: runtimePath() },
      ...dropReadiness("base"),
    ]);
    await configureFault(pending, [
      { operation: "Cache.put", match: runtimeWasm, kind: "hold" },
    ]);
    await selectAnalytics(pending);
    evidence.pendingRuntimePut = await pendingFault(
      pending,
      "Cache.put",
      undefined,
      pending,
    );
    // Drop the exact shell bucket so that the gated open is a real creation.
    await warm.evaluate((shell) => caches.delete(shell), shell);
    await configureFault(worker, [
      { operation: "CacheStorage.open", match: shell, kind: "hold" },
    ]);
    shellWrite = warm
      .evaluate(
        (path) =>
          fetch(path, { cache: "reload" }).then((response) => response.status),
        recoveryChunk,
      )
      .catch(() => null);
    evidence.pendingShellOpen = await pendingFault(
      worker,
      "CacheStorage.open",
      ["entered"],
    );
    publications = Promise.all([
      workerMessage(warm, {
        type: "PIN_RUNTIME",
        runtimeId,
        files,
        requestId: "old-pin",
        build: inventory.buildId,
      }),
      workerMessage(warm, {
        type: "SET_MANDATORY",
        urls: inventory.urls,
        requestId: "old-inventory",
        build: inventory.buildId,
      }),
    ]);
    evidence.before = await poll(
      () => warm.evaluate(() => navigator.locks.query()),
      (state) =>
        state.pending.filter(({ name }) => name.includes("shell-admission"))
          .length >= 2,
      "queued shell admissions for the genuine pin and mandatory inventory",
    );
    await deploy("server_only");
    const entry = await browser.newPage();
    const response = await entry.goto(origin + "/dashboard", {
      waitUntil: "load",
    });
    evidence.policyResponse = {
      status: response.status(),
      header: response.headers()["x-hnefatafl-analysis-worker"] ?? null,
    };
    await entry.waitForFunction(() =>
      Boolean(document.documentElement.dataset.workspace),
    );
    evidence.knownRetirement = await poll(
      () => storagePolicy(warm),
      (state) => state?.retired,
      "durable policy retirement",
    );
    evidence.readyWhileHeld = await workerMessage(warm, {
      type: "SHELL_STATUS_REQUEST",
    });
    const gameplay = await createGame();
    const played = await direct("/api/games/" + gameplay);
    evidence.gameplayWhileRetiring = {
      id: gameplay,
      version: played.version,
      moves: played.moves.length,
    };
    evidence.heldWhileRetired = await pending.evaluate(() =>
      navigator.locks.query(),
    );
    evidence.pendingRuntimeAtRetirement = await faultState(pending);
    evidence.pendingShellAtRetirement = await faultState(worker);
    check(
      "Logical server-only retirement takes effect while actual writes and their ownership are pending",
      evidence.policyResponse.status === 200 &&
        evidence.readyWhileHeld?.ready === false &&
        evidence.heldWhileRetired.held.some(({ name }) =>
          name.includes("active-runtime"),
        ) &&
        evidence.pendingRuntimeAtRetirement.every(
          ({ phase }) => phase !== "settled",
        ) &&
        evidence.pendingShellAtRetirement.every(
          ({ phase }) => phase !== "settled",
        ),
    );
    check(
      "Authenticated gameplay works while retirement still owns cache operations",
      evidence.gameplayWhileRetiring.moves === 1,
    );
    await pending.evaluate(() => globalThis.__storageProbe.release());
    await worker.evaluate(() => globalThis.__storageProbe.release());
    evidence.oldPublications = await publications;
    evidence.shellResponse = await shellWrite;
    check(
      "Queued pin and mandatory inventory cannot acknowledge successful publication after retirement",
      evidence.oldPublications.every((result) => result?.ok === false),
    );
    evidence.afterSettlement = await poll(
      () => snapshot(warm),
      (state) =>
        state.browserStorage.cacheNames.every(
          (name) => !name.startsWith("hnefatafl-analysis-"),
        ),
      "retired cache removal after actual work settles",
      20_000,
    );
    check(
      "Retired work cannot recreate owned cache buckets after genuine settlement",
      !evidence.afterSettlement.browserStorage.locks.held.some(({ name }) =>
        name.includes("active-runtime"),
      ),
    );
    await entry.close();
  } finally {
    await pending
      .evaluate(() => globalThis.__storageProbe.release())
      .catch(() => undefined);
    await worker
      ?.evaluate(() => globalThis.__storageProbe.release())
      .catch(() => undefined);
    await pending.close();
    await warm.close();
  }
}

async function holdAdmission(page) {
  await page.evaluate(() => {
    globalThis.__storageAdmissionReady = false;
    const plan = new Promise((resolve) => {
      globalThis.__storageAdmissionRelease = resolve;
    });
    void navigator.locks.request(
      "hnefatafl-analysis-runtime-admission-v1",
      async () => {
        globalThis.__storageAdmissionReady = true;
        await plan;
      },
    );
  });
  await page.waitForFunction(() => globalThis.__storageAdmissionReady);
  return () => page.evaluate(() => globalThis.__storageAdmissionRelease());
}

async function partialRetirement(evidence, failure) {
  const id = await createGame();
  const warm = await openGame(id);
  evidence.preparation = await runLocal(warm, id);
  if (
    evidence.preparation.category === "cancelled" ||
    evidence.preparation.code === "analysis_context_stale"
  ) {
    evidence.preparationRetry = await runLocal(warm, id);
  }
  assert(
    (evidence.preparationRetry ?? evidence.preparation).ok,
    "The production integration must prepare an initial locally analyzed replay",
  );
  const old = await currentWorker(warm);
  const scope = new URL(old.url()).origin + "/";
  const startingGeneration =
    new URL(old.url()).searchParams.get("generation") ?? "0";
  evidence.prepared = await snapshot(warm);
  await warm.evaluate(async () => {
    const isolated = await caches.open("probe-unrelated");
    await isolated.put("/probe-unrelated/marker", new Response("independent"));
    await navigator.serviceWorker.register("/probe-unrelated/worker.js", {
      scope: "/probe-unrelated/",
    });
  });
  const unrelated = (state) =>
    state.caches["probe-unrelated"]?.some(
      ({ path }) => path === "/probe-unrelated/marker",
    ) &&
    state.workers.registrations.some((registration) =>
      registration.scope.endsWith("/probe-unrelated/"),
    );
  const fault =
    failure === "delete"
      ? { operation: "CacheStorage.delete", match: shell, kind: "fail" }
      : { operation: "unregister", match: origin, kind: "fail" };
  if (failure === "unregister") {
    await warm.evaluate(
      async (path) => (await import(path)).disposeLocalAnalysis(),
      integrationPath,
    );
    await poll(
      () => warm.evaluate(() => navigator.locks.query()),
      ({ held }) =>
        !held.some(({ name }) => name.includes("analysis-active-runtime")),
      "runtime resources have genuinely settled before testing unregistration failure",
    );
  }
  await configureFault(old, [fault]);
  let releaseAdmission;
  let tabs = [warm];
  try {
    await deploy(failure === "delete" ? "disabled" : "server_only");
    const entry = await browser.newPage();
    tabs.push(entry);
    const route = failure === "delete" ? "/login" : "/games/" + id;
    const observed = await entry.goto(origin + route);
    evidence.policy = {
      route,
      status: observed.status(),
      header: observed.headers()["x-hnefatafl-analysis-worker"] ?? null,
    };
    evidence.failure = await pendingFault(old, fault.operation, ["rejected"]);
    await entry.close();
    evidence.beforeWorkerStop = await snapshot(warm);
    assert(
      evidence.beforeWorkerStop.workers.controller?.script === old.url(),
      "An older client must retain its production controller",
    );
    releaseAdmission = await holdAdmission(warm);
    const cdp = await browser.newCDPSession(warm);
    const versions = new Map();
    const history = [];
    evidence.workerProcesses = history;
    cdp.on("ServiceWorker.workerVersionUpdated", ({ versions: updated }) => {
      for (const version of updated) {
        versions.set(version.versionId, version);
        history.push({
          versionId: version.versionId,
          scriptURL: version.scriptURL,
          runningStatus: version.runningStatus,
          targetId: version.targetId ?? null,
        });
      }
    });
    await cdp.send("ServiceWorker.enable");
    const version = await poll(
      () => [...versions.values()].find((item) => item.scriptURL === old.url()),
      Boolean,
      "actual Chromium worker version",
    );
    const timeOrigin = await old.evaluate(() => performance.timeOrigin);
    const observationsBeforeStop = history.length;
    await cdp.send("ServiceWorker.stopWorker", {
      versionId: version.versionId,
    });
    await poll(
      () => history.slice(observationsBeforeStop),
      (items) =>
        items.some(
          (item) =>
            item.versionId === version.versionId &&
            item.runningStatus === "stopped",
        ),
      "Chromium worker execution context has stopped",
    );
    if (versions.get(version.versionId)?.runningStatus !== "running") {
      await cdp.send("ServiceWorker.startWorker", { scopeURL: scope });
    }
    await poll(
      () => versions.get(version.versionId),
      (item) => item?.runningStatus === "running",
      "same service-worker version is running in a new execution context",
    );
    evidence.workerTimeOrigins = await poll(
      async () => {
        const current = browser
          .serviceWorkers()
          .find((worker) => worker.url() === old.url());
        const now = await current
          ?.evaluate(() => performance.timeOrigin)
          .catch(() => null);
        return { old: timeOrigin, restarted: now ?? null };
      },
      (values) => values.restarted !== null && values.restarted !== values.old,
      "fresh worker JavaScript execution context",
    );
    await browser.setOffline(true);
    evidence.restartedStatus = await workerMessage(warm, {
      type: "SHELL_STATUS_REQUEST",
    });
    const offline = await browser.newPage();
    tabs.push(offline);
    evidence.offlineAfterWorkerRestart = await offline
      .goto(origin + "/games/" + id)
      .then((response) => ({
        status: response.status(),
        recovery: response.headers()["x-hnefatafl-offline-recovery"],
      }))
      .catch((error) => ({ error: String(error).split("\n")[0] }));
    evidence.afterWorkerRestart = await snapshot(warm);
    check(
      failure +
        " failure leaves obsolete offline readiness disabled in a restarted worker with its controller retained",
      evidence.restartedStatus?.ready === false &&
        Boolean(evidence.offlineAfterWorkerRestart.error) &&
        evidence.afterWorkerRestart.workers.controller?.script === old.url() &&
        unrelated(evidence.afterWorkerRestart),
    );
    await cdp.detach();
    await offline.close();
    await browser.setOffline(false);
    await deploy();
    const freshId = await createGame();
    const fresh = await openGame(freshId);
    tabs.push(fresh);
    const installingGeneration = Number(startingGeneration) + 1;
    await fresh.evaluate(
      async ({ build, generation }) => {
        const query = new URLSearchParams({
          build,
          generation: String(generation),
        });
        await navigator.serviceWorker.register("/analysis-sw.js?" + query, {
          scope: "/",
          updateViaCache: "none",
        });
      },
      { build: inventory.buildId, generation: installingGeneration },
    );
    evidence.authorizedWhileCleanupWaits = await poll(
      () => storagePolicy(fresh),
      (state) =>
        state &&
        !state.retired &&
        state.generation > Number(startingGeneration),
      "genuine reauthorization while the previous cleanup waits",
    );
    evidence.ownersDuringCutover = await fresh.evaluate(() =>
      navigator.locks.query(),
    );
    await releaseAdmission();
    releaseAdmission = null;
    await fresh.waitForFunction((generation) => {
      const script = navigator.serviceWorker.controller?.scriptURL;
      return (
        script &&
        new URL(script).searchParams.get("generation") === String(generation)
      );
    }, installingGeneration);
    evidence.shellPrepared = await workerMessage(fresh, {
      type: "SHELL_STATUS_REQUEST",
    });
    await warm.close();
    evidence.estimate = await runLocal(fresh, freshId);
    if (
      evidence.estimate.category === "cancelled" ||
      evidence.estimate.code === "analysis_context_stale"
    ) {
      evidence.retriedEstimate = await runLocal(fresh, freshId);
    }
    evidence.reactivated = await snapshot(fresh);
    const refreshedGrant = gameGrant(evidence.reactivated, freshId);
    check(
      failure +
        " retirement cannot remove genuinely reactivated resources and unrelated resources survive",
      evidence.shellPrepared?.ready === true &&
        readiness(evidence.reactivated, "base") &&
        readiness(evidence.reactivated, "recovery") &&
        refreshedGrant?.storageGeneration ===
          evidence.authorizedWhileCleanupWaits.generation &&
        (evidence.retriedEstimate ?? evidence.estimate).ok &&
        evidence.reactivated.localResults > 0 &&
        unrelated(evidence.reactivated),
    );
  } finally {
    await releaseAdmission?.().catch(() => undefined);
    await browser.setOffline(false);
    for (const page of tabs) await page.close().catch(() => undefined);
  }
}

async function retirementAndRepair(evidence) {
  evidence.pressure = {};
  const id = await createGame();
  const warm = await prepareGame(id);
  try {
    await pressureRepair(evidence.pressure, warm, id);
  } finally {
    await warm.close();
  }
  evidence.pending = {};
  await retirementWithPendingOperations(evidence.pending);
  for (const [label, failure] of [
    ["failedDeletion", "delete"],
    ["failedUnregistration", "unregister"],
  ]) {
    evidence[label] = {};
    try {
      await deploy();
      await partialRetirement(evidence[label], failure);
    } catch (error) {
      evidence[label].error = String(error.stack ?? error);
      check(failure + " failure test completed", false);
    }
    await save();
  }
}

function validateProposed(sample) {
  const path = join(root, "spikes/browser_offline/memory_validation.py");
  const evaluation = {
    ...sample,
    identity: {
      application: {
        revision: build.revision,
        dirty: build.dirty,
        fingerprint: build.fingerprint,
      },
      probe: {
        name: PROBE,
        revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
        digests: report.sourceDigests,
        profile: "sustained-memory",
      },
      runtime: { runtime_id: runtimeId ?? null },
      model: {
        publication_id: report.fixture?.model?.publication ?? null,
        sha256: report.fixture?.model?.sha256 ?? null,
      },
      environment: {
        ...report.environment,
        browser: report.environment.browser,
      },
      host: {
        platform: process.platform,
        arch: process.arch,
        cpus: cpus().length,
        available_parallelism: availableParallelism(),
        cpu_model: cpus()[0]?.model ?? null,
        total_memory_bytes: totalmem(),
      },
    },
  };
  const { status, stdout, stderr, error } = spawnSync(
    python,
    [path, "-", "--proposed"],
    {
      encoding: "utf8",
      input: JSON.stringify(evaluation),
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  // A structurally invalid trace returns a decision and exits with status 1.
  if (error || ![0, 1].includes(status) || !stdout) {
    throw new Error(
      "Proposed sustained-memory evaluation failed to run: " +
        (error ?? stderr),
    );
  }
  return { ...JSON.parse(stdout), exitStatus: status };
}

async function memoryScenario(evidence, profile) {
  const { sustainedStorageWorkload } = await import(
    "./browser_analysis_storage_memory.mjs"
  );
  const loadHost = async (page) => {
    await page.goto(origin + "/dashboard");
    await page.waitForFunction(() =>
      Boolean(document.documentElement.dataset.workspace),
    );
  };
  const reauthenticate = async (page) => {
    const finished = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/auth/login" && response.request().method() === "POST");
    await page.getByLabel("Username or email").fill("Odin");
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Log in" }).click();
    const response = await finished;
    assert(response.ok(), "The production login form restores a genuine fixture session");
    session = await response.json();
    await page.waitForFunction(() => Boolean(document.documentElement.dataset.workspace));
    return response.status();
  };
  const assetCache = options["asset-cache"];
  assert(assetCache, "Supply the pinned runtime source with --asset-cache");
  const runtimeCli = (args) =>
    JSON.parse(
      execFileSync(python, args, {
        cwd: release,
        env: { ...process.env, PYTHONPATH: release },
        encoding: "utf8",
        timeout: 180_000,
      }),
    );
  const stageRuntime = () => {
    const args = [
      join(root, "scripts/stage_browser_runtime_identity.py"),
      "--data-dir",
      dataDir,
      "--asset-cache",
      resolve(assetCache),
      "--variant",
      "b",
    ];
    const staged = runtimeCli(args);
    evidence.runtimeStaging = { args, staged };
    return staged.runtime_id;
  };
  const activateRuntime = async (id) => {
    const args = [
      "-m",
      "hnefatafl.browser_runtime",
      "--data-dir",
      dataDir,
      "activate",
      join(dataDir, "browser_runtime", id),
    ];
    const activated = runtimeCli(args);
    await poll(
      () => direct("/api/browser-analysis/availability"),
      (availability) => availability.runtime?.runtime_id === id,
      "genuine runtime identity activation",
    );
    runtimeId = id;
    return { args, identity: activated.runtime_id };
  };
  const dispose = (page) =>
    page.evaluate(async (path) => {
      return (await import(path)).__testing.disposeWithStorageActivity();
    }, integrationPath);
  const cancelAfterWorkerResult = async (page, input) => {
    await page.evaluate(() => {
      globalThis.__analysisProbeHoldResult = true;
    });
    const future = runPrepared(page, input);
    try {
      await page.waitForFunction(
        () =>
          globalThis.__analysisProbeEvents.some(
            (event) => event.type === "heldResult",
          ),
        undefined,
        { timeout: 10_000 },
      );
      await page.evaluate(() => {
        globalThis.__storageProbeCancel();
        globalThis.__analysisProbeReleaseResults();
      });
      return await future;
    } finally {
      await page.evaluate(() => {
        globalThis.__analysisProbeHoldResult = false;
        globalThis.__analysisProbeReleaseResults();
      });
    }
  };
  const expire = async (page, id, input) => {
    const state = await inspectAnalysisState(page);
    const generation = (await storagePolicy(page))?.generation ?? 0;
    const grant = state.grants.find(
      (row) =>
        row.grant.payload.game_id === id &&
        row.grant.payload.runtime_id === runtimeId &&
        row.grant.payload.game_version === input.game.version &&
        row.grant.payload.advisor_revision === input.settings.revision &&
        row.storageGeneration === generation,
    );
    assert(grant, "Use a signed authorization from genuine online preparation");
    await page.evaluate((expiry) => {
      globalThis.__timeBeforeExpiry = {
        now: Date.now,
        checkpoint: localStorage.getItem("hnefatafl-analysis-clock-v1"),
      };
      Date.now = () => expiry + 1000;
    }, grant.expiresAt * 1000);
    await browser.setOffline(true);
    try {
      const result = await runPrepared(page, input);
      return {
        ok: !result.ok && ["unauthorized", "offline"].includes(result.category),
        expiry: grant.expiresAt,
        key: grant.key,
        result,
      };
    } finally {
      await page.evaluate(() => {
        Date.now = globalThis.__timeBeforeExpiry.now;
        const key = "hnefatafl-analysis-clock-v1";
        const value = globalThis.__timeBeforeExpiry.checkpoint;
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
        delete globalThis.__timeBeforeExpiry;
      });
      await browser.setOffline(false);
    }
  };
  const revoke = async (page) => {
    const before = await inspectAnalysisState(page);
    const finished = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/auth/logout" &&
        response.request().method() === "POST",
    );
    await page.getByRole("button", { name: /Account menu for/ }).click();
    await page.getByRole("menuitem", { name: "Log out" }).click();
    const status = (await finished).status();
    await page.getByLabel("Username or email").waitFor();
    const after = await poll(
      () => inspectAnalysisState(page),
      (state) =>
        state.grants.every((row) => row.account !== session.account.id),
      "actual logout grant invalidation",
    );
    return {
      ok: status === 200 && before.grants.length > 0,
      status,
      beforeEpoch: before.epochs,
      afterEpoch: after.epochs,
    };
  };
  const measureCacheWork = async (page) => {
    await page.evaluate(installFaultControls);
  };
  const instrumentedWorkers = new WeakSet();
  const measure = async (page) => {
    const workers = browser
      .serviceWorkers()
      .filter(
        (candidate) => new URL(candidate.url()).pathname === "/analysis-sw.js",
      );
    const [main, serviceWork] = await Promise.all([
      page.evaluate(async () => {
        const estimate = await navigator.storage.estimate();
        const locks = await navigator.locks.query();
        return {
          estimate,
          locks,
          activity: (await globalThis.__storageProbeActivity?.()) ?? null,
          cacheOperations: globalThis.__storageProbe?.cacheOperations ?? null,
        };
      }),
      Promise.all(
        workers.map(async (worker) => {
          try {
            if (!instrumentedWorkers.has(worker)) {
              await worker.evaluate(installFaultControls);
              if (memoryDiagnostics) await worker.evaluate(memoryDiagnostics.observeMemoryIO);
              instrumentedWorkers.add(worker);
            }
            return await worker.evaluate(
              () => globalThis.__storageProbe.cacheOperations,
            );
          } catch {
            return null;
          }
        }),
      ),
    ]);
    const inflight = [...requests.values()].filter(
      (item) =>
        !item.finished &&
        !item.worker &&
        item.path.startsWith("/browser-analysis/runtime/"),
    );
    const activeOwners = main.locks.held.filter(({ name }) =>
      name.includes("analysis-active-runtime"),
    );
    return {
      cache_bytes: main.estimate.usage ?? null,
      cache_storage_bytes: main.estimate.usageDetails?.caches ?? null,
      indexed_db_bytes: main.estimate.usageDetails?.indexedDB ?? null,
      outstanding_downloads: main.activity?.transfers ?? null,
      runtime_network_requests: inflight.length,
      download_reserved_bytes: main.activity?.reservedBytes ?? null,
      outstanding_cache_operations: {
        document: main.cacheOperations,
        worker: serviceWork.includes(null)
          ? null
          : serviceWork.reduce((sum, count) => sum + count, 0),
      },
      runtime_cache_operations: main.activity?.cacheOperations ?? null,
      runtime_reservations: activeOwners.length,
      managed_runtime_instances: main.activity?.managedRuntimeInstances ?? null,
      runtime_admission: main.locks.held.filter(({ name }) =>
        name.includes("runtime-admission"),
      ),
      pending_runtime_admission: main.locks.pending.filter(({ name }) =>
        name.includes("runtime-admission"),
      ),
      sessions: main.activity?.loadedNeuralSessions ?? null,
      runtime_id: main.activity?.runtimeId ?? null,
    };
  };
  await observeServers(evidence, async () => {
    await sustainedStorageWorkload(evidence, profile, {
      activateRuntime,
      cancelAfterWorkerResult,
      check,
      context: () => browser,
      createGame,
      deploy,
      dispose,
      expire,
      localInput,
      loadHost,
      loadReactivatedController,
      measure,
      measureCacheWork,
      observation,
      observeWasm: (options) =>
        wasmCapacity?.observe?.(options) ??
        Promise.resolve({
          available: false,
          reason: "the disposable probe did not attach a WASM capacity observer",
          incomplete: [
            "the disposable probe did not attach a WASM capacity observer",
          ],
        }),
      offlineGame: (id, usePage, observeBeforeResume) =>
        offlineGame(id, true, true, async (page) => {
          usePage(page);
          await loadHost(page);
        }, observeBeforeResume),
      openGame: () => openGame(null),
      pressureRepair,
      reauthenticate,
      revoke,
      runLocal,
      runPrepared,
      runtimeIdentity: () => runtimeId,
      save,
      stageRuntime,
      waitForRetired: (page) =>
        poll(
          () => storagePolicy(page),
          (state) => state?.retired,
          "genuine server-only storage retirement",
        ),
      waitForReactivation,
      validate: (sample) => {
        const path = join(root, "spikes/browser_offline/memory_validation.py");
        const { status, stdout, stderr, error } = spawnSync(
          python,
          [path, "-", "--phase6"],
          {
            encoding: "utf8",
            input: JSON.stringify(sample),
            maxBuffer: 1024 * 1024,
          },
        );
        if (error || ![0, 1, 2].includes(status) || !stdout) {
          throw new Error(
            "Sustained-memory validation failed to run: " + (error ?? stderr),
          );
        }
        const decision = JSON.parse(stdout);
        if (status === 2) blocked = true;
        return { ...decision, exitStatus: status };
      },
    });
  });
  // observeServers populates its counters only after the workload returns.
  if (profile !== "diagnostic") {
    const { warmup_ms, duration_ms, budgets, samples, transitions, sampling,
      work, progress, wasmCapacity, unavailableMetrics, afterDisposal, server } = evidence;
    evidence.proposedAcceptance = validateProposed({
      profile, warmup_ms, duration_ms, budgets, samples, transitions, sampling,
      work, progress, wasmCapacity, unavailable_metrics: unavailableMetrics,
      afterDisposal, server,
    });
  }
  check(
    profile +
      " completes continued local and transition work without optional server computation",
    noOptionalServer(evidence),
  );
}

// Opt-in. Use a disposable fixture prepared with --online-players.
async function completedOnline(evidence) {
  const { request } = await import(
    "../frontend/node_modules/playwright/index.mjs"
  );
  const peers = [];
  async function client(identity, context) {
    if (!context) {
      context = await request.newContext();
      peers.push(context);
    }
    const login = await context.post(origin + "/api/auth/login", {
      headers: { Origin: origin },
      data: { identity, password },
    });
    assert.equal(login.status(), 200, identity + " login");
    const account = await login.json();
    return {
      account,
      async send(path, method = "GET", data, expected = 200) {
        const response = await context.fetch(origin + path, {
          method,
          headers: { Origin: origin, "X-CSRF-Token": account.csrf_token },
          data,
        });
        assert.equal(
          response.status(),
          expected,
          identity +
            " " +
            method +
            " " +
            path +
            " returned " +
            response.status(),
        );
        return response.json();
      },
    };
  }
  try {
    await browser.clearCookies();
    const owner = await client("Archer", browser.request);
    const keeper = await client("Keeper");
    const spectator = await client("Witness");
    const stranger = await client("Stranger");
    session = owner.account;
    const created = await owner.send(
      "/api/online/games",
      "POST",
      {
        request_id: crypto.randomUUID(),
        ruleset: "brandubh",
        side_selection: "attackers",
      },
      201,
    );
    const id = created.game.id;
    const path = "/api/online/games/" + id;
    let { game } = await keeper.send(path + "/join", "POST", { version: 0 });
    assert.notEqual(owner.account.account.id, keeper.account.account.id);
    const observer = await spectator.send(path);
    assert.equal(observer.id, id);
    const grant = (user, expected, revision = 0) =>
      user.send(
        "/api/browser-analysis/offline-grant",
        "POST",
        {
          game_id: id,
          version: game.version,
          cursor: 0,
          revision,
          base_path: "/history/online",
          runtime_id: runtimeId,
        },
        expected,
      );
    await grant(owner, 403);
    await grant(spectator, 404);
    check(
      "Live participants and authenticated spectators cannot obtain grants",
      true,
    );
    for (const [source, target] of [
      [3, 2],
      [17, 16],
      [2, 3],
    ]) {
      const player = game.position.turn === "attackers" ? owner : keeper;
      ({ game } = await player.send(path + "/moves", "POST", {
        source,
        target,
        version: game.version,
      }));
    }
    ({ game } = await keeper.send(path + "/concede", "POST", {
      version: game.version,
    }));
    evidence.game = { id, status: game.status, moves: game.moves.length };
    check(
      "Two authenticated players complete a genuine online replay",
      game.status === "completed" && game.moves.length === 3,
      evidence.game,
    );
    const settings = await owner.send(
      "/api/history/online/" + id + "/analytics",
      "PUT",
      {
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
      },
    );
    await grant(stranger, 404, settings.revision);
    await grant(spectator, 404, settings.revision);
    check(
      "Unrelated accounts and the former spectator remain denied after completion",
      true,
    );
    const url = origin + "/archive?review=online&selected=" + id;
    const review = await browser.newPage();
    await review.goto(url);
    await review.locator(".agent-analysis").waitFor({ state: "attached" });
    const tab = review
      .getByRole("tab", { name: "Analytics" })
      .filter({ visible: true });
    if (await tab.count()) await tab.first().click();
    await estimate(review);
    const prepared = await poll(
      () => inspectAnalysisState(review),
      (stores) =>
        gameGrant({ stores }, id)?.grant.sig &&
        readiness({ stores }, "base") &&
        readiness({ stores }, "recovery"),
      "completed online replay grant and verified assets",
    );
    const signed = gameGrant({ stores: prepared }, id).grant;
    const payload = signed.payload;
    check(
      "Hall of records persists a signed participant grant for this game",
      payload.account_id === owner.account.account.id &&
        payload.base_path === "/history/online" &&
        payload.game_id === id &&
        payload.game_version === game.version &&
        Boolean(signed.sig),
    );
    await stop();
    await launch(true);
    const page = await browser.newPage();
    const response = await page.goto(url);
    await page.locator(".analysis-recovery-board").waitFor();
    check(
      "A cold browser with the server stopped restores the Hall of records route",
      response.headers()["x-hnefatafl-offline-recovery"] === "1" &&
        (await fetch(origin + "/api/health").then(
          () => false,
          () => true,
        )),
    );
    const previous = page.getByRole("button", { name: "Previous position" });
    const next = page.getByRole("button", { name: "Next position" });
    evidence.positions = [];
    for (const move of [next, next, previous]) {
      await move.click();
      await page.getByRole("button", { name: "Analyze this position" }).click();
      await estimate(page);
      const meter = page.locator(".agent-estimate [role=meter]").first();
      const score = await meter.getAttribute("aria-valuenow");
      const position = (await page.locator("main").innerText()).match(
        /Position (\d+) of (\d+)/,
      );
      evidence.positions.push(position?.[1]);
      check(
        "Offline replay shows a board recommendation and score at position " +
          position?.[1],
        score !== null &&
          Number(score) >= 0 &&
          Number(score) <= 100 &&
          (await page.locator(".analysis-hint").isVisible()) &&
          (await page.locator(".board .hint-source").isVisible()) &&
          (await page.locator(".board .hint-target").isVisible()),
      );
    }
    check(
      "Previous and next change the authorized cursor",
      evidence.positions.join(",") === "2,3,2",
      evidence.positions,
    );
    await page.clock.setFixedTime(new Date((payload.expires_at + 1) * 1000));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page
      .getByRole("alert")
      .filter({ hasText: /authorization has ended/i })
      .waitFor();
    check(
      "Expired signed authorization denies the restored board and analysis",
      !(await page.locator(".analysis-recovery-board").count()) &&
        !(await page.locator(".agent-estimate").count()) &&
        !(await page
          .getByRole("button", { name: "Analyze this position" })
          .count()),
    );
    await page.reload();
    await page.getByLabel("Username or email").waitFor();
    check(
      "An expired grant cannot reopen a protected replay after reload",
      !(await page.locator(".analysis-recovery-board").count()),
    );
    check(
      "No optional server analysis requests in the online replay probe",
      !report.requests.some(({ path }) => analysisRequest.test(path)),
    );
  } finally {
    for (const peer of peers) await peer.dispose();
  }
}

const knownGroups = new Map([
  [
    "quota",
    [
      "C1_native_origin_quota",
      "genuine browser quota failure and recovery",
      nativeQuota,
    ],
  ],
  [
    "writes",
    [
      "C2_persistent_writes",
      "controlled persistent write failures",
      controlledWrites,
    ],
  ],
  [
    "eviction",
    [
      "C3_missing_resources",
      "intentional removal from actual browser storage",
      missingResources,
    ],
  ],
  [
    "restart",
    [
      "C4_interrupted_preparation",
      "genuine interrupted operations and browser process restart",
      interruptedPreparation,
    ],
  ],
  [
    "retirement",
    [
      "C5_policy_retirement_and_pressure",
      "native pressure, controlled retirement faults and genuine policy changes",
      retirementAndRepair,
    ],
  ],
]);

try {
  profile = await prepareProbeDirectory({ probe: PROBE, role: "profile" });
  control = await prepareProbeDirectory({ probe: PROBE, role: "control" });
  assertDistinctDirectories(profile.path, "profile", dataDir, "fixture");
  assertDistinctDirectories(
    control.path,
    "control directory",
    dataDir,
    "fixture",
  );
  await deploy();
  await launch();
  await login();
  const groups = options.groups?.split(",") ?? [...knownGroups.keys()];
  if (groups.includes("completed-online")) {
    assert.equal(groups.length, 1, "The completed-online probe owns its fixture and server");
    knownGroups.set("completed-online", ["TT08", "completed online replay", completedOnline]);
  }
  knownGroups.set("policy-storage", [
    "MM01_MM02_storage_policy",
    "controlled policy-read failure and genuine durable retirement",
    async (evidence) => {
      const name = "browser_analysis_policy_resilience.mjs";
      report.sourceDigests[name] = digest(
        await readFile(join(root, "scripts", name)),
      );
      const { verifyStoragePolicyResilience } = await import(
        "./browser_analysis_policy_resilience.mjs"
      );
      await verifyStoragePolicyResilience(evidence, {
        buildId: inventory.buildId,
        check,
        context: () => browser,
        createGame,
        currentWorker,
        deploy,
        direct,
        ensureController,
        loadReactivatedController,
        localInput,
        noOptionalServer,
        observeServers,
        openGame,
        origin,
        poll,
        runLocal,
        runPrepared,
        snapshot,
        storagePolicy,
        waitForReactivation,
        workerMessage,
      });
    },
  ]);
  knownGroups.set("deletion", [
    "C5_failed_deletion",
    "controlled cache deletion failure with a genuine retired-controller restart",
    (evidence) => partialRetirement(evidence, "delete"),
  ]);
  knownGroups.set("unregister", [
    "C5_failed_unregistration",
    "controlled unregistration failure with a genuine retired-controller restart",
    (evidence) => partialRetirement(evidence, "unregister"),
  ]);
  for (const minutes of [10, 30]) {
    const profile = "sustained-" + minutes + "m";
    knownGroups.set("memory-" + minutes + "m", [
      "D_" + profile,
      "sustained production lifecycle workload",
      (evidence) => memoryScenario(evidence, profile),
    ]);
  }
  knownGroups.set("memory-diagnostic", [
    "NN01_memory_diagnostic",
    "focused renderer and allocation diagnostics for the production lifecycle",
    (evidence) => memoryScenario(evidence, "diagnostic"),
  ]);
  knownGroups.set("ui", [
    "D_recovery_ui",
    "production recovery appearance and accessibility matrix",
    async (evidence) => {
      const { inspectProductionRecoveryUI } = await import(
        "./browser_analysis_storage_ui.mjs"
      );
      await inspectProductionRecoveryUI(evidence, {
        check,
        context: () => browser,
        createGame,
        deploy,
        ensureController,
        estimate,
        launch,
        login,
        noOptionalServer,
        observeServers,
        offlineGame: (id) => offlineGame(id, true, true),
        openGame,
        origin,
        output: options["ui-output"],
        prepareGame,
        readGrants: async (page) => (await inspectAnalysisState(page)).grants,
        selectAnalytics,
        stop,
      });
      await missingResources(
        (evidence.missingAndRepaired = {}),
        "mandatory-shell-chunk",
      );
      await interruptedPreparation(
        (evidence.interrupted = {}),
        "offline-grant",
      );
    },
  ]);
  if (groups.some((group) => group.startsWith("memory-"))) {
    for (const path of [
      "scripts/browser_analysis_storage_memory.mjs",
      "scripts/browser_analysis_memory_diagnostics.mjs",
      "scripts/browser_analysis_wasm_capacity.mjs",
      "spikes/browser_offline/memory_validation.py",
      "spikes/browser_offline/memory_acceptance_v2.py",
    ]) {
      report.sourceDigests[path] = digest(await readFile(join(root, path)));
    }
  }
  if (groups.includes("ui")) {
    for (const relativePath of [
      "frontend/tests/documentation-screenshot.mjs",
      "scripts/browser_analysis_policy_resilience.mjs",
      "scripts/browser_analysis_storage_ui.mjs",
    ])
      report.sourceDigests[relativePath] = digest(
        await readFile(join(root, relativePath)),
      );
  }
  for (const group of groups) {
    assert(knownGroups.has(group), "Unknown scenario group " + group);
    await scenario(...knownGroups.get(group));
  }
} catch (error) {
  report.error = String(error.stack ?? error);
  log(report.error);
  process.exitCode = 1;
} finally {
  await wasmCapacity?.close().catch(() => undefined);
  await browser?.close();
  await stop();
  try {
    await Promise.all(
      [profile, control]
        .filter(Boolean)
        .map((handle) => removeProbeDirectory(handle, PROBE)),
    );
  } finally {
    await save();
  }
}
if (report.checks.some((result) => !result.passed)) process.exitCode = 1;
else if (blocked && !process.exitCode) process.exitCode = 2;
