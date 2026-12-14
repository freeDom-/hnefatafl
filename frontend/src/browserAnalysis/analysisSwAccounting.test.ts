import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

class Cache {
  entries = new Map<string, Response>();
  failPut = false;
  async keys() {
    return [...this.entries.keys()].map((url) => new Request(url));
  }
  async match(request: string | Request) {
    return this.entries
      .get(
        new URL(String(request instanceof Request ? request.url : request), 'http://localhost')
          .href,
      )
      ?.clone();
  }
  async put(request: string | Request, response: Response) {
    if (this.failPut) throw new Error('quota');
    this.entries.set(
      new URL(String(request instanceof Request ? request.url : request), 'http://localhost').href,
      response.clone(),
    );
  }
  async delete(request: string | Request) {
    return this.entries.delete(
      new URL(String(request instanceof Request ? request.url : request), 'http://localhost').href,
    );
  }
}

function fakeIndexedDb({ abortPut = false } = {}) {
  const store = new Map<string, Record<string, unknown>>();
  const database = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => undefined,
    close: () => undefined,
    transaction() {
      let pending = 0;
      let aborted = false;
      let putSeen = false;
      const writes: Array<() => void> = [];
      const tx: Record<string, unknown> = { oncomplete: null, onabort: null, onerror: null };
      const finish = () => {
        queueMicrotask(() => {
          if (aborted) return;
          if (abortPut && putSeen) {
            aborted = true;
            (tx.onabort as (() => void) | null)?.();
            return;
          }
          for (const write of writes) write();
          (tx.oncomplete as (() => void) | null)?.();
        });
      };
      const request = (execute: (request: Record<string, unknown>) => void) => {
        const req: Record<string, unknown> = { onsuccess: null };
        pending += 1;
        queueMicrotask(() => {
          if (aborted) return;
          execute(req);
          (req.onsuccess as (() => void) | null)?.();
          pending -= 1;
          if (pending === 0) finish();
        });
        return req;
      };
      return {
        objectStore: () => ({
          get: (key: string) =>
            request((req) => {
              req.result = store.get(key);
            }),
          add: (value: Record<string, unknown>) =>
            request(() => writes.push(() => store.set(String(value.key), value))),
          put: (value: Record<string, unknown>) =>
            request(() => {
              putSeen = true;
              writes.push(() => store.set(String(value.key), value));
            }),
          delete: (key: string) =>
            request(() => {
              writes.push(() => store.delete(key));
            }),
        }),
        abort() {
          aborted = true;
          queueMicrotask(() => (tx.onabort as (() => void) | null)?.());
        },
        get oncomplete() {
          return tx.oncomplete;
        },
        set oncomplete(value) {
          tx.oncomplete = value;
        },
        get onabort() {
          return tx.onabort;
        },
        set onabort(value) {
          tx.onabort = value;
        },
        get onerror() {
          return tx.onerror;
        },
        set onerror(value) {
          tx.onerror = value;
        },
      };
    },
  };
  const open = () => {
    const req: Record<string, unknown> = { result: database };
    queueMicrotask(() => {
      (req.onupgradeneeded as (() => void) | null)?.();
      (req.onsuccess as (() => void) | null)?.();
    });
    return req;
  };
  return { store, indexedDB: { open } };
}

