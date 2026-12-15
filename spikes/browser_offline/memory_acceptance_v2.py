"""Multidimensional sustained-memory acceptance for Phase 6 browser analysis.

This evaluator is deliberately separate from the legacy schema-3 validator in
``memory_validation.py``. The legacy criteria remain authoritative until the
project owner approves this profile. Running both over identical samples keeps
the comparison honest and prevents a memory gate from being marked passed by
changing the evaluator.

The model separates:

* absolute process-tree peak (hard resource limit);
* transient reconstruction overhead for explicitly identified lifecycle
  transitions, still subject to hard limits;
* settling time back to a pre-declared stable envelope;
* steady-state growth between comparable stable windows;
* excess memory over time, integrated in MB-seconds;
* post-disposal retention and JavaScript heap;
* WASM capacity and productive-work invariants.

Missing observations are reported as ``unavailable`` or as explicit missing
intervals, never silently as zero. The proposed profile is non-authoritative.
"""

from __future__ import annotations

import math
import re

if __package__:
    from .memory_validation import validate_phase6_sustained
else:
    from memory_validation import validate_phase6_sustained

PROFILE_NAME = "phase6-memory-2"
PROFILE_VERSION = 2
SCHEMA = 1

MIB = 1024 * 1024
MEDIAN_WINDOW_MS = 30_000
SAMPLE_GAP_LIMIT_MS = 15_000


def proposed_profile() -> dict:
    """Declared before evaluation; not tuned to a particular run.

    Rationale is documented in ``docs/development/browser-analysis.md``. The
    absolute peak keeps the existing hard 2048 MiB process-tree limit. Transient
    reconstruction is bounded well above the observed 448-465 MB native
    reacquisition peaks while still failing a runaway allocation. The settling
    envelope is the stable warmup median plus 10%, with 90 s for a preserved
    document and 240 s after a genuine document/worker restart. Steady-state
    growth allows 96 MiB or 10% between early and late stable windows. The excess
    memory-time integral allows an average of 10% above the envelope over the
    whole measured window, which distinguishes a short reconstruction from a
    persistent leak.
    """

    return {
        "name": PROFILE_NAME,
        "version": PROFILE_VERSION,
        "authoritative": False,
        # A. Absolute peak, process-tree scope (whole browser process tree).
        "max_absolute_peak_rss_bytes": 2048 * MIB,
        # B. Transient reconstruction overhead per lifecycle transition.
        "max_transient_increase_rss_bytes": 640 * MIB,
        "max_transient_increase_ratio": 0.75,
        "max_transient_duration_ms": 240_000,
        # C. Settling to the stable envelope.
        "settle_envelope_ratio": 0.10,
        "settle_preserved_deadline_ms": 90_000,
        "settle_restarted_deadline_ms": 240_000,
        "settle_hold_ms": 20_000,
        # D. Steady-state growth between comparable stable windows.
        "max_steady_growth_bytes": 96 * MIB,
        "max_steady_growth_ratio": 0.10,
        "max_steady_slope_bytes_per_second": 64 * 1024,
        # E. Excess memory-time integral.
        "max_excess_fraction_of_envelope": 0.10,
        # F. Post-disposal retention above the stable envelope.
        "max_post_disposal_retention_bytes": 512 * MIB,
        # G. JavaScript heap.
        "max_heap_peak_bytes": 384 * MIB,
        "max_heap_growth_bytes": 32 * MIB,
        "max_heap_post_disposal_retention_bytes": 64 * MIB,
        # H. WASM capacity.
        "max_wasm_capacity_bytes": 128 * MIB,
        "min_wasm_coverage": 0.80,
        # I. Productive work.
        "min_successful_searches": 1,
    }


def _is_number(value) -> bool:
    return not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value)


def _median(values):
    if not values:
        return None
    ordered = sorted(values)
    middle = len(ordered) // 2
    if len(ordered) % 2:
        return ordered[middle]
    return (ordered[middle - 1] + ordered[middle]) / 2


def _p95(values):
    if not values:
        return None
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, math.ceil(len(ordered) * 0.95) - 1)]


