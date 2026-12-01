/**
 * Persistent Cache Storage for verified, immutable runtime assets.
 *
 * The runtime has always been verified on every initialization but reused
 * through the origin HTTP cache, which is optional and evictable without
 * notice. Phase 6 stores the exact verified bytes in a dedicated Cache Storage
 * bucket keyed by their immutable runtime URL and re-verifies size and SHA-256
 * before reuse. The analysis service worker re-verifies the same bytes against
 * their admitted digest at delivery, so bytes cannot be substituted between
 * application verification and module/worker/WASM execution.
 *
 * Responses carry the correct MIME type for their resource kind. A stored entry
 * with a missing or wrong type is rewritten from its verified bytes, never
 * served as `application/octet-stream` to an ES module or WebAssembly loader.
 *
 * Cache Storage is a resilience optimisation, never a correctness dependency.
 * Unavailable, full or evicted storage degrades to a verified network transfer.
 */
import { BrowserAnalysisError, type RuntimeFile } from './contracts';
import { sha256Hex, type DigestFn } from './storage';

export const ANALYSIS_RUNTIME_CACHE = 'hnefatafl-analysis-runtime-v1';
export const ANALYSIS_RUNTIME_PREFIX = '/browser-analysis/runtime/';
export const ANALYSIS_RUNTIME_TOTAL_BYTES = 64 * 1024 * 1024;
const ADMISSION_LOCK = 'hnefatafl-analysis-runtime-admission-v1';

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

/**
 * Correct delivery type per resource kind. Anything not recognized stays a
 * binary download; it is never guessed as executable JavaScript.
 */
