/**
 * Diagnostic observation of live WebAssembly memory capacity.
 *
 * The pinned ORT Web 1.22.0 build keeps its `WebAssembly.Memory` private, so a
 * property read cannot report the capacity of the neural WASM instance. This
 * module installs a passive capacity tracker in every newly created worker,
 * shared worker and service-worker realm, then reads the live instances back
 * through Chromium's DevTools protocol.
 *
 * Dedicated and shared workers are paused before their first script, the
 * tracker is installed, and only then is the realm resumed. That ordering is
 * recorded per target and is required before a capacity total is considered
 * complete. Nested workers (children of a worker target) are attached the same
 * way. Service-worker realms are instrumented after they attach because a
 * paused service worker cannot answer `Runtime.evaluate`; they are reported but
 * never counted as an analysis runtime and never required for completeness.
 *
 * Accounting rules:
 *  - Independent memories are counted once per live realm. The tracker
 *    de-duplicates the same `WebAssembly.Memory` observed twice (constructor
 *    and module export) by buffer identity inside one realm.
 *  - Shared memories are de-duplicated inside a realm, but their identity
 *    across realms cannot be proven with supported instrumentation even when
 *    sizes match. When more than one realm reports shared memory, or its
 *    renderer process is unknown, the shared capacity is reported as ambiguous
 *    and the exact total becomes unavailable rather than under-counted.
 *  - A realm that cannot be read is reported as unavailable with a reason.
 *  - Watching a realm that never had the tracker installed before its first
 *    script makes the observation incomplete, never a silent zero.
 *
 * Instrumentation is probe-only: it is never part of the application bundle or
 * a production API, and the DevTools endpoint is only opened for disposable
 * local probe profiles.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const MIB = 1024 * 1024;
const MAX_TRACKED_MEMORIES = 64;
const MAX_INSTALL_TOKENS = 16;
const ANALYSIS_RUNTIME_URL = /\/browser-analysis\/runtime\//;
const BINDING_NAME = '__hnefataflWasmCapacityReport';
const REPORT_INTERVAL_MS = 500;
const REPORT_FRESH_MS = 2_000;
const REPORT_STALE_LIMIT_MS = 30_000;

/** Installed in a paused realm before its first script runs. */
export const WASM_CAPACITY_SOURCE = `(() => {
  const existing = globalThis.__hnefataflWasmCapacity;
  if (existing && existing.version === 3) return 'installed';
  if (existing) return 'legacy';
  const NativeMemory = WebAssembly.Memory;
  const NativeInstance = WebAssembly.Instance;
  const records = [];
  const tokens = new Set();
  let truncated = false;
  const track = (memory, source) => {
    if (!(memory instanceof NativeMemory)) return;
    if (records.length >= ${MAX_TRACKED_MEMORIES}) {
      truncated = true;
      return;
    }
    records.push({ ref: new WeakRef(memory), source });
  };
  function TrackedMemory(descriptor) {
    const memory = new NativeMemory(descriptor);
    track(memory, 'constructor');
    return memory;
  }
  TrackedMemory.prototype = NativeMemory.prototype;
  Object.defineProperty(TrackedMemory, 'name', { value: 'Memory' });
  Object.defineProperty(WebAssembly, 'Memory', {
    value: TrackedMemory,
    writable: true,
    configurable: true,
  });
  const trackExports = (exports) => {
    if (!exports) return;
    try {
      for (const name of Object.keys(exports)) {
        const value = exports[name];
        if (value instanceof NativeMemory) track(value, 'export:' + name);
      }
    } catch {
      /* A foreign exports object is not a WebAssembly instance. */
    }
  };
  const wrapInstantiation = (result) => {
    const instance = result && result.instance ? result.instance : result;
    try {
      trackExports(instance && instance.exports);
    } catch {
      /* Not a WebAssembly instance. */
    }
    return result;
  };
  const instantiate = WebAssembly.instantiate;
  if (typeof instantiate === 'function') {
    WebAssembly.instantiate = function (...args) {
      const result = instantiate.apply(this, args);
      return result && typeof result.then === 'function'
        ? result.then(wrapInstantiation)
        : wrapInstantiation(result);
    };
  }
  const instantiateStreaming = WebAssembly.instantiateStreaming;
  if (typeof instantiateStreaming === 'function') {
    WebAssembly.instantiateStreaming = function (...args) {
      const result = instantiateStreaming.apply(this, args);
      return result && typeof result.then === 'function'
        ? result.then(wrapInstantiation)
        : wrapInstantiation(result);
    };
  }
  if (typeof NativeInstance === 'function') {
    function TrackedInstance(module, imports) {
      const instance = new NativeInstance(module, imports);
      try {
        trackExports(instance.exports);
      } catch {
        /* Not a WebAssembly instance. */
      }
      return instance;
    }
    TrackedInstance.prototype = NativeInstance.prototype;
    Object.defineProperty(TrackedInstance, 'name', { value: 'Instance' });
    Object.defineProperty(WebAssembly, 'Instance', {
      value: TrackedInstance,
      writable: true,
      configurable: true,
    });
  }
  globalThis.__hnefataflWasmCapacity = {
    version: 3,
    isolated: globalThis.crossOriginIsolated === true,
    reportInterval: null,
    installToken(token) {
      if (typeof token !== 'string') return false;
      if (!tokens.has(token) && tokens.size >= ${MAX_INSTALL_TOKENS}) {
        truncated = true;
        return false;
      }
      tokens.add(token);
      return true;
    },
    start(bindingName, intervalMs) {
      if (this.reportInterval !== null) return;
      const send = () => {
        try {
          const report = globalThis.__hnefataflWasmCapacity.report();
          const binding = globalThis[bindingName];
          if (typeof binding === 'function') binding(JSON.stringify(report));
        } catch {
          /* The host may have detached. */
        }
      };
      // Growth is reported as soon as the realm regains its event loop, so a
      // long synchronous search only delays the periodic heartbeat, not a
      // capacity change.
      const grow = NativeMemory.prototype.grow;
      if (typeof grow === 'function') {
        NativeMemory.prototype.grow = function (...args) {
          const result = grow.apply(this, args);
          setTimeout(send, 0);
          return result;
        };
      }
      this.reportInterval = setInterval(send, intervalMs);
      send();
    },
    report() {
      const seen = new Set();
      const memories = [];
      for (const record of records) {
        const memory = record.ref.deref();
        if (!memory) continue;
        const buffer = memory.buffer;
        if (seen.has(buffer)) continue;
        seen.add(buffer);
        memories.push({
          bytes: buffer.byteLength,
          shared:
            typeof SharedArrayBuffer !== 'undefined' &&
            buffer instanceof SharedArrayBuffer,
          source: record.source,
        });
      }
      return {
        version: 3,
        isolated: globalThis.crossOriginIsolated === true,
        truncated,
        memories,
        tokens: [...tokens],
      };
    },
  };
  return 'installed';
})()`;

