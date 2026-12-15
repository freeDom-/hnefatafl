/** Read-only observations shared by the production-browser probes. */
export function observeBrowserAnalysis({ maxEvents = 0 } = {}) {
  const events = [];
  if (maxEvents > 0) {
    events.push = (...items) => {
      if (events.length >= maxEvents)
        events.splice(0, Math.floor(maxEvents / 2));
      return Array.prototype.push.apply(events, items);
    };
  }
  const heldResults = [];
  window.__analysisProbeEvents = events;
  window.__analysisProbeReleaseResults = () => {
    for (const release of heldResults.splice(0)) release();
  };
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    constructor(url, options) {
      super(url, options);
      const worker = new URL(url, location.href).pathname;
      const requests = new Map();
      events.push({ type: "worker", worker });
      this.addEventListener("message", (event) => {
        const { data } = event;
        if (data?.probeComputing === true) {
          events.push({ type: "insideComputation", worker });
          return;
        }
        if (
          data?.id === 0 &&
          !data.error &&
          worker.endsWith("/worker.js") &&
          window.__analysisProbeHoldInitialization
        ) {
          event.stopImmediatePropagation();
          events.push({ type: "heldInitialization", worker });
          heldResults.push(() => {
            window.__analysisProbeHoldInitialization = false;
            events.push({ type: "releasedInitialization", worker });
            this.dispatchEvent(new MessageEvent("message", { data }));
          });
          return;
        }
        const action = requests.get(data?.id);
        if (!action) return;
        requests.delete(data.id);
        events.push({
          type: "received",
          worker,
          action,
          id: data.id,
          ok: !data.error,
        });
        if (
          action === "analysis" &&
          !data.error &&
          window.__analysisProbeHoldResult
        ) {
          event.stopImmediatePropagation();
          events.push({ type: "heldResult", worker, id: data.id });
          heldResults.push(() => {
            events.push({ type: "releasedResult", worker, id: data.id });
            this.dispatchEvent(new MessageEvent("message", { data }));
          });
        }
      });
      const send = this.postMessage.bind(this);
      this.postMessage = (message, ...rest) => {
        const request = message?.request ?? message?.payload;
        let action;
        try {
          action =
            typeof request === "string"
              ? JSON.parse(request)?.action
              : request?.action;
        } catch {
          // Other workers may use a different wire format.
        }
        if (action) {
          requests.set(message.id, action);
          events.push({ type: "sent", worker, action, id: message.id });
        }
        return send(message, ...rest);
      };
      const terminate = this.terminate.bind(this);
      this.terminate = () => {
        events.push({ type: "terminated", worker });
        return terminate();
      };
    }
  };

  const sw = navigator.serviceWorker;
  if (!sw) return;
  const identity = (worker) => worker?.scriptURL ?? null;
  const watch = (worker) => {
    if (!worker) return;
    const record = () =>
      events.push({
        type: "workerState",
        script: identity(worker),
        state: worker.state,
      });
    record();
    worker.addEventListener("statechange", record);
  };
  const seen = new WeakSet();
  const watchRegistration = (registration) => {
    if (seen.has(registration)) return;
    seen.add(registration);
    watch(registration.installing);
    watch(registration.waiting);
    registration.addEventListener("updatefound", () =>
      watch(registration.installing),
    );
  };
  sw.addEventListener("controllerchange", () => {
    events.push({ type: "controllerchange", script: identity(sw.controller) });
  });
  const register = sw.register.bind(sw);
  sw.register = async (script, options) => {
    events.push({ type: "register", script });
    const registration = await register(script, options);
    watchRegistration(registration);
    return registration;
  };
  void sw
    .getRegistrations()
    .then((registrations) => registrations.forEach(watchRegistration));
}

export async function inspectAnalysisState(page) {
  return page.evaluate(async () => {
    const name = "hnefatafl-browser-analysis";
    const stores = {};
    if (
      (await indexedDB.databases()).some((database) => database.name === name)
    ) {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        for (const store of ["grants", "contexts", "metadata"]) {
          if (!db.objectStoreNames.contains(store)) continue;
          stores[store] = await new Promise((resolve, reject) => {
            const request = db.transaction(store).objectStore(store).getAll();
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
        }
      } finally {
        db.close();
      }
    }
    const denials = Object.keys(localStorage)
      .filter((key) => key.startsWith("hnefatafl-analysis-denial-v1:"))
      .map((key) => ({ key, value: localStorage.getItem(key) }));
    return {
      account: localStorage.getItem("hnefatafl-account-cache"),
      grants: (stores.grants ?? []).map(
        ({ key, account, epoch, storageGeneration, ...record }) => ({
          key,
          account,
          epoch,
          storageGeneration: storageGeneration ?? 0,
          expiresAt: record.expiresAt,
          grant: record.grant,
        }),
      ),
      contexts: (stores.contexts ?? []).map(
        ({ key, account, epoch, gameId, version, revision }) => ({
          key,
          account,
          epoch,
          gameId,
          version,
          revision,
        }),
      ),
      epochs: (stores.metadata ?? []).filter(({ key }) =>
        key.startsWith("epoch:"),
      ),
      readiness: (stores.metadata ?? []).filter(({ group }) =>
        ["base", "neural", "recovery"].includes(group),
      ),
      denials,
    };
  });
}

export async function inspectServiceWorkers(page) {
  return page.evaluate(async () => {
    const identity = (worker) =>
      worker ? { script: worker.scriptURL, state: worker.state } : null;
    return {
      entry: new URL(
        document.querySelector('script[type="module"][src]')?.src ??
          location.href,
      ).pathname,
      controller: identity(navigator.serviceWorker.controller),
      registrations: (await navigator.serviceWorker.getRegistrations()).map(
        (registration) => ({
          scope: registration.scope,
          installing: identity(registration.installing),
          waiting: identity(registration.waiting),
          active: identity(registration.active),
        }),
      ),
      events: window.__analysisProbeEvents ?? [],
    };
  });
}

export async function inspectAnalysisCaches(page, mandatoryUrls = []) {
  return page.evaluate(async (mandatoryUrls) => {
    const hex = (bytes) =>
      Array.from(new Uint8Array(bytes), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
    const result = {};
    for (const name of (await caches.keys()).sort()) {
      if (!name.startsWith("hnefatafl-analysis-") && name !== "probe-unrelated")
        continue;
      const cache = await caches.open(name);
      const entries = [];
      for (const { url } of await cache.keys()) {
        const path = new URL(url).pathname;
        const record = { path };
        if (path === "/__analysis_mandatory__") {
          record.inventory = await (await cache.match(url)).json();
        } else if (path === "/__analysis_runtime_pins__") {
          const pin = await (await cache.match(url)).json();
          record.runtimes = Object.fromEntries(
            Object.entries(pin.runtimes ?? {}).map(([id, runtime]) => [
              id,
              Object.keys(runtime.files).sort(),
            ]),
          );
        } else if (path === "/index.html" || mandatoryUrls.includes(path)) {
          const response = await cache.match(url);
          record.sha256 = hex(
            await crypto.subtle.digest("SHA-256", await response.arrayBuffer()),
          );
        }
        entries.push(record);
      }
      result[name] = entries.sort((a, b) => a.path.localeCompare(b.path));
    }
    return result;
  }, mandatoryUrls);
}
