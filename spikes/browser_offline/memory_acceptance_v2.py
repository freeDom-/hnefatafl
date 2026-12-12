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

PROFILE_NAME = "phase6-memory-2"
PROFILE_VERSION = 1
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
    return (
        not isinstance(value, bool)
        and isinstance(value, (int, float))
        and math.isfinite(value)
    )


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


def _inside(timestamp, window, margin=0.0):
    return window["start"] - margin <= timestamp <= window["end"] + margin


def _gap_count(samples, start, end, limit=SAMPLE_GAP_LIMIT_MS):
    timestamps = [s["timestamp_ms"] for s in samples if start <= s["timestamp_ms"] <= end]
    if len(timestamps) < 2:
        return 1 if end > start else 0
    return sum(
        1
        for left, right in zip(timestamps, timestamps[1:])
        if right - left > limit
    )


def _coverage(samples, start, end):
    if end <= start:
        return 0.0
    timestamps = [s["timestamp_ms"] for s in samples if start <= s["timestamp_ms"] <= end]
    if not timestamps:
        return 0.0
    covered = 0.0
    for left, right in zip(timestamps, timestamps[1:]):
        covered += min(right - left, 2_000)
    if len(timestamps) == 1:
        covered = min(2_000, end - start)
    return covered / (end - start)


def _stable_envelope(samples, warmup_ms):
    tail = [
        s["process_rss_bytes"]
        for s in samples
        if warmup_ms - MEDIAN_WINDOW_MS <= s["timestamp_ms"] <= warmup_ms
        and _is_number(s.get("process_rss_bytes"))
    ]
    if not tail:
        tail = [
            s["process_rss_bytes"]
            for s in samples
            if s["timestamp_ms"] >= warmup_ms and _is_number(s.get("process_rss_bytes"))
        ][:5]
    return _median(tail)


def _settled_at(samples, start, envelope, deadline, hold):
    """First timestamp whose trailing ``hold`` is continuously within envelope."""
    candidates = [
        s
        for s in samples
        if s["timestamp_ms"] >= start
        and s["timestamp_ms"] <= start + deadline
        and _is_number(s.get("process_rss_bytes"))
    ]
    for sample in candidates:
        start_time = sample["timestamp_ms"] - hold
        window = [
            s
            for s in samples
            if start_time <= s["timestamp_ms"] <= sample["timestamp_ms"]
            and _is_number(s.get("process_rss_bytes"))
        ]
        if len(window) < 2:
            continue
        if window[0]["timestamp_ms"] > start_time + 2_000:
            continue
        if all(s["process_rss_bytes"] <= envelope for s in window):
            return sample["timestamp_ms"]
    return None


