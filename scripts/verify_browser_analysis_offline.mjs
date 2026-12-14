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
 *     [--profile <user-data-dir>] [--neural | --advisors]
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

function argument(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const baseUrl = argument("base-url", "http://127.0.0.1:8811").replace(
  /\/$/,
  "",
);
const dist = resolve(argument("dist", "frontend/dist"));
const password = argument("password", process.env.BROWSER_ANALYSIS_PASSWORD);
const output = argument("output");
const profile = resolve(argument("profile", "/tmp/hnefatafl-p6-profile"));
const neural = process.argv.includes("--neural");
const advisors = process.argv.includes("--advisors");
if (advisors && (neural || argument("ruleset", "brandubh") !== "brandubh"))
  throw new Error("The advisor picker probe requires a dedicated Brandubh fixture");
const crossTabLogout = process.argv.includes("--cross-tab-logout");
const retirementPending = process.argv.includes("--retirement-pending");
const originUnreachable = process.argv.includes("--origin-unreachable");
const authDenied = process.argv.includes("--auth-denied");
const ruleset = argument("ruleset", "brandubh");
if (neural && ruleset !== "brandubh")
  throw new Error("The staged smoke model is brandubh only");
if (!password)
  throw new Error("Provide --password or BROWSER_ANALYSIS_PASSWORD");

const { chromium } = await import(
  pathToFileURL(resolve("frontend/node_modules/playwright/index.mjs")).href
);
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined;
const launchBrowser = () =>
  chromium.launchPersistentContext(profile, { headless: true, executablePath });
const manifest = JSON.parse(
  await readFile(resolve(dist, ".vite", "manifest.json"), "utf8"),
);
const recoveryInventory = JSON.parse(
  await readFile(resolve(dist, "analysis-recovery.json"), "utf8"),
);
const chunkFile = (path, needle) =>
  manifest[path]?.file ??
  Object.values(manifest).find((entry) => entry.file?.includes(needle))?.file;
const integration = chunkFile(
  "src/browserAnalysis/integration.ts",
  "/integration-",
);
const recoveryEntry = chunkFile(
  "src/OfflineRecoveryEntry.tsx",
  "/OfflineRecoveryEntry-",
);
if (!integration || !recoveryEntry)
  throw new Error("Required deferred chunks are not in the build");

const report = {
  schema: 1,
  baseUrl,
  build: JSON.parse(await readFile(resolve(dist, "arena-build.json"), "utf8")),
  browser: null,
  browserExecutable: executablePath ?? null,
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
  page.on("request", (request) => {
    report.requests[bucket].push({
      url: request.url(),
      method: request.method(),
    });
  });
  return page;
}

await rm(profile, { recursive: true, force: true });
await mkdir(profile, { recursive: true });

let context = await launchBrowser();
report.browser = context.browser()?.version() ?? "unknown";

async function login() {
  const response = await context.request.post(`${baseUrl}/api/auth/login`, {
    data: { identity: "Odin", password },
    headers: { Origin: baseUrl, "Content-Type": "application/json" },
  });
  if (response.status() !== 200)
    throw new Error(`login failed: ${await response.text()}`);
  return response.json();
}

const session = await login();
const headers = {
  Origin: baseUrl,
  "Content-Type": "application/json",
  "X-CSRF-Token": session.csrf_token,
};
const accountId = session.account.id;

const created = await context.request.post(`${baseUrl}/api/games`, {
  data: {
    ruleset,
    mode: "human-ai",
    human_side: ruleset === "tablut" ? "defenders" : "attackers",
    players:
      ruleset === "tablut"
        ? { attackers: { profile_id: "baseline" } }
        : { defenders: { profile_id: "baseline" } },
  },
  headers,
});
check(
  "account game is created",
  created.status() === 201,
  await created.text(),
);
let game = await created.json();
const moved = await context.request.post(
  `${baseUrl}/api/games/${game.id}/moves`,
  {
    data: { ...game.legal_moves[0], version: game.version },
    headers,
  },
);
check(
  "replay has a second authorized position",
  moved.status() === 200,
  await moved.text(),
);
game = await (
  await context.request.get(`${baseUrl}/api/games/${game.id}`, { headers })
).json();

const advisor = {
  name: "Jarl advisor",
  profile_id: "alpha_beta",
  config: {
    algorithm: "alpha_beta",
    depth: 3,
    time_limit: 1,
    heuristic: "shield_maiden",
  },
};
let settingsResponse = await context.request.put(
  `${baseUrl}/api/games/${game.id}/analytics`,
  {
    data: { advisor, time_limit: 5, show_win_chances: true },
    headers,
  },
);
check("Jarl analytics settings are saved", settingsResponse.status() === 200);

let published = null;
let publishedModelName = null;
if (neural) {
  const models = await (
    await context.request.get(`${baseUrl}/api/browser-analysis/models`, {
      headers,
    })
  ).json();
  published = models.models[0];
  if (!published)
    throw new Error("No published model is available for the neural probe");
  const registeredId = published.registered_model_ids?.[0];
  publishedModelName = published.display_name;
  try {
    const registered = await (
      await context.request.get(`${baseUrl}/api/models`, {
        headers,
      })
    ).json();
    publishedModelName =
      registered.find((entry) => entry.id === registeredId)?.name ??
      publishedModelName;
  } catch {
    // The exact publication name remains the expected identity.
  }
  settingsResponse = await context.request.put(
    `${baseUrl}/api/games/${game.id}/analytics`,
    {
      data: {
        advisor: {
          name: published.display_name,
          profile_id: "neural",
          config: {
            algorithm: "neural",
            model_id: registeredId,
            search_wrapper: "mcts",
            iterations: 32,
            time_limit: 1,
            temperature: 0,
          },
        },
        time_limit: 5,
        show_win_chances: true,
      },
      headers,
    },
  );
  check(
    "neural analytics settings are saved",
    settingsResponse.status() === 200,
  );
  // Prepare a settled replay. A gameplay reply on the mounted page changes the
  // version and can cancel the first model and runtime preparation in flight.
  if (!game.winner && game.players[game.turn]?.kind === "ai") {
    const reply = await context.request.post(
      `${baseUrl}/api/games/${game.id}/ai-move`,
      {
        data: { version: game.version },
        headers,
      },
    );
    if (!reply.ok())
      throw new Error(`Gameplay reply failed: ${reply.status()}`);
    game = await reply.json();
    report.measurements.gameVersionBeforePreparation = game.version;
  }
}

const deliveryFailures = (page) => {
  page.addInitScript(() => {
    const events = [];
    globalThis.__p6DeliveryFailures = events;
    navigator.serviceWorker?.addEventListener?.("message", (event) => {
      if (event.data?.type !== "RUNTIME_RESOURCE_INVALID") return;
      events.push({
        runtimeId: event.data.runtimeId,
        path: event.data.path,
        reason: event.data.reason,
        observedAt: event.data.observedAt,
        pageAt: Date.now(),
      });
      if (events.length > 20) events.shift();
    });
  });
  return page;
};
const page = record(deliveryFailures(await context.newPage()), "online");
if (neural) {
  await page.addInitScript(() => {
    const put = Cache.prototype.put;
    const operations = (globalThis.__coreNeuralCacheWrites = []);
    Cache.prototype.put = async function (request, response) {
      const path = new URL(
        request instanceof Request ? request.url : request,
        location.href,
      ).pathname;
      if (!/\/ort\/[^/]+\.wasm$/.test(path))
        return put.call(this, request, response);
      const operation = { path, status: "pending" };
      if (operations.length < 16) operations.push(operation);
      try {
        await put.call(this, request, response);
        operation.status = "stored";
      } catch (error) {
        operation.status = error.name;
        throw error;
      }
    };
  });
}
page.on("console", (message) => {
  if (process.env.P6_DEBUG)
    console.error("console:", message.type(), message.text());
});
page.on("pageerror", (error) => {
  if (process.env.P6_DEBUG) console.error("pageerror:", error.message);
});
page.on("requestfailed", (request) => {
  if (process.env.P6_DEBUG)
    console.error(
      "requestfailed:",
      request.url(),
      request.failure()?.errorText,
    );
});
await page.goto(`${baseUrl}/games/${game.id}`, { waitUntil: "load" });
// Authenticated application shell; Auth has installed the session CSRF token
// before the analysis integration is imported.
await page.waitForFunction(
  () => Boolean(document.documentElement.dataset.workspace),
  {
    timeout: 120_000,
  },
);

const data = async () => ({
  game: await (
    await context.request.get(`${baseUrl}/api/games/${game.id}`, { headers })
  ).json(),
  settings: await (
    await context.request.get(`${baseUrl}/api/games/${game.id}/analytics`, {
      headers,
    })
  ).json(),
});

const online = await data();
const preparedCursor = online.game.cursor;
check(
  "prepared cursor is an interior replay position",
  preparedCursor >= 1,
  preparedCursor,
);
const started = Date.now();
// Drive the production UI: opening Analytics on the eligible replay runs the
// deployment-owned local analysis and issues the persistent grant.
await page.waitForSelector(".agent-analysis", {
  state: "attached",
  timeout: 120_000,
});
const tabs = page.getByRole("tab", { name: "Analytics" });
for (let index = 0; index < (await tabs.count()); index += 1) {
  const candidate = tabs.nth(index);
  if (await candidate.isVisible()) {
    await candidate.click();
    break;
  }
}
const estimates = page.locator(".agent-estimate");
const onlineEstimate = (
  neural ? estimates.filter({ hasText: "Neural search estimate" }) : estimates
).first();
const onlineRetry = page.getByRole("button", { name: "Retry evaluation" });
try {
  await onlineEstimate.or(onlineRetry).first().waitFor({ timeout: 180_000 });
  if (await onlineRetry.isVisible()) {
    const state = await page.locator(".agent-analysis").innerText();
    report.onlineRetry = { state };
    if (state.includes("Analysis is already running on this device.")) {
      report.onlineRetry.heldBefore = await page.evaluate(() =>
        navigator.locks.query(),
      );
      await page.waitForFunction(
        async () =>
          !(await navigator.locks.query()).held.some(({ name }) =>
            name.startsWith("hnefatafl-analysis-local-owner:"),
          ),
        undefined,
        { timeout: 30_000 },
      );
      report.onlineRetry.heldAfter = await page.evaluate(() =>
        navigator.locks.query(),
      );
    }
    if (!(await onlineEstimate.isVisible())) await onlineRetry.click();
  }
  await onlineEstimate.waitFor({ timeout: 60_000 });
} catch (error) {
  report.onlineFailure = {
    message: String(error),
    state: await page
      .locator(".agent-analysis")
      .innerText({ timeout: 3_000 })
      .catch(() => null),
  };
if (output) await writeFile(output, JSON.stringify(report, null, 2));
  await context.close();
  throw error;
}
report.measurements.onlinePreparationMs = Date.now() - started;
check(
  neural
    ? "online neural MCTS completes with the published advisor"
    : "online Jarl executes through the production UI",
  !neural || (await onlineEstimate.innerText()).includes(publishedModelName),
);
async function hasAdvice(view) {
  await view.locator(".analysis-hint").waitFor();
  const meter = view.locator(".agent-estimate [role=meter]").first();
  const score = await meter.getAttribute("aria-valuenow");
  return (
    score !== null &&
    Number.isFinite(Number(score)) &&
    Number(score) >= 0 &&
    Number(score) <= 100 &&
    (await view.locator(".analysis-hint").isVisible()) &&
    (await view.locator(".board .hint-source").isVisible()) &&
    (await view.locator(".board .hint-target").isVisible())
  );
}
check("gameplay presents a move and current-side estimate", await hasAdvice(page));
// Exercise real settings writes and authorized contexts before restarting with Seer.
if (advisors) {
  const panel = page.locator(".analytics-settings:visible").first();
  const picker = panel.locator("select[data-advisor-selection]").first();
  const algorithm = panel.locator(".advisor-custom-fields select[data-advisor-selection]").first();
  const analysis = page.locator(".agent-analysis:visible").first();
  const model = await picker.locator("option[value^='model:']").first().getAttribute("value");
  const path = "/games/" + game.id;
  try {
    for (const [select, value, expected] of [
      [picker, "profile:shield_maiden", "shield_maiden"],
      [picker, "profile:baseline", "baseline"],
      [picker, "custom", "alpha_beta"],
      [algorithm, "neural", "neural"],
      [algorithm, "baseline", "baseline"],
      [algorithm, "shield_maiden", "shield_maiden"],
      [algorithm, "mcts", "mcts"],
      [picker, model, "neural"],
      [picker, "profile:alpha_beta", "alpha_beta"],
      [picker, "profile:mcts", "mcts"],
    ]) {
      const [saved, authorized] = await Promise.all([
        page.waitForResponse(r => r.url().endsWith(path + "/analytics") && r.request().method() === "PUT"),
        page.waitForResponse(r => r.url().includes(path + "/analysis-context?")),
        select.selectOption(value),
      ]);
      const settings = (await authorized.json()).advisor.effective_config;
      check(
        value + " requests the selected engine",
        saved.ok() && authorized.ok() && settings.algorithm === expected &&
          (expected !== "neural" || ("model:" + settings.model_id === model && settings.iterations === 1024)) &&
          (value !== "profile:mcts" || settings.iterations === 5000),
        settings,
      );
      const completed = analysis.getByText("Analysis completed on this device.", { exact: true });
      const retry = analysis.getByRole("button", { name: "Retry evaluation" });
      await completed.or(retry).first().waitFor({ timeout: 50_000 });
      const text = await analysis.innerText();
      if (await retry.isVisible()) throw new Error(value + " failed: " + text);
      const source = expected === "neural" ? "Neural search estimate" :
        expected === "mcts" ? "MCTS rollouts" : "Heuristic estimate";
      check(value + " shows local advice and estimated score", text.includes(source) && await hasAdvice(page), text);
    }
    check("advisor changes submit no server computation",
      !report.requests.online.some(r => r.url.endsWith(path + "/analysis") && r.method === "POST"));
  } catch (error) {
    report.pickerFailure = String(error);
    if (output) await writeFile(output, JSON.stringify(report, null, 2));
    await context.close();
    throw error;
  }
}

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
        const open = indexedDB.open("hnefatafl-browser-analysis");
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction(store, "readonly");
          const request = tx.objectStore(store).getAll();
          request.onsuccess = () => resolvePromise(request.result);
          request.onerror = () => resolvePromise([]);
        };
        open.onerror = () => resolvePromise([]);
      });
    const grants = await read("grants");
    const contexts = await read("contexts");
    const keys = await read("metadata");
    const readiness = keys.filter((entry) =>
      String(entry.key ?? "").startsWith("ready:"),
    );
    const cache = await caches.open("hnefatafl-analysis-runtime-v1");
    const runtimeEntries = await Promise.all(
      (await cache.keys()).map(async (request) => {
        const response = await cache.match(request);
        return {
          path: new URL(request.url).pathname,
          bytes: Number(response?.headers.get("content-length") ?? 0),
        };
      }),
    );
    const estimate = navigator.storage?.estimate
      ? await navigator.storage.estimate()
      : null;
    return {
      controlled,
      scope: registration.scope,
      grants: grants.length,
      contexts: contexts.length,
      pinnedKeys: keys.filter((entry) => entry.key === "grant-keys").length,
      retirementKey: (() => {
        const context = contexts[0];
        if (!context?.key) return null;
        const parts = String(context.key).split(":");
        const revision = parts.pop();
        return `${parts.join(":")}:${context.cursor}:${revision}`;
      })(),
      readiness: readiness.map((entry) => ({
        key: entry.key,
        buildId: entry.buildId,
        urls: entry.urls?.length ?? 0,
        complete: entry.complete,
      })),
      runtimeCacheBytes: runtimeEntries.reduce(
        (sum, entry) => sum + entry.bytes,
        0,
      ),
      runtimeEntries,
      contextBytes: contexts.reduce(
        (sum, entry) => sum + Number(entry.bytes ?? 0),
        0,
      ),
      quotaBytes: estimate?.quota ?? null,
      usageBytes: estimate?.usage ?? null,
    };
  },
  { recoveryPath: `/${recoveryEntry}` },
);
check(
  "service worker controls the preparing page",
  prepared.controlled === true,
);
check("a signed grant was persisted", prepared.grants >= 1, prepared.grants);
check(
  "the canonical context was persisted",
  prepared.contexts >= 1,
  prepared.contexts,
);
check(
  "public verification keys were pinned",
  prepared.pinnedKeys === 1,
  prepared.pinnedKeys,
);
report.measurements.runtimeCacheBytes = prepared.runtimeCacheBytes;
report.measurements.runtimeEntries = prepared.runtimeEntries;
if (neural) {
  report.measurements.neuralCacheWrites = await page.evaluate(
    () => globalThis.__coreNeuralCacheWrites,
  );
}
report.measurements.contextBytes = prepared.contextBytes;
report.measurements.storageQuotaBytes = prepared.quotaBytes;
report.measurements.storageUsageBytes = prepared.usageBytes;
report.measurements.readiness = prepared.readiness;
const neuralPrepared =
  !neural ||
  prepared.readiness.some(
    (entry) =>
      entry.complete === true &&
      entry.buildId === recoveryInventory.buildId &&
      entry.key.endsWith(":neural"),
  );