function worker(lockAvailable = true, indexedDB?: unknown) {
  const cache = new Cache();
  const caches = {
    match: cache.match.bind(cache),
    async open() {
      return cache;
    },
    async delete() {
      return true;
    },
    async keys() {
      return ['hnefatafl-analysis-shell-testbuild'];
    },
  };
  const locks = {
    async request(_name: string, _options: unknown, task: (lock: unknown) => unknown) {
      return lockAvailable ? task({}) : task(null);
    },
    async query() {
      return { held: [], pending: [] };
    },
  };
  const self = {
    location: {
      origin: 'http://localhost',
      href: 'http://localhost/analysis-sw.js?build=testbuild',
    },
    navigator: { locks },
    clients: {
      claim: async () => undefined,
      matchAll: async () => clients,
    },
    addEventListener: () => undefined,
    skipWaiting: () => undefined,
  };
  const clients: Array<{ postMessage: (message: unknown) => void }> = [];
  const sandbox = {
    self,
    caches,
    navigator: self.navigator,
    Response,
    Request,
    Headers,
    URL,
    TextEncoder,
    crypto: {
      subtle: {
        digest: async (_algorithm: string, bytes: ArrayBuffer | Uint8Array) =>
          createHash('sha256')
            .update(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
            .digest(),
      },
    },
    console,
    setTimeout,
    clearTimeout,
    fetch: async () => new Response('good'),
    Promise,
    queueMicrotask,
    ...(indexedDB ? { indexedDB } : {}),
  };
  const source = readFileSync(resolve(process.cwd(), 'public/analysis-sw.js'), 'utf8');
  const { appNavigation, runtimeResponse } = runInNewContext(
    source + '\n({appNavigation,runtimeResponse})',
    sandbox,
  );
  return {
    appNavigation,
    runtimeResponse,
    api: (self as unknown as { __analysisSwAccountingTest: any }).__analysisSwAccountingTest,
    cache,
    clients,
  };
}

async function store(api: any, cache: Cache, url: string, body: string) {
  const response = new Response(body, {
    headers: { 'content-type': 'text/plain', 'x-hnefatafl-bytes': String(body.length) },
  });
  return api.storeShellResponse(cache, api.SHELL_CACHE, url, response, body.length);
}

describe('analysis service-worker accounting', () => {
  it('allows the offline shell for replay links but not the archive list or local games', () => {
    const { appNavigation } = worker();
    const matches = (query: string) => appNavigation(new URL('http://localhost/archive?' + query));
    const selected = 'selected=' + 'a'.repeat(32);
    expect(matches('review=online&selected=online-' + 'b'.repeat(32))).toBe(true);
    expect(matches(selected + '&review=account-single-player')).toBe(true);
    expect(matches(selected + '&review=local')).toBe(false);
    expect(matches(selected + '&review=online&view=list')).toBe(false);
    expect(matches('review=online')).toBe(false);
    expect(matches('')).toBe(false);
  });

  it('rolls back failed first insertion without leaving stale metadata', async () => {
    const { api, cache } = worker();
    cache.failPut = true;
    expect(await store(api, cache, '/assets/first.js', '1234')).toBe(false);
    expect(
      api.shellSizeMetadata.get(api.SHELL_CACHE)?.has('http://localhost/assets/first.js'),
    ).toBe(false);
  });

  it('rolls back a failed replacement to the exact previous size', async () => {
    const { api, cache } = worker();
    expect(await store(api, cache, '/assets/one.js', '1234')).toBe(true);
    cache.failPut = true;
    expect(await store(api, cache, '/assets/one.js', '12345678')).toBe(false);
    expect(api.shellSizeMetadata.get(api.SHELL_CACHE)?.get('http://localhost/assets/one.js')).toBe(
      4,
    );
    expect((await cache.match('/assets/one.js'))?.headers.get('x-hnefatafl-bytes')).toBe('4');
  });

  it('removes stale metadata after external eviction', async () => {
    const { api, cache } = worker();
    expect(await store(api, cache, '/assets/one.js', '1234')).toBe(true);
    await cache.delete('/assets/one.js');
    expect(await store(api, cache, '/assets/two.js', '12345678')).toBe(true);
    const sizes = api.shellSizeMetadata.get(api.SHELL_CACHE);
    expect(sizes?.has('http://localhost/assets/one.js')).toBe(false);
    expect(sizes?.get('http://localhost/assets/two.js')).toBe(8);
  });

  it('evicts enough optional entries to satisfy the entry bound', async () => {
    const { api, cache } = worker();
    for (let index = 0; index < api.maxima.entries; index += 1) {
      expect(await store(api, cache, `/assets/${index}.js`, 'x')).toBe(true);
    }
    expect(await store(api, cache, '/assets/new.js', 'y')).toBe(true);
    expect((await cache.keys()).length).toBe(api.maxima.entries);
  });

  it('rejects a resource larger than the byte budget', async () => {
    const { api, cache } = worker();
    expect(await store(api, cache, '/assets/huge.js', 'x'.repeat(api.maxima.bytes + 1))).toBe(
      false,
    );
  });

  it('fails closed when shared coordination is unavailable', async () => {
    const { api, cache } = worker(false);
    expect(await store(api, cache, '/assets/no-lock.js', '1234')).toBe(false);
  });
});

describe('analysis service-worker runtime delivery failures', () => {
  it('classifies exact, wrong-size and wrong-digest cached entries', async () => {
    const { api } = worker();
    const body = new TextEncoder().encode('verified-runtime-bytes');
    const pin = { bytes: body.byteLength, sha256: hex(body) };
    const request = new Request(
      'http://localhost/browser-analysis/runtime/0123456789abcdef/runtime/pyodide.js',
    );
    const cached = (bytes: Uint8Array) =>
      new Response(bytes as unknown as BodyInit, {
        headers: { 'content-type': 'text/javascript; charset=utf-8' },
      });
    const exact = await api.verifyRuntimeCacheEntry(request, cached(body), pin);
    expect(exact.reason).toBeUndefined();
    expect(exact.verified.headers.get('x-hnefatafl-integrity')).toBe('verified');
    const short = await api.verifyRuntimeCacheEntry(request, cached(body.slice(0, 4)), pin);
    expect(short.reason).toBe('size-mismatch');
    const corrupt = new Uint8Array(body);
    corrupt[0] ^= 1;
    const wrong = await api.verifyRuntimeCacheEntry(request, cached(corrupt), pin);
    expect(wrong.reason).toBe('digest-mismatch');
  });

  it('notifies once per readiness version and reason and stays bounded', async () => {
    const { api, clients } = worker();
    const received: any[] = [];
    clients.push({ postMessage: (message: unknown) => received.push(message) });
    const pin = { bytes: 4, sha256: 'a'.repeat(64) };
    const base = {
      runtimeId: '0123456789abcdef',
      group: 'base',
      pin,
      reason: 'digest-mismatch',
      version: 3,
    };
    expect(await api.invalidateRuntimeResource({ ...base, path: 'runtime/one.wasm' })).toBe(
      'unavailable',
    );
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      type: 'RUNTIME_RESOURCE_INVALID',
      runtimeId: base.runtimeId,
      path: 'runtime/one.wasm',
      group: 'base',
      reason: 'digest-mismatch',
      version: 3,
      invalidation: 'unavailable',
      bytes: 4,
      build: 'testbuild',
      generation: 0,
    });
    expect(typeof received[0].observedAt).toBe('number');
    // The same readiness version and reason inside the window is throttled.
    await api.invalidateRuntimeResource({ ...base, path: 'runtime/one.wasm' });
    expect(received).toHaveLength(1);
    // A new readiness version is a mandatory new notification, never throttled.
    expect(
      await api.invalidateRuntimeResource({
        ...base,
        path: 'runtime/one.wasm',
        version: 4,
      }),
    ).toBe('unavailable');
    expect(received).toHaveLength(2);
    for (let index = 0; index < 80; index += 1) {
      await api.invalidateRuntimeResource({
        ...base,
        path: `runtime/${index}.wasm`,
        version: 5,
      });
    }
    expect(api.deliveryFailures.size).toBeLessThanOrEqual(64);
    expect(api.invalidatedResources.size).toBeLessThanOrEqual(64);
  });

  it('accepts readiness only from the current generation and above any marker', () => {
    const { api } = worker();
    const policy = { generation: 2, retired: false };
    const record = { complete: true, storageGeneration: 2, version: 5 };
    const marker = { version: 5, storageGeneration: 2 };
    expect(api.readinessConfirmed({ policy, record, marker })).toBe(false);
    expect(api.readinessConfirmed({ policy, record, marker: { ...marker, version: 4 } })).toBe(
      true,
    );
    expect(api.readinessConfirmed({ policy, record: null, marker: null })).toBe(false);
    expect(
      api.readinessConfirmed({ policy: { generation: 2, retired: true }, record, marker: null }),
    ).toBe(false);
    expect(
      api.readinessConfirmed({
        policy,
        record: { ...record, storageGeneration: 1 },
        marker: null,
      }),
    ).toBe(false);
    // A marker from an older generation is obsolete.
    expect(
      api.readinessConfirmed({
        policy,
        record,
        marker: { version: 9, storageGeneration: 1 },
      }),
    ).toBe(true);
  });

  it('classifies runtime paths and normal preparation misses', async () => {
    const { api } = worker();
    expect(api.groupForPath('ort/ort-wasm.wasm')).toBe('neural');
    expect(api.groupForPath('neural-worker.js')).toBe('neural');
    expect(api.groupForPath('runtime/pyodide.asm.wasm')).toBe('base');
    expect(api.groupForPath('python/hnefatafl/ai.py')).toBe('base');
  });
});

