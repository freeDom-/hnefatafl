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
import { analysisStoragePolicy, sha256Hex, type DigestFn } from './storage';

export const ANALYSIS_RUNTIME_CACHE = 'hnefatafl-analysis-runtime-v1';
export const ANALYSIS_RUNTIME_PREFIX = '/browser-analysis/runtime/';
export const ANALYSIS_RUNTIME_TOTAL_BYTES = 64 * 1024 * 1024;
const ADMISSION_LOCK = 'hnefatafl-analysis-runtime-admission-v1';
export const ACTIVE_RUNTIME_LOCK_PREFIX = 'hnefatafl-analysis-active-runtime-v1:';

async function activeRuntimeIds(): Promise<Set<string>> {
  const locks = (
    navigator as { locks?: { query?: () => Promise<{ held?: Array<{ name?: string }> }> } }
  )?.locks;
  if (!locks?.query) return new Set();
  try {
    const state = await locks.query();
    return new Set(
      (state.held ?? [])
        .map((entry) => entry.name ?? '')
        .filter((name) => name.startsWith(ACTIVE_RUNTIME_LOCK_PREFIX))
        .map((name) => name.slice(ACTIVE_RUNTIME_LOCK_PREFIX.length)),
    );
  } catch {
    return new Set();
  }
}