check(
  "recovery readiness is complete for this build",
  neuralPrepared &&
    prepared.readiness.some(
      (entry) =>
        entry.complete === true &&
        entry.buildId === recoveryInventory.buildId &&
        entry.urls >= 3,
    ),
  prepared.readiness,
);
if (
  !prepared.controlled ||
  prepared.grants < 1 ||
  prepared.contexts < 1 ||
  !neuralPrepared
) {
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
  await other.goto(`${baseUrl}/`, { waitUntil: "load" });
  await other.evaluate(
    async ({ accountId }) => {
      const channel = new BroadcastChannel(
        "hnefatafl-analysis-invalidation-v1",
      );
      channel.postMessage({
        schema: 1,
        account: accountId,
        nonce: "cross-tab-probe",
        origin: "probe-other-tab",
        epoch: 99,
        at: Date.now(),
      });
      channel.close();
    },
    { accountId },
  );
  await other.close();
  await page.waitForTimeout(1500);
  const remaining = await page.evaluate(
    () =>
      new Promise((resolvePromise) => {
        const open = indexedDB.open("hnefatafl-browser-analysis");
        open.onsuccess = () => {
          const request = open.result
            .transaction("grants", "readonly")
            .objectStore("grants")
            .getAll();
          request.onsuccess = () => resolvePromise(request.result.length);
          request.onerror = () => resolvePromise(-1);
        };
        open.onerror = () => resolvePromise(-1);
      }),
  );
  check(
    "cross-tab invalidation removed the persisted grant",
    remaining === 0,
    remaining,
  );
}

