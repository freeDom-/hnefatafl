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

function worker(lockAvailable = true) {
  const cache = new Cache();
  const caches = {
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
    fetch: async () => new Response(''),
    Promise,
  };
  runInNewContext(readFileSync(resolve(process.cwd(), 'public/analysis-sw.js'), 'utf8'), sandbox);
  return {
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
