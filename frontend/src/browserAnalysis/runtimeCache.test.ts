import { describe, expect, it } from 'vitest';
import { RuntimeAssetCache, type CacheLike, type CacheStorageLike } from './runtimeCache';

class FakeCache implements CacheLike {
  entries = new Map<string, { bytes: Uint8Array; headers: Headers }>();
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

describe('persistent runtime Cache Storage', () => {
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