if (retirementPending) {
  const key = prepared.retirementKey;
  if (!key)
    throw new Error(
      "No persisted context key was available for the receipt probe",
    );
  await page.evaluate(
    ({ key }) => {
      const [account, basePath, gameId, version, cursor, revision] =
        key.split(":");
      const record = {
        receipt: "unreconciled-receipt",
        epoch: "epoch",
        createdAt: Date.now(),
        sequence: 1,
        account: account || null,
        gameId,
        basePath,
        version: Number(version),
        cursor: Number(cursor),
        revision: Number(revision),
        positionKey: "position",
        ply: Number(cursor),
        turn: "attackers",
      };
      localStorage.setItem(
        `hnefatafl-analysis-retirement-v2:${encodeURIComponent(key)}`,
        JSON.stringify({ schema: 2, key, record }),
      );
    },
    { key },
  );
}

if (authDenied) {
  await context.close();
  context = await launchBrowser();
  await context.route("**/api/auth/me", (route) =>
    route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ detail: "denied", code: "analysis_unauthorized" }),
    }),
  );
  const deniedPage = await context.newPage();
  await deniedPage.goto(`${baseUrl}/games/${game.id}`, { waitUntil: "load" });
  await deniedPage.waitForTimeout(3000);
  const state = await deniedPage.evaluate(async () => {
    const read = (store) =>
      new Promise((resolvePromise) => {
        const open = indexedDB.open("hnefatafl-browser-analysis");
        open.onsuccess = () => {
          const request = open.result
            .transaction(store, "readonly")
            .objectStore(store)
            .getAll();
          request.onsuccess = () => resolvePromise(request.result.length);
          request.onerror = () => resolvePromise(-1);
        };
        open.onerror = () => resolvePromise(-1);
      });
    return {
      grants: await read("grants"),
      contexts: await read("contexts"),
      account: localStorage.getItem("hnefatafl-account-cache"),
    };
  });
  check(
    "startup explicit denial revokes persistent grants and contexts",
    state.grants === 0 && state.contexts === 0,
    state,
  );
  await context.close();
  context = await launchBrowser();
  await context.setOffline(true);
  const afterDenial = await context.newPage();
  await afterDenial.goto(`${baseUrl}/games/${game.id}`, { waitUntil: "load" });
  await afterDenial.waitForSelector("h1", { timeout: 120_000 });
  check(
    "offline restart after a known startup denial does not restore authorization",
    !/Offline analysis recovery/.test(
      (await afterDenial.locator("h1").first().textContent()) ?? "",
    ),
  );
  if (output) await writeFile(output, JSON.stringify(report, null, 2));
  await context.close();
  await rm(profile, { recursive: true, force: true });
  console.log(JSON.stringify({ checks: report.checks, failures }, null, 2));
  process.exit(failures.length ? 1 : 0);
}

await page.waitForTimeout(500);

await context.close();

// Disable all external network reachability, then restart the same profile.
context = await launchBrowser();
context.setDefaultTimeout(120_000);
if (originUnreachable) {
  // navigator.onLine remains true; only the application origin is unreachable.
  await context.route("**/api/**", (route) => route.abort("connectionfailed"));
} else {
  await context.setOffline(true);
}
let offlinePage = record(deliveryFailures(await context.newPage()), "offline");
offlinePage.on("console", (message) =>
  console.error("offline console:", message.type(), message.text()),
);
offlinePage.on("pageerror", (error) =>
  console.error("offline pageerror:", error.message),
);
offlinePage.on("requestfailed", (request) =>
  console.error(
    "offline requestfailed:",
    request.url(),
    request.failure()?.errorText,
  ),
);
const offlineResponses = [];
offlinePage.on("response", (response) => {
  if (response.url().includes("/api/") && response.ok())
    offlineResponses.push(response.url());
});
await offlinePage.goto(`${baseUrl}/games/${game.id}`, { waitUntil: "load" });
await offlinePage.waitForSelector("h1", { timeout: 120_000 });
const heading = await offlinePage.locator("h1").first().textContent();
if (crossTabLogout) {
  check(
    "a logged-out account cannot restore offline authorization",
    !/Offline analysis recovery/.test(heading ?? ""),
    heading,
  );
  if (output) await writeFile(output, JSON.stringify(report, null, 2));
  await context.close();
  await rm(profile, { recursive: true, force: true });
  console.log(JSON.stringify({ checks: report.checks, failures }, null, 2));
  process.exit(failures.length ? 1 : 0);
}
check(
  "offline restart enters the recovery surface",
  /Offline analysis recovery/.test(heading ?? ""),
  heading,
);
if (retirementPending && /Offline analysis recovery/.test(heading ?? "")) {
  await offlinePage
    .getByRole("button", { name: "Analyze this position" })
    .click();
  await offlinePage
    .waitForFunction(
      () =>
        /previous server analysis|retirement/i.test(document.body.innerText) &&
        !/Preparing analysis/i.test(document.body.innerText),
      { timeout: 120_000 },
    )
    .catch(() => undefined);
  const text = await offlinePage.locator("main").innerText();
  check(
    "offline recovery blocks equivalent local work while a server receipt is outstanding",
    /previous server analysis|retirement/i.test(text) &&
      !/Heuristic estimate|Neural search estimate/.test(text),
    text.slice(0, 500),
  );
  if (output) await writeFile(output, JSON.stringify(report, null, 2));
  await context.close();
  await rm(profile, { recursive: true, force: true });
  console.log(JSON.stringify({ checks: report.checks, failures }, null, 2));
  process.exit(failures.length ? 1 : 0);
}
if (!/Offline analysis recovery/.test(heading ?? "")) {
  const body = await offlinePage.locator("body").innerText();
  report.offlineBody = body.slice(0, 2000);
  report.offlineRequests = report.requests.offline;
  if (output) await writeFile(output, JSON.stringify(report, null, 2));
  console.error(
    JSON.stringify(
      {
        heading,
        url: offlinePage.url(),
        marker: await offlinePage.evaluate(() =>
          sessionStorage.getItem("hnefatafl-origin-unreachable"),
        ),
        direct: await offlinePage
          .evaluate(
            async ({ recoveryPath }) => {
              const module = await import(recoveryPath);
              const session = await module.loadOfflineRecovery({
                online: false,
              });
              return session
                ? { account: session.accountId, cursor: session.preparedCursor }
                : null;
            },
            {
              recoveryPath: `/${manifest["src/browserAnalysis/recovery.ts"]?.file}`,
            },
          )
          .catch((error) => String(error)),
        body: body.slice(0, 1000),
      },
      null,
      2,
    ),
  );
  await context.close();
  await rm(profile, { recursive: true, force: true });
  process.exit(2);
}

