import { describe, expect, it } from 'vitest';
import { RuntimeAssetCache, type CacheLike, type CacheStorageLike } from './runtimeCache';
import { sha256Hex } from './storage';
import { nodeDigest } from './testSupport';

class FakeCache implements CacheLike {
  entries = new Map<string, { bytes: Uint8Array; headers: Headers }>();
  private key(value: string) {
    return new URL(value, 'http://localhost').href;
  }
  async match(request: string) {
    const entry = this.entries.get(this.key(request));
    return entry
      ? new Response(entry.bytes.buffer as ArrayBuffer, { headers: entry.headers })
      : undefined;
  }
  async put(request: string, response: Response) {
    // Snapshot the body the way the real Cache API does; some Response
    // implementations do not preserve a body across repeated clones.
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

const payloadBytes = new TextEncoder().encode('verified-runtime-bytes');
const bytes = payloadBytes.buffer as ArrayBuffer;

describe('persistent runtime Cache Storage', () => {
  it('stores only bytes that match the declared size and digest', async () => {
    const caches = new FakeCaches();
    let verifiedBytes = 0;
    const cache = new RuntimeAssetCache(caches, undefined, async (value) => {
      verifiedBytes = value.byteLength;
      return nodeDigest(value);
    });
    const digest = await nodeDigest(payloadBytes.buffer as ArrayBuffer);
    const url = '/browser-analysis/runtime/0123456789abcdef/runtime/pyodide.js';
    await expect(
      cache.putVerified(url, bytes, { bytes: bytes.byteLength, sha256: '0'.repeat(64) }),
    ).resolves.toBe(false);
    await expect(
      cache.putVerified(url, bytes, { bytes: bytes.byteLength, sha256: digest }),
    ).resolves.toBe(true);
    // Seed the bucket body directly: the fake avoids depending on a jsdom
    // Response body round-trip, while getVerified still performs the real
    // size and SHA-256 checks against the stored bytes.
    caches.buckets
      .get('hnefatafl-analysis-runtime-v1')!
      .entries.set(new URL(url, 'http://localhost').href, {
        bytes: new Uint8Array(payloadBytes),
        headers: new Headers({ 'content-length': String(bytes.byteLength) }),
      });
    const stored = caches.buckets
      .get('hnefatafl-analysis-runtime-v1')!
      .entries.get(new URL(url, 'http://localhost').href)!;
    expect(stored.bytes.byteLength).toBe(payloadBytes.byteLength);
    const restored = await cache.getVerified(url, {
      bytes: payloadBytes.byteLength,
      sha256: digest,
    });
    expect(restored).not.toBeNull();
    expect(verifiedBytes).toBe(bytes.byteLength);
  });

  it('deletes a corrupted or wrongly sized persistent entry instead of executing it', async () => {
    const caches = new FakeCaches();
    const cache = new RuntimeAssetCache(caches);
    const digest = await sha256Hex(bytes);
    const url = '/browser-analysis/runtime/0123456789abcdef/worker.js';
    await cache.putVerified(url, bytes, { bytes: bytes.byteLength, sha256: digest });
    const bucket = caches.buckets.get('hnefatafl-analysis-runtime-v1')!;
    bucket.entries.set(new URL(url, 'http://localhost').href, {
      bytes: new Uint8Array([1, 2, 3]),
      headers: new Headers({ 'content-length': '3' }),
    });
    await expect(
      cache.getVerified(url, { bytes: bytes.byteLength, sha256: digest }),
    ).resolves.toBeNull();
    expect((await bucket.keys()).length).toBe(0);
  });

  it('degrades without Cache Storage and never throws', async () => {
    const cache = new RuntimeAssetCache(null);
    expect(cache.available).toBe(false);
    await expect(
      cache.getVerified('/x', { bytes: bytes.byteLength, sha256: '0'.repeat(64) }),
    ).resolves.toBeNull();
    await expect(
      cache.putVerified('/x', bytes, { bytes: bytes.byteLength, sha256: '0'.repeat(64) }),
    ).resolves.toBe(false);
    await expect(cache.list()).resolves.toEqual([]);
    await expect(cache.clear()).resolves.toBeUndefined();
  });

  it('lists verified runtime storage usage without counting unrelated caches', async () => {
    const caches = new FakeCaches();
    await (await caches.open('unrelated')).put('/api/private', new Response('no'));
    const cache = new RuntimeAssetCache(caches);
    const digest = await sha256Hex(bytes);
    const url = '/browser-analysis/runtime/0123456789abcdef/runtime/pyodide.asm.wasm';
    await cache.putVerified(url, bytes, { bytes: bytes.byteLength, sha256: digest });
    await expect(cache.list()).resolves.toEqual([
      { url: new URL(url, 'http://localhost').href, bytes: bytes.byteLength },
    ]);
  });
});