export interface CacheStorageLike {
  open(name: string): Promise<CacheLike>;
  delete(name: string): Promise<boolean>;
  keys(): Promise<readonly string[]>;
  match?(request: string, options: { cacheName: string }): Promise<Response | undefined>;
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

type BrowserLocks = {
  request: <R>(
    name: string,
    options: { mode?: 'exclusive' | 'shared'; ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<R> | R,
  ) => Promise<R>;
  query?: () => Promise<{ held?: Array<{ name?: string }> }>;
};

function browserLocks(): BrowserLocks | null {
  const locks = (navigator as { locks?: BrowserLocks } | undefined)?.locks;
  return locks && typeof locks.request === 'function' ? locks : null;
}

async function withAdmissionLock<T>(task: () => Promise<T>): Promise<T | null> {
  const locks = browserLocks();
  if (!locks) return null;
  return locks.request(ADMISSION_LOCK, {}, task);
}

async function withVictimLock(runtimeId: string, task: () => Promise<boolean>): Promise<boolean> {
  const locks = browserLocks();
  if (!locks) return false;
  try {
    return await locks.request(
      `${ACTIVE_RUNTIME_LOCK_PREFIX}${runtimeId}`,
      { mode: 'exclusive', ifAvailable: true },
      async (lock) => (lock ? task() : false),
    );
  } catch {
    return false;
  }
}

function runtimeAssetUrlFor(runtimeId: string, path: string): string {
  return `${ANALYSIS_RUNTIME_PREFIX}${runtimeId}/${path.replace(/^\/+/, '')}`;
}

export class RuntimeAssetCache {
  private admittedBytes: number | null = null;
  /**
   * Cache Storage verification, eviction and write work outside the download
   * manager. The runtime lease must cover these operations too: a completed
   * transfer does not prove that pending hashing or a persistent insertion has
   * settled.
   */
  private readonly work = new Set<Promise<void>>();

  constructor(
    private readonly caches: CacheStorageLike | null = browserCaches(),
    private readonly cacheName: string = ANALYSIS_RUNTIME_CACHE,
    private readonly digestFn: DigestFn = sha256Hex,
  ) {}

  get available(): boolean {
    return this.caches !== null;
  }

  /** Outstanding cache-storage operations that still depend on these bytes. */
  get outstanding(): number {
    return this.work.size;
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    const settled = promise.then(
      () => undefined,
      () => undefined,
    );
    this.work.add(settled);
    void settled.then(() => this.work.delete(settled));
    return promise;
  }

  /** Resolve only after every tracked verification, eviction and write settles. */
  async whenSettled(): Promise<void> {
    while (this.work.size > 0) await Promise.all([...this.work]);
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
    // A view avoids a second full copy of every runtime asset. The stream keeps
    // the supplying buffer alive until Cache Storage has consumed the body, and
    // no caller transfers or mutates these bytes.
    const payload = new Uint8Array(bytes);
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
    const result = await this.track(
      withAdmissionLock(async () => {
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
              await withVictimLock(victim.identity, async () => {
                if (await cache.delete(victim.url).catch(() => false)) {
                  used -= victim.bytes;
                  return true;
                }
                return false;
              });
            }
          }
          this.admittedBytes = used;
          return used + incomingBytes <= maxBytes;
        } catch {
          return false;
        }
      }),
    );
    return result ?? false;
  }

  /**
   * Cheap readiness presence check: exact size and self-digest metadata only,
   * never full hashing. Missing metadata is not readiness evidence; the full
   * verification path re-reads the bytes and repairs the recorded metadata.
   */
  async hasExpectedFiles(runtimeId: string, files: RuntimeFile[]): Promise<boolean> {
    return this.track(this.expectedFilesPresent(runtimeId, files));
  }

  private async expectedFilesPresent(runtimeId: string, files: RuntimeFile[]): Promise<boolean> {
    const storage = this.caches;
    if (!storage) return false;
    const cache = storage.match ? null : await this.bucket(false);
    try {
      for (const file of files) {
        const url = runtimeAssetUrlFor(runtimeId, file.path);
        const response = storage.match
          ? await storage.match(url, { cacheName: this.cacheName })
          : await cache?.match(url);
        if (!response) return false;
        // Readiness requires both metadata headers to be present and exact.
        // A missing or contradictory header takes the full verification path,
        // which re-hashes the bytes and rewrites the metadata after success.
        const raw = response.headers.get('x-hnefatafl-bytes');
        if (raw === null || Number(raw) !== file.bytes) return false;
        const recordedDigest = response.headers.get('x-content-sha256');
        if (recordedDigest === null || recordedDigest !== file.sha256) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Hold the shared admission boundary through verification, eviction and all
   * persistent insertions for one runtime group. The reservation therefore
   * covers the actual writes instead of expiring after the capacity check.
   */
  async prepare(
    activeRuntimeId: string,
    files: RuntimeFile[],
    load: (file: RuntimeFile) => Promise<ArrayBuffer | null>,
    maxBytes = ANALYSIS_RUNTIME_TOTAL_BYTES,
    storageGeneration?: number | null,
  ): Promise<{ admitted: boolean; complete: boolean; verified: Set<string> }> {
    const result = await this.track(
      withAdmissionLock(async () => {
        const verified = new Set<string>();
        const current = async () => {
          if (storageGeneration === undefined) return true;
          if (storageGeneration === null) return false;
          const policy = await analysisStoragePolicy();
          return policy?.generation === storageGeneration && !policy.retired;
        };
        const unavailable = { admitted: false, complete: false, verified };
        if (!(await current())) return unavailable;
        const cache = await this.bucket(true);
        if (!cache || !(await current())) return unavailable;
        try {
          const scanned = await this.scan(cache);
          let used = scanned.total;
          const missing: RuntimeFile[] = [];
          for (const file of files) {
            if (
              await this.verifiedBytes(cache, runtimeAssetUrlFor(activeRuntimeId, file.path), file)
            ) {
              verified.add(file.path);
            } else {
              missing.push(file);
            }
          }
          const incoming = missing.reduce((total, file) => total + file.bytes, 0);
          if (incoming > maxBytes) return { admitted: false, complete: false, verified };
          if (used + incoming > maxBytes) {
            const active = await activeRuntimeIds();
            const victims = scanned.entries
              .filter(
                (entry) =>
                  entry.identity &&
                  entry.identity !== activeRuntimeId &&
                  !active.has(entry.identity),
              )
              .sort((left, right) => right.bytes - left.bytes);
            for (const victim of victims) {
              if (used + incoming <= maxBytes) break;
              await withVictimLock(victim.identity, async () => {
                if (await cache.delete(victim.url).catch(() => false)) {
                  used -= victim.bytes;
                  return true;
                }
                return false;
              });
            }
          }
          if (used + incoming > maxBytes) return { admitted: false, complete: false, verified };
          this.admittedBytes = used;
          let complete = true;
          for (const file of missing) {
            // Integrity/download failures propagate so executable verification
            // cannot be weakened; only a failed optional cache write degrades.
            if (!(await current())) return unavailable;
            const bytes = await load(file);
            if (!bytes) {
              complete = false;
              continue;
            }
            const url = runtimeAssetUrlFor(activeRuntimeId, file.path);
            if (!(await current())) return unavailable;
            if (await this.writeVerified(cache, url, bytes, file)) verified.add(file.path);
            else complete = false;
          }
          return { admitted: true, complete: complete && (await current()), verified };
        } catch {
          return { admitted: false, complete: false, verified };
        }
      }),
    );
    return result ?? { admitted: false, complete: false, verified: new Set() };
  }

  /** Verified cached bytes, repairing a wrong MIME entry or deleting corruption. */

  async getVerified(
    url: string,
    file: Pick<RuntimeFile, 'bytes' | 'sha256'>,
  ): Promise<ArrayBuffer | null> {
    return this.track(
      (async () => {
        const cache = await this.bucket(false);
        return cache ? this.verifiedBytes(cache, url, file) : null;
      })(),
    );
  }

  private async verifiedBytes(
    cache: CacheLike,
    url: string,
    file: Pick<RuntimeFile, 'bytes' | 'sha256'>,
  ): Promise<ArrayBuffer | null> {
    try {
      const response = await cache.match(url);
      if (!response) return null;
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength !== file.bytes || (await this.digestFn(bytes)) !== file.sha256) {
        await cache.delete(url).catch(() => undefined);
        return null;
      }
      const recordedBytes = response.headers.get('x-hnefatafl-bytes');
      const recordedDigest = response.headers.get('x-content-sha256');
      if (
        (response.headers.get('content-type') ?? '') !== runtimeContentType(url) ||
        recordedBytes === null ||
        Number(recordedBytes) !== file.bytes ||
        recordedDigest === null ||
        recordedDigest !== file.sha256
      ) {
        // Bytes verified: repair wrong or missing metadata so a later readiness
        // check can rely on it without re-reading the whole resource.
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
    return this.track(
      (async () => {
        const cache = await this.bucket(true);
        return cache ? this.writeVerified(cache, url, bytes, file) : false;
      })(),
    );
  }

  private async writeVerified(
    cache: CacheLike,
    url: string,
    bytes: ArrayBuffer,
    file: Pick<RuntimeFile, 'bytes' | 'sha256'>,
  ): Promise<boolean> {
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
    storageGeneration?: number | null,
  ): Promise<number> {
    const result = await this.track(
      withAdmissionLock(async () => {
        if (storageGeneration !== undefined) {
          const policy = await analysisStoragePolicy();
          if (
            storageGeneration === null ||
            policy?.generation !== storageGeneration ||
            policy.retired
          )
            return 0;
        }
        const cache = await this.bucket(false);
        if (!cache) return 0;
        try {
          const scanned = await this.scan(cache);
          const identities = new Map<
            string,
            { urls: Array<{ url: string; bytes: number }>; bytes: number }
          >();
          for (const entry of scanned.entries) {
            if (!entry.identity) continue;
            const current = identities.get(entry.identity) ?? { urls: [], bytes: 0 };
            current.urls.push({ url: entry.url, bytes: entry.bytes });
            current.bytes += entry.bytes;
            identities.set(entry.identity, current);
          }
          const retained = new Set<string>([activeRuntimeId, ...(await activeRuntimeIds())]);
          let total = identities.get(activeRuntimeId)?.bytes ?? 0;
          for (const [identity, entry] of identities) {
            if (retained.has(identity)) continue;
            if (retained.size >= keep) break;
            if (total + entry.bytes > maxBytes) continue;
            retained.add(identity);
            total += entry.bytes;
          }
          let removed = 0;
          let removedBytes = 0;
          for (const [identity, entry] of identities) {
            if (retained.has(identity)) continue;
            await withVictimLock(identity, async () => {
              for (const item of entry.urls) {
                if (await cache.delete(item.url)) {
                  removed += 1;
                  removedBytes += item.bytes;
                }
              }
              return true;
            });
          }
          this.admittedBytes = Math.max(0, (this.admittedBytes ?? 0) - removedBytes);
          return removed;
        } catch {
          return 0;
        }
      }),
    );
    return result ?? 0;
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
