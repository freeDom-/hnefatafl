/** Durable policy observation and verified delivery under a controlled IndexedDB read failure. */
import assert from "node:assert/strict";

/** Intercept only the feature's policy-record read in the actual page/worker realm. */
function observePolicyReads() {
  if (globalThis.__policyReadProbe) return;
  const state = { fail: false, reads: 0, rejected: 0, elapsedMs: 0 };
  globalThis.__policyReadProbe = state;
  const get = IDBObjectStore.prototype.get;
  IDBObjectStore.prototype.get = function (key) {
    if (this.name !== "metadata" || key !== "storage-policy")
      return get.call(this, key);
    state.reads++;
    if (state.fail) {
      state.rejected++;
      throw new DOMException(
        "Controlled policy record read failure",
        "InvalidStateError",
      );
    }
    const start = performance.now();
    const request = get.call(this, key);
    request.addEventListener(
      "success",
      () => {
        state.elapsedMs += performance.now() - start;
      },
      { once: true },
    );
    return request;
  };
}

export async function setReadFault(target, fail) {
  await target.evaluate(observePolicyReads);
  return target.evaluate((fail) => {
    const stats = globalThis.__policyReadProbe;
    stats.fail = fail;
    return { ...stats };
  }, fail);
}

const observedReads = (target) =>
  target.evaluate(() => ({ ...globalThis.__policyReadProbe }));

async function missedNotice(page) {
  await page.evaluate(() => {
    globalThis.__retirementNoticesSuppressed = 0;
    navigator.serviceWorker.addEventListener(
      "message",
      (event) => {
        if (event.data?.type !== "ANALYSIS_RETIRED") return;
        ++globalThis.__retirementNoticesSuppressed;
        event.stopImmediatePropagation();
      },
      { capture: true },
    );
  });
}

async function run(evidence, api, page, id, key) {
  const started = performance.now();
  let outcome = await api.runLocal(page, id);
  if (
    outcome.category === "cancelled" ||
    outcome.code === "analysis_context_stale"
  ) {
    evidence[key + "RetryOf"] = outcome;
    outcome = await api.runLocal(page, id);
  }
  evidence[key] = { ...outcome, wallMs: performance.now() - started };
  return outcome;
}

const prepared = (state, build, runtimeId, groups, generation) =>
  groups.every((group) =>
    state.stores.readiness.some(
      (row) =>
        row.group === group &&
        row.buildId === build &&
        row.runtimeId === runtimeId &&
        (generation === undefined || row.storageGeneration === generation) &&
        row.complete,
    ),
  );