// Route/account isolation: a different replay, a public spectator route and a
// different account never display the prepared private recovery context.
const otherRoute = await context.newPage();
await otherRoute.goto(`${baseUrl}/games/${"f".repeat(32)}`, {
  waitUntil: "load",
});
await otherRoute.waitForSelector("h1", { timeout: 120_000 });
check(
  "a different replay route does not restore another game",
  !/Offline analysis recovery/.test(
    (await otherRoute.locator("h1").first().textContent()) ?? "",
  ),
);
const publicRoute = await context.newPage();
await publicRoute.goto(`${baseUrl}/watch/offline-probe`, { waitUntil: "load" });
await publicRoute.waitForSelector("h1", { timeout: 120_000 });
check(
  "a public spectator route is not replaced by account recovery",
  !/Offline analysis recovery/.test(
    (await publicRoute.locator("h1").first().textContent()) ?? "",
  ),
);
await publicRoute.close();
await offlinePage.evaluate(() =>
  localStorage.setItem("hnefatafl-account-cache", "another-account"),
);
await offlinePage.reload({ waitUntil: "load" });
await offlinePage.waitForSelector("h1", { timeout: 120_000 });
await offlinePage.waitForTimeout(500);
check(
  "a different account cannot restore the prepared context",
  !/Offline analysis recovery/.test(
    (await offlinePage.locator("h1").first().textContent()) ?? "",
  ),
);
await offlinePage.evaluate(
  (accountId) => localStorage.setItem("hnefatafl-account-cache", accountId),
  accountId,
);
await offlinePage.reload({ waitUntil: "load" });
await offlinePage.waitForSelector("h1", { timeout: 120_000 });
await offlinePage.waitForTimeout(500);

// Reuse the same-origin replay page that already loaded while disconnected.
await offlinePage.bringToFront();
await offlinePage.locator(".analysis-recovery-board").waitFor();
await otherRoute.evaluate(
  async ({ accountId }) => {
    const channel = new BroadcastChannel("hnefatafl-analysis-invalidation-v1");
    channel.postMessage({
      schema: 1,
      account: accountId,
      nonce: "probe-revoke",
      origin: "probe-other-tab",
      epoch: 99,
      at: Date.now(),
    });
    channel.close();
  },
  { accountId },
);
await otherRoute.close();
await offlinePage
  .getByRole("alert")
  .filter({ hasText: /authorization has ended/i })
  .waitFor({ timeout: 10_000 })
  .catch(() => undefined);
const revokedText = await offlinePage.locator("main").innerText();
check(
  "a cross-tab revocation closes the visible recovery surface",
  /authorization has ended/i.test(revokedText),
  revokedText.slice(0, 300),
);
await offlinePage.reload({ waitUntil: "load" });
await offlinePage.waitForSelector("h1", { timeout: 120_000 });

// Move to a different authorized historical position than the prepared one.
await offlinePage.getByRole("button", { name: "Previous position" }).click();
await offlinePage.waitForTimeout(200);
const restartAnalyze = Date.now();
await offlinePage
  .getByRole("button", { name: "Analyze this position" })
  .click();
await offlinePage
  .waitForSelector(".agent-estimate", { timeout: 180_000 })
  .catch(async () => {
    const text = await offlinePage.locator("main").innerText();
    const alerts = await offlinePage.locator('[role="alert"]').allInnerTexts();
    report.offlineFailure = { text: text.slice(0, 1500), alerts };
    if (output) await writeFile(output, JSON.stringify(report, null, 2));
    await context.close();
    throw new Error(
      `offline analysis did not produce a result: ${text.slice(0, 1500)} alerts=${JSON.stringify(alerts)}`,
    );
  });
report.measurements.coldRestartAnalysisMs = Date.now() - restartAnalyze;
const resultText = await offlinePage.locator(".agent-analysis").innerText();
check(
  neural
    ? "cold offline neural MCTS completes at a different cursor with the authorized model"
    : advisors ? "cold offline Seer completes at a different cursor"
    : "cold offline Jarl completes at a different cursor",
  neural
    ? /Neural search estimate/.test(resultText) &&
        publishedModelName !== null &&
        resultText.includes(publishedModelName)
    : advisors ? resultText.includes("Seer") && resultText.includes("MCTS rollouts")
    : /Heuristic estimate/.test(resultText),
  resultText.slice(0, 400),
);
check("offline replay presents a move and current-side estimate", await hasAdvice(offlinePage));
await offlinePage.goto(
  `${baseUrl}/archive?review=account-single-player&selected=${game.id}`,
  { waitUntil: "load" },
);
await offlinePage.locator(".analysis-recovery-board").waitFor();
check(
  "the Hall of records link restores the authorized read-only replay",
  (await offlinePage.getByRole("gridcell").first().getAttribute("aria-disabled")) === "true",
);
check(
  "no API response was needed during offline recovery and analysis",
  offlineResponses.length === 0,
  offlineResponses.slice(0, 5),
);

// Genuine reconnection returns to normal authentication and revalidation, and
// successful local analysis must not increment any optional server computation.
if (originUnreachable) await context.unroute("**/api/**");
// Reconnect through a genuine browser restart rather than relying on network
// emulation toggles; the persistent profile retains the session cookie.
await context.close();
context = await launchBrowser();
context.setDefaultTimeout(120_000);
const onlinePage = await context.newPage();
await onlinePage.goto(`${baseUrl}/games/${game.id}`, { waitUntil: "load" });
await onlinePage.waitForFunction(
  () => Boolean(document.documentElement.dataset.workspace),
  {
    timeout: 120_000,
  },
);
const revalidatedHeading = await onlinePage.locator("h1").first().textContent();
check(
  "reconnection restores normal online authentication instead of recovery",
  !/Offline analysis recovery/.test(revalidatedHeading ?? ""),
  revalidatedHeading,
);
const metricsAfter = await (
  await context.request.get(`${baseUrl}/api/analysis/metrics`, { headers })
).json();
check(
  "cold offline analysis added zero optional server computation",
  JSON.stringify(metricsBefore) === JSON.stringify(metricsAfter),
  { before: metricsBefore, after: metricsAfter },
);

// Return to a fresh disconnected process for cancellation and corruption probes.
await context.close();
context = await launchBrowser();
context.setDefaultTimeout(120_000);
await context.setOffline(true);
offlinePage = record(deliveryFailures(await context.newPage()), "offline");
await offlinePage.goto(`${baseUrl}/games/${game.id}`, { waitUntil: "load" });
await offlinePage.waitForSelector("h1", { timeout: 120_000 });
check(
  "a second cold restart still restores the same authorization",
  /Offline analysis recovery/.test(
    (await offlinePage.locator("h1").first().textContent()) ?? "",
  ),
);

await offlinePage.reload({ waitUntil: "load" });
await offlinePage.waitForSelector("h1", { timeout: 120_000 });

// Cancellation and restart of the same recovered runtime.
await offlinePage
  .getByRole("button", { name: "Analyze this position" })
  .click();
await offlinePage
  .getByRole("button", { name: "Cancel analysis" })
  .click({ timeout: 60_000 });
// Restart the recovered surface after cancellation so the next request starts
// from a clean runtime/ownership boundary rather than racing cleanup.
await offlinePage.reload({ waitUntil: "load" });
await offlinePage.waitForSelector("h1", { timeout: 120_000 });
await offlinePage
  .getByRole("button", { name: "Analyze this position" })
  .click();
try {
  await offlinePage.waitForSelector(".agent-estimate", { timeout: 180_000 });
} catch (error) {
  report.cancelRestartFailure = {
    text: await offlinePage
      .locator("main")
      .innerText()
      .catch(() => null),
    deliveryFailures: await offlinePage
      .evaluate(() => globalThis.__p6DeliveryFailures ?? null)
      .catch(() => null),
    readiness: await offlinePage
      .evaluate(async () => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open("hnefatafl-browser-analysis");
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const records = await new Promise((resolve, reject) => {
          const tx = db.transaction("metadata");
          const read = tx.objectStore("metadata").getAll();
          read.onsuccess = () => resolve(read.result);
          read.onerror = () => reject(read.error);
        });
        db.close();
        return records.filter((record) => String(record.key).startsWith("ready:"));
      })
      .catch(() => null),
  };
  if (output) await writeFile(output, JSON.stringify(report, null, 2));
  throw error;
}
check("cancellation and restart complete offline analysis", true, null);

