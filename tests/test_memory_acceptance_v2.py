"""Deterministic synthetic-trace regression tests for the proposed memory model.

The evaluator must distinguish a bounded reconstruction peak from a leak, a
persistent elevation from a transient one, and must fail closed when the trace is
incomplete or methodologically gamed.
"""

from __future__ import annotations

from spikes.browser_offline.memory_acceptance_v2 import MIB, evaluate, proposed_profile

STEP_S = 5
WARMUP_S = 60


def payload(
    rss_mb,
    *,
    transitions=(),
    heap_mb=None,
    wasm_mb=60,
    work_ok=True,
    after_ok=True,
    ambiguous_wasm=0,
    step_s=STEP_S,
    gaps=(),
):
    samples = []
    start = 0
    for index, value in enumerate(rss_mb):
        timestamp = start + index * step_s * 1000
        if any(timestamp == gap for gap in gaps):
            continue
        samples.append(
            {
                "timestamp_ms": timestamp,
                "process_rss_bytes": int(value * MIB),
                "js_heap_used_bytes": int((heap_mb[index] if heap_mb is not None else 20) * MIB),
                "workers": 2,
                "successful_searches": index // 4,
                "wasm_heap_capacity_bytes": int(wasm_mb * MIB),
            }
        )
    measured = [s for s in samples if s["timestamp_ms"] >= WARMUP_S * 1000]
    duration_ms = (measured[-1]["timestamp_ms"] - measured[0]["timestamp_ms"]) if measured else 0
    return {
        "warmup_ms": WARMUP_S * 1000,
        "duration_ms": duration_ms,
        "samples": samples,
        "transitions": list(transitions),
        "afterDisposal": {
            "analysisWorkers": 0 if after_ok else 1,
            "runtime": {"managedRuntimeInstances": 0 if after_ok else 1},
            "observed": {
                "runtime_reservations": 0 if after_ok else 1,
                "outstanding_cache_operations": {"document": 0 if after_ok else 1},
            },
        },
        "work": {
            "jarl": 40 if work_ok else 0,
            "neural": 10 if work_ok else 0,
            "failedRequests": 0,
        },
        "progress": {
            "activeSamples": 40 if work_ok else 0,
            "requiredActiveSamples": 10,
            "firstHalf": bool(work_ok),
            "secondHalf": bool(work_ok),
        },
        "wasmCapacity": {
            "maximum_ambiguous_bytes": int(ambiguous_wasm * MIB),
            "maximum_independent_bytes": int((wasm_mb - ambiguous_wasm) * MIB),
            "maximum_shared_bytes": 0,
            "reason": None,
        },
        "identity": {"application": {"revision": "synthetic", "fingerprint": "synthetic"}},
    }


def series(total=140, base=900, changes=None):
    """MB values at 5-second steps: 60 s warmup plus a comparable window."""
    values = [base] * total
    for start_s, end_s, value in changes or []:
        for index in range(total):
            seconds = index * STEP_S
            if start_s <= seconds < end_s:
                values[index] = value
    return values


def transition(name, start_s, end_s, document="preserved"):
    return {
        "name": name,
        "started_ms": start_s * 1000,
        "finished_ms": end_s * 1000,
        "document": document,
    }


def test_stable_workload_passes_growth_criteria():
    result = evaluate(payload(series()))
    assert result["structural_ok"], result["failures"]
    assert result["criteria"]["D_steady_state"]["status"] == "pass"
    assert result["criteria"]["A_absolute_peak"]["status"] == "pass"
    assert result["proposed_acceptance_ok"], result["failures"]


def test_short_bounded_reconstruction_peak_passes_all_transient_limits():
    values = series(changes=[(180, 240, 1250)])
    result = evaluate(
        payload(
            values,
            transitions=[transition("restart", 180, 240, "replaced")],
        )
    )
    transient = result["criteria"]["B_transient_reconstruction"]
    assert transient["status"] == "pass", transient
    assert result["criteria"]["C_settling"]["status"] == "pass", result["criteria"]["C_settling"]
    assert result["proposed_acceptance_ok"], result["failures"]


def test_excessive_absolute_peak_fails():
    result = evaluate(payload(series(changes=[(180, 240, 2300)])))
    assert result["criteria"]["A_absolute_peak"]["status"] == "fail"
    assert not result["proposed_acceptance_ok"]