def _slope(points):
    """Least-squares slope in bytes per second for (timestamp_ms, bytes)."""
    if len(points) < 2:
        return None
    mean_x = sum(x for x, _ in points) / len(points)
    mean_y = sum(y for _, y in points) / len(points)
    denominator = sum((x - mean_x) ** 2 for x, _ in points)
    if denominator <= 0:
        return None
    return sum((x - mean_x) * (y - mean_y) for x, y in points) / denominator * 1000


def _criterion(status, measurement, limit, detail=None):
    return {
        "status": status,
        "measurement": measurement,
        "limit": limit,
        "detail": detail,
    }


_DOCUMENT_BY_NAME = {
    "cold neural model restoration": "replaced",
    "runtime replacement": "replaced",
    "genuine session revocation and reacquisition": "preserved",
    "policy retirement and reactivation": "replaced",
}


def _document_kind(transition) -> str:
    kind = transition.get("document")
    if kind in ("preserved", "replaced"):
        return kind
    # Historical evidence recorded transition names but not this classification;
    # infer only the documented reconstruction transitions, never silently.
    return _DOCUMENT_BY_NAME.get(str(transition.get("name") or ""), "preserved")


def _transition_windows(transitions):
    windows = []
    for transition in transitions:
        if not isinstance(transition, dict):
            continue
        start = transition.get("started_ms")
        end = transition.get("finished_ms")
        if not _is_number(start):
            continue
        windows.append(
            {
                "name": str(transition.get("name") or "transition"),
                "start": float(start),
                "end": float(end) if _is_number(end) and end >= start else float(start),
                "document": _document_kind(transition),
            }
        )
    return sorted(windows, key=lambda item: item["start"])


def _continuous(times, start, end, gap=SAMPLE_GAP_LIMIT_MS):
    return bool(
        times
        and times[0] - start <= gap
        and end - times[-1] <= gap
        and all(0 < right - left <= gap for left, right in zip(times, times[1:]))
    )


def _stable_envelope(samples, warmup_ms):
    tail = [
        s["process_rss_bytes"]
        for s in samples
        if warmup_ms - MEDIAN_WINDOW_MS <= s["timestamp_ms"] <= warmup_ms
        and _is_number(s.get("process_rss_bytes"))
    ]
    times = [
        s["timestamp_ms"]
        for s in samples
        if warmup_ms - MEDIAN_WINDOW_MS <= s["timestamp_ms"] <= warmup_ms
        and _is_number(s.get("process_rss_bytes"))
    ]
    return _median(tail) if _continuous(times, warmup_ms - MEDIAN_WINDOW_MS, warmup_ms) else None


def _recovery(points, end, band, hold):
    """Confirm a full hold after the last excursion, never across a sampling hole."""
    first_high = None
    recovered = low_since = confirmed = previous = None
    for timestamp, value in points:
        if value > band:
            if first_high is None:
                first_high = timestamp
            recovered = low_since = confirmed = None
        else:
            if recovered is None:
                recovered = timestamp
            if timestamp < end:
                previous = timestamp
                continue
            if previous is None or timestamp - previous > 5000 or low_since is None:
                low_since = timestamp
                confirmed = None
            if confirmed is None and timestamp - low_since >= hold:
                confirmed = timestamp
        previous = timestamp
    elevated = None if confirmed is None else 0 if first_high is None else recovered - first_high
    return confirmed, elevated


def _aggregate(rows):
    if any(row["status"] == "fail" for row in rows):
        return "fail"
    return "pass" if rows and all(row["status"] == "pass" for row in rows) else "unavailable"


REQUIRED_PHASES = (
    "warm offline recovery",
    "cancellation and disposal",
    "cold neural model restoration",
    "runtime replacement",
    "native quota pressure and exact-grant repair",
    "signed expiry",
    "genuine session revocation and reacquisition",
    "policy retirement and reactivation",
)