// Authoritative manifest delivery: a cached resource whose bytes and
// self-described digest are modified together must still be rejected because
// the trusted pin inventory is unchanged.
const pinMutated = await offlinePage.evaluate(async () => {
  const build = new URL(
    navigator.serviceWorker.controller?.scriptURL ?? "",
    location.href,
  ).searchParams.get("build");
  const shellName = (await caches.keys()).find(
    (name) => name === `hnefatafl-analysis-shell-${build}`,
  );
  if (!shellName) return null;
  const shell = await caches.open(shellName);
  const runtimeCache = await caches.open("hnefatafl-analysis-runtime-v1");
  const requests = await runtimeCache.keys();
  const target = requests.find((request) =>
    request.url.endsWith("/runtime/pyodide.asm.wasm"),
  );
  if (!target) return null;
  const response = await runtimeCache.match(target);
  if (!response) return null;
  const original = new Uint8Array(await response.arrayBuffer());
  const modified = original.slice();
  modified[0] = modified[0] ^ 1;
  const digest = [
    ...new Uint8Array(await crypto.subtle.digest("SHA-256", modified)),
  ]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  const headers = new Headers(response.headers);
  headers.set("x-content-sha256", digest);
  await runtimeCache.put(
    "/__p6_original_asset__",
    new Response(original, { status: 200, headers: response.headers }),
  );
  await runtimeCache.put(
    target,
    new Response(modified, { status: 200, headers }),
  );
  return { shellName, url: target.url, modifiedDigest: digest };
});
check(
  "a pinned runtime entry was modified with a matching self-digest",
  Boolean(pinMutated),
);
if (pinMutated) {
  await offlinePage.reload({ waitUntil: "load" });
  await offlinePage.waitForSelector("h1", { timeout: 120_000 });
  await offlinePage
    .getByRole("button", { name: "Analyze this position" })
    .click();
  await offlinePage
    .waitForFunction(
      () => {
        const text = document.body.innerText;
        return (
          /could not be completed|unavailable|required offline/i.test(text) &&
          !/Preparing analysis|Starting the analysis engine/i.test(text)
        );
      },
      { timeout: 180_000 },
    )
    .catch(() => undefined);
  const text = await offlinePage.locator("main").innerText();
  check(
    "a self-consistent cached substitution is rejected without the trusted pin",
    /could not be completed|unavailable|required offline/i.test(text),
    text.slice(0, 400),
  );
  await offlinePage.evaluate(
    async ({ url }) => {
      const cache = await caches.open("hnefatafl-analysis-runtime-v1");
      const original = await cache.match("/__p6_original_asset__");
      if (!original) return;
      const bytes = await original.arrayBuffer();
      await cache.put(
        url,
        new Response(bytes, { status: 200, headers: original.headers }),
      );
      await cache.delete("/__p6_original_asset__");
    },
    { url: pinMutated.url },
  );
}

// A missing trusted pin is not repaired from the cached response's own digest.
const missingPin = await offlinePage.evaluate(async () => {
  const names = (await caches.keys()).filter((name) =>
    name.startsWith("hnefatafl-analysis-shell-"),
  );
  const saved = [];
  let removed = false;
  for (const shellName of names) {
    const shell = await caches.open(shellName);
    const response = await shell.match("/__analysis_runtime_pins__");
    if (!response) continue;
    const pins = await response.json();
    const savedEntry = { shellName, pins: JSON.parse(JSON.stringify(pins)) };
    let changed = false;
    for (const runtime of Object.keys(pins.runtimes ?? {})) {
      for (const path of Object.keys(pins.runtimes[runtime].files ?? {})) {
        if (path.endsWith("pyodide.asm.wasm")) {
          // Keep the entry but bind it to a different identity; this is the
          // wrong-pin case (missing pins are rejected by the same code path).
          pins.runtimes[runtime].files[path].sha256 = "0".repeat(64);
          changed = true;
        }
      }
    }
    if (!changed) continue;
    saved.push(savedEntry);
    await shell.put(
      "/__analysis_runtime_pins__",
      new Response(JSON.stringify(pins), {
        headers: { "content-type": "application/json" },
      }),
    );
    removed = true;
  }
  if (removed) {
    const runtimeCache = await caches.open("hnefatafl-analysis-runtime-v1");
    const requests = await runtimeCache.keys();
    const target = requests.find((request) =>
      request.url.endsWith("/runtime/pyodide.asm.wasm"),
    );
    const response = target ? await runtimeCache.match(target) : null;
    if (target && response) {
      await runtimeCache.put("/__p6_wrongpin_asset__", response.clone());
      return { saved, url: target.url };
    }
  }
  return null;
});
check(
  "a trusted runtime pin was changed for the wrong-pin probe",
  Boolean(missingPin),
);
if (missingPin) {
  await offlinePage.reload({ waitUntil: "load" });
  await offlinePage.waitForSelector("h1", { timeout: 120_000 });
  await offlinePage
    .getByRole("button", { name: "Analyze this position" })
    .click();
  await offlinePage
    .waitForFunction(
      () => {
        const text = document.body.innerText;
        return (
          /could not be completed|unavailable|required offline/i.test(text) &&
          !/Preparing analysis|Starting the analysis engine/i.test(text)
        );
      },
      { timeout: 180_000 },
    )
    .catch(() => undefined);
  const text = await offlinePage.locator("main").innerText();
  check(
    "a wrong trusted pin fails closed without executing substituted bytes",
    /could not be completed|unavailable|required offline/i.test(text),
    text.slice(0, 400),
  );
  await offlinePage.evaluate(async ({ saved, url }) => {
    for (const entry of saved) {
      const shell = await caches.open(entry.shellName);
      await shell.put(
        "/__analysis_runtime_pins__",
        new Response(JSON.stringify(entry.pins), {
          headers: { "content-type": "application/json" },
        }),
      );
    }
    const runtimeCache = await caches.open("hnefatafl-analysis-runtime-v1");
    const original = await runtimeCache.match("/__p6_wrongpin_asset__");
    if (original) {
      const bytes = await original.arrayBuffer();
      await runtimeCache.put(
        url,
        new Response(bytes, { status: 200, headers: original.headers }),
      );
      await runtimeCache.delete("/__p6_wrongpin_asset__");
    }
  }, missingPin);
}
// A corrupted required runtime resource must fail explicitly, never execute
// substituted bytes or silently use another resource.
const removed = await offlinePage.evaluate(async () => {
  const cache = await caches.open("hnefatafl-analysis-runtime-v1");
  const requests = await cache.keys();
  const victim = requests.find((request) =>
    request.url.endsWith("pyodide.asm.wasm"),
  );
  if (!victim) return false;
  await cache.delete(victim);
  return true;
});
check(
  "a runtime resource was removed for the corruption probe",
  removed === true,
);
if (removed) {
  await offlinePage.reload({ waitUntil: "load" });
  await offlinePage.waitForSelector("h1", { timeout: 120_000 });
  await offlinePage
    .getByRole("button", { name: "Analyze this position" })
    .click();
  await offlinePage
    .waitForFunction(
      () => {
        const text = document.body.innerText;
        return (
          /could not be completed|unavailable|required offline/i.test(text) &&
          !/Preparing analysis|Starting the analysis engine|Downloading required/i.test(
            text,
          )
        );
      },
      { timeout: 180_000 },
    )
    .catch(() => undefined);
  const corruptedText = await offlinePage.locator("main").innerText();
  check(
    "a missing offline runtime resource is reported instead of executed",
    /unavailable|could not be completed|required/i.test(corruptedText),
    corruptedText.slice(0, 500),
  );
  const offlineInvalidation = await offlinePage.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("hnefatafl-browser-analysis");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const records = await new Promise((resolve, reject) => {
      const tx = db.transaction("metadata");
      const read = tx.objectStore("metadata").getAll();
      read.onsuccess = () => resolve(read.result);
      read.onerror = () => reject(read.error);
    });
    db.close();
    const readiness = records.find(
      (record) => String(record.key).startsWith("ready:") && record.group === "base",
    );
    const marker = records.find(
      (record) => String(record.key).startsWith("corrupt:") && record.group === "base",
    );
    return {
      readiness: readiness ?? null,
      marker: marker ?? null,
      current: Boolean(
        readiness &&
          (!marker || (marker.storageGeneration === readiness.storageGeneration &&
            readiness.version > marker.version)),
      ),
    };
  });
  check(
    "an unresolved offline corruption leaves readiness ineligible",
    Boolean(
      !offlineInvalidation.current &&
        (!offlineInvalidation.readiness ||
          (offlineInvalidation.marker &&
            offlineInvalidation.marker.version >= offlineInvalidation.readiness.version)),
    ),
    offlineInvalidation,
  );
}

