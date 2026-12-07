/**
 * Diagnostic observation of live WebAssembly memory capacity.
 *
 * The pinned ORT Web 1.22.0 build keeps its `WebAssembly.Memory` private, so a
 * property read cannot report the capacity of the neural WASM instance. This
 * module installs a passive capacity tracker in every newly created worker,
 * shared worker and service-worker realm *before* the realm runs its first
 * script, then reads the live instances back through CDP.
 *
 * The tracker only wraps the `WebAssembly.Memory` constructor and the two
 * instantiate entry points, records `WeakRef`s and reports the current
 * `buffer.byteLength`. It does not change instantiation, memory growth,
 * ownership or transfer semantics, so it is measurement instrumentation rather
 * than a runtime change. It is never shipped in the application bundle and is
 * only installed by the production-browser probes.
 *
 * Workers are reached through Chromium's own DevTools endpoint. The probes
 * launch the disposable profile with `--remote-debugging-port=0`, read the
 * actual port from `DevToolsActivePort`, and auto-attach before each target
 * starts. If the endpoint is unavailable the observer reports an explicit
 * unavailable reason instead of a zero or an estimate.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const MIB = 1024 * 1024;

/** Installed in a paused realm before its first script runs. */
export const WASM_CAPACITY_SOURCE = `(() => {
  if (globalThis.__hnefataflWasmCapacity) return 'installed';
  const NativeMemory = WebAssembly.Memory;
  const records = [];
  const track = (memory, source) => {
    if (!(memory instanceof NativeMemory)) return;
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
  const wrapInstantiation = (result) => {
    const instance = result && result.instance ? result.instance : result;
    try {
      const exported = instance && instance.exports && instance.exports.memory;
      if (exported instanceof NativeMemory) track(exported, 'module');
    } catch {
      /* A foreign result shape is not a WASM instance. */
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
  globalThis.__hnefataflWasmCapacity = {
    isolated: globalThis.crossOriginIsolated === true,
    report() {
      const seen = new Set();
      const reported = [];
      for (const record of records) {
        const memory = record.ref.deref();
        if (!memory) continue;
        const buffer = memory.buffer;
        if (seen.has(buffer)) continue;
        seen.add(buffer);
        reported.push({
          bytes: buffer.byteLength,
          shared:
            typeof SharedArrayBuffer !== 'undefined' &&
            buffer instanceof SharedArrayBuffer,
          source: record.source,
        });
      }
      return { isolated: globalThis.crossOriginIsolated === true, memories: reported };
    },
  };
  return 'installed';
})()`;

/** Shared memories are counted once across realms of the same renderer process. */
export function summarizeWasmCapacity(targets) {
  const independent = [];
  const unobserved = [];
  let unavailableReason = null;
  const shared = new Map();
  for (const target of targets) {
    const report = target.capacity;
    if (!report) {
      unobserved.push({
        type: target.type,
        url: target.url,
        reason: target.unavailable ?? 'the capacity tracker was not installed',
      });
      continue;
    }
    for (const memory of report.memories ?? []) {
      const bytes = Number(memory.bytes);
      if (!Number.isFinite(bytes) || bytes < 0) continue;
      if (memory.shared === true) {
        const key =
          String(target.processId ?? 'unknown') +
          ':' +
          String(memory.source ?? 'shared') +
          ':' +
          String(bytes);
        shared.set(key, (shared.get(key) ?? 0) + 1);
      } else {
        independent.push({ type: target.type, url: target.url, bytes });
      }
    }
  }
  const independentBytes = independent.reduce((total, item) => total + item.bytes, 0);
  const sharedBytes = [...shared.keys()].reduce((total, key) => {
    const bytes = Number(key.split(':').at(-1));
    return total + (Number.isFinite(bytes) ? bytes : 0);
  }, 0);
  if (!targets.length) {
    unavailableReason = 'no analysis runtime realm exposed a live WASM capacity';
  } else if (unobserved.length) {
    unavailableReason =
      unobserved.length +
      ' realm(s) did not expose a live WASM capacity: ' +
      unobserved
        .slice(0, 4)
        .map((item) => item.type + ': ' + item.reason)
        .join('; ');
  }
  return {
    available: targets.length > 0 && unobserved.length === 0,
    reason: unavailableReason,
    independent_bytes: independentBytes,
    shared_bytes: sharedBytes,
    total_bytes: independentBytes + sharedBytes,
    instances: independent,
    shared_instances: [...shared.entries()].map(([key, realms]) => ({
      key,
      realms,
    })),
    unobserved,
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
  }

  send(method, params = {}, sessionId) {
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
    try {
      this.socket.close();
    } catch {
      /* The browser may already be gone. */
    }
  }
}

/**
 * Attach to a disposable Chromium profile whose DevTools port is ephemeral.
 * Attach is idempotent per browser instance, so the probe can call it after
 * every launch/restart without leaking connections.
 */