def _provenance(identity):
    app = identity.get("application") or {}
    probe = identity.get("probe") or {}
    model = identity.get("model") or {}
    env = identity.get("environment") or {}
    browser = env.get("browser") or {}

    def digest(value, length=64):
        return isinstance(value, str) and re.fullmatch(r"[a-f0-9]+", value) and len(value) == length

    return bool(
        app.get("dirty") is False
        and digest(app.get("revision"), 40)
        and digest(app.get("fingerprint"))
        and probe.get("name")
        and digest(probe.get("revision"), 40)
        and all(
            digest((probe.get("digests") or {}).get(name))
            for name in (
                "verify_browser_analysis_storage.mjs",
                "scripts/browser_analysis_storage_memory.mjs",
                "scripts/browser_analysis_wasm_capacity.mjs",
                "spikes/browser_offline/memory_validation.py",
                "spikes/browser_offline/memory_acceptance_v2.py",
            )
        )
        and digest((identity.get("runtime") or {}).get("runtime_id"), 16)
        and model.get("publication_id")
        and digest(model.get("sha256"))
        and browser.get("version")
        and browser.get("userAgent")
        and all(env.get(key) for key in ("node", "python", "playwright", "platform"))
    )


def _invariants(payload, profile):
    # Reuse the authoritative validator for sampling, resource caps and progress.
    # Only the two growth comparisons are replaced by the proposed criteria.
    legacy = validate_phase6_sustained(payload, check_growth=False)
    problems = legacy["failures"] + legacy["blocked_reasons"]
    limits = dict(
        max_process_rss_bytes=profile["max_absolute_peak_rss_bytes"],
        max_js_heap_used_bytes=profile["max_heap_peak_bytes"],
        max_cache_bytes=96 * MIB,
        max_workers=4,
        max_wasm_heap_capacity_bytes=profile["max_wasm_capacity_bytes"],
    )
    if payload.get("budgets") != limits:
        problems.append("missing or changed resource budgets")
    phases = payload.get("transitions") or []
    boundary = payload["warmup_ms"]
    for phase in phases:
        start, end = phase.get("started_ms"), phase.get("finished_ms")
        if (
            phase.get("ok") is not True
            or not _is_number(start)
            or not _is_number(end)
            or not boundary <= start <= end <= payload["warmup_ms"] + payload["duration_ms"]
            or phase.get("document")
            != ("replaced" if phase.get("name") == "cold neural model restoration" else "preserved")
        ):
            problems.append("failed, overlapping or incomplete lifecycle transition")
            break
        boundary = end
    if tuple(t.get("name") for t in phases) != REQUIRED_PHASES:
        problems.append("required lifecycle sequence missing")
    server = payload.get("server") or {}
    before, after = server.get("before"), server.get("after")
    if not (
        before
        and after
        and server.get("analysisCount") == 0
        and server.get("analysisRequests") == []
        and all(before.get(key) == after.get(key) for key in ("admitted", "fallback_request"))
    ):
        problems.append("optional server computation or missing server observations")
    return problems