/**
 * Aggregate one observation. Shared memory is exact only when every shared
 * observation is the sole one for its renderer process and the process is
 * known; otherwise it is ambiguous and the exact total is withheld.
 */
export function summarizeWasmCapacity(targets) {
  const independent = [];
  const sharedByRealm = [];
  const unobserved = [];
  let truncated = false;
  for (const target of targets) {
    const report = target.capacity;
    if (!report) {
      unobserved.push({
        targetId: target.targetId ?? null,
        type: target.type,
        url: target.url,
        reason: target.unavailable ?? 'the capacity tracker was not installed',
      });
      continue;
    }
    if (report.truncated === true) truncated = true;
    for (const memory of report.memories ?? []) {
      const bytes = Number(memory.bytes);
      if (!Number.isFinite(bytes) || bytes < 0) continue;
      if (memory.shared === true) {
        sharedByRealm.push({
          targetId: target.targetId ?? null,
          type: target.type,
          url: target.url,
          processId: Number.isSafeInteger(target.processId) ? target.processId : null,
          bytes,
        });
      } else {
        independent.push({
          targetId: target.targetId ?? null,
          type: target.type,
          url: target.url,
          bytes,
        });
      }
    }
  }
  const independentBytes = independent.reduce((total, item) => total + item.bytes, 0);
  const perProcess = new Map();
  let sharedAmbiguous = false;
  for (const item of sharedByRealm) {
    if (item.processId === null) {
      sharedAmbiguous = true;
      continue;
    }
    const key = String(item.processId);
    const entries = perProcess.get(key) ?? [];
    entries.push(item);
    perProcess.set(key, entries);
  }
  let sharedExactBytes = 0;
  let sharedAmbiguousBytes = 0;
  for (const entries of perProcess.values()) {
    if (entries.length > 1) {
      // Equal capacity and shared renderer identity are not proof of identity.
      sharedAmbiguous = true;
      sharedAmbiguousBytes += entries.reduce((total, item) => total + item.bytes, 0);
    } else {
      sharedExactBytes += entries[0].bytes;
    }
  }
  for (const item of sharedByRealm) {
    if (item.processId === null) sharedAmbiguousBytes += item.bytes;
  }
  return {
    available: targets.length > 0 && unobserved.length === 0 && !sharedAmbiguous && !truncated,
    reason:
      unobserved.length > 0
        ? unobserved.length +
          ' realm(s) did not expose a live WASM capacity: ' +
          unobserved
            .slice(0, 4)
            .map((item) => item.type + ': ' + item.reason)
            .join('; ')
        : sharedAmbiguous
          ? 'shared WebAssembly memory was observed in more than one realm or without a renderer identity, so its capacity is ambiguous'
          : truncated
            ? 'a realm exceeded the bounded tracker capacity, so its live total is incomplete'
            : !targets.length
              ? 'no analysis runtime realm was observed'
              : null,
    independent_bytes: independentBytes,
    shared_bytes: sharedAmbiguous ? null : sharedExactBytes,
    ambiguous_bytes: sharedAmbiguous ? sharedAmbiguousBytes : 0,
    total_bytes: sharedAmbiguous || truncated ? null : independentBytes + sharedExactBytes,
    instances: independent,
    shared_instances: sharedByRealm.map((item) => ({
      targetId: item.targetId,
      type: item.type,
      processId: item.processId,
      bytes: item.bytes,
    })),
    unobserved,
    truncated,
  };
}

