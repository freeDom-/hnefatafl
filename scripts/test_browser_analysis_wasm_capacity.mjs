/**
 * Executable regression for scripts/browser_analysis_wasm_capacity.mjs.
 *
 * Run directly with `node scripts/test_browser_analysis_wasm_capacity.mjs`.
 * The frontend suite spawns it so CI exercises the real Node module. The test
 * evaluates the exact worker-side tracker source in an isolated VM context and
 * checks independent/shared accounting, process attribution, growth, tracker
 * bounds and explicit unavailable results.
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
    Instance: WebAssembly.Instance,
    instantiate: (...args) => WebAssembly.instantiate(...args),
    instantiateStreaming: (...args) => WebAssembly.instantiateStreaming(...args),
  };
  const context = vm.createContext({
    WebAssembly: facade,
    WeakRef,
    Set,
    Map,
    JSON,
    SharedArrayBuffer:
      typeof SharedArrayBuffer === 'undefined' ? undefined : SharedArrayBuffer,
    crossOriginIsolated: false,
  });
  const installed = vm.runInContext(capacity.WASM_CAPACITY_SOURCE, context);
  check('the tracker installs in a worker realm', installed === 'installed');
  check(
    'a second install is idempotent',
    vm.runInContext(capacity.WASM_CAPACITY_SOURCE, context) === 'installed',
  );
  return {
    context,
    installToken: (token) =>
      vm.runInContext(
        `globalThis.__hnefataflWasmCapacity.installToken(${JSON.stringify(token)})`,
        context,
      ),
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
        `WebAssembly.instantiate(globalThis.__bytes).then((result) => {
          const memory = Object.values(result.instance.exports).find(
            (value) => value instanceof WebAssembly.Memory,
          );
          return memory ? memory.buffer.byteLength : null;
        })`,
        Object.assign(context, { __bytes: bytes }),
      ),
    instantiateDirect: (bytes) =>
      vm.runInContext(
        `(() => {
          const module = new WebAssembly.Module(globalThis.__bytes);
          const instance = new WebAssembly.Instance(module, {});
          return instance.exports.memory?.buffer.byteLength ?? null;
        })()`,
        Object.assign(context, { __bytes: bytes }),
      ),
    many: (count) =>
      vm.runInContext(
        `for (let index = 0; index < ${count}; index += 1) new WebAssembly.Memory({ initial: 1 }); true`,
        context,
      ),
  };
}

function wasmModule(exportName = 'memory') {
  const name = new TextEncoder().encode(exportName);
  return new Uint8Array([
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
    name.length + 4,
    0x01,
    name.length,
    ...name,
    0x02,
    0x00,
  ]);
}

// Constructor-created memory reports the real live capacity and follows growth.
const memoryRealm = realm();
const initial = memoryRealm.create({ initial: 2, maximum: 8 });
check('a constructor memory reports its live capacity', initial === 2 * 65536);
let report = memoryRealm.report();
check('the tracker reports version 3', report.version === 3);
check('the report contains exactly one memory', report.memories.length === 1);
check('the reported capacity equals the live buffer', report.memories[0].bytes === initial);
check('the memory is independent, not shared', report.memories[0].shared === false);
check('the realm is not cross-origin isolated', report.isolated === false);
const grown = memoryRealm.grow(3);
check('growth is observed', grown === 5 * 65536);
check(
  'the reported capacity follows the grown buffer',
  memoryRealm.report().memories[0].bytes === grown,
);

// Module-defined memories are tracked for every exported name and for direct
// instance construction.
const namedRealm = realm();
check(
  'a module exporting memory under a non-default name is tracked',
  (await namedRealm.instantiate(wasmModule('mem'))) === 65536,
);
report = namedRealm.report();
check(
  'installation tokens are recorded and exposed for context evidence',
  namedRealm.installToken('attempt-1') === true &&
    namedRealm.report().tokens.includes('attempt-1'),
);
check('duplicate tokens stay bounded', namedRealm.installToken('attempt-1') === true);
if (globalThis.gc) globalThis.gc();
check(
  'the module-defined memory is tracked once with its export source',
  report.memories.length === 1 && report.memories[0].source === 'export:mem',
);
const directRealm = realm();
check(
  'a directly constructed instance is tracked',
  directRealm.instantiateDirect(wasmModule()) === 65536,
);
check('the direct instance memory is reported', directRealm.report().memories.length === 1);

// Bounded tracking records.
const bounded = realm();
bounded.many(80);
check('the tracker bounds its records', bounded.report().truncated === true);

const target = (overrides) => ({
  type: 'worker',
  targetId: 'target-a',
  url: 'http://127.0.0.1/browser-analysis/runtime/0123456789abcdef/worker.js',
  processId: 11,
  capacity: { isolated: false, truncated: false, memories: [] },
  ...overrides,
});

// Independent memories are counted once per instance even with equal capacity.
const independent = capacity.summarizeWasmCapacity([
  target({
    capacity: {
      isolated: false,
      memories: [{ bytes: 2048, shared: false, source: 'constructor' }],
    },
  }),
  target({
    targetId: 'target-b',
    capacity: {
      isolated: false,
      memories: [
        { bytes: 2048, shared: false, source: 'constructor' },
        { bytes: 2048, shared: false, source: 'export:memory' },
      ],
    },
  }),
]);
check('equal-sized independent memories are counted independently', independent.independent_bytes === 6144);
check('independent-only observation is exact', independent.available === true);
check('independent-only total is exact', independent.total_bytes === 6144);
check('independent-only has no ambiguous bytes', independent.ambiguous_bytes === 0);

// A single shared memory in one realm with a known process is exact.
const singleShared = capacity.summarizeWasmCapacity([
  target({
    capacity: {
      isolated: false,
      memories: [{ bytes: 4096, shared: true, source: 'constructor' }],
    },
  }),
]);
check('a single observed shared memory is exact', singleShared.available === true);
check('its shared capacity is counted once', singleShared.shared_bytes === 4096);
check('its total is the sum', singleShared.total_bytes === 4096);

// Equal-sized shared memories in the same process cannot be proven distinct.
const ambiguous = capacity.summarizeWasmCapacity([
  target({
    processId: 11,
    capacity: {
      isolated: false,
      memories: [{ bytes: 4096, shared: true, source: 'constructor' }],
    },
  }),
  target({
    targetId: 'target-b',
    processId: 11,
    capacity: {
      isolated: false,
      memories: [{ bytes: 4096, shared: true, source: 'constructor' }],
    },
  }),
]);
check('same-process shared observations are ambiguous', ambiguous.available === false);
check('ambiguous shared bytes are reported, not hidden', ambiguous.ambiguous_bytes === 8192);
check('an ambiguous shared total is withheld', ambiguous.total_bytes === null);
check('the ambiguity reason is explicit', /ambiguous/.test(ambiguous.reason));

// Without process attribution, cross-realm shared identity is unknown.
const missingProcess = capacity.summarizeWasmCapacity([
  target({
    processId: null,
    capacity: {
      isolated: false,
      memories: [{ bytes: 1024, shared: true, source: 'constructor' }],
    },
  }),
]);
check('missing process attribution makes shared capacity ambiguous', missingProcess.available === false);
check('missing process bytes stay visible', missingProcess.ambiguous_bytes === 1024);
check('missing process total is withheld', missingProcess.total_bytes === null);

// Distinct processes cannot share an ArrayBuffer, so their shared capacities
// are separately attributable.
const differentProcesses = capacity.summarizeWasmCapacity([
  target({
    processId: 11,
    capacity: {
      isolated: false,
      memories: [{ bytes: 4096, shared: true, source: 'constructor' }],
    },
  }),
  target({
    targetId: 'target-b',
    processId: 12,
    capacity: {
      isolated: false,
      memories: [{ bytes: 4096, shared: true, source: 'constructor' }],
    },
  }),
]);
check('different-process shared memories are distinct', differentProcesses.available === true);
check('both processes are counted', differentProcesses.shared_bytes === 8192);
check('the combined total is exact', differentProcesses.total_bytes === 8192);

// Missing realm reads and truncated trackers stay unavailable.
const unavailableRealm = capacity.summarizeWasmCapacity([
  target({ capacity: undefined, unavailable: 'the capacity tracker was not installed' }),
  target({ targetId: 'target-b' }),
]);
check('an unobserved realm makes the report unavailable', unavailableRealm.available === false);
check(
  'the unobserved reason names the realm',
  /did not expose a live WASM capacity/.test(unavailableRealm.reason),
);
const truncated = capacity.summarizeWasmCapacity([
  target({
    capacity: {
      isolated: false,
      truncated: true,
      memories: [{ bytes: 1024, shared: false, source: 'constructor' }],
    },
  }),
]);
check('a truncated tracker is unavailable', truncated.available === false);
check('a truncated tracker withholds its total', truncated.total_bytes === null);
const empty = capacity.summarizeWasmCapacity([]);
check('no realm makes the report unavailable', empty.available === false);
check(
  'an empty observation explains itself',
  empty.reason === 'no analysis runtime realm was observed',
);

check(
  'the acceptance budget is a positive byte count',
  Number.isSafeInteger(capacity.WASM_CAPACITY_BUDGET_BYTES) &&
    capacity.WASM_CAPACITY_BUDGET_BYTES > 0,
);

process.stdout.write(JSON.stringify({ checks, ok: true }) + '\n');