def evaluate(payload: dict) -> dict:
    profile = proposed_profile()
    result = {
        "schema": SCHEMA,
        "profile": {"name": PROFILE_NAME, "version": PROFILE_VERSION, "authoritative": False},
        "identity": (payload.get("identity") or {}) if isinstance(payload, dict) else {},
        "profile_declared": {key: value for key, value in profile.items()},
        "criteria": {},
        "failures": [],
        "unavailable": [],
        "missing_intervals": [],
        "structural_ok": True,
        "measurement_ok": True,
        "proposed_acceptance_ok": False,
    }

    for name in (
        "A_absolute_peak",
        "B_transient_reconstruction",
        "C_settling",
        "D_steady_state",
        "E_excess_memory_time",
        "F_post_disposal",
        "G_js_heap",
        "H_wasm_capacity",
        "I_productive_work",
    ):
        result["criteria"][name] = _criterion("unavailable", None, None)

    def unavailable(criterion, message):
        result["criteria"][criterion]["status"] = "unavailable"
        result["unavailable"].append(f"{criterion}: {message}")

    if not isinstance(payload, dict):
        result["structural_ok"] = False
        result["failures"].append("payload must be an object")
        return result

    warmup = payload.get("warmup_ms")
    duration = payload.get("duration_ms")
    raw_samples = payload.get("samples")
    raw_transitions = payload.get("transitions") or []
    if not isinstance(raw_transitions, list) or not all(
        isinstance(t, dict) for t in raw_transitions
    ):
        result["structural_ok"] = False
        result["failures"].append("transitions must be an array of records")
        raw_transitions = []
    transitions = _transition_windows(raw_transitions)
    if not _is_number(warmup) or warmup <= 0:
        result["structural_ok"] = False
        result["failures"].append("warmup_ms must be positive")
        warmup = 0.0
    if not _is_number(duration) or duration <= 0:
        result["structural_ok"] = False
        result["failures"].append("duration_ms must be positive")
        duration = 0.0
    if not isinstance(raw_samples, list) or len(raw_samples) < 2:
        result["structural_ok"] = False
        result["failures"].append("samples must contain at least two observations")
        raw_samples = []

    samples = []
    for sample in raw_samples:
        if not isinstance(sample, dict) or not _is_number(sample.get("timestamp_ms")):
            result["structural_ok"] = False
            result["failures"].append("every sample needs a numeric timestamp_ms")
            continue
        samples.append(sample)
    timestamps = [s["timestamp_ms"] for s in samples]
    if any(left >= right for left, right in zip(timestamps, timestamps[1:])):
        result["structural_ok"] = False
        result["failures"].append("sample timestamps must be strictly increasing")
    measured = [s for s in samples if s["timestamp_ms"] >= warmup]
    window_end = warmup + duration
    measured = [s for s in measured if s["timestamp_ms"] <= window_end + 1_000]
    if not measured:
        result["structural_ok"] = False
        result["failures"].append("no post-warmup samples")
    if measured and measured[-1]["timestamp_ms"] - measured[0]["timestamp_ms"] < duration - 1_000:
        result["structural_ok"] = False
        result["failures"].append("post-warmup timestamps do not cover the declared window")
    positive = ("process_rss_bytes", "js_heap_used_bytes", "cache_bytes", "workers")
    for sample in measured:
        for metric in positive:
            value = sample.get(metric)
            if _is_number(value) and value < 0:
                result["structural_ok"] = False
                result["failures"].append(f"{metric} cannot be negative")

    rss_points = [
        (s["timestamp_ms"], s["process_rss_bytes"])
        for s in measured
        if _is_number(s.get("process_rss_bytes"))
    ]
    heap_points = [
        (s["timestamp_ms"], s["js_heap_used_bytes"])
        for s in measured
        if _is_number(s.get("js_heap_used_bytes"))
    ]
    rss_coverage = len(rss_points) / len(measured) if measured else 0.0
    heap_coverage = len(heap_points) / len(measured) if measured else 0.0
    envelope = _stable_envelope(samples, warmup)
    result["envelope_rss_bytes"] = envelope
    # Reject an artificially inflated warmup baseline: an envelope far above the
    # early measured window would make every threshold trivially pass.
    early_measured = [
        s["process_rss_bytes"]
        for s in measured
        if s["timestamp_ms"] <= warmup + max(1_000, duration / 3)
        and _is_number(s.get("process_rss_bytes"))
    ]
    early_median = _median(early_measured)
    result["early_measured_median_rss_bytes"] = early_median
    if envelope and early_median and abs(envelope - early_median) > 0.5 * envelope:
        result["structural_ok"] = False
        result["failures"].append("stable envelope is not representative of the measured workload")
    result["coverage"] = {
        "rss": rss_coverage,
        "heap": heap_coverage,
        "samples": len(measured),
        "window_ms": duration,
    }

    # A. Absolute peak.
    result["criteria"]["A_absolute_peak"] = _criterion(
        "unavailable", None, profile["max_absolute_peak_rss_bytes"]
    )
    if rss_points:
        peak = max(value for _, value in rss_points)
        result["criteria"]["A_absolute_peak"] = _criterion(
            "pass" if peak <= profile["max_absolute_peak_rss_bytes"] else "fail",
            {"peak_rss_bytes": peak},
            profile["max_absolute_peak_rss_bytes"],
        )
    else:
        unavailable("A_absolute_peak", "no usable RSS observations")

    # B and C use the same observations. Reconstruction can lag the UI
    # transition. Stop at the next transition, excluding its first sample.
    transient, settling = [], []
    band = envelope * (1 + profile["settle_envelope_ratio"]) if envelope else None
    for index, window in enumerate(transitions):
        start, end = window["start"], window["end"]
        next_start = transitions[index + 1]["start"] if index + 1 < len(transitions) else None
        stop = min(window_end, next_start) if next_start is not None else window_end
        points = [(t, v) for t, v in rss_points if start <= t <= stop and t != next_start]
        prior = [(t, v) for t, v in rss_points if start - MEDIAN_WINDOW_MS <= t < start]
        baseline = _median([v for _, v in prior])
        peak = max((v for _, v in points), default=None)
        deadline = profile[
            "settle_preserved_deadline_ms"
            if window["document"] == "preserved"
            else "settle_restarted_deadline_ms"
        ]
        overlaps = index > 0 and start < transitions[index - 1]["end"]
        observed = (
            band
            and not overlaps
            and stop > end
            and _continuous([t for t, _ in points], start, stop)
        )
        confirmed, elevated = (
            _recovery(points, end, band, profile["settle_hold_ms"]) if observed else (None, None)
        )
        settled = None if confirmed is None else confirmed - end
        available = stop - end
        if settled is not None:
            status = "pass" if settled <= deadline else "fail"
        elif observed and available >= deadline and points[-1][0] >= end + deadline:
            status = "fail"
        else:
            status = "incomplete"
        settling.append(
            dict(
                name=window["name"],
                document=window["document"],
                deadline_ms=deadline,
                available_ms=available,
                settled_ms=settled,
                status=status,
            )
        )
        increase = peak - baseline if baseline and peak is not None else None
        ratio = increase / baseline if increase is not None else None
        if increase is not None and (
            increase > profile["max_transient_increase_rss_bytes"]
            or ratio > profile["max_transient_increase_ratio"]
        ):
            transient_status = "fail"
        elif (
            not observed
            or not baseline
            or not _continuous([t for t, _ in prior], start - MEDIAN_WINDOW_MS, start)
        ):
            transient_status = "unavailable"
        elif elevated is None:
            transient_status = "fail" if status == "fail" else "incomplete"
        else:
            transient_status = (
                "pass" if elevated <= profile["max_transient_duration_ms"] else "fail"
            )
        transient.append(
            dict(
                name=window["name"],
                document=window["document"],
                baseline_rss_bytes=baseline,
                peak_rss_bytes=peak,
                increase_rss_bytes=increase,
                increase_ratio=ratio,
                elevated_ms=elevated,
                settled=confirmed is not None,
                status=transient_status,
            )
        )
    result["criteria"]["B_transient_reconstruction"] = _criterion(
        _aggregate(transient),
        transient,
        dict(
            max_increase_bytes=profile["max_transient_increase_rss_bytes"],
            max_increase_ratio=profile["max_transient_increase_ratio"],
            max_duration_ms=profile["max_transient_duration_ms"],
        ),
    )
    result["criteria"]["C_settling"] = _criterion(
        _aggregate(settling),
        dict(envelope_rss_bytes=envelope, band_rss_bytes=band, transitions=settling),
        dict(
            preserved_deadline_ms=profile["settle_preserved_deadline_ms"],
            restarted_deadline_ms=profile["settle_restarted_deadline_ms"],
            hold_ms=profile["settle_hold_ms"],
        ),
    )

    # D. Matched, disjoint productive minutes before and after the lifecycle.
    early_start, early_end = warmup, warmup + 60_000
    late_start = window_end - 60_000
    early = [(t, v) for t, v in rss_points if early_start <= t <= early_end]
    late = [(t, v) for t, v in rss_points if late_start <= t <= window_end]
    comparable = early_end < late_start and (
        not transitions
        or (
            early_end < transitions[0]["start"]
            and settling[-1]["settled_ms"] is not None
            and transitions[-1]["end"] + settling[-1]["settled_ms"] <= late_start
        )
    )
    result["criteria"]["D_steady_state"] = _criterion(
        "unavailable", None, profile["max_steady_growth_bytes"]
    )
    if (
        len(early) >= 6
        and len(late) >= 6
        and comparable
        and _continuous([t for t, _ in early], early_start, early_end)
        and _continuous([t for t, _ in late], late_start, window_end)
    ):
        early_median = _median([value for _, value in early])
        late_median = _median([value for _, value in late])
        growth = late_median - early_median
        ratio = growth / early_median if early_median else 0.0
        slope = _slope([*early, *late])
        p95 = _p95([value for _, value in early] + [value for _, value in late])
        ok = (
            growth <= profile["max_steady_growth_bytes"]
            and ratio <= profile["max_steady_growth_ratio"]
            and (slope is None or slope <= profile["max_steady_slope_bytes_per_second"])
        )
        result["criteria"]["D_steady_state"] = _criterion(
            "pass" if ok else "fail",
            {
                "early_median_rss_bytes": early_median,
                "late_median_rss_bytes": late_median,
                "growth_rss_bytes": growth,
                "growth_ratio": ratio,
                "p95_rss_bytes": p95,
                "slope_bytes_per_second": slope,
                "early_samples": len(early),
                "late_samples": len(late),
                "early_window_ms": [early_start, early_end],
                "late_window_ms": [late_start, window_end],
            },
            {
                "max_growth_bytes": profile["max_steady_growth_bytes"],
                "max_growth_ratio": profile["max_steady_growth_ratio"],
                "max_slope_bytes_per_second": profile["max_steady_slope_bytes_per_second"],
            },
        )
    else:
        unavailable(
            "D_steady_state",
            "insufficient comparable early/late samples outside lifecycle transitions",
        )

    # E. Excess memory over time (MB-seconds above the envelope).
    result["criteria"]["E_excess_memory_time"] = _criterion("unavailable", None, None)
    if envelope and len(rss_points) >= 2:
        excess = 0.0
        missing = 0
        interval_total = 0.0
        for left, right in zip(rss_points, rss_points[1:]):
            delta = right[0] - left[0]
            if delta <= 0:
                continue
            if delta > SAMPLE_GAP_LIMIT_MS:
                missing += 1
                result["missing_intervals"].append(
                    {"from": left[0], "to": right[0], "missing_ms": delta}
                )
                continue
            interval_total += delta
            positive = max(0.0, left[1] - envelope)
            excess += positive * delta / 1000.0 / MIB
        limit = profile["max_excess_fraction_of_envelope"] * envelope * (duration / 1000.0) / MIB
        status = "fail" if excess > limit else "pass"
        if missing:
            status = "unavailable" if status == "pass" else status
        result["criteria"]["E_excess_memory_time"] = _criterion(
            status,
            {
                "excess_mb_seconds": excess,
                "missing_intervals": missing,
                "covered_ms": interval_total,
            },
            {"max_excess_mb_seconds": limit},
        )
    else:
        unavailable("E_excess_memory_time", "no usable RSS interval observations")

    # F. Ownership and native allocator retention are independent findings.
    after = payload.get("afterDisposal") or {}
    runtime = after.get("runtime") or {}
    observed = after.get("observed") or {}
    operations = observed.get("outstanding_cache_operations") or {}
    ownership = {
        name: runtime.get(name)
        for name in (
            "managedRuntimeInstances",
            "loadedNeuralSessions",
            "activeTransfers",
            "transfers",
            "queued",
            "cacheVerifications",
            "activeVerifications",
            "reservedBytes",
            "cacheOperations",
        )
    }
    ownership.update(
        analysis_workers=after.get("analysisWorkers"),
        reservations=observed.get("runtime_reservations"),
        network=observed.get("runtime_network_requests"),
        document_cache=operations.get("document"),
        worker_cache=operations.get("worker"),
    )
    for name in ("runtime_admission", "pending_runtime_admission"):
        entries = observed.get(name)
        ownership[name] = len(entries) if isinstance(entries, list) else None
    lease = runtime.get("hasActiveRuntimeLease")
    ownership["lease"] = int(lease) if isinstance(lease, bool) else None
    cleanup = (
        "fail"
        if any(v is not None and v != 0 for v in ownership.values())
        else "unavailable"
        if None in ownership.values()
        else "pass"
    )
    disposed = after.get("disposed_ms")
    post = after.get("samples") or []
    if any(s.get("analysis_workers") for s in post if isinstance(s, dict)):
        cleanup = "fail"

    def post_median(metric):
        if (
            not _is_number(disposed)
            or disposed < window_end
            or not timestamps
            or disposed < timestamps[-1]
        ):
            return None
        values = [(s.get("timestamp_ms"), s.get(metric)) for s in post if isinstance(s, dict)]
        if not values or not all(
            _is_number(t) and t >= disposed and _is_number(v) and v >= 0 for t, v in values
        ):
            return None
        times = [t for t, _ in values]
        if times[-1] - times[0] < 20_000 or not _continuous(times, disposed, times[-1], 7500):
            return None
        return _median([v for _, v in values[-3:]])

    rss = post_median("process_rss_bytes")
    retention = None if rss is None or envelope is None else rss - envelope
    retention_status = (
        "unavailable"
        if retention is None
        else "pass"
        if retention <= profile["max_post_disposal_retention_bytes"]
        else "fail"
    )
    result["criteria"]["F_post_disposal"] = _criterion(
        _aggregate([{"status": cleanup}, {"status": retention_status}]),
        dict(
            ownership=ownership,
            cleanup=cleanup,
            retention=retention_status,
            retention_rss_bytes=retention,
            disposed_ms=disposed,
        ),
        profile["max_post_disposal_retention_bytes"],
    )

    # G. JavaScript heap.
    result["criteria"]["G_js_heap"] = _criterion(
        "unavailable", None, profile["max_heap_peak_bytes"]
    )
    if heap_points:
        peak = max(value for _, value in heap_points)
        early = [value for _, value in heap_points[: max(1, len(heap_points) // 3)]]
        late = [value for _, value in heap_points[-max(1, len(heap_points) // 3) :]]
        growth = _median(late) - _median(early)
        post_heap = post_median("js_heap_used_bytes")
        steady = growth <= profile["max_heap_growth_bytes"]
        within_peak = peak <= profile["max_heap_peak_bytes"]
        post_ok = (
            post_heap is None
            or post_heap <= _median(early) + profile["max_heap_post_disposal_retention_bytes"]
        )
        result["criteria"]["G_js_heap"] = _criterion(
            "fail"
            if not (within_peak and steady and post_ok)
            else "unavailable"
            if post_heap is None
            else "pass",
            {
                "peak_heap_bytes": peak,
                "steady_growth_bytes": growth,
                "post_heap_bytes": post_heap,
            },
            {
                "max_peak_bytes": profile["max_heap_peak_bytes"],
                "max_growth_bytes": profile["max_heap_growth_bytes"],
                "max_post_retention_bytes": profile["max_heap_post_disposal_retention_bytes"],
            },
        )
    else:
        unavailable("G_js_heap", "no usable JS heap observations")

    # H. WASM capacity.
    wasm = payload.get("wasmCapacity") or {}
    capacity = [
        s["wasm_heap_capacity_bytes"]
        for s in measured
        if _is_number(s.get("wasm_heap_capacity_bytes"))
    ]
    ambiguous = wasm.get("maximum_ambiguous_bytes")
    coverage = len(capacity) / len(measured) if measured else 0.0
    if not capacity:
        unavailable(
            "H_wasm_capacity", str(wasm.get("reason") or "no live WASM capacity observation")
        )
    elif ambiguous or any((s.get("wasm_capacity") or {}).get("ambiguous_bytes") for s in measured):
        unavailable("H_wasm_capacity", "ambiguous shared WASM attribution")
    else:
        peak = max(capacity)
        accounting = [s for s in measured if _is_number(s.get("wasm_heap_capacity_bytes"))]

        def accounted(sample):
            detail = sample.get("wasm_capacity") or {}
            independent, shared = detail.get("independent_bytes"), detail.get("shared_bytes")
            return (
                detail.get("available") is True
                and detail.get("ambiguous_bytes") == 0
                and _is_number(independent)
                and independent >= 0
                and _is_number(shared)
                and shared >= 0
                and independent + shared
                == detail.get("total_bytes")
                == sample["wasm_heap_capacity_bytes"]
            )

        ok = (
            peak <= profile["max_wasm_capacity_bytes"]
            and coverage >= profile["min_wasm_coverage"]
            and wasm.get("available") is True
            and ambiguous == 0
            and peak == wasm.get("maximum_bytes")
            and all(accounted(s) for s in accounting)
            and all(
                wasm.get("maximum_" + key) == max(s["wasm_capacity"][key] for s in accounting)
                for key in ("independent_bytes", "shared_bytes")
            )
        )
        result["criteria"]["H_wasm_capacity"] = _criterion(
            "pass" if ok else "fail",
            {"peak_bytes": peak, "coverage": coverage},
            {
                "max_bytes": profile["max_wasm_capacity_bytes"],
                "min_coverage": profile["min_wasm_coverage"],
            },
        )
        # Preserve the exact independent and conservative shared accounting.
        result["criteria"]["H_wasm_capacity"]["measurement"]["independent_bytes"] = wasm.get(
            "maximum_independent_bytes"
        )
        result["criteria"]["H_wasm_capacity"]["measurement"]["shared_bytes"] = wasm.get(
            "maximum_shared_bytes"
        )

    # I. Productive work.
    work = payload.get("work") or {}
    progress = payload.get("progress") or {}
    jarl = work.get("jarl") or 0
    neural = work.get("neural") or 0
    failures = work.get("failedRequests")
    active = progress.get("activeSamples")
    required = progress.get("requiredActiveSamples")
    methods = work.get("completedByMethod") or {}
    strength = work.get("strengthByMethod")

    def original_strength(kind):
        expected = (
            dict(seconds=5, algorithm="neural", wrapper="mcts", iterations=32, temperature=0)
            if kind == "neural"
            else dict(seconds=5, algorithm="alpha_beta", depth=3, heuristic="shield_maiden")
        )
        return strength.get(kind) == {"strength": expected, "count": methods[kind]}

    work_ok = (
        all(
            type(methods.get(k)) is int and methods[k] > 0
            for k in ("jarl", "tablut", "copenhagen", "neural")
        )
        and work.get("controlledCancellations") == 1
        and work.get("failures") == []
        and methods["neural"] == neural
        and sum(methods[k] for k in ("jarl", "tablut", "copenhagen")) == jarl
        and (strength is None or all(original_strength(kind) for kind in methods))
        and jarl >= profile["min_successful_searches"]
        and neural >= profile["min_successful_searches"]
        and failures == 0
        and _is_number(active)
        and _is_number(required)
        and active >= required
        and bool(progress.get("firstHalf"))
        and bool(progress.get("secondHalf"))
    )
    result["criteria"]["I_productive_work"] = _criterion(
        "fail" if not work_ok else "unavailable" if strength is None else "pass",
        {
            "jarl": jarl,
            "neural": neural,
            "failedRequests": failures,
            "progress": progress,
            "strength_by_method": strength,
        },
        {"min_successful_searches": profile["min_successful_searches"]},
    )

    problems = _invariants(payload, profile) if result["structural_ok"] else ["invalid input"]
    result["criteria"]["J_invariants"] = _criterion("fail" if problems else "pass", problems, None)
    result["criteria"]["K_provenance"] = _criterion(
        "pass" if _provenance(result["identity"]) else "unavailable", None, None
    )
    for name, criterion in result["criteria"].items():
        if criterion["status"] == "fail":
            result["failures"].append(name)
        if criterion["status"] == "unavailable":
            result["measurement_ok"] = False
            result["unavailable"].append(name)
    if rss_coverage < 0.8:
        result["measurement_ok"] = False
        result["unavailable"].append("RSS coverage below 80%")
    if heap_coverage < 0.8:
        result["measurement_ok"] = False
        result["unavailable"].append("JS heap coverage below 80%")
    result["proposed_acceptance_ok"] = bool(
        result["structural_ok"]
        and result["measurement_ok"]
        and not result["failures"]
        and all(criterion["status"] in ("pass",) for criterion in result["criteria"].values())
    )
    return result
