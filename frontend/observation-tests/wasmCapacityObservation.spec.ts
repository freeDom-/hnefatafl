import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Page } from '@playwright/test';
import { expect, test } from '@playwright/test';

// This spec exercises the probe-only observer module directly. The observer is
// not part of the application bundle and the DevTools endpoint is only opened
// for these disposable local profiles.
// Static resolution keeps the probe module import independent of the runner
// cwd. The probe module has no TypeScript declarations.
// @ts-expect-error -- probe-only Node module
import { attachWasmCapacity } from '../../scripts/browser_analysis_wasm_capacity.mjs';
const runtimeBase = '/browser-analysis/runtime/0123456789abcdef';

const workerSource = `
  globalThis.memory = new WebAssembly.Memory({ initial: 2, maximum: 16 });
  self.onmessage = ({ data }) => {
    if (data === 'grow') {
      memory.grow(3);
      postMessage({ bytes: memory.buffer.byteLength });
      return;
    }
    if (data === 'nested') {
      const nested = new Worker('${runtimeBase}/nested.js');
      nested.onmessage = (event) => postMessage({ nested: event.data });
      nested.postMessage('alloc');
      return;
    }
    postMessage({ bytes: memory.buffer.byteLength });
  };
  postMessage({ bytes: memory.buffer.byteLength });
`;

const nestedSource = `
  const mem = new WebAssembly.Memory({ initial: 1, maximum: 4 });
  self.onmessage = () => postMessage(mem.buffer.byteLength);
  postMessage(mem.buffer.byteLength);
`;

const lateWorkerSource = `
  globalThis.memory = new WebAssembly.Memory({ initial: 2 });
  self.onmessage = () => postMessage(memory.buffer.byteLength);
  postMessage({ bytes: memory.buffer.byteLength });
`;

const legacyWorkerSource = `
  globalThis.__hnefataflWasmCapacity = { version: 1 };
  const memory = new WebAssembly.Memory({ initial: 2 });
  self.onmessage = () => postMessage(memory.buffer.byteLength);
  postMessage({ bytes: memory.buffer.byteLength });
`;

let server: ReturnType<typeof createServer>;
let origin: string;
const contexts: BrowserContext[] = [];
const profiles: string[] = [];

test.beforeAll(async () => {
  server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (path === '/') {
      response.setHeader('content-type', 'text/html');
      response.end('<!doctype html><html><body>observation</body></html>');
      return;
    }
    if (path === `${runtimeBase}/worker.js`) {
      response.setHeader('content-type', 'text/javascript');
      response.end(workerSource);
      return;
    }
    if (path === `${runtimeBase}/nested.js`) {
      response.setHeader('content-type', 'text/javascript');
      response.end(nestedSource);
      return;
    }
    if (path === `${runtimeBase}/late.js`) {
      response.setHeader('content-type', 'text/javascript');
      response.end(lateWorkerSource);
      return;
    }
    if (path === `${runtimeBase}/legacy.js`) {
      response.setHeader('content-type', 'text/javascript');
      response.end(legacyWorkerSource);
      return;
    }
    if (path === '/startup') {
      response.setHeader('content-type', 'text/html');
      response.end(`<!doctype html><html><body><script>
        globalThis.startupWorker = new Worker('${runtimeBase}/worker.js');
        globalThis.startupWorker.onmessage = () => { globalThis.workerStarted = true; };
      </script></body></html>`);
      return;
    }
    response.statusCode = 404;
    response.end('missing');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no server address');
  origin = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  for (const context of contexts) await context.close().catch(() => undefined);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const profile of profiles) await rm(profile, { recursive: true, force: true });
});

async function launch() {
  const profile = await mkdtemp(join(tmpdir(), 'hnefatafl-observation-'));
  profiles.push(profile);
  const context = await chromium.launchPersistentContext(profile, {
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    args: ['--remote-debugging-port=0'],
  });
  contexts.push(context);
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(origin + '/');
  return { context, page, profile };
}

async function spawnWorker(page: Page, script = 'worker.js') {
  await page.evaluate(
    async ({ url }) => {
      const worker = new Worker(url);
      (globalThis as Record<string, unknown>).worker = worker;
      (globalThis as Record<string, unknown>).fromWorker = new Promise((resolve) => {
        worker.onmessage = (event) => resolve(event.data);
      });
    },
    { url: `${runtimeBase}/${script}` },
  );
  return page.evaluate(() => (globalThis as { fromWorker: Promise<{ bytes: number }> }).fromWorker);
}

