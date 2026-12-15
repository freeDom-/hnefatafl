import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RuntimeAssetCache,
  runtimeContentType,
  type CacheLike,
  type CacheStorageLike,
} from './runtimeCache';
import { nodeDigest } from './testSupport';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class FakeCache implements CacheLike {
  entries = new Map<string, { bytes: Uint8Array; headers: Headers }>();
  putGate: { match: string; started: () => void; wait: Promise<void> } | null = null;
  putStarted: string[] = [];
  private key(value: string) {
    return new URL(value, 'http://localhost').href;
  }
  async match(request: string) {
    const entry = this.entries.get(this.key(request));
    return entry
      ? ({
          headers: entry.headers,
          arrayBuffer: async () => entry.bytes.buffer,
        } as Response)
      : undefined;
  }
  async put(request: string, response: Response) {
    this.putStarted.push(String(request));
    const gate = this.putGate;
    if (gate && String(request).includes(gate.match)) {
      this.putGate = null;
      gate.started();
      await gate.wait;
    }
    // Snapshot like the real Cache API; this fake does not depend on a jsdom
    // Response body round-trip.
    this.entries.set(this.key(request), {
      bytes: new Uint8Array(await response.arrayBuffer()),
      headers: response.headers,
    });
  }
  async delete(request: string) {
    return this.entries.delete(this.key(request));
  }
  async keys() {
    return [...this.entries.keys()].map((url) => new Request(url));
  }
}

class FakeCaches implements CacheStorageLike {
  buckets = new Map<string, FakeCache>();
  async open(name: string) {
    if (!this.buckets.has(name)) this.buckets.set(name, new FakeCache());
    return this.buckets.get(name)!;
  }
  async delete(name: string) {
    return this.buckets.delete(name);
  }
  async keys() {
    return [...this.buckets.keys()];
  }
}

const payload = new Uint8Array([118, 101, 114, 105, 102, 105, 101, 100]);
const digest = 'a'.repeat(64);
const url = '/browser-analysis/runtime/0123456789abcdef/runtime/pyodide.js';

function seed(caches: FakeCaches, value = payload) {
  caches.buckets
    .get('hnefatafl-analysis-runtime-v1')!
    .entries.set(new URL(url, 'http://localhost').href, {
      bytes: value,
      headers: new Headers({ 'content-length': String(value.byteLength) }),
    });
}

class FakeLocks {
  held = new Map<string, number>();
  async request(
    name: string,
    options: { mode?: 'shared' | 'exclusive'; ifAvailable?: boolean } = {},
    callback: (lock: unknown) => Promise<unknown>,
  ) {
    const shared = options.mode === 'shared';
    const active = this.held.get(name) ?? 0;
    if (active && !shared) {
      if (options.ifAvailable) return callback(null);
      throw new Error('blocked');
    }
    this.held.set(name, active + 1);
    try {
      return await callback({});
    } finally {
      const remaining = (this.held.get(name) ?? 1) - 1;
      if (remaining) this.held.set(name, remaining);
      else this.held.delete(name);
    }
  }
  async query() {
    return { held: [...this.held.keys()].map((name) => ({ name })) };
  }
}

let locks: FakeLocks;
beforeEach(() => {
  locks = new FakeLocks();
  Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
});
afterEach(() => {
  delete (navigator as { locks?: unknown }).locks;
});

describe('runtime MIME types', () => {
  it('serves ES modules, workers, WASM and Python with their real types', () => {
    expect(runtimeContentType('/browser-analysis/runtime/x/runtime/pyodide.js')).toBe(
      'text/javascript; charset=utf-8',
    );
    expect(runtimeContentType('/browser-analysis/runtime/x/runtime/worker.mjs')).toBe(
      'text/javascript; charset=utf-8',
    );
    expect(runtimeContentType('/browser-analysis/runtime/x/ort/ort-wasm.wasm')).toBe(
      'application/wasm',
    );
    expect(runtimeContentType('/browser-analysis/runtime/x/bridge.py')).toBe(
      'text/x-python; charset=utf-8',
    );
    expect(runtimeContentType('/browser-analysis/runtime/x/packages.json')).toBe(
      'application/json',
    );
    expect(runtimeContentType('/browser-analysis/runtime/x/blob.bin')).toBe(
      'application/octet-stream',
    );
  });
});

