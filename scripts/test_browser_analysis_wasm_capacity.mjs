/**
 * Executable regression for scripts/browser_analysis_wasm_capacity.mjs.
 *
 * Run directly with `node scripts/test_browser_analysis_wasm_capacity.mjs`.
 * The frontend suite spawns it so CI exercises the real Node module. The test
 * evaluates the exact worker-side tracker source in an isolated VM context and
 * checks capacity observation, module-defined memories, shared-memory
 * de-duplication and explicit unavailable results.
 */
import assert from 'node:assert/strict';
import vm from 'node:vm';

const capacity = await import(
  new URL('./browser_analysis_wasm_capacity.mjs', import.meta.url).href
);

let checks = 0;
const check = (label, condition) => {
  checks += 1;
  assert.ok(condition, label);
};

function realm() {
  const facade = {
    Memory: WebAssembly.Memory,
    Module: WebAssembly.Module,
    instantiate: (...args) => WebAssembly.instantiate(...args),
    instantiateStreaming: (...args) => WebAssembly.instantiateStreaming(...args),
  };
  const context = vm.createContext({
    WebAssembly: facade,
    WeakRef,
    Set,
    JSON,
    SharedArrayBuffer:
      typeof SharedArrayBuffer === 'undefined' ? undefined : SharedArrayBuffer,
    crossOriginIsolated: false,
  });
  const installed = vm.runInContext(capacity.WASM_CAPACITY_SOURCE, context);
  check('the tracker installs in a worker realm', installed === 'installed');
  return {
    context,
    report: () =>
      JSON.parse(
        vm.runInContext(
          'JSON.stringify(globalThis.__hnefataflWasmCapacity.report())',
          context,
        ),
      ),
    create: (descriptor) =>
      vm.runInContext(
        `globalThis.created = new WebAssembly.Memory(${JSON.stringify(descriptor)}); globalThis.created.buffer.byteLength`,
        context,
      ),
    grow: (pages) =>
      vm.runInContext(
        `globalThis.created.grow(${pages}); globalThis.created.buffer.byteLength`,
        context,
      ),
    instantiate: (bytes) =>
      vm.runInContext(
        `WebAssembly.instantiate(globalThis.__bytes).then((result) => result.instance.exports.memory?.buffer.byteLength ?? null)`,
        Object.assign(context, { __bytes: bytes }),
      ),
  };
}

// A minimal module with one memory (min 1 page) exported as "memory".
const wasmModuleWithMemory = new Uint8Array([
  0x00,
  0x61,
  0x73,
  0x6d,
  0x01,
  0x00,
  0x00,
  0x00,
  0x05,
  0x03,
  0x01,
  0x00,
  0x01,
  0x07,
  0x0a,
  0x01,
  0x06,
  0x6d,
  0x65,
  0x6d,
  0x6f,
  0x72,
  0x79,
  0x02,
  0x00,
]);

// Constructor-created memory reports the real live capacity and follows growth.
const memoryRealm = realm();
const initial = memoryRealm.create({ initial: 2, maximum: 8 });
check('a constructor memory reports its live capacity', initial === 2 * 65536);
const report = memoryRealm.report();
check('the report contains exactly one memory', report.memories.length === 1);
check(
  'the reported capacity equals the live buffer',
  report.memories[0].bytes === initial,
);
check('the memory is independent, not shared', report.memories[0].shared === false);
check('the realm is not cross-origin isolated', report.isolated === false);
const grown = memoryRealm.grow(3);
check('growth is observed', grown === 5 * 65536);
check(
  'the reported capacity follows the grown buffer',
  memoryRealm.report().memories[0].bytes === grown,
);

// A memory defined by the module itself is tracked through instantiation.
const moduleRealm = realm();
const moduleCapacity = await moduleRealm.instantiate(wasmModuleWithMemory);
check('module-defined memory capacity is read', moduleCapacity === 65536);
const moduleReport = moduleRealm.report();
check(
  'module-defined memory is tracked exactly once',
  moduleReport.memories.length === 1 && moduleReport.memories[0].source === 'module',
);

// Shared memories are counted once even when several realms report them.
const sharedTarget = (processId, url) => ({
  type: 'worker',
  url,
  processId,
  capacity: {
    isolated: false,
    memories: [{ bytes: 4 * 65536, shared: true, source: 'constructor' }],
  },
});
const summary = capacity.summarizeWasmCapacity([
  sharedTarget(7, 'a'),
  sharedTarget(7, 'b'),
  {
    type: 'worker',
    url: 'c',
    capacity: {
      isolated: false,
      memories: [
        { bytes: 2 * 65536, shared: false, source: 'constructor' },
        { bytes: 65536, shared: false, source: 'constructor' },
      ],
    },
  },
  {
    type: 'service_worker',
    url: 'sw',
    capacity: { isolated: false, memories: [] },
  },
]);
check('independent capacities are summed', summary.independent_bytes === 3 * 65536);
check('a shared capacity is counted once', summary.shared_bytes === 4 * 65536);
check('the total excludes double-counted shared memory', summary.total_bytes === 7 * 65536);
check('a complete report is available', summary.available === true);
check('a complete report has no reason', summary.reason === null);
check('a realm with no memory reports zero, not unavailable', summary.unobserved.length === 0);

// Missing or failed reads stay explicitly unavailable and are never zero-filled.
const unavailable = capacity.summarizeWasmCapacity([
  { type: 'worker', url: 'a', unavailable: 'the capacity tracker was not installed' },
  { type: 'worker', url: 'b', capacity: { isolated: false, memories: [] } },
]);
check('an unobserved realm makes the report unavailable', unavailable.available === false);
check(
  'the unavailable reason names the failed realm',
  /1 realm\(s\) did not expose/.test(unavailable.reason),
);
check('unobserved realms are reported', unavailable.unobserved.length === 1);

const empty = capacity.summarizeWasmCapacity([]);
check('no realm makes the report unavailable', empty.available === false);
check(
  'an empty observation explains itself',
  empty.reason === 'no analysis runtime realm exposed a live WASM capacity',
);

check(
  'the acceptance budget is a positive byte count',
  Number.isSafeInteger(capacity.WASM_CAPACITY_BUDGET_BYTES) &&
    capacity.WASM_CAPACITY_BUDGET_BYTES > 0,
);

process.stdout.write(JSON.stringify({ checks, ok: true }) + '\n');