def test_slow_recovery_fails_settling_time():
    values = series(changes=[(180, 420, 1300)])
    result = evaluate(payload(values, transitions=[transition("restart", 180, 200, "preserved")]))
    assert result["criteria"]["C_settling"]["status"] == "fail"


def test_repeated_increasingly_large_peaks_fail_transient_growth():
    values = series(changes=[(180, 210, 1300), (300, 330, 1600)])
    result = evaluate(
        payload(
            values,
            transitions=[
                transition("first", 180, 210),
                transition("second", 300, 330),
            ],
        )
    )
    assert result["criteria"]["B_transient_reconstruction"]["status"] == "fail"


def test_sustained_linear_increase_fails_steady_state():
    values = [900 + index * 2 for index in range(140)]
    result = evaluate(payload(values))
    assert result["criteria"]["D_steady_state"]["status"] == "fail"


def test_persistent_elevation_fails_memory_time_integral():
    values = series(changes=[(60, 700, 1150)])
    result = evaluate(payload(values, heap_mb=values))
    assert result["criteria"]["E_excess_memory_time"]["status"] == "fail"


def test_failed_resource_disposal_fails():
    result = evaluate(payload(series(), after_ok=False))
    assert result["criteria"]["F_post_disposal"]["status"] == "fail"


def test_missing_samples_near_a_peak_are_incomplete():
    values = series(changes=[(180, 240, 1250)])
    gaps = [185_000, 190_000, 195_000, 200_000]
    result = evaluate(
        payload(
            values,
            transitions=[transition("restart", 180, 240, "replaced")],
            gaps=gaps,
        )
    )
    assert result["criteria"]["B_transient_reconstruction"]["status"] == "unavailable"
    assert result["missing_intervals"]
    assert not result["proposed_acceptance_ok"]


def test_ambiguous_wasm_observation_is_unavailable():
    result = evaluate(payload(series(), ambiguous_wasm=4))
    assert result["criteria"]["H_wasm_capacity"]["status"] == "unavailable"
    assert not result["measurement_ok"]


def test_insufficient_productive_work_fails():
    result = evaluate(payload(series(), work_ok=False))
    assert result["criteria"]["I_productive_work"]["status"] == "fail"


def test_artificially_inflated_baseline_is_rejected():
    inflated = series()
    for index in range(WARMUP_S // STEP_S):
        inflated[index] = 3000
    result = evaluate(payload(inflated))
    assert not result["structural_ok"]
    assert any("representative" in failure for failure in result["failures"])


def test_irregular_sampling_reports_missing_intervals():
    values = series()
    result = evaluate(payload(values, gaps=[100_000, 105_000, 110_000, 400_000, 405_000, 410_000]))
    assert result["missing_intervals"]
    assert result["criteria"]["E_excess_memory_time"]["status"] == "unavailable"


def test_boundary_values_at_limits_pass():
    profile = proposed_profile()
    peak_mb = profile["max_absolute_peak_rss_bytes"] // MIB
    result = evaluate(payload(series(total=60, base=peak_mb)))
    assert result["criteria"]["A_absolute_peak"]["status"] == "pass"


def test_overlapping_lifecycle_transitions_are_evaluated_individually():
    values = series(changes=[(180, 300, 1250)])
    result = evaluate(
        payload(
            values,
            transitions=[
                transition("restart", 180, 220, "replaced"),
                transition("reuse", 200, 240, "preserved"),
            ],
        )
    )
    assert len(result["criteria"]["C_settling"]["measurement"]["transitions"]) == 2


def test_incomplete_trace_and_invalid_timestamps_fail_structurally():
    empty = payload(series())
    empty["samples"] = []
    assert not evaluate(empty)["structural_ok"]
    invalid = payload(series())
    invalid["samples"][10]["timestamp_ms"] = invalid["samples"][9]["timestamp_ms"]
    assert not evaluate(invalid)["structural_ok"]
    negative = payload(series())
    negative["samples"][20]["process_rss_bytes"] = -1
    assert not evaluate(negative)["structural_ok"]


def test_missing_identity_is_reported_without_inventing_values():
    sample = payload(series())
    sample.pop("identity")
    result = evaluate(sample)
    assert result["identity"] == {}
    assert result["structural_ok"]
