/** Diagnostics are run separately from the sustained acceptance windows. */
import { once } from 'node:events';

/** Diagnostic-only record of durable readiness invalidations. */
export function observeDeliveryMessages() {
  const events = [];
  globalThis.__analysisDeliveryMessages = events;
  try {
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type !== 'RUNTIME_RESOURCE_INVALID') return;
      events.push({
        runtimeId: event.data.runtimeId,
        path: event.data.path,
        group: event.data.group,
        reason: event.data.reason,
        version: event.data.version,
        invalidation: event.data.invalidation,
        at: Date.now(),
      });
      if (events.length > 40) events.shift();
    });
  } catch {
    /* No service worker in this document. */
  }
}
import { readFile } from 'node:fs/promises';

export function observeMemoryIO() {
  if (globalThis.__analysisMemoryIO) return;
  const state = (globalThis.__analysisMemoryIO = {
    runtimeBodyReads: 0,
    runtimeBodyBytes: 0,
    runtimeClones: 0,
    largeBufferCopies: {},
    storagePolicyReads: 0,
    storagePolicyReadMs: 0,
  });
  const paths = new WeakMap();
  for (const prototype of [Cache.prototype, CacheStorage.prototype]) {
    const match = prototype.match;
    prototype.match = async function (request, ...args) {
      const response = await match.call(this, request, ...args);
      if (response)
        paths.set(
          response,
          request instanceof Request ? request.url : String(request),
        );
      return response;
    };
  }
  const path = (response) => paths.get(response) ?? response.url;
  const clone = Response.prototype.clone;
  Response.prototype.clone = function () {
    const result = clone.call(this);
    paths.set(result, path(this));
    if (path(this).includes('/browser-analysis/runtime/'))
      state.runtimeClones++;
    return result;
  };
  const arrayBuffer = Response.prototype.arrayBuffer;
  Response.prototype.arrayBuffer = async function () {
    const result = await arrayBuffer.call(this);
    if (path(this).includes('/browser-analysis/runtime/')) {
      state.runtimeBodyReads++;
      state.runtimeBodyBytes += result.byteLength;
    }
    return result;
  };
  const slice = ArrayBuffer.prototype.slice;
  ArrayBuffer.prototype.slice = function (...args) {
    const result = slice.apply(this, args);
    if (result.byteLength >= 1024 * 1024) {
      const caller = new Error().stack?.split('\n')[2]?.trim() ?? 'unavailable';
      if (
        state.largeBufferCopies[caller] ||
        Object.keys(state.largeBufferCopies).length < 16
      ) {
        const totals = (state.largeBufferCopies[caller] ??= {
          count: 0,
          bytes: 0,
        });
        totals.count++;
        totals.bytes += result.byteLength;
      }
    }
    return result;
  };
  const get = IDBObjectStore.prototype.get;
  IDBObjectStore.prototype.get = function (key) {
    const request = get.call(this, key);
    if (this.name === 'metadata' && key === 'storage-policy') {
      state.storagePolicyReads++;
      const started = performance.now();
      const settled = () => {
        state.storagePolicyReadMs += performance.now() - started;
      };
      request.addEventListener('success', settled, { once: true });
      request.addEventListener('error', settled, { once: true });
    }
    return request;
  };
}

export async function processMemoryDetail(pid) {
  try {
    const text = await readFile(`/proc/${pid}/smaps_rollup`, 'utf8');
    const bytes = (label) => {
      const line = new RegExp(`^${label}:\\s+(\\d+)\\s+kB`, 'm').exec(text);
      return line ? Number(line[1]) * 1024 : null;
    };
    return {
      pss: bytes('Pss'),
      anonymousPss: bytes('Pss_Anon'),
      filePss: bytes('Pss_File'),
      shmemPss: bytes('Pss_Shmem'),
      privateDirty: bytes('Private_Dirty'),
    };
  } catch (error) {
    return { unavailable: error.code ?? error.message };
  }
}

export async function processMemoryMappings(pid, limit = 14) {
  let text;
  try {
    text = await readFile(`/proc/${pid}/smaps`, 'utf8');
  } catch (error) {
    return { unavailable: error.code ?? error.message };
  }
  const groups = new Map();
  let current = null;
  const flush = () => {
    if (!current) return;
    current.name = current.name || '[anonymous]';
    let entry = groups.get(current.name);
    if (!entry) {
      entry = {
        name: current.name,
        mappings: 0,
        rss: 0,
        pss: 0,
        privateDirty: 0,
      };
      groups.set(current.name, entry);
    }
    entry.mappings++;
    entry.rss += current.rss;
    entry.pss += current.pss;
    entry.privateDirty += current.privateDirty;
    current = null;
  };
  for (const line of text.split('\n')) {
    const header = /^([0-9a-f]+)-[0-9a-f]+\s+\S+\s+\S+\s+\S+\s+\S+\s*(.*)$/.exec(line);
    if (header) {
      flush();
      current = { name: header[2].trim(), rss: 0, pss: 0, privateDirty: 0 };
      continue;
    }
    if (!current) continue;
    const field = /^(Rss|Pss|Private_Dirty):\s+(\d+)\s+kB/.exec(line);
    if (!field) continue;
    const bytes = Number(field[2]) * 1024;
    if (field[1] === 'Rss') current.rss += bytes;
    else if (field[1] === 'Pss') current.pss += bytes;
    else current.privateDirty += bytes;
  }
  flush();
  const sorted = [...groups.values()].sort((a, b) => b.pss - a.pss);
  return {
    totalPss: [...groups.values()].reduce((total, entry) => total + entry.pss, 0),
    top: sorted.slice(0, limit),
    anonymous: sorted
      .filter((entry) => entry.name.startsWith('[anonymous') || entry.name === '[anonymous]')
      .reduce((total, entry) => total + entry.pss, 0),
  };
}