def evaluate(payload: dict) -> dict:
    profile = proposed_profile()
    result = {
        "schema": SCHEMA,
        "profile": {"name": PROFILE_NAME, "version": PROFILE_VERSION, "authoritative": False},
        "identity": payload.get("identity") or {},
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

    def fail(criterion, message):
        result["criteria"][criterion]["status"] = "fail"
        result["failures"].append(f"{criterion}: {message}")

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
    transitions = _transition_windows(payload.get("transitions") or [])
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
    samples.sort(key=lambda item: item["timestamp_ms"])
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
        result["failures"].append(
            "stable envelope is not representative of the measured workload"
        )
    result["coverage"] = {
        "rss": rss_coverage,
        "heap": heap_coverage,
        "samples": len(measured),
        "window_ms": duration,
    }

    # A. Absolute peak.
    result["criteria"]["A_absolute_peak"] = _criterion("unavailable", None, profile["max_absolute_peak_rss_bytes"])
    if rss_points:
        peak = max(value for _, value in rss_points)
        result["criteria"]["A_absolute_peak"] = _criterion(
            "pass" if peak <= profile["max_absolute_peak_rss_bytes"] else "fail",
            {"peak_rss_bytes": peak},
            profile["max_absolute_peak_rss_bytes"],
        )
    else:
        unavailable("A_absolute_peak", "no usable RSS observations")

    # B. Transient reconstruction overhead per transition.
    transient = []
    transient_status = "pass"
    for window in transitions:
        inside = [
            s for s in measured if _inside(s["timestamp_ms"], window, margin=1_000)
        ]
        gaps = _gap_count(measured, window["start"], window["end"] + 30_000)
        pre_start = max(warmup, window["start"] - MEDIAN_WINDOW_MS)
        pre_values = [
            s["process_rss_bytes"]
            for s in measured
            if pre_start <= s["timestamp_ms"] < window["start"]
            and _is_number(s.get("process_rss_bytes"))
        ]
        peak = max(
            (s["process_rss_bytes"] for s in inside if _is_number(s.get("process_rss_bytes"))),
            default=None,
        )
        baseline = _median(pre_values)
        record = {
            "name": window["name"],
            "document": window["document"],
            "started_ms": window["start"],
            "finished_ms": window["end"],
            "baseline_rss_bytes": baseline,
            "peak_rss_bytes": peak,
            "missing_gaps": gaps,
        }
        if gaps:
            result["missing_intervals"].append(
                {"transition": window["name"], "from": window["start"], "to": window["end"], "gaps": gaps}
            )
            record["status"] = "incomplete"
            transient_status = "unavailable" if transient_status == "pass" else transient_status
        elif peak is None or baseline is None:
            record["status"] = "unavailable"
            transient_status = "unavailable" if transient_status == "pass" else transient_status
        else:
            increase = peak - baseline
            ratio = increase / baseline if baseline > 0 else 0.0
            settled = _settled_at(
                measured,
                window["start"],
                envelope + profile["settle_envelope_ratio"] * envelope if envelope else peak,
                profile["settle_preserved_deadline_ms"]
                if window["document"] == "preserved"
                else profile["settle_restarted_deadline_ms"],
                profile["settle_hold_ms"],
            )
            elevated = None if settled is None else max(0, settled - window["start"])
            record.update(
                {
                    "increase_rss_bytes": increase,
                    "increase_ratio": ratio,
                    "elevated_ms": elevated,
                    "settled": settled is not None,
                }
            )
            limits_ok = (
                increase <= profile["max_transient_increase_rss_bytes"]
                and ratio <= profile["max_transient_increase_ratio"]
                and (
                    elevated is None
                    or elevated <= profile["max_transient_duration_ms"]
                )
            )
            record["status"] = "pass" if limits_ok else "fail"
            if not limits_ok:
                transient_status = "fail"
        transient.append(record)
    result["criteria"]["B_transient_reconstruction"] = _criterion(
        transient_status,
        transient,
        {
            "max_increase_bytes": profile["max_transient_increase_rss_bytes"],
            "max_increase_ratio": profile["max_transient_increase_ratio"],
            "max_duration_ms": profile["max_transient_duration_ms"],
        },
    )

    # C. Settling time after each transition.
    settling = []
    settling_status = "pass" if envelope else "unavailable"
    if envelope:
        band = envelope * (1 + profile["settle_envelope_ratio"])
        for index, window in enumerate(transitions):
            deadline = (
                profile["settle_preserved_deadline_ms"]
                if window["document"] == "preserved"
                else profile["settle_restarted_deadline_ms"]
            )
            next_start = (
                transitions[index + 1]["start"]
                if index + 1 < len(transitions)
                else window_end
            )
            available = next_start - window["start"]
            settled = _settled_at(
                measured,
                window["start"],
                band,
                min(deadline, max(0.0, available)),
                profile["settle_hold_ms"],
            )
            if settled is not None:
                status = "pass"
            elif available >= deadline + profile["settle_hold_ms"]:
                # The permitted deadline elapsed and the document was still
                # outside the stable envelope: a genuine settling failure.
                status = "fail"
                settling_status = "fail"
            else:
                # The next transition or the end of the window arrived before
                # the deadline, so settling cannot be judged.
                status = "incomplete"
                if settling_status == "pass":
                    settling_status = "unavailable"
            settling.append(
                {
                    "name": window["name"],
                    "document": window["document"],
                    "deadline_ms": deadline,
                    "available_ms": available,
                    "settled_ms": None if settled is None else settled - window["start"],
                    "status": status,
                }
            )
        result["criteria"]["C_settling"] = _criterion(
            settling_status,
            {"envelope_rss_bytes": envelope, "band_rss_bytes": band, "transitions": settling},
            {
                "preserved_deadline_ms": profile["settle_preserved_deadline_ms"],
                "restarted_deadline_ms": profile["settle_restarted_deadline_ms"],
                "hold_ms": profile["settle_hold_ms"],
            },
        )
    else:
        unavailable("C_settling", "no warmup RSS observations for a stable envelope")

    # D. Steady-state growth between comparable stable windows.
    early_start = warmup
    early_end = transitions[0]["start"] if transitions else window_end
    late_start = (
        transitions[-1]["end"] + profile["settle_hold_ms"] if transitions else warmup
    )
    stable = [
        (s["timestamp_ms"], s["process_rss_bytes"])
        for s in measured
        if _is_number(s.get("process_rss_bytes"))
        and not any(_inside(s["timestamp_ms"], window, margin=MEDIAN_WINDOW_MS) for window in transitions)
    ]
    early = [
        (timestamp, value)
        for timestamp, value in stable
        if early_start <= timestamp < early_end
    ]
    late = [
        (timestamp, value)
        for timestamp, value in stable
        if late_start <= timestamp <= window_end
    ]
    result["criteria"]["D_steady_state"] = _criterion("unavailable", None, profile["max_steady_growth_bytes"])
    if (
        len(early) >= 6
        and len(late) >= 6
        and late[-1][0] - late[0][0] >= 60_000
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

    # F. Post-disposal retention.
    after = payload.get("afterDisposal") or {}
    observed = after.get("observed") if isinstance(after, dict) else None
    disposal = {
        "analysis_workers": after.get("analysisWorkers") if isinstance(after, dict) else None,
        "runtime_instances": (after.get("runtime") or {}).get("managedRuntimeInstances")
        if isinstance(after, dict)
        else None,
        "reservations": (observed or {}).get("runtime_reservations") if isinstance(observed, dict) else None,
        "cache_operations": (observed or {}).get("outstanding_cache_operations", {}).get("document")
        if isinstance(observed, dict)
        else None,
    }
    last_rss = None
    post_samples = [
        s["process_rss_bytes"]
        for s in measured
        if s["timestamp_ms"] >= max((w["end"] for w in transitions), default=warmup)
        and _is_number(s.get("process_rss_bytes"))
    ]
    if post_samples:
        last_rss = _median(post_samples[-3:])
    disposal_ok = (
        disposal["analysis_workers"] == 0
        and disposal["runtime_instances"] == 0
        and disposal["reservations"] == 0
        and disposal["cache_operations"] == 0
    )
    retention = None if last_rss is None or envelope is None else last_rss - envelope
    retention_ok = retention is None or retention <= profile["max_post_disposal_retention_bytes"]
    result["criteria"]["F_post_disposal"] = _criterion(
        "unavailable"
        if any(value is None for value in disposal.values())
        else "pass"
        if disposal_ok and retention_ok
        else "fail",
        {"retention_rss_bytes": retention, **disposal},
        profile["max_post_disposal_retention_bytes"],
    )

    # G. JavaScript heap.
    result["criteria"]["G_js_heap"] = _criterion("unavailable", None, profile["max_heap_peak_bytes"])
    if heap_points:
        peak = max(value for _, value in heap_points)
        early = [value for _, value in heap_points[: max(1, len(heap_points) // 3)]]
        late = [value for _, value in heap_points[-max(1, len(heap_points) // 3) :]]
        growth = _median(late) - _median(early)
        post_heap = _median([value for _, value in heap_points][-3:])
        steady = growth <= profile["max_heap_growth_bytes"]
        within_peak = peak <= profile["max_heap_peak_bytes"]
        post_ok = post_heap <= _median(early) + profile["max_heap_post_disposal_retention_bytes"]
        result["criteria"]["G_js_heap"] = _criterion(
            "pass" if within_peak and steady and post_ok else "fail",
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
        unavailable("H_wasm_capacity", str(wasm.get("reason") or "no live WASM capacity observation"))
    elif ambiguous:
        unavailable("H_wasm_capacity", "ambiguous shared WASM attribution")
    else:
        peak = max(capacity)
        ok = (
            peak <= profile["max_wasm_capacity_bytes"]
            and coverage >= profile["min_wasm_coverage"]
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
    work_ok = (
        jarl >= profile["min_successful_searches"]
        and neural >= profile["min_successful_searches"]
        and failures == 0
        and _is_number(active)
        and _is_number(required)
        and active >= required
        and bool(progress.get("firstHalf"))
        and bool(progress.get("secondHalf"))
    )
    result["criteria"]["I_productive_work"] = _criterion(
        "pass" if work_ok else "fail",
        {"jarl": jarl, "neural": neural, "failedRequests": failures, "progress": progress},
        {"min_successful_searches": profile["min_successful_searches"]},
    )

    if rss_coverage < 0.8:
        result["measurement_ok"] = False
        result["unavailable"].append("RSS coverage below 80%")
    if heap_coverage < 0.8:
        result["measurement_ok"] = False
        result["unavailable"].append("JS heap coverage below 80%")
    if result["criteria"]["H_wasm_capacity"]["status"] == "unavailable":
        result["measurement_ok"] = False
    result["proposed_acceptance_ok"] = bool(
        result["structural_ok"]
        and result["measurement_ok"]
        and not result["failures"]
        and all(
            criterion["status"] in ("pass",)
            for criterion in result["criteria"].values()
        )
    )
    return result
