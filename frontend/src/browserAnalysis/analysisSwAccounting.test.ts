import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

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
  };
  const self = {
    location: {
      origin: 'http://localhost',
      href: 'http://localhost/analysis-sw.js?build=testbuild',
    },
    navigator: { locks },
    clients: { claim: async () => undefined },
    addEventListener: () => undefined,
    skipWaiting: () => undefined,
  };
  const sandbox = {
    self,
    caches,
    navigator: self.navigator,
    Response,
    Request,
    Headers,
    URL,
    TextEncoder,
    crypto: globalThis.crypto,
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
