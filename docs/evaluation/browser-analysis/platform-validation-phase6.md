# Phase 6 platform validation and genuine-deployment rollback runbook

This runbook records what was actually executed for Phase 6 platform suitability,
what was not, and the exact prerequisites and procedure for the remaining
genuine native deployment rollback. It does not weaken any assertion: a
platform that was not executed is listed as **not executed**, never as passing
desktop criteria.

## Executed platform profile

| Field | Value |
| --- | --- |
| Platform | Linux x86_64, disposable Proxmox LXC development container |
| Browser | Chromium 156.0.8078.4 (Playwright 1.64.1); full Chromium build for BFCache |
| Origin | Disposable loopback production build, real CSP, real service worker |
| Runtime | Pyodide 0.27.7, ORT Web 1.22.0, pinned runtime `f3ecddcc933ef130` |
| Model | Structural Phase 6 smoke publication (Jarl + neural MCTS paths) |
| Storage | Persistent isolated browser profile, schema-27 Phase 6 fixture |
| Memory | 8 GiB container RAM, 4 vCPU (development host, not a user device) |

Verified capability ledger (only claims with an executed observation):

| Capability | Status | Evidence |
| --- | --- | --- |
| WASM execution and SIMD path | executed | Jarl and neural MCTS complete in the real worker; ORT SIMD assets delivered |
| Service worker delivery and controller replacement | executed | Core matrix, two-build lifecycle 42/42 |
| Cache Storage / IndexedDB / Web Locks | executed | Corrupt-byte rejection, readiness transactions, real admission lock, ownership probe |
| Storage quota and persistence | executed | Native quota-pressure repair and durable readiness evidence |
| Offline restart (cold process) | executed | Offline probe, B3 cold restart, B4 rollback/re-upgrade offline recovery |
| BFCache restoration (full Chromium) | executed | Authorization lifecycle 110/110 with `persisted: true` |
| WASM capacity observation per realm | executed | 566/586 (10 min), 1,778/1,793 (30 min), maximum 60.1 MiB, no ambiguity |
| Background-tab throttling / OS suspension | not executed | no browser backgrounding or host suspension test |
| WebGPU execution | not executed and not claimed | `navigator.gpu` availability is not execution; no WebGPU-capable adapter in this container |
| Firefox / WebKit / Safari | not executed | Playwright Firefox/WebKit builds are not installed; Pyodide/ORT/service-worker compatibility is unverified |
| Android Chromium / iOS Safari | not executed | no physical device or device farm |
| Low-memory desktop (≤4 GB) | not executed | no disposable constrained VM/device profile |

Physical-device entries must follow the existing
[device evidence matrix](device-matrix-phase3c.md) schema (schema 2), including
`device_origin: physical`, RAM, OS, browser version, runtime and provider
evidence. Mobile emulation is not physical-device evidence, and an unavailable
mobile memory metric is not a passing desktop RSS result.

### Missing prerequisites, precisely

- **Firefox/WebKit**: `npx playwright install firefox webkit` plus a supported
  headless display; then rerun the offline, authorization and observation probes
  per engine. Storage/service-worker behavior differs by engine and must be
  measured, not assumed.
- **Android/iOS**: physical devices or a device farm with remote debugging,
  current Chrome/Safari, and at least 4 GB class hardware. iOS requires WebKit
  storage quotas and service-worker lifetime checks.
- **Low-memory desktop**: a VM/CT capped at 4 GB RAM (e.g. an isolated
  `systemd-run --scope -p MemoryMax=4G` browser profile) to repeat the 10-minute
  workload; this container is shared and must not be constrained.
- **OS suspension**: a host/VM that can suspend and resume the browser process
  (or `SIGSTOP`/`SIGCONT` with a disposable profile), recording storage and
  readiness behavior.
- **WebGPU**: a machine with a real GPU and a browser exposing an adapter;
  execution must be proven per operator, not inferred from provider selection.
- **Genuine deployment rollback**: see below.