class BrowserCdp {
  static async connect(port, path) {
    const endpoint = `ws://127.0.0.1:${port}${path}`;
    const socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP connection timed out')), 5_000);
      socket.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      socket.onerror = () => {
        clearTimeout(timer);
        reject(new Error('CDP connection failed'));
      };
    });
    return new BrowserCdp(socket);
  }

  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
    socket.onmessage = ({ data }) => {
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message ?? 'CDP error'));
        else resolve(message.result ?? {});
        return;
      }
      for (const listener of this.listeners) listener(message);
    };
    socket.onclose = () => this.#settle(new Error('CDP connection closed'));
  }

  #settle(error) {
    this.closed = true;
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
  }

  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(new Error('CDP connection is closed'));
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, 10_000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.socket.send(JSON.stringify(payload));
    });
  }

  on(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close() {
    if (this.closed) return;
    this.#settle(new Error('CDP observer closed'));
    try {
      this.socket.close();
    } catch {
      /* The browser may already be gone. */
    }
  }
}

async function readEndpoint(userDataDir, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const [portLine, pathLine] = (
        await readFile(join(userDataDir, 'DevToolsActivePort'), 'utf8')
      )
        .trim()
        .split('\n');
      if (/^\d+$/.test(portLine) && pathLine?.startsWith('/')) {
        return { port: Number(portLine), path: pathLine };
      }
    } catch (error) {
      lastError = error;
    }
    await delay(50);
  }
  throw new Error(
    'the disposable Chromium profile exposed no DevToolsActivePort: ' +
      (lastError?.code ?? 'unknown reason'),
  );
}

/**
 * Attach to a disposable Chromium profile whose DevTools port is ephemeral.
 * The observer keeps one bounded record per live target and reports an explicit
 * unavailable result when the endpoint or a realm cannot be observed.
 */