describe('persistent runtime Cache Storage', () => {
  it('stores the correct MIME type and repairs a legacy octet-stream entry', async () => {
    const caches = new FakeCaches();
    const cache = new RuntimeAssetCache(caches, undefined, async () => digest);
    await cache.putVerified(url, payload.buffer as ArrayBuffer, {
      bytes: payload.byteLength,
      sha256: digest,
    });
    const bucket = caches.buckets.get('hnefatafl-analysis-runtime-v1')!;
    const stored = bucket.entries.get(new URL(url, 'http://localhost').href)!;
    expect(stored.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    // Rewrite the entry as a legacy binary response; verified reuse repairs it.
    stored.headers = new Headers({
      'content-length': String(payload.byteLength),
      'content-type': 'application/octet-stream',
    });
    await expect(
      cache.getVerified(url, { bytes: payload.byteLength, sha256: digest }),
    ).resolves.not.toBeNull();
    expect(
      bucket.entries.get(new URL(url, 'http://localhost').href)!.headers.get('content-type'),
    ).toBe('text/javascript; charset=utf-8');
  });

  it('requires exact size and self-digest metadata before reporting readiness', async () => {
    const caches = new FakeCaches();
    await caches.open('hnefatafl-analysis-runtime-v1');
    seed(caches);
    const cache = new RuntimeAssetCache(caches, undefined, async () => digest);
    const file = {
      path: 'runtime/pyodide.js',
      bytes: payload.byteLength,
      sha256: digest,
    };
    const bucket = caches.buckets.get('hnefatafl-analysis-runtime-v1')!;
    const key = new URL(url, 'http://localhost').href;
    const exact = () =>
      new Headers({
        'content-length': String(payload.byteLength),
        'x-hnefatafl-bytes': String(payload.byteLength),
        'x-content-sha256': digest,
      });
    bucket.entries.get(key)!.headers = exact();
    await expect(cache.hasExpectedFiles('0123456789abcdef', [file])).resolves.toBe(true);
    bucket.entries.get(key)!.headers = new Headers({
      'x-hnefatafl-bytes': String(payload.byteLength),
      'x-content-sha256': 'b'.repeat(64),
    });
    await expect(cache.hasExpectedFiles('0123456789abcdef', [file])).resolves.toBe(false);
    // Missing metadata is not readiness evidence: it takes the full path, which
    // re-hashes the bytes and repairs the recorded metadata.
    bucket.entries.get(key)!.headers = new Headers({
      'x-hnefatafl-bytes': String(payload.byteLength),
    });
    await expect(cache.hasExpectedFiles('0123456789abcdef', [file])).resolves.toBe(false);
    bucket.entries.get(key)!.headers = new Headers({
      'x-content-sha256': digest,
    });
    await expect(cache.hasExpectedFiles('0123456789abcdef', [file])).resolves.toBe(false);
    bucket.entries.delete(key);
    await expect(cache.hasExpectedFiles('0123456789abcdef', [file])).resolves.toBe(false);
  });

  it('repairs legacy metadata only after the bytes pass verification', async () => {
    const caches = new FakeCaches();
    await caches.open('hnefatafl-analysis-runtime-v1');
    seed(caches);
    const cache = new RuntimeAssetCache(caches, undefined, async () => digest);
    const file = {
      path: 'runtime/pyodide.js',
      bytes: payload.byteLength,
      sha256: digest,
    };
    const key = new URL(url, 'http://localhost').href;
    const bucket = caches.buckets.get('hnefatafl-analysis-runtime-v1')!;
    // Legacy entry: correct bytes, correct MIME, no self-describing metadata.
    bucket.entries.get(key)!.headers = new Headers({
      'content-type': 'text/javascript; charset=utf-8',
      'content-length': String(payload.byteLength),
    });
    await expect(cache.getVerified(url, file)).resolves.not.toBeNull();
    const repaired = bucket.entries.get(key)!.headers;
    expect(repaired.get('x-hnefatafl-bytes')).toBe(String(payload.byteLength));
    expect(repaired.get('x-content-sha256')).toBe(digest);
    await expect(cache.hasExpectedFiles('0123456789abcdef', [file])).resolves.toBe(true);
  });

  it('deletes a same-size cache entry whose bytes contradict the manifest digest', async () => {
    const caches = new FakeCaches();
    await caches.open('hnefatafl-analysis-runtime-v1');
    const corrupted = new Uint8Array(payload);
    corrupted[0] ^= 1;
    seed(caches, corrupted);
    const expected = await nodeDigest(payload.buffer as ArrayBuffer);
    const cache = new RuntimeAssetCache(caches, undefined, (bytes) =>
      nodeDigest(bytes as ArrayBuffer),
    );
    const file = {
      path: 'runtime/pyodide.js',
      bytes: corrupted.byteLength,
      sha256: expected,
    };
    const key = new URL(url, 'http://localhost').href;
    const bucket = caches.buckets.get('hnefatafl-analysis-runtime-v1')!;
    bucket.entries.get(key)!.headers = new Headers({
      'content-type': 'text/javascript; charset=utf-8',
      'x-hnefatafl-bytes': String(corrupted.byteLength),
      'x-content-sha256': digest,
    });
    await expect(cache.getVerified(url, file)).resolves.toBeNull();
    expect(bucket.entries.has(key)).toBe(false);
  });

  it('retains one compatible runtime identity and never the active one', async () => {
    const caches = new FakeCaches();
    await caches.open('hnefatafl-analysis-runtime-v1');
    seed(caches);
    const other = '/browser-analysis/runtime/fedcba9876543210/runtime/pyodide.js';
    caches.buckets
      .get('hnefatafl-analysis-runtime-v1')!
      .entries.set(new URL(other, 'http://localhost').href, {
        bytes: payload,
        headers: new Headers({ 'content-length': String(payload.byteLength) }),
      });
    const cache = new RuntimeAssetCache(caches, undefined, async () => digest);
    await expect(cache.retainIdentities('0123456789abcdef', 1)).resolves.toBe(1);
    const urls = (await caches.buckets.get('hnefatafl-analysis-runtime-v1')!.keys()).map(
      (request) => request.url,
    );
    expect(urls).toEqual([new URL(url, 'http://localhost').href]);
  });

  it('stores only bytes that match the declared size and digest', async () => {
    const caches = new FakeCaches();
    const cache = new RuntimeAssetCache(caches, undefined, async () => digest);
    await expect(
      cache.putVerified(url, payload.buffer as ArrayBuffer, {
        bytes: payload.byteLength,
        sha256: '0'.repeat(64),
      }),
    ).resolves.toBe(false);
    await expect(
      cache.putVerified(url, payload.buffer as ArrayBuffer, {
        bytes: payload.byteLength,
        sha256: digest,
      }),
    ).resolves.toBe(true);
    seed(caches);
    const restored = await cache.getVerified(url, {
      bytes: payload.byteLength,
      sha256: digest,
    });
    expect(restored).not.toBeNull();
    expect(restored!.byteLength).toBe(payload.byteLength);
  });

  it('deletes a corrupted or wrongly sized persistent entry instead of executing it', async () => {
    const caches = new FakeCaches();
    await caches.open('hnefatafl-analysis-runtime-v1');
    const cache = new RuntimeAssetCache(caches, undefined, async () => digest);
    seed(caches, new Uint8Array([1, 2, 3]));
    await expect(
      cache.getVerified(url, { bytes: payload.byteLength, sha256: digest }),
    ).resolves.toBeNull();
    expect((await caches.buckets.get('hnefatafl-analysis-runtime-v1')!.keys()).length).toBe(0);
  });

  it('rejects a persisted entry whose digest no longer matches', async () => {
    const caches = new FakeCaches();
    await caches.open('hnefatafl-analysis-runtime-v1');
    const cache = new RuntimeAssetCache(caches, undefined, async () => 'b'.repeat(64));
    seed(caches);
    await expect(
      cache.getVerified(url, { bytes: payload.byteLength, sha256: digest }),
    ).resolves.toBeNull();
  });

  it('degrades without Cache Storage and never throws', async () => {
    const cache = new RuntimeAssetCache(null);
    expect(cache.available).toBe(false);
    await expect(
      cache.getVerified('/x', { bytes: payload.byteLength, sha256: digest }),
    ).resolves.toBeNull();
    await expect(
      cache.putVerified('/x', payload.buffer as ArrayBuffer, {
        bytes: payload.byteLength,
        sha256: digest,
      }),
    ).resolves.toBe(false);
    await expect(cache.list()).resolves.toEqual([]);
    await expect(cache.clear()).resolves.toBeUndefined();
  });

  it('admits the active group before allocation and evicts only other identities', async () => {
    const caches = new FakeCaches();
    const cache = await caches.open('hnefatafl-analysis-runtime-v1');
    const other = '/browser-analysis/runtime/1111111111111111/runtime/old.js';
    await cache.put(other, new Response(payload));
    const asset = new RuntimeAssetCache(caches);
    await expect(asset.admit('0123456789abcdef', 4, 10)).resolves.toBe(true);
    await expect(cache.match(other)).resolves.toBeUndefined();
  });

  it('rejects an incoming group larger than the aggregate budget before writing', async () => {
    const caches = new FakeCaches();
    const asset = new RuntimeAssetCache(caches);
    await expect(asset.admit('0123456789abcdef', 13, 12)).resolves.toBe(false);
  });

  it('reserves the shared group before any insertion and reuses verified entries', async () => {
    const caches = new FakeCaches();
    const digestFn = async () => digest;
    const first = new RuntimeAssetCache(caches, undefined, digestFn);
    const second = new RuntimeAssetCache(caches, undefined, digestFn);
    const file = { path: 'runtime/one.js', bytes: payload.byteLength, sha256: digest };
    let loads = 0;
    const load = async () => {
      loads += 1;
      return payload.buffer as ArrayBuffer;
    };
    const one = await first.prepare('0123456789abcdef', [file], load, 1024);
    expect(one.admitted).toBe(true);
    expect(one.complete).toBe(true);
    expect(one.verified.has(file.path)).toBe(true);
    expect(loads).toBe(1);
    const two = await second.prepare('0123456789abcdef', [file], load, 1024);
    expect(two.complete).toBe(true);
    expect(two.verified.has(file.path)).toBe(true);
    expect(loads).toBe(1);
  });

  it('rejects an oversized group before invoking the loader', async () => {
    const caches = new FakeCaches();
    const cache = new RuntimeAssetCache(caches);
    const file = { path: 'runtime/big.js', bytes: 20, sha256: digest };
    let loads = 0;
    const result = await cache.prepare(
      '0123456789abcdef',
      [file],
      async () => {
        loads += 1;
        return new ArrayBuffer(20);
      },
      12,
    );
    expect(result.admitted).toBe(false);
    expect(loads).toBe(0);
  });

  it('cannot evict a runtime while another tab holds its shared lease', async () => {
    const caches = new FakeCaches();
    const cache = await caches.open('hnefatafl-analysis-runtime-v1');
    const oldUrl = '/browser-analysis/runtime/aaaaaaaaaaaaaaaa/runtime/old.js';
    await cache.put(oldUrl, new Response(payload));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = locks.request(
      'hnefatafl-analysis-active-runtime-v1:aaaaaaaaaaaaaaaa',
      { mode: 'shared' },
      () => gate,
    );
    const asset = new RuntimeAssetCache(caches);
    const file = { path: 'runtime/new.js', bytes: payload.byteLength, sha256: digest };
    const blocked = await asset.prepare('bbbbbbbbbbbbbbbb', [file], async () => payload.buffer, 12);
    expect(blocked.admitted).toBe(false);
    await expect(cache.match(oldUrl)).resolves.toBeDefined();
    release();
    await held;
    // The primary invariant is that the leased victim was not deleted.
    await expect(cache.match(oldUrl)).resolves.toBeDefined();
  });

  it('exposes pending writes and settles only after they are durable', async () => {
    const caches = new FakeCaches();
    await caches.open('hnefatafl-analysis-runtime-v1');
    const bucket = caches.buckets.get('hnefatafl-analysis-runtime-v1')!;
    const gate = deferred();
    const started = deferred();
    bucket.putGate = {
      match: 'runtime/pending.js',
      started: started.resolve,
      wait: gate.promise,
    };
    const asset = new RuntimeAssetCache(caches, undefined, async () => digest);
    const file = { path: 'runtime/pending.js', bytes: payload.byteLength, sha256: digest };
    const prepare = asset.prepare('0123456789abcdef', [file], async () => payload.buffer, 1024);
    await started.promise;
    expect(asset.outstanding).toBeGreaterThan(0);
    let settled = false;
    const settlement = asset.whenSettled().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    gate.resolve();
    const result = await prepare;
    expect(result.complete).toBe(true);
    await settlement;
    expect(settled).toBe(true);
    expect(asset.outstanding).toBe(0);
    expect(
      bucket.entries.has(
        new URL('/browser-analysis/runtime/0123456789abcdef/runtime/pending.js', 'http://localhost')
          .href,
      ),
    ).toBe(true);
  });

  it('evicts a victim only after its shared lease no longer protects it', async () => {
    const caches = new FakeCaches();
    const bucket = await caches.open('hnefatafl-analysis-runtime-v1');
    const victim = '/browser-analysis/runtime/aaaaaaaaaaaaaaaa/runtime/old.js';
    await bucket.put(victim, new Response(payload));
    let release!: () => void;
    const held = locks.request(
      'hnefatafl-analysis-active-runtime-v1:aaaaaaaaaaaaaaaa',
      { mode: 'shared' },
      () =>
        new Promise<void>((done) => {
          release = done;
        }),
    );
    const asset = new RuntimeAssetCache(caches, undefined, async () => digest);
    const file = { path: 'runtime/new.js', bytes: payload.byteLength, sha256: digest };
    const blocked = await asset.prepare('bbbbbbbbbbbbbbbb', [file], async () => payload.buffer, 8);
    expect(blocked.admitted).toBe(false);
    await expect(bucket.match(victim)).resolves.toBeDefined();
    release();
    await held;
    const admitted = await asset.prepare('bbbbbbbbbbbbbbbb', [file], async () => payload.buffer, 8);
    expect(admitted.admitted).toBe(true);
    expect(admitted.complete).toBe(true);
    await expect(bucket.match(victim)).resolves.toBeUndefined();
  });

  it('does not count content-length as authoritative stored size', async () => {
    const caches = new FakeCaches();
    const cache = await caches.open('hnefatafl-analysis-runtime-v1');
    await cache.put(url, new Response(payload, { headers: { 'content-length': '999' } }));
    const asset = new RuntimeAssetCache(caches);
    await expect(asset.list()).resolves.toEqual([
      { url: new URL(url, 'http://localhost').href, bytes: payload.byteLength },
    ]);
  });

  it('lists verified runtime storage usage without counting unrelated caches', async () => {
    const caches = new FakeCaches();
    await (await caches.open('unrelated')).put('/api/private', new Response('no'));
    await caches.open('hnefatafl-analysis-runtime-v1');
    seed(caches);
    const cache = new RuntimeAssetCache(caches);
    await expect(cache.list()).resolves.toEqual([
      { url: new URL(url, 'http://localhost').href, bytes: payload.byteLength },
    ]);
  });
});