describe('analysis service-worker durable corruption markers', () => {
  const pin = { bytes: 4, sha256: 'a'.repeat(64) };
  const base = {
    runtimeId: '0123456789abcdef',
    group: 'base',
    path: 'runtime/pyodide.asm.wasm',
    reason: 'digest-mismatch',
    version: 3,
    pin,
    storageGeneration: 0,
  };
  const policy = { key: 'storage-policy', generation: 0, retired: false };
  const ready = (version: number) => ({
    key: 'ready:testbuild:0123456789abcdef:base',
    runtimeId: '0123456789abcdef',
    buildId: 'testbuild',
    group: 'base',
    complete: true,
    version,
    storageGeneration: 0,
  });

  it('reports recorded only after the transaction commits', async () => {
    const { store, indexedDB } = fakeIndexedDb();
    store.set(policy.key, policy);
    const { api } = worker(true, indexedDB);
    expect(await api.recordRuntimeCorruption(base)).toBe('recorded');
    const marker = store.get('corrupt:testbuild:0123456789abcdef:base');
    expect(marker).toMatchObject({ version: 3, storageGeneration: 0, reason: 'digest-mismatch' });
  });

  it('never reports an aborted marker write as recorded', async () => {
    const { store, indexedDB } = fakeIndexedDb({ abortPut: true });
    store.set(policy.key, policy);
    const { api } = worker(true, indexedDB);
    expect(await api.recordRuntimeCorruption(base)).toBe('aborted');
    expect(store.has('corrupt:testbuild:0123456789abcdef:base')).toBe(false);
  });

  it('ignores obsolete generations and newer markers', async () => {
    const stale = fakeIndexedDb();
    stale.store.set(policy.key, { ...policy, generation: 1 });
    expect(await worker(true, stale.indexedDB).api.recordRuntimeCorruption(base)).toBe('stale');
    const newer = fakeIndexedDb();
    newer.store.set(policy.key, policy);
    newer.store.set('corrupt:testbuild:0123456789abcdef:base', {
      version: 9,
      storageGeneration: 0,
    });
    expect(await worker(true, newer.indexedDB).api.recordRuntimeCorruption(base)).toBe('stale');
  });

  it('TT01 rejects repeated bad deliveries even while readiness is invalid', async () => {
    const { store, indexedDB } = fakeIndexedDb();
    store.set(policy.key, policy);
    store.set(ready(3).key, ready(3));
    const { cache, runtimeResponse, api } = worker(true, indexedDB);
    const req = new Request(
      'http://localhost/browser-analysis/runtime/' + base.runtimeId + '/' + base.path,
    );
    await cache.put(
      '/__analysis_runtime_pins__',
      Response.json({
        schema: 2,
        runtimes: {
          [base.runtimeId]: {
            files: { [base.path]: { bytes: 4, sha256: hex(new TextEncoder().encode('good')) } },
          },
        },
      }),
    );
    for (const revision of [1, 2]) {
      await cache.put(req, new Response('bad!'));
      expect(await (await runtimeResponse(req)).text()).toBe('good');
      expect((await api.readinessSnapshot(base.runtimeId, 'base')).marker).toMatchObject({
        version: 3,
        revision,
      });
    }
  });

  it('TT02 fallback supersedes verification observing the prior marker', async () => {
    const { store, indexedDB } = fakeIndexedDb();
    store.set(ready(3).key, ready(3));
    const { api } = worker(true, indexedDB);
    await api.recordRuntimeCorruption(base);
    expect(
      await api.deleteReadinessRecord(base.runtimeId, 'base', { version: 3, generation: 0 }),
    ).toBe('deleted');
    expect((await api.readinessSnapshot(base.runtimeId, 'base')).marker).toMatchObject({
      version: 3,
      revision: 2,
    });
  });

  it('advances the corruption revision on a repeated event at the same readiness version', async () => {
    const { store, indexedDB } = fakeIndexedDb();
    store.set(policy.key, policy);
    const { api } = worker(true, indexedDB);
    expect(await api.recordRuntimeCorruption(base)).toBe('recorded');
    const first = store.get('corrupt:testbuild:0123456789abcdef:base') as Record<string, unknown>;
    expect(first).toMatchObject({ version: 3, revision: 1 });
    // The group is already invalid at the same readiness version; the second
    // applicable event must still advance the corruption-state revision.
    expect(await api.recordRuntimeCorruption(base)).toBe('recorded');
    const second = store.get('corrupt:testbuild:0123456789abcdef:base') as Record<string, unknown>;
    expect(second).toMatchObject({ version: 3, revision: 2 });
    expect(await api.recordRuntimeCorruption(base)).toBe('recorded');
    const third = store.get('corrupt:testbuild:0123456789abcdef:base') as Record<string, unknown>;
    expect(third).toMatchObject({ version: 3, revision: 3 });
  });

  it('does not invalidate newer verified readiness with an obsolete observation', async () => {
    const { store, indexedDB } = fakeIndexedDb();
    store.set(policy.key, policy);
    store.set(ready(5).key, ready(5));
    const { api } = worker(true, indexedDB);
    // An observation based on readiness version 3 is obsolete once version 5
    // was verified.
    expect(await api.recordRuntimeCorruption(base)).toBe('stale');
    expect(store.has('corrupt:testbuild:0123456789abcdef:base')).toBe(false);
  });

  it('falls back to deleting the durable readiness record when the marker fails', async () => {
    const { store, indexedDB } = fakeIndexedDb({ abortPut: true });
    store.set(policy.key, policy);
    store.set(ready(3).key, ready(3));
    const { api, clients } = worker(true, indexedDB);
    const received: any[] = [];
    clients.push({ postMessage: (message: unknown) => received.push(message) });
    expect(await api.invalidateRuntimeResource(base)).toBe('aborted');
    expect(store.has(ready(3).key)).toBe(false);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      invalidation: 'aborted',
      readinessOutcome: 'deleted',
      readinessDeleted: true,
    });
    expect(api.invalidatedResources.has('0123456789abcdef:runtime/pyodide.asm.wasm')).toBe(false);
  });

  it('treats a stale invalidation as a terminal no-op without deleting or notifying', async () => {
    const { store, indexedDB } = fakeIndexedDb();
    store.set(policy.key, policy);
    store.set(ready(9).key, ready(9));
    const { api, clients } = worker(true, indexedDB);
    const received: any[] = [];
    clients.push({ postMessage: (message: unknown) => received.push(message) });
    expect(await api.invalidateRuntimeResource(base)).toBe('stale');
    expect(store.has(ready(9).key)).toBe(true);
    expect(received).toHaveLength(0);
    expect(api.invalidatedResources.has('0123456789abcdef:runtime/pyodide.asm.wasm')).toBe(false);
  });

  it('deletes readiness only for the active generation and an applicable version', async () => {
    const retired = fakeIndexedDb();
    retired.store.set(policy.key, { ...policy, retired: true });
    expect(
      await worker(true, retired.indexedDB).api.deleteReadinessRecord('0123456789abcdef', 'base', {
        version: 3,
        generation: 0,
      }),
    ).toBe('stale');

    const replaced = fakeIndexedDb();
    replaced.store.set(policy.key, { ...policy, generation: 1 });
    expect(
      await worker(true, replaced.indexedDB).api.deleteReadinessRecord('0123456789abcdef', 'base', {
        version: 3,
        generation: 0,
      }),
    ).toBe('stale');

    const newer = fakeIndexedDb();
    newer.store.set(policy.key, policy);
    newer.store.set(ready(5).key, ready(5));
    expect(
      await worker(true, newer.indexedDB).api.deleteReadinessRecord('0123456789abcdef', 'base', {
        version: 3,
        generation: 0,
      }),
    ).toBe('stale');
    expect(newer.store.has(ready(5).key)).toBe(true);

    const active = fakeIndexedDb();
    active.store.set(policy.key, policy);
    active.store.set(ready(3).key, ready(3));
    expect(
      await worker(true, active.indexedDB).api.deleteReadinessRecord('0123456789abcdef', 'base', {
        version: 3,
        generation: 0,
      }),
    ).toBe('deleted');
    expect(active.store.has(ready(3).key)).toBe(false);
  });
});