export async function attachWasmCapacity({ userDataDir, label = 'browser', timeoutMs = 5_000 }) {
  const deadline = Date.now() + timeoutMs;
  let port = null;
  let path = null;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const [portLine, pathLine] = (await readFile(join(userDataDir, 'DevToolsActivePort'), 'utf8'))
        .trim()
        .split('\n');
      if (/^\d+$/.test(portLine) && pathLine?.startsWith('/')) {
        port = Number(portLine);
        path = pathLine;
        break;
      }
    } catch (error) {
      lastError = error;
    }
    await delay(50);
  }
  if (port === null) {
    return {
      available: false,
      reason:
        'the disposable Chromium profile exposed no DevToolsActivePort: ' +
        (lastError?.code ?? 'unknown reason'),
      attach: async () => undefined,
      observe: async () => ({}),
      close: async () => undefined,
    };
  }
  let cdp;
  try {
    cdp = await BrowserCdp.connect(port, path);
  } catch (error) {
    return {
      available: false,
      reason: 'the disposable Chromium DevTools endpoint is unavailable: ' + String(error),
      attach: async () => undefined,
      observe: async () => ({}),
      close: async () => undefined,
    };
  }
  const targets = new Map();
  let failure = null;
  const labelFor = (info) => label + ':' + info.type + ':' + (info.url ?? '').slice(0, 120);
  const install = async (sessionId) => {
    try {
      await cdp.send(
        'Runtime.evaluate',
        { expression: WASM_CAPACITY_SOURCE, returnByValue: true },
        sessionId,
      );
      return null;
    } catch (error) {
      return String(error.message ?? error);
    }
  };
  const resume = (sessionId) =>
    cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => undefined);
  cdp.on(async (message) => {
    if (message.method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo, waitingForDebugger } = message.params;
      const type = targetInfo.type;
      if (type === 'page') {
        // Dedicated workers are children of the page target, so auto-attach must
        // also be enabled on the page session itself, where pausing for the
        // pre-execution install is safe.
        cdp
          .send(
            'Target.setAutoAttach',
            { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
            sessionId,
          )
          .catch(() => undefined);
        if (waitingForDebugger) await resume(sessionId);
        return;
      }
      if (type === 'worker' || type === 'shared_worker') {
        const error = await install(sessionId);
        // Chromium can attach the same target through more than one session;
        // one target must count once.
        if (targets.has(targetInfo.targetId)) {
          if (waitingForDebugger) await resume(sessionId);
          return;
        }
        targets.set(targetInfo.targetId, {
          sessionId,
          targetId: targetInfo.targetId,
          type,
          url: targetInfo.url ?? '',
          installError: error,
          beforeFirstScript: waitingForDebugger === true,
          label: labelFor(targetInfo),
        });
        if (error) failure = failure ?? error;
        if (waitingForDebugger) await resume(sessionId);
        return;
      }
      if (type === 'service_worker') {
        // A service worker that is paused before its first script cannot answer
        // Runtime.evaluate, so it is instrumented immediately after attaching.
        // The service worker is a static shell/cache realm; every analysis WASM
        // runtime lives in a dedicated worker below. Its capacities are still
        // reported when the tracker can read them.
        if (targets.has(targetInfo.targetId)) {
          if (waitingForDebugger) await resume(sessionId);
          return;
        }
        targets.set(targetInfo.targetId, {
          sessionId,
          targetId: targetInfo.targetId,
          type,
          url: targetInfo.url ?? '',
          installError: null,
          beforeFirstScript: false,
          label: labelFor(targetInfo),
        });
        const targetId = targetInfo.targetId;
        install(sessionId).then((error) => {
          const target = targets.get(targetId);
          if (target) target.installError = error;
        });
        if (waitingForDebugger) await resume(sessionId);
        return;
      }
      if (waitingForDebugger) await resume(sessionId);
    }
    if (message.method === 'Target.detachedFromTarget') {
      for (const [targetId, target] of targets) {
        if (target.sessionId === message.params.sessionId) targets.delete(targetId);
      }
    }
  });
  try {
    await cdp.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
  } catch (error) {
    cdp.close();
    return {
      available: false,
      reason: 'Chromium auto-attach is unavailable: ' + String(error.message ?? error),
      attach: async () => undefined,
      observe: async () => ({}),
      close: async () => undefined,
    };
  }
  return {
    available: true,
    reason: failure,
    async attach() {
      /* Sessions are maintained by the auto-attach listener. */
    },
    async observe() {
      const results = [];
      for (const target of [...targets.values()]) {
        if (target.installError) {
          results.push({
            type: target.type,
            targetId: target.targetId,
            url: target.url,
            unavailable: target.installError,
          });
          continue;
        }
        try {
          const [{ result }, heap] = await Promise.all([
            cdp.send(
              'Runtime.evaluate',
              {
                expression:
                  'JSON.stringify(globalThis.__hnefataflWasmCapacity ? globalThis.__hnefataflWasmCapacity.report() : null)',
                returnByValue: true,
              },
              target.sessionId,
            ),
            cdp
              .send('Runtime.getHeapUsage', {}, target.sessionId)
              .catch(() => null),
          ]);
          const report = result?.value ? JSON.parse(result.value) : null;
          results.push({
            type: target.type,
            targetId: target.targetId,
            url: target.url,
            capacity: report,
            heap: heap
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
            unavailable: String(error.message ?? error),
          });
        }
      }
      const summary = summarizeWasmCapacity(results);
      return {
        ...summary,
        targets: results.map(({ type, url, capacity, unavailable, heap, targetId }) => ({
          type,
          targetId: targetId ?? null,
          url,
          memories: capacity?.memories ?? null,
          isolated: capacity?.isolated ?? null,
          heap: heap ?? null,
          unavailable: unavailable ?? null,
        })),
      };
    },
    async close() {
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
