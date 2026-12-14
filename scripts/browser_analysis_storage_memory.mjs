/** Phase 6 additions to the Phase 5 sustained production-browser workload. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
  processMemoryDetail,
  rendererCheckpoint,
  sampledAllocations,
} from "./browser_analysis_memory_diagnostics.mjs";
import { WASM_CAPACITY_BUDGET_BYTES } from "./browser_analysis_wasm_capacity.mjs";

const MiB = 1024 * 1024;
const budgets = {
  max_process_rss_bytes: 2048 * MiB,
  max_js_heap_used_bytes: 384 * MiB,
  max_cache_bytes: 96 * MiB,
  max_workers: 4,
  // Live WebAssembly capacity of every analysis realm, with shared memories
  // counted once. The observed maximum is far below this bound; the budget
  // exists so a genuine capacity regression is detectable.
  max_wasm_heap_capacity_bytes: WASM_CAPACITY_BUDGET_BYTES,
};
const comparisonLimit = (baseline) => Math.max(MiB, baseline * 0.25);

const DOCUMENT_LIFECYCLE = {
  "warm offline recovery": "preserved",
  "cancellation and disposal": "preserved",
  "cold neural model restoration": "replaced",
  "runtime replacement": "preserved",
  "native quota pressure and exact-grant repair": "preserved",
  "signed expiry": "preserved",
  "genuine session revocation and reacquisition": "preserved",
  "policy retirement and reactivation": "preserved",
};

async function processRss(processInfo) {
  const values = await Promise.all(
    processInfo.map(async ({ id, type, cpuTime }) => {
      try {
        const status = await readFile("/proc/" + id + "/status", "utf8");
        const resident = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
        return {
          id,
          type,
          cpuTime,
          rss: resident ? Number(resident[1]) * 1024 : null,
        };
      } catch {
        return { id, type, cpuTime, rss: null };
      }
    }),
  );
  return {
    processes: values,
    // Preserve partial observations of short-lived renderers as unavailable.
    bytes:
      values.length && values.every((entry) => entry.rss !== null)
        ? values.reduce((total, entry) => total + entry.rss, 0)
        : null,
  };
}

function stability(samples, metric, limit, start, duration) {
  const points = samples.filter((sample) => Number.isFinite(sample[metric]));
  const values = points.map((sample) => sample[metric]);
  if (!values.length)
    return { available: 0, growthPass: false, budgetPass: false };
  const average = (items) =>
    items.reduce((sum, item) => sum + item, 0) / items.length;
  const tenth = Math.max(1, Math.floor(values.length / 10));
  const baseline = values[0];
  const maximum = Math.max(...values);
  const mean = average(values);
  const minutes = points.map(
    ({ timestamp_ms }) => (timestamp_ms - start) / 60000,
  );
  const mid = average(minutes);
  const slope = values.reduce(
    (sum, value, index) => sum + (minutes[index] - mid) * (value - mean),
    0,
  );
  const variance = values.reduce(
    (sum, _value, index) => sum + (minutes[index] - mid) ** 2,
    0,
  );
  return {
    available: values.length,
    coverage: values.length / samples.length,
    longestUsableGapMs: Math.max(
      points[0].timestamp_ms - start,
      start + duration - points.at(-1).timestamp_ms,
      ...points
        .slice(1)
        .map(
          ({ timestamp_ms }, index) =>
            timestamp_ms - points[index].timestamp_ms,
        ),
    ),
    earlyAverage: average(values.slice(0, tenth)),
    lateAverage: average(values.slice(-tenth)),
    slopeBytesPerMinute: variance ? slope / variance : null,
    baseline,
    maximum,
    growthBytes: maximum - baseline,
    growthThresholdBytes: comparisonLimit(baseline),
    growthPass: maximum - baseline <= comparisonLimit(baseline),
    budgetPass: maximum <= limit,
  };
}

async function observePassiveIdle(cdp) {
  const observations = [];
  const started = performance.now();
  for (let second = 0; second <= 45; second += 5) {
    if (second) await delay(Math.max(0, second * 1000 - (performance.now() - started)));
    const [{ processInfo }, { targetInfos }] = await Promise.all([
      cdp.send("SystemInfo.getProcessInfo"),
      cdp.send("Target.getTargets"),
    ]);
    const rss = await processRss(processInfo);
    observations.push({
      elapsed_ms: Math.round(performance.now() - started),
      process_rss_bytes: rss.bytes,
      processes: rss.processes,
      workerTargets: targetInfos.filter(({ type }) =>
        ["service_worker", "worker"].includes(type))
        .map(({ type, url }) => ({ type, url })),
    });
  }
  return observations;
}

export async function sustainedStorageWorkload(evidence, profile, api) {
  const duration = {
    "sustained-10m": 600_000,
    "sustained-30m": 1_800_000,
    diagnostic: 144_000,
  }[profile];
  assert(duration, "Use a defined sustained or diagnostic memory profile");
  const diagnostic = profile === "diagnostic";
  // Diagnostic-only comparison switch. Acceptance profiles always use the full
  // capacity observation required by the memory gate.
  const observation = diagnostic ? (api.observation ?? "full") : "full";
  const warmup = diagnostic ? 25_000 : 60_000;
  evidence.profile = profile;
  evidence.observation = observation;
  evidence.warmup_ms = warmup;
  evidence.requested_duration_ms = duration;
  evidence.budgets = budgets;
  evidence.samples = [];
  evidence.transitions = [];
  if (diagnostic) evidence.diagnostics = [];
  evidence.work = {
    jarl: 0,
    neural: 0,
    controlledCancellations: 0,
    failedRequests: 0,
    strengthByMethod: {},
    timeline: [],
    completedByMethod: {},
    providers: {},
    failures: [],
  };
  evidence.unavailableMetrics = {};
  evidence.wasmCapacity = {
    available: false,
    reason: "no live WASM capacity observation was recorded",
  };
  const games = {
    jarl: await api.createGame(false),
    tablut: await api.createGame(false, "tablut"),
    copenhagen: await api.createGame(false, "copenhagen"),
    neural: await api.createGame(true),
  };
  evidence.games = games;
  const inputs = {};
  for (const [kind, game] of Object.entries(games)) {
    inputs[kind] = await api.localInput(game, 0);
  }
  const alternate = api.stageRuntime();
  const original = api.runtimeIdentity();
  let page = await api.openGame(games.jarl);
  let browserCdp;
  let pageCdp;
  let measuredPage;
  let measuredBrowser;
  let stopped = false;
  let finishAfter = null;
  let iteration = 0;
  let activeOperation = null;

  async function connect() {
    const context = api.context();
    if (context !== measuredBrowser) {
      measuredBrowser = context;
      await browserCdp?.detach().catch(() => undefined);
      browserCdp = await context.browser().newBrowserCDPSession();
    }
    if (page !== measuredPage) {
      measuredPage = page;
      await pageCdp?.detach().catch(() => undefined);
      pageCdp = await context.newCDPSession(page);
      await pageCdp.send("Performance.enable");
      if (diagnostic) {
        await pageCdp.send("HeapProfiler.startSampling", {
          samplingInterval: 65536,
          includeObjectsCollectedByMajorGC: true,
          includeObjectsCollectedByMinorGC: true,
        }).catch((error) => {
          evidence.allocationSamplingError = String(error).split("\n")[0];
        });
      }
      await api.measureCacheWork(page);
    }
  }

  async function run(kind, progressOnly = false) {
    const began = Math.round(performance.now() - started);
    let result = await api.runPrepared(page, inputs[kind], progressOnly);
    if (result.code === "analysis_context_stale") {
      inputs[kind] = await api.localInput(games[kind], 0);
      result = await api.runPrepared(page, inputs[kind], progressOnly);
    }
    if (result.ok && result.report?.status === "complete" && result.provider) {
      const { advisor, time_limit } = inputs[kind].settings;
      const config = advisor?.config;
      // Preserve the effective inputs on every completion. The canonical
      // server config omits the default MCTS wrapper.
      const strength = {
        seconds: time_limit,
        algorithm: config?.algorithm,
        depth: config?.depth,
        heuristic: config?.heuristic,
        wrapper: kind === "neural" ? (config?.search_wrapper ?? "mcts") : undefined,
        iterations: config?.iterations,
        temperature: config?.temperature,
      };
      const recorded = (evidence.work.strengthByMethod[kind] ??= { strength, count: 0 });
      if (JSON.stringify(recorded.strength) === JSON.stringify(strength)) recorded.count++;
      evidence.work.timeline.push({
        kind,
        transition: activeOperation,
        started_ms: began,
        finished_ms: Math.round(performance.now() - started),
        stages: result.stages,
        stage_offsets_ms: result.stageTimes,
      });
      evidence.work[kind === "neural" ? "neural" : "jarl"]++;
      evidence.work.completedByMethod[kind] =
        (evidence.work.completedByMethod[kind] ?? 0) + 1;
      const provider = result.provider;
      evidence.work.providers[provider] =
        (evidence.work.providers[provider] ?? 0) + 1;
    } else {
      evidence.work.failedRequests++;
      if (evidence.work.failures.length < 50)
        evidence.work.failures.push({
          phase: activeOperation,
          kind,
          category: result.category ?? null,
          detail: result.error ?? result.report?.status ?? null,
        });
    }
    return result;
  }

  const started = performance.now();
  // Sequential sampling uses real monotonic timestamps and reports any missing values.
  const collect = async () => {
    while (!stopped) {
      const tick = performance.now();
      const sample = {
        timestamp_ms: Math.round(tick - started),
        transition: activeOperation,
        process_rss_bytes: null,
        js_heap_used_bytes: null,
        wasm_heap_capacity_bytes: null,
        cache_bytes: null,
        workers: null,
        service_workers: null,
        sessions: null,
        outstanding_downloads: null,
        outstanding_cache_operations: null,
        runtime_reservations: null,
        completed_requests:
          evidence.work.jarl +
          evidence.work.neural +
          evidence.work.controlledCancellations +
          evidence.work.failedRequests,
        successful_searches: evidence.work.jarl + evidence.work.neural,
      };
      try {
        await connect();
        const [metrics, { processInfo }, storage] = await Promise.all([
          pageCdp.send("Performance.getMetrics"),
          browserCdp.send("SystemInfo.getProcessInfo"),
          api.measure(page),
        ]);
        const rss = await processRss(processInfo);
        sample.process_rss_bytes = rss.bytes;
        sample.processes = rss.processes;
        sample.js_heap_used_bytes =
          metrics.metrics.find(({ name }) => name === "JSHeapUsedSize")
            ?.value ?? null;
        sample.js_heap_total_bytes =
          metrics.metrics.find(({ name }) => name === "JSHeapTotalSize")
            ?.value ?? null;
        Object.assign(sample, storage);
        sample.workers = api
          .context()
          .pages()
          .flatMap((tab) => tab.workers())
          .filter((worker) =>
            worker.url().includes("/browser-analysis/runtime/"),
          ).length;
        sample.service_workers = api.context().serviceWorkers().length;
        if (api.observeWasm && observation !== "off") {
          // One tracker read per live analysis realm. Heap reads, DOM counters
          // and Linux PSS stay in the diagnostic profile so the acceptance
          // sampler keeps its one-second cadence.
          const capacity = await api.observeWasm({
            expectedAnalysisWorkers: sample.workers,
            includeHeap: observation === "full",
          });
          sample.wasm_capacity = {
            available: capacity?.available === true,
            reason: capacity?.reason ?? null,
            independent_bytes: capacity?.independent_bytes ?? null,
            shared_bytes: capacity?.shared_bytes ?? null,
            ambiguous_bytes: capacity?.ambiguous_bytes ?? null,
            total_bytes: capacity?.total_bytes ?? null,
            incomplete: capacity?.incomplete ?? [],
            expected_analysis_workers:
              capacity?.expected_analysis_workers ?? null,
            maximum_report_age_ms: capacity?.maximum_report_age_ms ?? null,
            observed_analysis_workers:
              capacity?.observed_analysis_workers ?? null,
            targets: (capacity?.targets ?? []).map((target) => ({
              type: target.type,
              url: target.url,
              processId: target.processId ?? null,
              beforeFirstScript: target.beforeFirstScript ?? null,
              report_age_ms: target.report_age_ms ?? null,
              memories: target.memories,
              heap: target.heap,
              unavailable: target.unavailable ?? null,
            })),
          };
          if (capacity?.available === true)
            sample.wasm_heap_capacity_bytes = capacity.total_bytes;
        }
        if (diagnostic && observation === "full") {
          const [dom, heap, renderers] = await Promise.all([
            pageCdp.send("Memory.getDOMCounters").catch(() => null),
            pageCdp.send("Runtime.getHeapUsage").catch(() => null),
            Promise.all(
              rss.processes
                .filter(({ type }) => type === "renderer")
                .map(async ({ id }) => ({
                  id,
                  ...(await processMemoryDetail(id)),
                })),
            ),
          ]);
          // Attribution only: DOM counters and Linux PSS are read from the
          // probe, never from the application runtime.
          sample.dom_counters = dom;
          sample.heap_usage = heap;
          sample.renderers = renderers;
          sample.page_metrics = Object.fromEntries(
            metrics.metrics
              .filter(({ name }) =>
                [
                  "Documents",
                  "Frames",
                  "Nodes",
                  "LayoutObjects",
                  "JSEventListeners",
                ].includes(name),
              )
              .map(({ name, value }) => [name, value]),
          );
          sample.diagnostic = { probeMemory: process.memoryUsage() };
        }
      } catch (error) {
        sample.unavailable = String(error).split("\n")[0];
      }
      sample.sampling_ms = Math.round(performance.now() - tick);
      evidence.samples.push(sample);
      if (finishAfter !== null && tick >= finishAfter) {
        evidence.duration_ms = sample.timestamp_ms - warmup;
        break;
      }
      const next = 1000 - (performance.now() - tick);
      if (next > 0) await delay(next);
    }
  };

  let samples;
  async function checkpoint(name) {
    const allocations = await sampledAllocations(pageCdp).catch(() => null);
    const observed = await rendererCheckpoint(api.context(), name).catch((error) => ({
      name, error: String(error).split("\n")[0],
    }));
    const workers = api
      .context()
      .pages()
      .flatMap((tab) => tab.workers())
      .filter((worker) =>
        worker.url().includes("/browser-analysis/runtime/"),
      ).length;
    const capacity =
      observation === "off"
        ? { available: false, reason: "observation disabled for this diagnostic" }
        : await api
            .observeWasm?.({
              expectedAnalysisWorkers: workers,
              includeHeap: observation === "full",
            })
            .catch((error) => ({ available: false, reason: String(error) }));
    evidence.diagnostics.push({ timestamp_ms: Math.round(performance.now() - started),
      ...observed, capacity, allocations });
  }
  async function transition(name, task) {
    activeOperation = name;
    const record = {
      name,
      started_ms: Math.round(performance.now() - started),
      document: DOCUMENT_LIFECYCLE[name] ?? "preserved",
    };
    evidence.transitions.push(record);
    try {
      if (diagnostic) await checkpoint(name + " before");
      record.evidence = await task();
      record.ok = record.evidence?.ok === true;
    } catch (error) {
      record.ok = false;
      record.error = String(error.stack ?? error);
    } finally {
      if (diagnostic) await checkpoint(name + " after");
      record.finished_ms = Math.round(performance.now() - started);
      activeOperation = null;
    }
  }
  const phases = [
    [
      "warm offline recovery",
      async () => {
        assert((await run("jarl")).ok);
        await api.context().setOffline(true);
        try {
          return await run("jarl");
        } finally {
          await api.context().setOffline(false);
        }
      },
    ],
    [
      "cancellation and disposal",
      async () => {
        const result = await api.cancelAfterWorkerResult(page, inputs.jarl);
        const before = page.workers().map((worker) => worker.url());
        const disposed = await api.dispose(page);
        if (result.category === "cancelled")
          evidence.work.controlledCancellations++;
        return {
          ok:
            result.category === "cancelled" &&
            disposed?.managedRuntimeInstances === 0,
          result,
          disposed,
          workersBeforeDisposal: before,
          workersAfterDisposal: page.workers().map((worker) => worker.url()),
        };
      },
    ],
    [
      "cold neural model restoration",
      async () => {
        assert((await run("neural")).ok);
        // A persistent Chromium profile can restore its open tabs on startup.
        // The dashboard is the probe's workload host. Close it before exiting
        // Chromium so the cold replay is the only application document restored
        // by this transition.
        await page.close();
        const recovered = await api.offlineGame(
          games.neural,
          (restoredPage) => {
            page = restoredPage;
          },
          diagnostic ? () => checkpoint("cold recovery before returning online") : undefined,
        );
        return {
          ok:
            recovered.originUnreachable &&
            recovered.estimate &&
            recovered.state?.localResultEvents.some(
              (event) => event.kind === "complete",
            ),
          recovered,
        };
      },
    ],
    [
      "runtime replacement",
      async () => {
        try {
          const activated = await api.activateRuntime(alternate);
          await api.dispose(page);
          const result = await run("jarl");
          const observed = await api.measure(page);
          return {
            ok: result.ok && observed.runtime_id === alternate,
            activated,
            result,
            observed,
          };
        } finally {
          await api.activateRuntime(original);
          await api.dispose(page);
        }
      },
    ],
    [
      "native quota pressure and exact-grant repair",
      async () => {
        const repairGame = await api.createGame();
        const seed = await api.runLocal(page, repairGame);
        assert(
          seed.ok,
          "Prepare a fresh authorization on the existing workload page",
        );
        const record = {};
        await api.pressureRepair(record, page, repairGame);
        return {
          ok:
            record.repairedEstimate?.ok &&
            record.server?.grantCount === 0 &&
            JSON.stringify(record.before) === JSON.stringify(record.after),
          ...record,
        };
      },
    ],
    [
      "signed expiry",
      async () => {
        const expiringGame = await api.createGame();
        const seed = await api.runLocal(page, expiringGame);
        assert(
          seed.ok,
          "Prepare a fresh signed authorization in the current runtime",
        );
        return api.expire(
          page,
          expiringGame,
          await api.localInput(expiringGame, 0),
        );
      },
    ],
    [
      "genuine session revocation and reacquisition",
      async () => {
        const record = await api.revoke(page);
        const loginStatus = await api.reauthenticate(page);
        for (const [kind, game] of Object.entries(games))
          inputs[kind] = await api.localInput(game, 0);
        const reauthorized = await run("jarl");
        return { ...record, loginStatus, reauthorized, ok: record.ok && reauthorized.ok };
      },
    ],
    [
      "policy retirement and reactivation",
      async () => {
        await api.deploy("server_only");
        await api.loadHost(page);
        const stored = await api.waitForRetired(page);
        await api.deploy();
        await api.loadHost(page);
        const first = await api.runPrepared(page, inputs.jarl);
        const active = await api.waitForReactivation(page, stored.generation);
        const controller = await api.loadReactivatedController(
          page,
          active.generation,
        );
        const restored = await run("jarl");
        return {
          ok:
            stored.retired &&
            active.generation > stored.generation &&
            (first.ok || first.code === "disabled") &&
            restored.ok,
          retired: stored,
          activationAttempt: first,
          active,
          controller,
          restored,
        };
      },
    ],
  ];
  try {
    samples = collect();
    for (const kind of Object.keys(games)) await run(kind);
    if (diagnostic) await checkpoint("initial runtime and neural session");
    const deadline = started + warmup + duration;
    let next = 0;
    while (performance.now() < deadline) {
      const elapsed = performance.now() - started - warmup;
      if (
        next < phases.length &&
        elapsed >= ((next + 1) * duration) / (phases.length + 1)
      ) {
        await transition(...phases[next++]);
      } else {
        const kind =
          Object.keys(games)[iteration++ % Object.keys(games).length];
        // Full results remain in the transition evidence. Steady progress only
        // needs status and provider, so avoid serializing a replay result into
        // the Playwright host for every successful search.
        await run(kind, true);
        await delay(50);
      }
      if (iteration % 100 === 0) await api.save();
    }
    // Close on the first real tick after productive work, even if the last
    // request ran past the deadline. Never infer a sample between ticks.
    finishAfter = performance.now();
    await samples;
  } finally {
    stopped = true;
    await samples;
    const runtime = await api.dispose(page).catch(() => null);
    const disposed = runtime ? Math.round(performance.now() - started) : null;
    const observed = await api.measure(page).catch(() => null);
    if (diagnostic) await checkpoint("after final resource settlement");
    evidence.afterDisposal = {
      disposed_ms: disposed,
      samples: [],
      runtime,
      observed,
      analysisWorkers: page
        .workers()
        .filter((worker) => worker.url().includes("/browser-analysis/runtime/"))
        .length,
    };
    // A separate idle window on the workload clock, before diagnostic GC.
    // The analysis workers should be gone. The surviving page heap remains
    // directly comparable with the productive Performance.getMetrics series.
    if (!diagnostic && disposed !== null) {
      for (let index = 0; index <= 6; index++) {
        if (index) await delay(5000);
        const point = {
          timestamp_ms: Math.round(performance.now() - started),
          process_rss_bytes: null,
          js_heap_used_bytes: null,
        };
        try {
          await connect();
          const [info, heap] = await Promise.all([
            browserCdp.send("SystemInfo.getProcessInfo").catch(() => null),
            pageCdp.send("Runtime.getHeapUsage").catch(() => null),
          ]);
          const rss = await processRss(info?.processInfo ?? []);
          point.processes = rss.processes;
          point.process_rss_bytes = rss.bytes;
          point.js_heap_used_bytes = heap?.usedSize ?? null;
          point.analysis_workers = api.context().pages().flatMap((tab) => tab.workers())
            .filter((worker) => worker.url().includes("/browser-analysis/runtime/")).length;
        } catch (error) {
          point.unavailable = String(error).split("\n")[0];
        }
        evidence.afterDisposal.samples.push(point);
      }
    }
    if (pageCdp) {
      evidence.idleHeapAfterDisposal = await pageCdp
        .send("Runtime.getHeapUsage")
        .catch(() => null);
      if (diagnostic) {
        // Observe how the same browser settles when the probe stops querying
        // its documents and workers. This happens after the workload and
        // before any diagnostic garbage collection.
        evidence.passiveIdle = await observePassiveIdle(browserCdp).catch((error) => ({
          error: String(error).split("\n")[0],
        }));
      }
      // Run a distinct diagnostic after the measured window.
      if (
        await pageCdp.send("HeapProfiler.collectGarbage").then(
          () => true,
          () => false,
        )
      ) {
        evidence.idleHeapAfterDiagnosticGC = await pageCdp
          .send("Runtime.getHeapUsage")
          .catch(() => null);
      }
    }
    await page.close().catch(() => undefined);
    await pageCdp?.detach().catch(() => undefined);
    await browserCdp?.detach().catch(() => undefined);
  }
  const measured = evidence.samples.filter(
    (sample) => sample.timestamp_ms >= warmup,
  );
  const capacitySamples = measured.filter((sample) =>
    Number.isFinite(sample.wasm_heap_capacity_bytes),
  );
  const lastCapacityReason = [...measured]
    .reverse()
    .map((sample) => sample.wasm_capacity?.reason)
    .find((reason) => typeof reason === "string" && reason);
  evidence.wasmCapacity = {
    available:
      capacitySamples.length > 0 &&
      capacitySamples.length >= measured.length * 0.8,
    observations: capacitySamples.length,
    of: measured.length,
    maximum_bytes: capacitySamples.length
      ? Math.max(...capacitySamples.map((sample) => sample.wasm_heap_capacity_bytes))
      : null,
    minimum_bytes: capacitySamples.length
      ? Math.min(...capacitySamples.map((sample) => sample.wasm_heap_capacity_bytes))
      : null,
    maximum_independent_bytes: capacitySamples.length
      ? Math.max(
          ...capacitySamples.map(
            (sample) => sample.wasm_capacity?.independent_bytes ?? 0,
          ),
        )
      : null,
    maximum_shared_bytes: capacitySamples.length
      ? Math.max(
          ...capacitySamples.map(
            (sample) => sample.wasm_capacity?.shared_bytes ?? 0,
          ),
        )
      : null,
    maximum_ambiguous_bytes: capacitySamples.length
      ? Math.max(
          ...capacitySamples.map(
            (sample) => sample.wasm_capacity?.ambiguous_bytes ?? 0,
          ),
        )
      : null,
    incomplete_reasons: [
      ...new Set(
        measured.flatMap((sample) => sample.wasm_capacity?.incomplete ?? []),
      ),
    ].slice(0, 8),
    expected_analysis_workers: [
      ...new Set(
        measured.map((sample) => sample.wasm_capacity?.expected_analysis_workers ?? null),
      ),
    ].filter((value) => value !== null),
    reason:
      lastCapacityReason ??
      "the disposable probe recorded no live WASM capacity observation",
  };
  if (!evidence.wasmCapacity.available)
    evidence.unavailableMetrics.wasm_heap_capacity_bytes =
      evidence.wasmCapacity.reason;
  const cadence = measured
    .slice(1)
    .map((sample, index) => sample.timestamp_ms - measured[index].timestamp_ms);
  const samplingTimes = measured
    .map((sample) => sample.sampling_ms)
    .filter((value) => Number.isFinite(value))
    .sort((left, right) => left - right);
  const median = (values) =>
    values.length ? values[Math.floor(values.length / 2)] : null;
  evidence.sampling = {
    samples: measured.length,
    window_ms: evidence.duration_ms,
    samples_per_second: evidence.duration_ms
      ? measured.length / (evidence.duration_ms / 1000)
      : null,
    median_interval_ms: median([...cadence].sort((left, right) => left - right)),
    maximum_interval_ms: cadence.length ? Math.max(...cadence) : null,
    median_sampling_ms: median(samplingTimes),
    maximum_sampling_ms: samplingTimes.length ? samplingTimes.at(-1) : null,
  };
  const activeSamples = measured.filter(
    (sample, index) =>
      index > 0 &&
      sample.successful_searches > measured[index - 1].successful_searches,
  ).length;
  const midpoint = measured[Math.floor(measured.length / 2)];
  evidence.progress = {
    activeSamples,
    requiredActiveSamples: Math.max(2, Math.ceil((measured.length - 1) * 0.25)),
    firstHalf:
      midpoint &&
      midpoint.successful_searches > measured[0].successful_searches,
    secondHalf:
      midpoint &&
      measured.at(-1).successful_searches > midpoint.successful_searches,
    observedWindowMs: measured.length
      ? measured.at(-1).timestamp_ms - measured[0].timestamp_ms
      : 0,
  };
  evidence.stability = {
    process_rss_bytes: stability(
      measured,
      "process_rss_bytes",
      budgets.max_process_rss_bytes,
      warmup,
      duration,
    ),
    js_heap_used_bytes: stability(
      measured,
      "js_heap_used_bytes",
      budgets.max_js_heap_used_bytes,
      warmup,
      duration,
    ),
    cache_peak: Math.max(...measured.map((sample) => sample.cache_bytes ?? -1)),
    worker_peak: Math.max(...measured.map((sample) => sample.workers ?? -1)),
  };
  api.check(
    profile + " performs all scheduled lifecycle transitions",
    evidence.transitions.length === phases.length &&
      evidence.transitions.every(({ ok }) => ok),
  );
  api.check(
    profile + " measures the full window with both real local methods",
    evidence.duration_ms >= duration &&
      evidence.work.jarl > 0 &&
      evidence.work.neural > 0 &&
      evidence.progress.activeSamples >=
        evidence.progress.requiredActiveSamples &&
      evidence.progress.firstHalf &&
      evidence.progress.secondHalf &&
      evidence.progress.observedWindowMs >= duration - 1_000,
  );
  api.check(
    profile + " completes ongoing work with no unexpected workload failures",
    evidence.work.failedRequests === 0 &&
      Object.keys(games).every(
        (kind) => evidence.work.completedByMethod[kind] > 0,
      ),
    evidence.work,
  );
  const { runtime, observed, analysisWorkers } = evidence.afterDisposal;
  api.check(
    profile +
      " settles workers, downloads, reservations and cache operations after disposal",
    analysisWorkers === 0 &&
      runtime?.managedRuntimeInstances === 0 &&
      runtime.loadedNeuralSessions === 0 &&
      runtime.transfers === 0 &&
      runtime.reservedBytes === 0 &&
      runtime.cacheOperations === 0 &&
      observed?.runtime_reservations === 0 &&
      observed.runtime_network_requests === 0 &&
      observed.outstanding_cache_operations.document === 0 &&
      observed.outstanding_cache_operations.worker === 0 &&
      observed.runtime_admission.length === 0 &&
      observed.pending_runtime_admission.length === 0,
    evidence.afterDisposal,
  );
  if (diagnostic) return;
  evidence.acceptance = api.validate({
    profile,
    warmup_ms: warmup,
    duration_ms: evidence.duration_ms,
    budgets,
    samples: evidence.samples,
    unavailable_metrics: evidence.unavailableMetrics,
  });
  api.check(
    profile + " meets the established measurable sustained-memory gates",
    evidence.acceptance.structural_ok,
    evidence.acceptance,
  );
}
