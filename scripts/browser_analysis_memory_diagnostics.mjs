/** Diagnostics are run separately from the sustained acceptance windows. */
import { once } from 'node:events';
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
                io: globalThis.__analysisMemoryIO ?? null,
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
          .map(async ({ id }) => ({ id, ...(await processMemoryDetail(id)) })),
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