/** A performance mark identifies the actual renderer for each document/worker. */
export async function rendererCheckpoint(context, name) {
  const cdp = await context.browser().newBrowserCDPSession();
  const timings = [];
  const prefix = 'hnefatafl-phase6-memory-';
  const results = [];
  const targets = [];
  for (const page of context.pages()) {
    targets.push({ runtime: page, type: 'page' });
    for (const worker of page.workers())
      targets.push({ runtime: worker, type: 'dedicated-worker' });
  }
  for (const worker of context.serviceWorkers())
    targets.push({ runtime: worker, type: 'service-worker' });
  const receive = ({ value }) => {
    for (const event of value) {
      if (event.name?.startsWith(prefix))
        timings.push({ mark: event.name, pid: event.pid });
    }
  };
  cdp.on('Tracing.dataCollected', receive);
  try {
    await cdp.send('Tracing.start', {
      traceConfig: { includedCategories: ['blink.user_timing'] },
      transferMode: 'ReportEvents',
    });
    try {
      await Promise.all(
        targets.map(async ({ runtime: target, type }, index) => {
          const mark = prefix + index;
          try {
            const observed = await target.evaluate((mark) => {
              performance.mark(mark);
              performance.clearMarks(mark);
              // These are diagnostic reads of the pinned distributions. Only an
              // actual WebAssembly.Memory or its Emscripten heap view counts.
              const module =
                typeof runtime !== 'undefined' ? runtime?._module : null;
              const memory = module?.wasmMemory ?? module?.asm?.memory;
              const heap = module?.HEAPU8;
              const wasmConfig =
                typeof ortLib !== 'undefined' ? ortLib?.env?.wasm : null;
              return {
                timeOrigin: performance.timeOrigin,
                capacityTracker:
                  typeof globalThis.__hnefataflWasmCapacity ?? "undefined",
                capacityBinding:
                  typeof globalThis.__hnefataflWasmCapacityReport ?? "undefined",
                io: globalThis.__analysisMemoryIO ?? null,
                deliveryMessages: globalThis.__analysisDeliveryMessages?.slice?.() ?? null,
                wasmMemoryBytes:
                  memory instanceof WebAssembly.Memory
                    ? memory.buffer.byteLength
                    : null,
                pyodideHeapViewBytes: heap?.buffer?.byteLength ?? null,
                heapViewSharesMemory:
                  memory instanceof WebAssembly.Memory &&
                  heap?.buffer === memory.buffer,
                ortLoaded: Boolean(wasmConfig),
                ortPublicMemoryBytes:
                  wasmConfig?.wasmMemory instanceof WebAssembly.Memory
                    ? wasmConfig.wasmMemory.buffer.byteLength
                    : null,
              };
            }, mark);
            results.push({
              mark,
              type,
              url: new URL(target.url()).pathname,
              ...observed,
            });
          } catch (error) {
            results.push({
              mark,
              type,
              unavailable: String(error).split('\n')[0],
            });
          }
        }),
      );
    } finally {
      const ended = once(cdp, 'Tracing.tracingComplete', {
        signal: AbortSignal.timeout(10_000),
      });
      await cdp.send('Tracing.end');
      await ended;
    }
    const processInfo = (await cdp.send('SystemInfo.getProcessInfo'))
      .processInfo;
    return {
      name,
      targets: results.map((item) => ({
        ...item,
        pid: timings.find(({ mark }) => mark === item.mark)?.pid ?? null,
      })),
      processes: await Promise.all(
        processInfo
          .filter(({ type }) => type === 'renderer')
          .map(async ({ id }) => ({
            id,
            ...(await processMemoryDetail(id)),
            mappings: await processMemoryMappings(id),
          })),
      ),
    };
  } finally {
    cdp.off('Tracing.dataCollected', receive);
    await cdp.detach().catch(() => undefined);
  }
}

export async function sampledAllocations(cdp) {
  const { profile } = await cdp.send('HeapProfiler.getSamplingProfile');
  const bytesByFrame = new Map();
  const pending = [profile.head];
  while (pending.length) {
    const node = pending.pop();
    pending.push(...node.children);
    if (!node.selfSize) continue;
    const { functionName, url, lineNumber, columnNumber } = node.callFrame;
    const key = `${url}:${lineNumber}:${columnNumber} ${functionName}`;
    bytesByFrame.set(key, (bytesByFrame.get(key) ?? 0) + node.selfSize);
  }
  return [...bytesByFrame].sort((a, b) => b[1] - a[1]).slice(0, 24);
}