async function unavailableStorage(evidence, api) {
  const jarl = await api.createGame();
  const neural = await api.createGame(true);
  const page = await api.openGame(null);
  const worker = await api.ensureController(page);
  const availability = await api.direct("/api/browser-analysis/availability");
  const runtime = availability.runtime;
  const files = runtime.files.map(({ path, sha256, bytes }) => ({
    path,
    sha256,
    bytes,
  }));
  const message = {
    type: "PIN_RUNTIME",
    runtimeId: runtime.runtime_id,
    build: api.buildId,
    files,
  };
  evidence.offlineEligibleBefore = await api.snapshot(page);
  await setReadFault(page, true);
  await setReadFault(worker, true);
  try {
    await api.observeServers(evidence, async () => {
      const first = await run(evidence, api, page, jarl, "jarl");
      const second = await run(evidence, api, page, neural, "neural");
      evidence.onlinePins = await api.workerMessage(page, {
        ...message,
        requestId: "unreadable-policy",
      });
      const mismatched = [
        { ...files[0], sha256: "0".repeat(64) },
        ...files.slice(1),
      ];
      evidence.integrity = await api.workerMessage(page, {
        ...message,
        files: mismatched,
        requestId: "incorrect-digest",
      });
      const asset =
        "/browser-analysis/runtime/" + runtime.runtime_id + "/" + files[0].path;
      evidence.delivery = await page.evaluate(async (asset) => {
        const response = await fetch(asset, { cache: "no-store" });
        const body = await response.arrayBuffer();
        const digest = new Uint8Array(
          await crypto.subtle.digest("SHA-256", body),
        );
        return {
          status: response.status,
          integrity: response.headers.get("x-hnefatafl-integrity"),
          mime: response.headers.get("content-type"),
          bytes: body.byteLength,
          sha256: Array.from(digest, (byte) =>
            byte.toString(16).padStart(2, "0"),
          ).join(""),
        };
      }, asset);
      evidence.shell = await api.workerMessage(page, {
        type: "SHELL_STATUS_REQUEST",
      });
      evidence.underFault = await api.snapshot(page);
      evidence.policyReads = {
        page: await observedReads(page),
        worker: await observedReads(worker),
      };
      api.check(
        "Unreadable policy storage permits genuine online Jarl and bound neural execution",
        first.ok &&
          second.ok &&
          second.report?.evaluations?.some(
            (result) =>
              result.source === "neural_search" && result.simulations > 0,
          ) &&
          evidence.underFault.localResults >= 2 &&
          evidence.policyReads.page.rejected > 0 &&
          evidence.policyReads.worker.rejected > 0,
      );
      api.check(
        "Unreadable policy storage uses verified network bytes and leaves readiness ineligible",
        evidence.onlinePins?.ok &&
          evidence.onlinePins.persistent === false &&
          evidence.delivery.status === 200 &&
          evidence.delivery.integrity === "verified" &&
          /^(text|application)\/javascript\b/.test(evidence.delivery.mime) &&
          evidence.delivery.bytes === files[0].bytes &&
          evidence.delivery.sha256 === files[0].sha256 &&
          evidence.shell?.ready === false &&
          evidence.underFault.stores.readiness.length === 0 &&
          evidence.underFault.stores.grants.length === 0,
      );
      api.check(
        "Actual manifest identity mismatch still fails under unreadable policy storage",
        evidence.integrity?.ok === false &&
          evidence.integrity.reason === "failed",
      );
    });
    api.check(
      "Policy-read failure causes no optional server computation",
      api.noOptionalServer(evidence),
    );
  } finally {
    await setReadFault(worker, false);
    await setReadFault(page, false);
    await page.close();
  }
  const clean = await api.openGame(null);
  try {
    await setReadFault(clean, false);
    const startWorker = await observedReads(worker);
    await run(evidence, api, clean, neural, "healthyPreparation");
    const prepRead = await observedReads(clean);
    const prepWorker = await observedReads(worker);
    const warm = [];
    for (let index = 0; index < 5; index++) {
      const started = performance.now();
      const result = await api.runLocal(clean, neural);
      warm.push({ ok: result.ok, wallMs: performance.now() - started });
    }
    const warmRead = await observedReads(clean);
    const warmWorker = await observedReads(worker);
    const readDelta = (after, before) => ({
      reads: after.reads - before.reads,
      rejected: after.rejected - before.rejected,
      elapsedMs: after.elapsedMs - before.elapsedMs,
    });
    evidence.policyReadCost = {
      preparation: {
        wallMs: evidence.healthyPreparation.wallMs,
        page: prepRead,
        worker: readDelta(prepWorker, startWorker),
      },
      warm: {
        attempts: warm,
        page: readDelta(warmRead, prepRead),
        worker: readDelta(warmWorker, prepWorker),
      },
    };
    evidence.afterRecovery = await api.snapshot(clean);
    api.check(
      "Healthy storage again prepares compatible neural runtime and recovery",
      evidence.healthyPreparation.ok &&
        warm.every(({ ok }) => ok) &&
        prepared(evidence.afterRecovery, api.buildId, runtime.runtime_id, [
          "base",
          "neural",
          "recovery",
        ]),
    );
  } finally {
    await clean.close();
  }
}