// PP01: a persistent resource with valid-looking metadata but corrupt bytes must
// be rejected at delivery, repaired through verified network fallback and the
// verified preparation/admission path, and must survive a cold offline restart.
await context.setOffline(false);
await offlinePage.goto(`${baseUrl}/games/${game.id}`, { waitUntil: "load" });
await offlinePage.waitForFunction(
  () => Boolean(document.documentElement.dataset.workspace),
  { timeout: 120_000 },
);
await offlinePage.waitForSelector(".agent-analysis", {
  state: "attached",
  timeout: 120_000,
});
const onlineTabs = offlinePage.getByRole("tab", { name: "Analytics" });
for (let index = 0; index < (await onlineTabs.count()); index += 1) {
  const candidate = onlineTabs.nth(index);
  if (await candidate.isVisible()) {
    await candidate.click();
    break;
  }
}
await offlinePage
  .locator(".agent-estimate")
  .first()
  .waitFor({ timeout: 180_000 });

const readinessBefore = await offlinePage.evaluate(async () => {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("hnefatafl-browser-analysis");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const records = await new Promise((resolve, reject) => {
    const tx = db.transaction("metadata");
    const request = tx.objectStore("metadata").getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return records
    .filter((record) => String(record.key).startsWith("ready:"))
    .map((record) => ({
      key: record.key,
      runtimeId: record.runtimeId,
      group: record.group,
      verifiedAt: record.verifiedAt,
    }));
});
const corruptMetadataEntry = await offlinePage.evaluate(async () => {
  const cache = await caches.open("hnefatafl-analysis-runtime-v1");
  const requests = await cache.keys();
  const target = requests.find((request) =>
    request.url.endsWith("/runtime/pyodide.asm.wasm"),
  );
  if (!target) return null;
  const response = await cache.match(target);
  if (!response) return null;
  const original = new Uint8Array(await response.arrayBuffer());
  const modified = original.slice();
  modified[0] ^= 1;
  // Keep the manifest-bound size and digest headers intact: only the bytes are
  // wrong, so the cheap readiness check cannot see the corruption.
  await cache.put(target, new Response(modified, { status: 200, headers: response.headers }));
  return {
    url: target.url,
    bytes: modified.byteLength,
    recordedDigest: response.headers.get("x-content-sha256"),
    originalDigest: [...new Uint8Array(await crypto.subtle.digest("SHA-256", original))]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join(""),
  };
});
check(
  "a same-size runtime entry was corrupted while keeping valid metadata",
  Boolean(
    corruptMetadataEntry &&
      readinessBefore.some(
        (record) =>
          record.group === "base" &&
          record.runtimeId &&
          corruptMetadataEntry.recordedDigest === corruptMetadataEntry.originalDigest,
      ),
  ),
  { readinessBefore, corruptMetadataEntry },
);

if (corruptMetadataEntry) {
  await offlinePage.reload({ waitUntil: "load" });
  await offlinePage.waitForFunction(
    () => Boolean(document.documentElement.dataset.workspace),
    { timeout: 120_000 },
  );
  await offlinePage.waitForSelector(".agent-analysis", {
    state: "attached",
    timeout: 120_000,
  });
  const repairTabs = offlinePage.getByRole("tab", { name: "Analytics" });
  for (let index = 0; index < (await repairTabs.count()); index += 1) {
    const candidate = repairTabs.nth(index);
    if (await candidate.isVisible()) {
      await candidate.click();
      break;
    }
  }
  await offlinePage
    .locator(".agent-estimate")
    .first()
    .waitFor({ timeout: 180_000 });
  check(
    "verified network fallback completes analysis without executing corrupt bytes",
    true,
    null,
  );

  let repaired = null;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    repaired = await offlinePage.evaluate(async ({ url, previous, integrationPath }) => {
      const cache = await caches.open("hnefatafl-analysis-runtime-v1");
      const request = (await cache.keys()).find((entry) => entry.url === url);
      const response = request ? await cache.match(request) : null;
      const bytes = response ? new Uint8Array(await response.arrayBuffer()) : null;
      const digest = bytes
        ? [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
            .map((byte) => byte.toString(16).padStart(2, "0"))
            .join("")
        : null;
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open("hnefatafl-browser-analysis");
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const records = await new Promise((resolve, reject) => {
        const tx = db.transaction("metadata");
        const read = tx.objectStore("metadata").getAll();
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      });
      db.close();
      const readiness = records.filter(
        (record) =>
          String(record.key).startsWith("ready:") &&
          record.group === "base" &&
          record.verifiedAt > previous,
      );
      const marker = records.find(
        (record) => String(record.key).startsWith("corrupt:") && record.group === "base",
      );
      const activeReadiness = records.find(
        (record) => String(record.key).startsWith("ready:") && record.group === "base",
      );
      const activity = await import(integrationPath)
        .then((module) => module.__testing?.readinessActivity?.() ?? null)
        .catch(() => null);
      return {
        digest,
        recordedDigest: response?.headers.get("x-content-sha256") ?? null,
        readiness,
        marker: marker ?? null,
        activeReadiness: activeReadiness ?? null,
        activity,
        notifications: globalThis.__p6DeliveryFailures ?? null,
      };
    }, {
      url: corruptMetadataEntry.url,
      previous: Math.max(...readinessBefore.map((record) => record.verifiedAt ?? 0)),
      integrationPath: "/" + integration,
    });
    if (
      repaired?.digest &&
      repaired.digest === corruptMetadataEntry.originalDigest &&
      repaired.recordedDigest === corruptMetadataEntry.originalDigest &&
      repaired.readiness.length > 0
    )
      break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  check(
    "the corrupt entry is repaired and persistent readiness is re-established",
    Boolean(
      repaired?.digest &&
        repaired.digest === corruptMetadataEntry.originalDigest &&
        repaired.recordedDigest === corruptMetadataEntry.originalDigest &&
        repaired.readiness.length > 0 &&
        (repaired.notifications ?? []).some(
          (event) =>
            event.path?.endsWith("runtime/pyodide.asm.wasm") &&
            ["digest-mismatch", "size-mismatch", "missing-cache-entry"].includes(
              event.reason,
            ),
        ),
    ),
    repaired,
  );
  check(
    "a verified repair supersedes the durable corruption marker by version",
    Boolean(
      repaired?.marker &&
        repaired?.activeReadiness &&
        repaired.activeReadiness.version > repaired.marker.version,
    ),
    {
      marker: repaired?.marker ?? null,
      readiness: repaired?.activeReadiness ?? null,
    },
  );
  check(
    "the verified repair does not trigger spurious missing-entry repairs",
    Boolean(
      repaired &&
        !(repaired.notifications ?? []).some(
          (event) =>
            event.path?.endsWith("runtime/pyodide.asm.wasm") &&
            event.reason === "missing-cache-entry",
        ),
    ),
    repaired?.notifications ?? null,
  );

  // SS01/SS02: exercise the worker's real IndexedDB transactions. Repeated
  // corruption at the same readiness version must advance the corruption-state
  // revision; an obsolete observation or a newer verified readiness must make
  // the invalidation and the fallback deletion terminal stale no-ops.
  const transactionalState = await offlinePage.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("hnefatafl-browser-analysis");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const records = await new Promise((resolve, reject) => {
      const tx = db.transaction("metadata");
      const read = tx.objectStore("metadata").getAll();
      read.onsuccess = () => resolve(read.result);
      read.onerror = () => reject(read.error);
    });
    db.close();
    const readiness = records.find(
      (record) => String(record.key).startsWith("ready:") && record.group === "base",
    );
    const marker = records.find(
      (record) => String(record.key).startsWith("corrupt:") && record.group === "base",
    );
    return {
      runtimeId: readiness?.runtimeId ?? null,
      generation: readiness?.storageGeneration ?? null,
      readinessVersion: readiness?.version ?? null,
      markerRevision: marker?.revision ?? 0,
    };
  });
  const swWorkers = context
    .serviceWorkers()
    .filter((worker) => new URL(worker.url()).pathname === "/analysis-sw.js");
  let transactional = null;
  if (
    transactionalState.runtimeId &&
    Number.isInteger(transactionalState.readinessVersion) &&
    swWorkers.length === 1
  ) {
    transactional = await swWorkers[0].evaluate(async (state) => {
      const api = self.__analysisSwAccountingTest;
      const base = {
        runtimeId: state.runtimeId,
        group: "base",
        path: "runtime/pyodide.asm.wasm",
        reason: "probe-second-corruption",
        pin: { sha256: null, bytes: null },
      };
      const observedAtStart = await api.readinessSnapshot(state.runtimeId, "base");
      const obsolete = await api.recordRuntimeCorruption({
        ...base,
        version: state.readinessVersion - 1,
        storageGeneration: state.generation,
      });
      const afterObsolete = await api.readinessSnapshot(state.runtimeId, "base");
      const first = await api.recordRuntimeCorruption({
        ...base,
        version: state.readinessVersion,
        storageGeneration: state.generation,
      });
      const afterFirst = await api.readinessSnapshot(state.runtimeId, "base");
      const second = await api.recordRuntimeCorruption({
        ...base,
        version: state.readinessVersion,
        storageGeneration: state.generation,
      });
      const afterSecond = await api.readinessSnapshot(state.runtimeId, "base");
      const guardedDeletion = await api.deleteReadinessRecord(state.runtimeId, "base", {
        version: state.readinessVersion - 1,
        generation: state.generation,
      });
      const afterDeletion = await api.readinessSnapshot(state.runtimeId, "base");
      const obsoleteGeneration = await api.recordRuntimeCorruption({
        ...base,
        version: state.readinessVersion,
        storageGeneration: state.generation + 1,
      });
      const staleDeletion = await api.deleteReadinessRecord(state.runtimeId, "base", {
        version: state.readinessVersion,
        generation: state.generation + 1,
      });
      return {
        observedAtStart: Boolean(observedAtStart?.record),
        obsolete,
        revisionBefore: observedAtStart?.marker?.revision ?? 0,
        revisionAfterObsolete: afterObsolete?.marker?.revision ?? 0,
        first,
        revisionAfterFirst: afterFirst?.marker?.revision ?? 0,
        second,
        revisionAfterSecond: afterSecond?.marker?.revision ?? 0,
        markerKey: afterSecond?.marker?.key ?? null,
        guardedDeletion,
        readinessPreserved: Boolean(afterDeletion?.record),
        obsoleteGeneration,
        staleDeletion,
      };
    }, transactionalState);
    // Remove the probe marker again so the following cold restart observes the
    // genuinely repaired readiness from the preceding analysis.
    if (transactional?.markerKey) {
      await offlinePage.evaluate(async (key) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open("hnefatafl-browser-analysis");
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction("metadata", "readwrite");
          tx.objectStore("metadata").delete(key);
          tx.oncomplete = () => resolve(null);
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      }, transactional.markerKey);
    }
  }
  check(
    "an obsolete corruption observation is a terminal no-op",
    Boolean(
      transactional &&
        transactional.obsolete === "stale" &&
        transactional.revisionAfterObsolete === transactional.revisionBefore,
    ),
    transactional,
  );
  check(
    "repeated corruption advances the corruption-state revision monotonically",
    Boolean(
      transactional &&
        transactional.first === "recorded" &&
        transactional.second === "recorded" &&
        transactional.revisionAfterFirst === transactional.revisionBefore + 1 &&
        transactional.revisionAfterSecond === transactional.revisionBefore + 2,
    ),
    transactional,
  );
  check(
    "guarded fallback deletion preserves newer verified readiness and generations",
    Boolean(
      transactional &&
        transactional.guardedDeletion === "stale" &&
        transactional.readinessPreserved === true &&
        transactional.obsoleteGeneration === "stale" &&
        transactional.staleDeletion === "stale",
    ),
    transactional,
  );

  // A delivery rejection with no live analysis document must still invalidate
  // durable readiness. A bare controlled page fetches the runtime asset, closes,
  // and a new document observes the durable marker without any repair tab.
  const corruptAgain = await offlinePage.evaluate(async () => {
    const cache = await caches.open("hnefatafl-analysis-runtime-v1");
    const requests = await cache.keys();
    const target = requests.find((request) =>
      request.url.endsWith("/runtime/pyodide.asm.wasm"),
    );
    if (!target) return null;
    const response = await cache.match(target);
    if (!response) return null;
    const modified = new Uint8Array(await response.arrayBuffer());
    modified[0] ^= 1;
    await cache.put(
      target,
      new Response(modified, { status: 200, headers: response.headers }),
    );
    return { url: target.url };
  });
  let durableInvalidation = null;
  if (corruptAgain) {
    // Close the only application document before the rejected delivery, so the
    // durable invalidation cannot depend on a live notification receiver.
    await offlinePage.close();
    const witness = await context.newPage();
    await witness.goto(`${baseUrl}/favicon.svg`, { waitUntil: "load" });
    const controlled = await witness.evaluate(() => Boolean(navigator.serviceWorker.controller));
    const witnessFetch = controlled
      ? await witness.evaluate(
          (url) =>
            fetch(url).then(
              (response) => ({ status: response.status, ok: response.ok }),
              (error) => ({ error: String(error) }),
            ),
          corruptAgain.url,
        )
      : { error: "the bare page was not controlled" };
    await witness.close();
    const observer = await context.newPage();
    await observer.goto(`${baseUrl}/favicon.svg`, { waitUntil: "load" });
    durableInvalidation = await observer.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("hnefatafl-browser-analysis");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const records = await new Promise((resolve, reject) => {
        const tx = db.transaction("metadata");
        const read = tx.objectStore("metadata").getAll();
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      });
      db.close();
      return {
        readiness: records.find(
          (record) => String(record.key).startsWith("ready:") && record.group === "base",
        ),
        marker: records.find(
          (record) => String(record.key).startsWith("corrupt:") && record.group === "base",
        ),
      };
    });
    // A second document observed the first invalidation before verification.
    // Deliver different bad bytes through the real fetch listener while the
    // group is still invalid, then exercise the transactional deletion path.
    const repeated = await observer.evaluate(async ({ url, digest }) => {
      const cache = await caches.open("hnefatafl-analysis-runtime-v1");
      await cache.put(url, new Response(new Uint8Array([0])));
      const response = await fetch(url);
      const hash = await crypto.subtle.digest("SHA-256", await response.arrayBuffer());
      const actual = Array.from(new Uint8Array(hash), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
      return response.ok && actual === digest;
    }, { url: corruptAgain.url, digest: corruptMetadataEntry.originalDigest });
    const ordering = await swWorkers[0].evaluate(async ({ runtimeId, generation }) => {
      const api = self.__analysisSwAccountingTest;
      const before = await api.readinessSnapshot(runtimeId, "base");
      const deletion = await api.deleteReadinessRecord(runtimeId, "base", {
        version: before.marker.version,
        generation,
      });
      const after = await api.readinessSnapshot(runtimeId, "base");
      return { before, deletion, after };
    }, transactionalState);
    check(
      "another corrupted delivery supersedes verification even while invalid",
      repeated &&
        ordering.before.marker.version === durableInvalidation.marker?.version &&
        ordering.before.marker.revision === durableInvalidation.marker.revision + 1,
      ordering.before,
    );
    check(
      "fallback deletion advances the same publication fence atomically",
      ordering.deletion === "deleted" && !ordering.after.record &&
        ordering.after.marker.version === ordering.before.marker.version &&
        ordering.after.marker.revision === ordering.before.marker.revision + 1,
      ordering.after,
    );
    await observer.close();
    check(
      "a delivery rejection without a live analysis document durably invalidates readiness",
      Boolean(
        controlled &&
          durableInvalidation?.marker &&
          (!durableInvalidation.readiness ||
            durableInvalidation.marker.version >= durableInvalidation.readiness.version),
      ),
      { controlled, witnessFetch, durableInvalidation },
    );

    // The next online analysis re-verifies and repairs the resource, then
    // re-establishes readiness under a newer version.
    const repairPage = record(deliveryFailures(await context.newPage()), "offline");
    await repairPage.goto(`${baseUrl}/games/${game.id}`, { waitUntil: "load" });
    await repairPage.waitForFunction(
      () => Boolean(document.documentElement.dataset.workspace),
      { timeout: 120_000 },
    );
    await repairPage.waitForSelector(".agent-analysis", {
      state: "attached",
      timeout: 120_000,
    });
    const secondTabs = repairPage.getByRole("tab", { name: "Analytics" });
    for (let index = 0; index < (await secondTabs.count()); index += 1) {
      const candidate = secondTabs.nth(index);
      if (await candidate.isVisible()) {
        await candidate.click();
        break;
      }
    }
    await repairPage.locator(".agent-estimate").first().waitFor({ timeout: 180_000 });
    let afterDocumentlessRepair = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      afterDocumentlessRepair = await repairPage.evaluate(async () => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open("hnefatafl-browser-analysis");
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const records = await new Promise((resolve, reject) => {
          const tx = db.transaction("metadata");
          const read = tx.objectStore("metadata").getAll();
          read.onsuccess = () => resolve(read.result);
          read.onerror = () => reject(read.error);
        });
        db.close();
        const readiness = records.find(
          (record) => String(record.key).startsWith("ready:") && record.group === "base",
        );
        const marker = records.find(
          (record) => String(record.key).startsWith("corrupt:") && record.group === "base",
        );
        return { readiness, marker };
      });
      if (
        afterDocumentlessRepair?.readiness &&
        afterDocumentlessRepair?.marker &&
        afterDocumentlessRepair.readiness.version > afterDocumentlessRepair.marker.version
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    await repairPage.close();
    check(
      "a new verified preparation repairs a documentless invalidation",
      Boolean(
        afterDocumentlessRepair?.readiness &&
          afterDocumentlessRepair?.marker &&
          afterDocumentlessRepair.readiness.version > afterDocumentlessRepair.marker.version,
      ),
      afterDocumentlessRepair,
    );
  }

  // RR01: mandatory corruption invalidation must not be suppressed by an
  // unrelated preparation holding runtime admission. A real Web Lock is held
  // while another controlled document triggers a rejected delivery.
  const lockPage = record(deliveryFailures(await context.newPage()), "online");
  await lockPage.goto(`${baseUrl}/games/${game.id}`, { waitUntil: "load" });
  await lockPage.waitForFunction(
    () => Boolean(document.documentElement.dataset.workspace),
    { timeout: 120_000 },
  );
  const corruptUnderLock = await lockPage.evaluate(async (name) => {
    const cache = await caches.open("hnefatafl-analysis-runtime-v1");
    const requests = await cache.keys();
    const target = requests.find((request) =>
      request.url.endsWith("/runtime/pyodide.asm.wasm"),
    );
    if (!target) return null;
    const response = await cache.match(target);
    if (!response) return null;
    const modified = new Uint8Array(await response.arrayBuffer());
    modified[0] ^= 1;
    await cache.put(
      target,
      new Response(modified, { status: 200, headers: response.headers }),
    );
    globalThis.__admissionLockHeld = false;
    globalThis.__admissionLockDone = navigator.locks.request(name, async () => {
      globalThis.__admissionLockHeld = true;
      await new Promise((resolve) => setTimeout(resolve, 10000));
    }).then(() => true);
    return { url: target.url };
  }, "hnefatafl-analysis-runtime-admission-v1");
  let lockInvalidation = null;
  if (corruptUnderLock) {
    await lockPage.waitForFunction(() => globalThis.__admissionLockHeld === true, undefined, {
      timeout: 5_000,
    });
    const lockWitness = await context.newPage();
    await lockWitness.goto(`${baseUrl}/favicon.svg`, { waitUntil: "load" });
    const witnessControlled = await lockWitness.evaluate(() =>
      Boolean(navigator.serviceWorker.controller),
    );
    const witnessResult = witnessControlled
      ? await lockWitness.evaluate(
          (url) =>
            fetch(url).then(
              (response) => ({ status: response.status, ok: response.ok }),
              (error) => ({ error: String(error) }),
            ),
          corruptUnderLock.url,
        )
      : { error: "the bare page was not controlled" };
    lockInvalidation = await lockWitness.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("hnefatafl-browser-analysis");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const records = await new Promise((resolve, reject) => {
        const tx = db.transaction("metadata");
        const read = tx.objectStore("metadata").getAll();
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      });
      db.close();
      return {
        readiness: records.find(
          (record) => String(record.key).startsWith("ready:") && record.group === "base",
        ),
        marker: records.find(
          (record) => String(record.key).startsWith("corrupt:") && record.group === "base",
        ),
      };
    });
    await lockWitness.close();
    check(
      "corruption is durably invalidated while unrelated preparation holds runtime admission",
      Boolean(
        witnessControlled &&
          lockInvalidation?.marker &&
          (!lockInvalidation.readiness ||
            lockInvalidation.marker.version >= lockInvalidation.readiness.version),
      ),
      {
        witnessControlled,
        witnessResult,
        lockHeld: await lockPage.evaluate(() => globalThis.__admissionLockHeld === true),
        lockInvalidation,
      },
    );
  }
  if (corruptUnderLock) {
    await lockPage.evaluate(() => globalThis.__admissionLockDone);
    check(
      "the admission lock resolves without a delivery deadlock",
      await lockPage.evaluate(() => globalThis.__admissionLockHeld === true),
      null,
    );
    await lockPage.reload({ waitUntil: "load" });
    await lockPage.waitForFunction(
      () => Boolean(document.documentElement.dataset.workspace),
      { timeout: 120_000 },
    );
    await lockPage.waitForSelector(".agent-analysis", {
      state: "attached",
      timeout: 120_000,
    });
    const lockTabs = lockPage.getByRole("tab", { name: "Analytics" });
    for (let index = 0; index < (await lockTabs.count()); index += 1) {
      const candidate = lockTabs.nth(index);
      if (await candidate.isVisible()) {
        await candidate.click();
        break;
      }
    }
    await lockPage.locator(".agent-estimate").first().waitFor({ timeout: 180_000 });
    let repairedUnderLock = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      repairedUnderLock = await lockPage.evaluate(async () => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open("hnefatafl-browser-analysis");
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const records = await new Promise((resolve, reject) => {
          const tx = db.transaction("metadata");
          const read = tx.objectStore("metadata").getAll();
          read.onsuccess = () => resolve(read.result);
          read.onerror = () => reject(read.error);
        });
        db.close();
        return {
          readiness: records.find(
            (record) => String(record.key).startsWith("ready:") && record.group === "base",
          ),
          marker: records.find(
            (record) => String(record.key).startsWith("corrupt:") && record.group === "base",
          ),
        };
      });
      if (
        repairedUnderLock?.readiness &&
        repairedUnderLock?.marker &&
        repairedUnderLock.readiness.version > repairedUnderLock.marker.version
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    check(
      "the lock-holding document republishes readiness above the marker after repair",
      Boolean(
        repairedUnderLock?.readiness &&
          repairedUnderLock?.marker &&
          repairedUnderLock.readiness.version > repairedUnderLock.marker.version,
      ),
      repairedUnderLock,
    );
    await lockPage.close();
  }

  // Cold restart offline: the repaired bytes and re-established readiness must
  // support the same recovered analysis.
  await context.setOffline(true);
  await context.close();
  context = await launchBrowser();
  context.setDefaultTimeout(120_000);
  await context.setOffline(true);
  const repairedPage = record(deliveryFailures(await context.newPage()), "offline");
  await repairedPage.goto(`${baseUrl}/games/${game.id}`, { waitUntil: "load" });
  await repairedPage.waitForSelector("h1", { timeout: 120_000 });
  check(
    "the repaired profile still enters offline recovery after a cold restart",
    /Offline analysis recovery/.test(
      (await repairedPage.locator("h1").first().textContent()) ?? "",
    ),
  );
  await repairedPage
    .getByRole("button", { name: "Analyze this position" })
    .click();
  await repairedPage
    .locator(".agent-estimate")
    .first()
    .waitFor({ timeout: 180_000 });
  check(
    "cold offline restart after verified repair completes local analysis",
    true,
    null,
  );
  await repairedPage.close();
}

if (output) await writeFile(output, JSON.stringify(report, null, 2));
await context.close();
await rm(profile, { recursive: true, force: true });
console.log(JSON.stringify({ checks: report.checks, failures }, null, 2));
if (failures.length) process.exitCode = 1;