test('observes a worker before its first script, follows growth and disposes', async () => {
  const { page, profile } = await launch();
  const observer = await attachWasmCapacity({ userDataDir: profile, label: 'early' });
  expect(observer.available).toBe(true);
  expect((await spawnWorker(page)).bytes).toBe(2 * 65536);
  // The first observation may precede the realm's first report; later samples
  // are complete and non-blocking.
  await expect
    .poll(async () => (await observer.observe({ expectedAnalysisWorkers: 1 })).available)
    .toBe(true);
  const initial = await observer.observe({ expectedAnalysisWorkers: 1 });
  expect(initial.total_bytes).toBe(2 * 65536);
  expect(initial.targets[0].beforeFirstScript).toBe(true);
  expect(initial.incomplete).toEqual([]);

  // Actual memory growth is read back, not cached.
  await page.evaluate(() => (globalThis as { worker: Worker }).worker.postMessage('grow'));
  await expect
    .poll(async () => (await observer.observe({ expectedAnalysisWorkers: 1 })).total_bytes)
    .toBe(5 * 65536);

  // Disposal: the page reports no workers and the tracker saw the realm before.
  await page.evaluate(() => (globalThis as { worker: Worker }).worker.terminate());
  await expect
    .poll(async () => (await observer.observe({ expectedAnalysisWorkers: 0 })).available)
    .toBe(true);
  const disposed = await observer.observe({ expectedAnalysisWorkers: 0 });
  expect(disposed.total_bytes).toBe(0);
  expect(disposed.observed_analysis_workers).toBe(0);

  // Duplicate attachment events for the same target must not double count.
  await spawnWorker(page);
  await expect
    .poll(async () => (await observer.observe({ expectedAnalysisWorkers: 1 })).total_bytes)
    .toBe(2 * 65536);
  const observed = await observer.observe({ expectedAnalysisWorkers: 1 });
  expect(observed.total_bytes).toBe(2 * 65536);
  const [tracked] = observer.__targets();
  await observer.__attachForTest({
    sessionId: tracked.sessionId,
    targetInfo: { targetId: tracked.targetId, type: 'worker', url: tracked.url },
    waitingForDebugger: false,
  });
  const deduped = await observer.observe({ expectedAnalysisWorkers: 1 });
  expect(deduped.total_bytes).toBe(2 * 65536);
  expect(deduped.instances).toHaveLength(1);

  // A duplicate attachment that installs through its own session keeps the
  // target instrumented; it does not duplicate capacity.
  const trackedAgain = observer.__targets()[0];
  await observer.__attachForTest({
    sessionId: trackedAgain.sessionId,
    targetInfo: {
      targetId: trackedAgain.targetId,
      type: 'worker',
      url: trackedAgain.url,
    },
    waitingForDebugger: false,
  });
  const duplicate = await observer.observe({ expectedAnalysisWorkers: 1 });
  expect(duplicate.total_bytes).toBe(2 * 65536);
  expect(duplicate.targets[0].instrumentation).toBe('early');

  // A synthetic paused duplicate whose install cannot succeed must not turn a
  // post-start realm into "early" instrumentation.
  const lateResult = await observer.__attachForTest({
    sessionId: 'missing-session',
    targetInfo: {
      targetId: trackedAgain.targetId,
      type: 'worker',
      url: trackedAgain.url,
    },
    waitingForDebugger: true,
  });
  expect(lateResult).toBeUndefined();
  const afterFailedDuplicate = await observer.observe({ expectedAnalysisWorkers: 1 });
  expect(afterFailedDuplicate.total_bytes).toBe(2 * 65536);
  expect(afterFailedDuplicate.targets[0].instrumentation).toBe('early');

  // Execution-context replacement removes the install token; the observation
  // becomes incomplete instead of silently claiming a measured total.
  const worker = page.workers()[0];
  await worker.evaluate(() => {
    (globalThis as Record<string, unknown>).__hnefataflWasmCapacity = undefined;
  });
  // The next fresh report request observes the missing tracker in the realm and
  // reports a replaced execution context instead of a measured total.
  await expect
    .poll(async () => (await observer.observe({ expectedAnalysisWorkers: 1 })).available)
    .toBe(false);
  const replaced = await observer.observe({ expectedAnalysisWorkers: 1 });
  expect(replaced.total_bytes).toBeNull();
  expect(replaced.incomplete.join(' ')).toMatch(
    /lost the instrumented execution context|could not be instrumented/,
  );

  await observer.close();
});