async function durableWarmAuthorization(evidence, api) {
  const aId = await api.createGame();
  const bId = await api.createGame();
  const freshId = await api.createGame();
  const a = await api.openGame(null);
  const b = await api.openGame(null);
  let observer;
  let fresh;
  try {
    await missedNotice(a);
    await missedNotice(b);
    const initialA = await run(evidence, api, a, aId, "initialA");
    const initialB = await run(evidence, api, b, bId, "initialB");
    assert(
      initialA.ok && initialB.ok,
      "Produce valid warm leases before the deployment change",
    );
    const aInput = await api.localInput(aId);
    const bInput = await api.localInput(bId);
    const old = await api.currentWorker(a);
    await setReadFault(a, true);
    await api.context().setOffline(true);
    try {
      evidence.optionalReadFailure = await api.runPrepared(a, aInput);
    } finally {
      await api.context().setOffline(false);
      await setReadFault(a, false);
    }
    api.check(
      "Warm authorization survives a temporary unreadable policy without known retirement",
      evidence.optionalReadFailure.ok && (await observedReads(a)).rejected > 0,
    );
    await api.deploy("server_only");
    observer = await api.context().newPage();
    const navigation = await observer.goto(api.origin + "/dashboard");
    evidence.deployment = {
      status: navigation.status(),
      policy: navigation.headers()["x-hnefatafl-analysis-worker"] ?? null,
    };
    evidence.durable = await api.poll(
      () => api.storagePolicy(a),
      (record) => record?.retired,
      "committed retirement",
    );
    await a.waitForFunction(() => globalThis.__retirementNoticesSuppressed > 0);
    await b.waitForFunction(() => globalThis.__retirementNoticesSuppressed > 0);
    await setReadFault(old, true);
    evidence.retiredPinStatus = await api.workerMessage(a, {
      type: "PIN_RUNTIME",
      requestId: "retired-policy",
    });
    await setReadFault(old, false);
    await api.context().setOffline(true);
    try {
      evidence.retired = await api.runPrepared(a, aInput);
    } finally {
      await api.context().setOffline(false);
    }
    evidence.missed = {
      a: await a.evaluate(() => globalThis.__retirementNoticesSuppressed),
      b: await b.evaluate(() => globalThis.__retirementNoticesSuppressed),
    };
    api.check(
      "Confirmed retirement stops a warm initialized tab that missed its notification",
      evidence.durable.retired &&
        evidence.missed.a > 0 &&
        !evidence.retired.ok &&
        evidence.retired.code === "offline-storage-retired" &&
        evidence.retiredPinStatus?.reason === "retired",
    );
    await observer.close();
    observer = null;
    await api.deploy();
    fresh = await api.openGame(null);
    const first = await run(
      evidence,
      api,
      fresh,
      freshId,
      "reauthorizationAttempt",
    );
    evidence.reactivated = await api.waitForReactivation(
      fresh,
      evidence.durable.generation,
    );
    await api.context().setOffline(true);
    try {
      evidence.superseded = await api.runPrepared(b, bInput);
    } finally {
      await api.context().setOffline(false);
    }
    await a.close();
    await b.close();
    evidence.controller = await api.loadReactivatedController(
      fresh,
      evidence.reactivated.generation,
    );
    await run(evidence, api, fresh, freshId, "reauthorized");
    const state = await api.snapshot(fresh);
    const newlyIssued = state.stores.grants.find(
      (row) => row.grant.payload.game_id === freshId,
    );
    evidence.freshPreparation = {
      runtimeId: newlyIssued?.grant.payload.runtime_id,
      storageGeneration: newlyIssued?.storageGeneration,
      readiness: state.stores.readiness,
    };
    api.check(
      "Genuine reactivation does not authorize an old warm lease in the superseded generation",
      (first.ok || first.code === "disabled") &&
        evidence.reauthorized.ok &&
        newlyIssued?.storageGeneration === evidence.reactivated.generation &&
        prepared(
          state,
          api.buildId,
          newlyIssued?.grant.payload.runtime_id,
          ["base", "recovery"],
          evidence.reactivated.generation,
        ) &&
        evidence.reactivated?.generation > evidence.durable.generation &&
        !evidence.reactivated.retired &&
        !evidence.superseded.ok &&
        evidence.superseded.code === "offline-storage-superseded" &&
        evidence.missed.b > 0,
    );
  } finally {
    await api.context().setOffline(false);
    for (const page of [a, b, observer, fresh])
      await page?.close().catch(() => undefined);
  }
}

export async function verifyStoragePolicyResilience(evidence, api) {
  evidence.unavailable = {};
  await unavailableStorage(evidence.unavailable, api);
  evidence.warm = {};
  await durableWarmAuthorization(evidence.warm, api);
}