export function runtimeContentType(path: string): string {
  const clean = path.split('?')[0].toLowerCase();
  if (clean.endsWith('.mjs') || clean.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (clean.endsWith('.wasm')) return 'application/wasm';
  if (clean.endsWith('.json')) return 'application/json';
  if (clean.endsWith('.html')) return 'text/html; charset=utf-8';
  if (clean.endsWith('.css')) return 'text/css; charset=utf-8';
  if (clean.endsWith('.py') || clean.endsWith('.pyi')) return 'text/x-python; charset=utf-8';
  if (clean.endsWith('.zip') || clean.endsWith('.whl')) return 'application/zip';
  if (clean.endsWith('.txt') || clean.endsWith('.md')) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

export function isExecutableRuntimePath(path: string): boolean {
  return /\.(?:mjs|js|wasm)$/i.test(path.split('?')[0]);
}

function declaredBytes(response: Response): number | null {
  // Content-Length can describe transport encoding or be absent. Only the
  // admission header written from verified bytes is authoritative.
  const raw = response.headers.get('x-hnefatafl-bytes');
  if (raw === null || raw === '') return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

async function withAdmissionLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = (navigator as { locks?: { request?: unknown } } | undefined)?.locks as
    | { request: <R>(name: string, callback: () => Promise<R>) => Promise<R> }
    | undefined;
  if (locks && typeof locks.request === 'function') return locks.request(ADMISSION_LOCK, task);
  return task();
}

export class RuntimeAssetCache {
  private admittedBytes: number | null = null;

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

  private response(url: string, bytes: ArrayBuffer, file: Pick<RuntimeFile, 'bytes' | 'sha256'>) {
    const payload = new Uint8Array(bytes.slice(0));
    // Stream construction is portable across Cache Storage and test doubles;
    // some Response implementations treat a raw ArrayBuffer as an empty body.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': runtimeContentType(url),
        'content-length': String(file.bytes),
        'x-hnefatafl-bytes': String(file.bytes),
        'x-content-sha256': file.sha256,
        'cache-control': 'public, max-age=31536000, immutable',
      },
    });
  }

  private async scan(cache: CacheLike): Promise<{
    total: number;
    entries: Array<{ url: string; bytes: number; identity: string }>;
  }> {
    const entries: Array<{ url: string; bytes: number; identity: string }> = [];
    let total = 0;
    for (const request of await cache.keys()) {
      const response = await cache.match(request.url);
      if (!response) continue;
      const declared = declaredBytes(response);
      const bytes = declared ?? (await response.arrayBuffer()).byteLength;
      const match = /\/browser-analysis\/runtime\/([0-9a-f]{16})\//.exec(request.url);
      entries.push({ url: request.url, bytes, identity: match?.[1] ?? '' });
      total += bytes;
    }
    return { total, entries };
  }

  /**
   * Reserve aggregate capacity before writing a runtime group. Non-active
   * identities are evicted first; the incoming group may never exceed the cap
   * and the active identity is never a victim.
   */
  async admit(
    activeRuntimeId: string,
    incomingBytes: number,
    maxBytes = ANALYSIS_RUNTIME_TOTAL_BYTES,
  ): Promise<boolean> {
    if (!Number.isSafeInteger(incomingBytes) || incomingBytes < 0 || incomingBytes > maxBytes) {
      return false;
    }
    return withAdmissionLock(async () => {
      const cache = await this.bucket(true);
      if (!cache) return false;
      try {
        const { total, entries } = await this.scan(cache);
        let used = total;
        if (used + incomingBytes > maxBytes) {
          const victims = entries
            .filter((entry) => entry.identity && entry.identity !== activeRuntimeId)
            .sort((left, right) => right.bytes - left.bytes);
          for (const victim of victims) {
            if (used + incomingBytes <= maxBytes) break;
            if (await cache.delete(victim.url).catch(() => false)) used -= victim.bytes;
          }
        }
        this.admittedBytes = used;
        return used + incomingBytes <= maxBytes;
      } catch {
        return false;
      }
    });
  }

  /** Verified cached bytes, repairing a wrong MIME entry or deleting corruption. */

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
      if ((response.headers.get('content-type') ?? '') !== runtimeContentType(url)) {
        await cache.put(url, this.response(url, bytes, file));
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
    const cache = await this.bucket(true);
    if (!cache) return false;
    if (bytes.byteLength !== file.bytes || (await this.digestFn(bytes)) !== file.sha256) {
      return false;
    }
    if (
      this.admittedBytes !== null &&
      this.admittedBytes + file.bytes > ANALYSIS_RUNTIME_TOTAL_BYTES
    ) {
      return false;
    }
    try {
      await cache.put(url, this.response(url, bytes, file));
      if (this.admittedBytes !== null) this.admittedBytes += file.bytes;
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

  /**
   * Drop entries for runtime identities other than the active one, keeping a
   * bounded number of compatible versions. The active identity is never evicted.
   */
  async retainIdentities(
    activeRuntimeId: string,
    keep = 2,
    maxBytes = ANALYSIS_RUNTIME_TOTAL_BYTES,
  ): Promise<number> {
    const cache = await this.bucket(false);
    if (!cache) return 0;
    try {
      const scanned = await this.scan(cache);
      const identities = new Map<string, { urls: string[]; bytes: number }>();
      for (const entry of scanned.entries) {
        if (!entry.identity) continue;
        const current = identities.get(entry.identity) ?? { urls: [], bytes: 0 };
        current.urls.push(entry.url);
        current.bytes += entry.bytes;
        identities.set(entry.identity, current);
      }
      const retained = new Set<string>([activeRuntimeId]);
      let total = identities.get(activeRuntimeId)?.bytes ?? 0;
      for (const [identity, entry] of identities) {
        if (retained.has(identity)) continue;
        if (retained.size >= keep) break;
        if (total + entry.bytes > maxBytes) continue;
        retained.add(identity);
        total += entry.bytes;
      }
      let removed = 0;
      for (const [identity, entry] of identities) {
        if (retained.has(identity)) continue;
        for (const url of entry.urls) {
          if (await cache.delete(url).catch(() => false)) removed += 1;
        }
      }
      this.admittedBytes = Math.max(
        0,
        (this.admittedBytes ?? 0) - (total - (identities.get(activeRuntimeId)?.bytes ?? 0)),
      );
      return removed;
    } catch {
      return 0;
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
        if (!response) continue;
        entries.push({
          url: request.url,
          bytes: declaredBytes(response) ?? (await response.arrayBuffer()).byteLength,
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