test('observes nested workers and reports missing targets', async () => {
  const { page, profile } = await launch();
  const observer = await attachWasmCapacity({ userDataDir: profile, label: 'nested' });
  await spawnWorker(page);
  await page.evaluate(() => (globalThis as { worker: Worker }).worker.postMessage('nested'));
  await expect
    .poll(async () => {
      const observation = await observer.observe({ expectedAnalysisWorkers: 2 });
      return observation.observed_analysis_workers;
    })
    .toBe(2);
  await expect
    .poll(async () => (await observer.observe({ expectedAnalysisWorkers: 2 })).available)
    .toBe(true);
  const nested = await observer.observe({ expectedAnalysisWorkers: 2 });
  expect(nested.total_bytes).toBe(3 * 65536);
  expect(
    nested.targets.every((target: { beforeFirstScript: boolean }) => target.beforeFirstScript),
  ).toBe(true);

  // The page reports more active workers than the observer can see.
  const missing = await observer.observe({ expectedAnalysisWorkers: 3 });
  expect(missing.available).toBe(false);
  expect(missing.total_bytes).toBeNull();
  expect(missing.incomplete.join(' ')).toMatch(/reported by the page but only/);
  await observer.close();
});

test('reports a failed pre-installation tracker as unavailable', async () => {
  // The worker starts before the observer attaches and already exposes a legacy
  // tracker object, so the observer cannot install its own tracker pre-execution.
  const { page, profile } = await launch();
  expect((await spawnWorker(page, 'legacy.js')).bytes).toBe(2 * 65536);
  // The static import at the top of this file provides attachWasmCapacity.
  const observer = await attachWasmCapacity({ userDataDir: profile, label: 'legacy' });
  const observation = await observer.observe({ expectedAnalysisWorkers: 1 });
  expect(observation.available).toBe(false);
  expect(observation.total_bytes).toBeNull();
  expect(observation.incomplete.join(' ')).toMatch(
    /legacy tracker was already installed|could not be instrumented/,
  );
  await observer.close();
});

test('classifies a worker created by the page first script as early or incomplete', async () => {
  const { context, profile } = await launch();
  const observer = await attachWasmCapacity({ userDataDir: profile, label: 'startup' });
  // A new page is paused until this connection handles it; the page is resumed
  // before worker auto-attach is enabled, so a worker created synchronously by
  // the first script may be observed only after execution.
  const page = await context.newPage();
  await page.goto(origin + '/startup', { waitUntil: 'domcontentloaded' });
  await expect
    .poll(() => page.evaluate(() => Boolean(globalThis.workerStarted)), { timeout: 10_000 })
    .toBe(true);
  const observation = await observer.observe({ expectedAnalysisWorkers: 1 });
  if (observation.available) {
    // Complete totals are only allowed with session-bound early evidence.
    expect(
      observation.targets.every(
        (target: { instrumentation: string }) => target.instrumentation === 'early',
      ),
    ).toBe(true);
  } else {
    expect(observation.total_bytes).toBeNull();
    expect(observation.incomplete.join(' ')).toMatch(
      /could not be instrumented|instrumented after their first script|lost the instrumented execution context/,
    );
  }
  await observer.close();
});

test('reports late instrumentation, missing realms and unavailable observations', async () => {
  // A realm that started before attachment cannot be proven instrumented early.
  const { page, profile } = await launch();
  await spawnWorker(page, 'late.js');
  const late = await attachWasmCapacity({ userDataDir: profile, label: 'late' });
  await expect
    .poll(async () => (await late.observe({ expectedAnalysisWorkers: 1 })).incomplete.join(' '))
    .toMatch(/after their first script/);
  const lateObservation = await late.observe({ expectedAnalysisWorkers: 1 });
  expect(lateObservation.available).toBe(false);
  expect(lateObservation.total_bytes).toBeNull();
  await late.close();

  // A brand-new browser that never saw an analysis realm must not report zero.
  const empty = await launch();
  const emptyObserver = await attachWasmCapacity({ userDataDir: empty.profile, label: 'empty' });
  const nothing = await emptyObserver.observe({ expectedAnalysisWorkers: 0 });
  expect(nothing.available).toBe(false);
  expect(nothing.total_bytes).toBeNull();
  expect(nothing.reason).toMatch(/has ever been observed/);
  await emptyObserver.close();

  // An observer without a usable endpoint reports an explicit unavailable reason.
  const missingEndpoint = await attachWasmCapacity({
    userDataDir: join(tmpdir(), 'missing-profile'),
    timeoutMs: 150,
  });
  expect(missingEndpoint.available).toBe(false);
  expect(String(missingEndpoint.reason)).toMatch(/DevToolsActivePort/);
  const unavailable = await missingEndpoint.observe({ expectedAnalysisWorkers: 1 });
  expect(unavailable.available).toBe(false);
  expect(unavailable.total_bytes).toBeNull();
  await missingEndpoint.close();
});
