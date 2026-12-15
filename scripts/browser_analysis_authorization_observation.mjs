/** Probe-only observation of the browser-analysis authorization stores. */
export const invalidationBarrierKey = 'hnefatafl-probe-invalidation-barrier';

export async function readAuthorizationState(accountId) {
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open('hnefatafl-browser-analysis');
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject(
        new Error('Opening authorization state for inspection was blocked'),
      );
    };
    // Inspection must neither create nor upgrade the application's database.
    request.onupgradeneeded = () => request.transaction.abort();
    request.onerror = () =>
      reject(
        new Error('Authorization database unavailable', {
          cause: request.error,
        }),
      );
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
  let rows;
  try {
    rows = await new Promise((resolve, reject) => {
      const stores = ['grants', 'contexts', 'metadata'];
      const tx = database.transaction(stores, 'readonly');
      let failure;
      tx.onabort = () =>
        reject(
          new Error('Authorization state inspection aborted', {
            cause: tx.error ?? failure,
          }),
        );
      tx.onerror = (event) => {
        failure ??= event.target.error;
      };
      const reads = stores.map((store) => tx.objectStore(store).getAll());
      tx.oncomplete = () => resolve(reads.map((request) => request.result));
    });
  } finally {
    database.close();
  }
  const [grants, contexts, metadata] = rows;
  const epoch = metadata.find((entry) => entry.key === `epoch:${accountId}`);
  const catalogue = metadata.find(
    (entry) => entry.key === `models:${accountId}`,
  );
  const markers = Object.keys(localStorage).filter((key) =>
    key.startsWith(`hnefatafl-analysis-denial-v1:${accountId}:`),
  );
  return {
    epoch: epoch?.epoch ?? 0,
    grants: grants.map((grant) => ({
      account: grant.account ?? null,
      epoch: grant.epoch ?? null,
      key: String(grant.key ?? ''),
      gameId: grant.gameId ?? null,
      basePath: grant.basePath ?? null,
      version: grant.version ?? null,
      revision: grant.revision ?? null,
      runtimeId: grant.runtimeId ?? null,
      modelPublicationId: grant.modelPublicationId ?? null,
      modelSha256: grant.modelSha256 ?? null,
      storageGeneration: grant.storageGeneration ?? 0,
      issuedAt: grant.issuedAt ?? null,
      expiresAt: grant.expiresAt ?? null,
      signature: grant.grant?.sig ?? null,
    })),
    contexts: contexts.map((context) => ({
      key: String(context.key ?? ''),
      account: context.account ?? null,
      epoch: context.epoch ?? null,
      gameId: context.gameId ?? null,
      basePath: context.basePath ?? null,
      version: context.version ?? null,
      revision: context.revision ?? null,
      cursor: context.cursor ?? null,
      positionKey: context.positionKey ?? null,
    })),
    catalogue: catalogue?.models?.map((model) => model.onnx_sha256) ?? [],
    cataloguePublications:
      catalogue?.models?.map((model) => ({
        publicationId: model.publication_id,
        sha256: model.onnx_sha256,
      })) ?? [],
    readiness: metadata
      .filter((entry) => entry.complete === true)
      .map((entry) => ({
        group: entry.group,
        buildId: entry.buildId,
        runtimeId: entry.runtimeId,
        storageGeneration: entry.storageGeneration ?? 0,
      })),
    markers,
  };
}

/** Record genuine authorization writes and abort selected native transactions. */
export function observeAuthorizationTransactions({ origin, barrierKey }) {
  if (location.origin !== origin || globalThis.__authorizationProbeDocument) return;
  const documentId = crypto.randomUUID();
  globalThis.__authorizationProbeDocument = documentId;
  let sequence = 0;
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (row, ...args) {
    const transaction = this.transaction;
    if (
      transaction.db.name !== 'hnefatafl-browser-analysis' ||
      this.name !== 'metadata' ||
      typeof row?.key !== 'string' ||
      !row.key.startsWith('epoch:')
    )
      return put.call(this, row, ...args);

    const barrier = JSON.parse(localStorage.getItem(barrierKey) ?? 'null');
    const inject =
      barrier && (!barrier.documentId || barrier.documentId === documentId);
    const event = {
      documentId,
      sequence: ++sequence,
      path: location.pathname,
      account: row.key.slice('epoch:'.length),
      epoch: row.epoch,
      stores: Array.from(transaction.objectStoreNames),
      barrier: barrier?.label ?? null,
      injected: Boolean(inject),
    };
    const record = (outcome, error) => {
      void globalThis
        .__recordAuthorizationTransaction({ ...event, outcome, error })
        .catch(() => undefined);
    };
    record('attempt');
    transaction.addEventListener('complete', () => record('commit'), {
      once: true,
    });
    transaction.addEventListener(
      'abort',
      () => {
        record('abort', transaction.error?.name ?? 'AbortError');
      },
      { once: true },
    );
    const request = put.call(this, row, ...args);
    if (inject) {
      // Exercise rollback of the real write. The transaction abort also rejects
      // the application's following requests and keeps epoch and data atomic.
      request.addEventListener('success', () => transaction.abort(), {
        once: true,
      });
    }
    return request;
  };
}