No production degradation change was made: no tested device demonstrated a
concrete need, and existing capability detection already fails closed with
`capability-missing`, optional fallback and the documented browser-only limits.
UI behavior (four themes, desktop/mobile, EN/DE) was not redesigned.

## Genuine native deployment rollback

**Status: not executed.** The required sequence is below. It is blocked by
three concrete prerequisites:

1. **No published Phase 6 stable release artifact exists.** The supported
   updater only selects published stable releases with a matching archive and
   GitHub SHA-256 digest; Phase 6 is still an open PR and creating a release is
   not authorized. A genuine Phase 6 deployment therefore cannot be performed
   yet.
2. **No disposable native-systemd host.** The updater, snapshot/rollback and
   health probes require a systemd installation (the Proxmox LXC/VM target);
   this development container runs the launcher directly and has no updater unit.
3. **No pre-upgrade snapshot tooling in this container.** The supported
   snapshot/restore is part of the installed updater (`--backup`, `--rollback`,
   `--recover`), not a standalone script.

### Procedure (once authorized and on a disposable systemd target)

Use a disposable Proxmox LXC (not the production instance) with the updater
installed and a browser profile owned by the validation run.

1. Install the genuine Phase 5 release (`0.43`) through the supported updater:
   `hnefatafl-update --version 0.43` (or the release artifact digest path).
2. Populate representative data through supported workflows: create the admin
   account, one human-vs-AI game with a replay, one saved model publication,
   and one browser-analysis preparation. Record account IDs, game IDs,
   `PRAGMA integrity_check`, schema version and file hashes.
3. Record application integrity: `/arena-build.json` fingerprint, release
   directory, service unit status and `curl /api/health`.
4. Create the supported pre-upgrade snapshot: `hnefatafl-update --backup`
   (verify the snapshot hash/retention entry and that activity gates passed).
5. Publish and install the Phase 6 release through the same updater (requires
   release authorization). Record the new fingerprint and migrations applied.
6. Prepare persistent Phase 6 browser resources from a controlled browser
   against the new origin: authenticated replay, Jarl and neural analysis,
   signed offline grant, then close the browser.
7. Verify cold offline Jarl and neural analysis with the same persistent profile
   and the origin stopped (or network blocked).
8. Restore the matching previous release and snapshot with
   `hnefatafl-update --rollback` (or `--recover` if the update was interrupted).
   This is snapshot restoration, not a reverse schema migration.
9. Verify authentication, an authenticated move, replay, database integrity,
   account/game counts, and that browser analysis still uses the Phase 5 path.
   Verify the obsolete Phase 6 service worker is retired and that unrelated
   browser resources (an unrelated origin/cache) survive.
10. Redeploy Phase 6 through the updater.
11. Verify fresh preparation and genuine cold offline Jarl and neural analysis
    with the same browser profile; verify readiness versions advanced and no
    stale worker owns delivery.

### Required assertions

- The Phase 5 application entry and fingerprint are served after rollback; the
  authenticated move and replay work; `PRAGMA integrity_check` is `ok` and the
  account/game/model rows match the recorded set.
- Phase 6 service-worker caches for its build are retired; unrelated caches and
  the Phase 5 storage remain; no Phase 6 worker controls a Phase 5 document.
- Offline execution after the upgrade and after re-upgrade uses only verified
  bytes, no optional server analysis, and the same persistent profile.
- No reverse migration is attempted, and no production data is touched; the
  disposable target is destroyed afterwards.

### Cleanup

Stop the browser and any probe server, destroy the disposable CT/VM, and remove
the browser profile and fixture directory. Keep the evidence JSON (fingerprints,
snapshot hashes, integrity checks, probe reports) under
`docs/evaluation/browser-analysis/evidence/`.

The standalone two-build browser-profile rollback against the genuine `0.43`
release already passes on this revision (42/42); that validates worker, cache,
readiness and unrelated-resource behavior but does not replace the native
updater/snapshot/database verification above.