export async function attachWasmCapacity({ userDataDir, label = 'browser', timeoutMs = 5_000 }) {
  const unavailable = (reason) => ({
    available: false,
    reason,
    attach: async () => undefined,
    observe: async () => ({
      available: false,
      reason,
      independent_bytes: null,
      shared_bytes: null,
      ambiguous_bytes: null,
      total_bytes: null,
      instances: [],
      shared_instances: [],
      unobserved: [],
      incomplete: [{ reason }],
      targets: [],
    }),
    close: async () => undefined,
  });
  let endpoint;
  try {
    endpoint = await readEndpoint(userDataDir, timeoutMs);
  } catch (error) {
    return unavailable(String(error.message ?? error));
  }
  let cdp;
  try {
    cdp = await BrowserCdp.connect(endpoint.port, endpoint.path);
  } catch (error) {
    return unavailable('the disposable Chromium DevTools endpoint is unavailable: ' + error);
  }

  /** targetId -> live target record (deduplicates duplicate sessions). */
  const targets = new Map();
  /** targetId -> most recent pushed capacity report. */
  const latestReports = new Map();
  /** targetId -> why a direct read did not return a report. */
  const diagnostics = new Map();
  const pageAttachFailures = new Set();
  const nestedAttachFailures = new Set();
  let markSequence = 0;
  let installSequence = 0;
  let observedAnalysisTarget = false;
  let closed = false;
  let lock = Promise.resolve();

  const markNameFor = (targetId) =>
    `hnefatafl-wasm-capacity-${label}-${targetId.slice(0, 8)}-${++markSequence}`;

  const install = async (sessionId, targetId, paused) => {
    const token = `install-${targetId.slice(0, 8)}-${++installSequence}`;
    let installError = null;
    let status = 'failed';
    try {
      await cdp.send('Runtime.addBinding', { name: BINDING_NAME }, sessionId);
      const { result } = await cdp.send(
        'Runtime.evaluate',
        {
          expression: `${WASM_CAPACITY_SOURCE} && (() => {
            const tracker = globalThis.__hnefataflWasmCapacity;
            if (!tracker || tracker.version !== 3) return 'legacy';
            return tracker.installToken(${JSON.stringify(token)}) ? 'token' : 'truncated';
          })()`,
          returnByValue: true,
        },
        sessionId,
      );
      status = result?.value ?? 'failed';
      if (status === 'legacy') installError = 'a legacy tracker was already installed';
      else if (status === 'truncated') installError = 'the tracker token bound was exceeded';
      else if (status !== 'token') installError = 'the tracker token was not recorded';
      else {
        // The realm pushes its live report on its own event loop, so sampling
        // never waits behind a long synchronous computation.
        await cdp.send(
          'Runtime.evaluate',
          {
            expression: `globalThis.__hnefataflWasmCapacity.start(${JSON.stringify(BINDING_NAME)}, ${REPORT_INTERVAL_MS})`,
            returnByValue: true,
          },
          sessionId,
        );
      }
    } catch (error) {
      installError = String(error.message ?? error);
    }
    // The mark is only emitted if shared memory appears and renderer identity
    // becomes necessary, so the common non-shared configuration pays nothing.
    return {
      sessionId,
      token,
      status,
      paused: paused === true,
      installError,
      installedAt: Date.now(),
      mark: installError ? null : markNameFor(targetId),
    };
  };

  const MAX_ATTEMPTS = 4;
  const record = (sessionId, targetInfo, attempt) => {
    targets.set(targetInfo.targetId, {
      sessionId,
      targetId: targetInfo.targetId,
      type: targetInfo.type,
      url: targetInfo.url ?? '',
      processId: null,
      detached: false,
      attempts: [attempt],
    });
  };
  const appendAttempt = (target, attempt) => {
    if (!target) return;
    target.attempts.push(attempt);
    // Keep paused evidence and the newest fallback within a bounded record.
    if (target.attempts.length > MAX_ATTEMPTS) {
      const paused = target.attempts.filter((entry) => entry.paused);
      target.attempts = [...paused.slice(-2), ...target.attempts.slice(-2)].slice(-MAX_ATTEMPTS);
    }
  };
  /** Serialize attachment handling per target so duplicate events cannot race. */
  const attachmentChains = new Map();
  const serializedAttachment = (params) => {
    const targetId = params.targetInfo?.targetId ?? 'unknown';
    const previous = attachmentChains.get(targetId) ?? Promise.resolve();
    const next = previous
      .then(() => handleAttachment(params))
      .catch(() => undefined);
    attachmentChains.set(targetId, next);
    void next.finally(() => {
      if (attachmentChains.get(targetId) === next) attachmentChains.delete(targetId);
    });
    return next;
  };

  const resume = (sessionId) =>
    cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => undefined);

  const enableAutoAttach = (sessionId, failureSet) =>
    cdp
      .send(
        'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
        sessionId,
      )
      .catch(() => {
        if (failureSet) failureSet.add(sessionId);
      });

  const handleAttachment = async ({ sessionId, targetInfo, waitingForDebugger }) => {
    {
      const type = targetInfo.type;
      if (type === 'page') {
        // Enable worker auto-attach while the page is still paused (the command
        // resolves against the paused session), then resume it. A worker the
        // page creates after resume is therefore paused before its first script.
        await enableAutoAttach(sessionId, pageAttachFailures);
        if (waitingForDebugger) await resume(sessionId);
        return;
      }
      if (type === 'worker' || type === 'shared_worker') {
        if (ANALYSIS_RUNTIME_URL.test(targetInfo.url ?? '')) observedAnalysisTarget = true;
        // Enable nested-worker auto-attach before installing or resuming. A
        // worker that is already executing can still create children during the
        // install round-trips; enabling first is what makes those children
        // paused before their first script.
        await enableAutoAttach(sessionId, nestedAttachFailures);
        if (targets.has(targetInfo.targetId)) {
          // Duplicate attachment session. It proves early instrumentation only
          // when this session is genuinely paused and the install performed
          // through this exact session succeeds; another session's paused flag
          // is not evidence.
          const existing = targets.get(targetInfo.targetId);
          const attempt = await install(
            sessionId,
            targetInfo.targetId,
            waitingForDebugger,
          );
          appendAttempt(existing, attempt);
          existing.sessionId = sessionId;
          if (waitingForDebugger) await resume(sessionId);
          if (!attempt.installError) void requestReport(existing);
          return;
        }
        const installed = await install(sessionId, targetInfo.targetId, waitingForDebugger);
        record(sessionId, targetInfo, installed);
        if (waitingForDebugger) await resume(sessionId);
        // The paused-context install can precede the realm's final execution
        // context. Record a separate post-resume attempt so a replaced context
        // is detectable; it never counts as pre-execution instrumentation.
        void install(sessionId, targetInfo.targetId, false)
          .then((fallback) => {
            appendAttempt(targets.get(targetInfo.targetId), fallback);
            requestReport(targets.get(targetInfo.targetId));
          })
          .catch(() => undefined);
        return;
      }
      if (type === 'service_worker') {
        if (targets.has(targetInfo.targetId)) {
          if (waitingForDebugger) await resume(sessionId);
          return;
        }
        const targetId = targetInfo.targetId;
        const placeholder = {
          sessionId,
          token: null,
          status: 'pending',
          paused: false,
          installError: null,
          installedAt: Date.now(),
          mark: null,
        };
        record(sessionId, targetInfo, placeholder);
        install(sessionId, targetId, false).then((installed) => {
          const target = targets.get(targetId);
          if (target) target.attempts = [installed];
        });
        if (waitingForDebugger) await resume(sessionId);
        return;
      }
      if (waitingForDebugger) await resume(sessionId);
      return;
    }
  };
  cdp.on((message) => {
    if (message.method === 'Runtime.bindingCalled' && message.params.name === BINDING_NAME) {
      const target = [...targets.values()].find(
        (entry) => entry.sessionId === message.params.sessionId,
      );
      if (!target) return undefined;
      try {
        latestReports.set(target.targetId, {
          report: JSON.parse(message.params.payload),
          receivedAt: Date.now(),
        });
      } catch {
        /* Ignore a malformed report; the next push replaces it. */
      }
      return undefined;
    }
    if (message.method === 'Target.attachedToTarget') {
      return serializedAttachment(message.params);
    }
    if (message.method === 'Target.detachedFromTarget') {
      for (const target of targets.values()) {
        if (target.sessionId === message.params.sessionId) target.detached = true;
      }
    }
    return undefined;
  });
  try {
    // Pause every new target until this connection has enabled its own
    // auto-attach. Otherwise a page created by a reload can start its first
    // script before worker auto-attach is active and a worker would be
    // instrumented only after execution.
    await cdp.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });
  } catch (error) {
    cdp.close();
    return unavailable('Chromium auto-attach is unavailable: ' + String(error.message ?? error));
  }

  const resolveProcesses = async (records) => {
    const pending = records.filter(
      (target) => target && target.mark && !Number.isSafeInteger(target.processId),
    );
    if (!pending.length) return;
    const pids = new Map();
    const receive = (message) => {
      if (message.method !== 'Tracing.dataCollected') return;
      for (const event of message.params.value ?? []) {
        if (event.name) pids.set(event.name, event.pid);
      }
    };
    const offTracing = cdp.on(receive);
    let tracing = false;
    try {
      await cdp.send('Tracing.start', {
        traceConfig: { includedCategories: ['blink.user_timing'] },
        transferMode: 'ReportEvents',
      });
      tracing = true;
      await Promise.all(
        pending.map(async (target) => {
          try {
            await cdp.send(
              'Runtime.evaluate',
              {
                expression: `performance.mark(${JSON.stringify(target.mark)}); performance.clearMarks(${JSON.stringify(target.mark)});`,
                returnByValue: true,
              },
              target.sessionId,
            );
          } catch {
            /* The target may have detached. */
          }
        }),
      );
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        const stop = (message) => {
          if (message.method !== 'Tracing.tracingComplete') return;
          clearTimeout(timer);
          offComplete();
          resolve();
        };
        const offComplete = cdp.on(stop);
      });
    } catch {
      /* Process attribution is optional; shared accounting becomes ambiguous. */
    } finally {
      offTracing();
      if (tracing) await cdp.send('Tracing.end').catch(() => undefined);
      for (const target of pending) {
        const pid = pids.get(target.mark);
        if (Number.isSafeInteger(pid)) target.processId = pid;
      }
    }
  };

  const reportRequests = new Set();
  function requestReport(target) {
    if (!target || reportRequests.has(target.targetId)) return;
    reportRequests.add(target.targetId);
    reportRequests.add(target.targetId);
    cdp
      .send(
        'Runtime.evaluate',
        {
          expression: `JSON.stringify({
            present:
              typeof globalThis.__hnefataflWasmCapacity === 'object' &&
              globalThis.__hnefataflWasmCapacity !== null &&
              globalThis.__hnefataflWasmCapacity.version === 3,
            report:
              typeof globalThis.__hnefataflWasmCapacity === 'object' &&
              globalThis.__hnefataflWasmCapacity !== null &&
              globalThis.__hnefataflWasmCapacity.version === 3
                ? globalThis.__hnefataflWasmCapacity.report()
                : null,
          })`,
          returnByValue: true,
        },
        target.sessionId,
      )
      .then(({ result }) => {
        if (!result?.value) return;
        try {
          const probe = JSON.parse(result.value);
          latestReports.set(target.targetId, {
            report: probe.present ? probe.report : null,
            absent: !probe.present,
            receivedAt: Date.now(),
          });
        } catch {
          /* A malformed report is replaced by the next observation. */
        }
      })
      .catch(() => undefined)
      .finally(() => reportRequests.delete(target.targetId));
  }

  const observe = async ({ expectedAnalysisWorkers = null, includeHeap = false } = {}) => {
    if (closed) {
      return {
        available: false,
        reason: 'the WASM capacity observer is closed',
        independent_bytes: null,
        shared_bytes: null,
        ambiguous_bytes: null,
        total_bytes: null,
        instances: [],
        shared_instances: [],
        unobserved: [],
        incomplete: [{ reason: 'observer closed' }],
        targets: [],
      };
    }
    const run = async () => {
      let liveTargetInfos = [];
      try {
        liveTargetInfos = (await cdp.send('Target.getTargets')).targetInfos;
      } catch (error) {
        return {
          available: false,
          reason: 'the browser target list is unavailable: ' + String(error.message ?? error),
          independent_bytes: null,
          shared_bytes: null,
          ambiguous_bytes: null,
          total_bytes: null,
          instances: [],
          shared_instances: [],
          unobserved: [],
          incomplete: [{ reason: 'target list unavailable' }],
          targets: [],
        };
      }
      const liveAnalysis = liveTargetInfos.filter(
        (info) =>
          (info.type === 'worker' || info.type === 'shared_worker') &&
          ANALYSIS_RUNTIME_URL.test(info.url ?? ''),
      );
      // A probe that attached after a realm started (or missed an auto-attach
      // event) still attaches the live target, records the late instrumentation
      // and reports it as incomplete rather than silently omitting it.
      for (const info of liveAnalysis) {
        if (targets.has(info.targetId)) continue;
        try {
          const { sessionId } = await cdp.send('Target.attachToTarget', {
            targetId: info.targetId,
            flatten: true,
          });
          if (!sessionId) continue;
          const installed = await install(sessionId, info.targetId, false);
          record(sessionId, { type: info.type, targetId: info.targetId, url: info.url }, installed);
          observedAnalysisTarget = true;
        } catch {
          /* The target may have detached; it stays reported as unobserved. */
        }
      }
      const liveIds = new Set(liveAnalysis.map((info) => info.targetId));
      const results = [];
      for (const target of [...targets.values()]) {
        if (target.detached || !liveIds.has(target.targetId)) continue;
        const attempts = target.attempts ?? [];
        const currentTokens = (report) => new Set(report?.tokens ?? []);
        const successful = (attempt) =>
          Boolean(attempt) && !attempt.installError && typeof attempt.token === 'string';
        const evaluateInstrumentation = (report) => {
          const tokens = currentTokens(report);
          const early = attempts.some(
            (attempt) => attempt.paused && successful(attempt) && tokens.has(attempt.token),
          );
          if (early) return 'early';
          const hadPausedInstall = attempts.some(
            (attempt) => attempt.paused && successful(attempt),
          );
          if (hadPausedInstall) return 'replaced';
          const current = attempts.some(
            (attempt) => successful(attempt) && tokens.has(attempt.token),
          );
          return current ? 'post-start' : 'unverified';
        };
        if (
          !latestReports.get(target.targetId)?.report &&
          !attempts.some(successful) &&
          (target.retries ?? 0) < 2
        ) {
          // A target attached during teardown or a context replacement can have
          // its first install race the execution context. Retry the install a
          // bounded number of times; a genuinely dead realm still reports
          // incomplete and is never counted as observed.
          target.retries = (target.retries ?? 0) + 1;
          const retry = await install(target.sessionId, target.targetId, false);
          appendAttempt(target, retry);
          void requestReport(target);
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
        const failedAttempt = attempts.find(
          (attempt) => attempt.installError && !attempt.paused,
        );
        if (!attempts.length || (failedAttempt && !attempts.some(successful))) {
          results.push({
            type: target.type,
            targetId: target.targetId,
            url: target.url,
            processId: target.processId,
            instrumentation: 'failed',
            beforeFirstScript: false,
            unavailable: failedAttempt?.installError ?? 'the tracker was not installed',
          });
          continue;
        }
        const pushed = latestReports.get(target.targetId);
        const fresh = pushed && Date.now() - pushed.receivedAt <= REPORT_FRESH_MS;
        try {
          const trackerAbsent = pushed?.absent === true;
          let report = trackerAbsent ? null : (pushed?.report ?? null);
          const age = pushed ? Date.now() - pushed.receivedAt : null;
          if (!fresh) {
            // Never block the sampler behind a realm that is busy with a long
            // synchronous search: request a fresh report in the background and
            // use the last real observation while it is still meaningful.
            requestReport(target);
          }
          if (report && age !== null && age > REPORT_STALE_LIMIT_MS) {
            results.push({
              type: target.type,
              targetId: target.targetId,
              url: target.url,
              processId: target.processId,
              instrumentation: evaluateInstrumentation(report),
              beforeFirstScript: false,
              unavailable: 'the last capacity report is ' + age + ' ms old',
            });
            continue;
          }
          if (!report) {
            const hadPausedInstall = attempts.some(
              (attempt) => attempt.paused && successful(attempt),
            );
            results.push({
              type: target.type,
              targetId: target.targetId,
              url: target.url,
              processId: target.processId,
              instrumentation:
                trackerAbsent && hadPausedInstall ? 'replaced' : 'unavailable',
              beforeFirstScript: false,
              unavailable: trackerAbsent
                ? 'the instrumented execution context was replaced'
                : 'no capacity report was received from this realm',
            });
            continue;
          }
          const heap = includeHeap
            ? await cdp
                .send('Runtime.getHeapUsage', {}, target.sessionId)
                .catch(() => null)
            : null;
          const instrumentation = evaluateInstrumentation(report);
          results.push({
            type: target.type,
            targetId: target.targetId,
            url: target.url,
            processId: target.processId,
            beforeFirstScript: instrumentation === 'early',
            instrumentation,
            report_age_ms: age,
            capacity: report,
            heap:
              heap && includeHeap
                ? {
                    used_bytes: heap.usedSize ?? null,
                    total_bytes: heap.totalSize ?? null,
                    backing_storage_bytes: heap.backingStorageSize ?? null,
                    embedder_bytes: heap.embedderHeapUsedSize ?? null,
                  }
                : null,
          });
        } catch (error) {
          results.push({
            type: target.type,
            targetId: target.targetId,
            url: target.url,
            processId: target.processId,
            instrumentation: 'unavailable',
            beforeFirstScript: false,
            unavailable: String(error.message ?? error),
          });
        }
      }
      const sharedRecords = results.filter((result) =>
        (result.capacity?.memories ?? []).some((memory) => memory.shared === true),
      );
      if (sharedRecords.length) {
        await resolveProcesses(
          sharedRecords.map((result) => targets.get(result.targetId)),
        );
        for (const result of sharedRecords) {
          result.processId = targets.get(result.targetId)?.processId ?? null;
        }
      }
      const analysisResults = results.filter(
        (result) => result.type === 'worker' || result.type === 'shared_worker',
      );
      const summary = summarizeWasmCapacity(results);
      const unobservedLive = liveAnalysis.filter(
        (info) => !results.some((result) => result.targetId === info.targetId),
      );
      const lateInstrumented = analysisResults.filter(
        (result) => result.instrumentation !== 'early',
      );
      const incomplete = [];
      if (unobservedLive.length) {
        incomplete.push(
          unobservedLive.length +
            ' live analysis worker(s) were not attached: ' +
            unobservedLive
              .slice(0, 3)
              .map((info) => info.url)
              .join(', '),
        );
      }
      if (lateInstrumented.length) {
        const replaced = lateInstrumented.filter(
          (result) => result.instrumentation === 'replaced',
        ).length;
        const unavailable = lateInstrumented.filter(
          (result) => result.instrumentation === 'unavailable' || result.instrumentation === 'failed',
        ).length;
        const postStart = lateInstrumented.length - replaced - unavailable;
        const parts = [];
        if (postStart)
          parts.push(postStart + ' instrumented after their first script');
        if (replaced)
          parts.push(replaced + ' lost the instrumented execution context');
        if (unavailable) parts.push(unavailable + ' could not be instrumented');
        incomplete.push(parts.join('; '));
      }
      if (pageAttachFailures.size) {
        incomplete.push(
          pageAttachFailures.size + ' page target(s) could not enable nested auto-attach',
        );
      }
      if (nestedAttachFailures.size) {
        incomplete.push(
          nestedAttachFailures.size + ' worker target(s) could not enable nested auto-attach',
        );
      }
      if (Number.isSafeInteger(expectedAnalysisWorkers)) {
        if (expectedAnalysisWorkers > analysisResults.length) {
          incomplete.push(
            expectedAnalysisWorkers +
              ' active analysis worker(s) were reported by the page but only ' +
              analysisResults.length +
              ' were observed',
          );
        }
        if (
          expectedAnalysisWorkers === 0 &&
          analysisResults.length === 0 &&
          !observedAnalysisTarget
        ) {
          incomplete.push(
            'no analysis runtime realm has ever been observed in this browser process',
          );
        }
      } else if (!analysisResults.length && !liveAnalysis.length) {
        incomplete.push('no analysis runtime realm is live and none was expected');
      }
      // A genuine disposal is a measured zero only when the page reports no
      // active analysis workers and this observer already saw an analysis realm.
      const disposedZero =
        analysisResults.length === 0 &&
        liveAnalysis.length === 0 &&
        expectedAnalysisWorkers === 0 &&
        observedAnalysisTarget;
      const available = incomplete.length === 0 && (summary.available || disposedZero);
      return {
        ...summary,
        available,
        reason: incomplete.length ? incomplete.join('; ') : summary.reason,
        total_bytes: available ? (summary.available ? summary.total_bytes : 0) : null,
        incomplete,
        expected_analysis_workers: Number.isSafeInteger(expectedAnalysisWorkers)
          ? expectedAnalysisWorkers
          : null,
        observed_analysis_workers: analysisResults.length,
        maximum_report_age_ms: results.reduce(
          (maximum, result) => Math.max(maximum, result.report_age_ms ?? 0),
          0,
        ),
        targets: results.map((result) => ({
          type: result.type,
          targetId: result.targetId,
          url: result.url,
          processId: result.processId,
          instrumentation: result.instrumentation ?? null,
          beforeFirstScript: result.beforeFirstScript,
          report_age_ms: result.report_age_ms ?? null,
          memories: result.capacity?.memories ?? null,
          isolated: result.capacity?.isolated ?? null,
          heap: result.heap ?? null,
          unavailable: result.unavailable ?? null,
        })),
      };
    };
    const result = lock.then(run, run);
    lock = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  return {
    available: true,
    reason: null,
    async attach() {
      /* Sessions are maintained by the auto-attach listener. */
    },
    observe,
    /** Test-only: snapshot the tracked targets and replay an attachment event. */
    __targets() {
      return [...targets.values()].map((target) => ({
        sessionId: target.sessionId,
        targetId: target.targetId,
        type: target.type,
        url: target.url,
        processId: target.processId,
        attempts: (target.attempts ?? []).map((attempt) => ({
          sessionId: attempt.sessionId,
          token: attempt.token,
          status: attempt.status,
          paused: attempt.paused,
          installError: attempt.installError,
        })),
        detached: target.detached,
      }));
    },
    __attachForTest(params) {
      return handleAttachment(params);
    },
    async close() {
      if (closed) return;
      closed = true;
      await lock.catch(() => undefined);
      cdp.close();
    },
  };
}

/**
 * Total live capacity budget for the sustained acceptance profiles. The three
 * analysis realms initialize at 20.06, 20.06 and 16.78 MiB of linear memory and
 * were measured at 60.1 MiB total; 128 MiB keeps more than 2x headroom for a
 * legitimate growth step while still failing a real capacity regression.
 */
export const WASM_CAPACITY_BUDGET_BYTES = 128 * MIB;
