/**
 * Persistent Cache Storage for verified, immutable runtime assets.
 *
 * The runtime has always been verified on every initialization but reused
 * through the origin HTTP cache, which is optional and evictable without
 * notice. Phase 6 stores the exact verified bytes in a dedicated Cache Storage
 * bucket keyed by their immutable runtime URL and re-verifies size and SHA-256
 * before reuse. A service worker may answer the corresponding same-origin
 * requests from that bucket after a browser restart; without one, the cached
 * bytes still let online initialization skip an unnecessary redownload.
 *
 * Cache Storage is a resilience optimisation, never a correctness dependency.
 * Unavailable, full or evicted storage degrades to a verified network transfer.
 */
import { BrowserAnalysisError, type RuntimeFile } from './contracts';
import { sha256Hex, type DigestFn } from './storage';

export const ANALYSIS_RUNTIME_CACHE = 'hnefatafl-analysis-runtime-v1';
export const ANALYSIS_RUNTIME_PREFIX = '/browser-analysis/runtime/';

export interface CacheStorageLike {
  open(name: string): Promise<CacheLike>;
  delete(name: string): Promise<boolean>;
  keys(): Promise<readonly string[]>;
}

export interface CacheLike {
  match(request: string): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
  delete(request: string): Promise<boolean>;
  keys(): Promise<readonly Request[]>;
}

function browserCaches(): CacheStorageLike | null {
  const value = (globalThis as { caches?: CacheStorageLike }).caches;
  return value ?? null;
}

export class RuntimeAssetCache {
  constructor(
    private readonly caches: CacheStorageLike | null = browserCaches(),
    private readonly cacheName: string = ANALYSIS_RUNTIME_CACHE,
    private readonly digestFn: DigestFn = sha256Hex,
  ) {}

  get available(): boolean {
    return this.caches !== null;
  }

  private async bucket(create: boolean): Promise<CacheLike | null> {
    if (!this.caches) return null;
    try {
      if (!create) {
        const names = await this.caches.keys();
        if (!names.includes(this.cacheName)) return null;
      }
      return await this.caches.open(this.cacheName);
    } catch {
      return null;
    }
  }

  /** Return verified cached bytes, deleting a corrupted or wrongly sized entry. */
  async getVerified(
    url: string,
    file: Pick<RuntimeFile, 'bytes' | 'sha256'>,
  ): Promise<ArrayBuffer | null> {
    const cache = await this.bucket(false);
    if (!cache) return null;
    try {
      const response = await cache.match(url);
      if (!response) return null;
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength !== file.bytes || (await this.digestFn(bytes)) !== file.sha256) {
        await cache.delete(url).catch(() => undefined);
        return null;
      }
      return bytes;
    } catch {
      return null;
    }
  }

  /** Persist only bytes that already passed size and digest verification. */
  async putVerified(
    url: string,
    bytes: ArrayBuffer,
    file: Pick<RuntimeFile, 'bytes' | 'sha256'>,
  ): Promise<boolean> {
    if (bytes.byteLength !== file.bytes || (await this.digestFn(bytes)) !== file.sha256) {
      return false;
    }
    const cache = await this.bucket(true);
    if (!cache) return false;
    try {
      const payload = new Uint8Array(bytes.slice(0));
      // Stream construction is portable across Cache Storage and test doubles;
      // some Response implementations treat a raw ArrayBuffer as an empty body.
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload);
          controller.close();
        },
      });
      const response = new Response(body, {
        status: 200,
        headers: {
          'content-Type': 'application/octet-stream',
          'content-length': String(file.bytes),
          'x-content-sha256': file.sha256,
          'cache-control': 'public, max-age=31536000, immutable',
        },
      });
      await cache.put(url, response);
      return true;
    } catch {
      return false;
    }
  }

  /** Remove every entry belonging to a retired or incompatible runtime. */
  async clear(prefix = ANALYSIS_RUNTIME_PREFIX): Promise<void> {
    const cache = await this.bucket(false);
    if (!cache) return;
    try {
      const requests = await cache.keys();
      for (const request of requests) {
        if (request.url.includes(prefix)) await cache.delete(request.url).catch(() => undefined);
      }
    } catch {
      // Cleanup of optional storage is best effort.
    }
  }

  async clearAll(): Promise<void> {
    if (!this.caches) return;
    try {
      await this.caches.delete(this.cacheName);
    } catch {
      // Optional storage.
    }
  }

  async list(): Promise<{ url: string; bytes: number }[]> {
    const cache = await this.bucket(false);
    if (!cache) return [];
    try {
      const requests = await cache.keys();
      const entries: { url: string; bytes: number }[] = [];
      for (const request of requests) {
        const response = await cache.match(request.url);
        entries.push({
          url: request.url,
          bytes: Number(response?.headers.get('content-length') ?? 0),
        });
      }
      return entries;
    } catch {
      return [];
    }
  }
}

export function missingOfflineAsset(file: RuntimeFile): BrowserAnalysisError {
  return new BrowserAnalysisError(
    'runtime-missing',
    `Required offline runtime asset is missing or corrupt: ${file.path}`,
  );
}
