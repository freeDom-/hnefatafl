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
                "cache_bytes": MIB,
                "wasm_capacity": {
                    "available": True,
                    "independent_bytes": wasm_mb * MIB,
                    "shared_bytes": 0,
                    "ambiguous_bytes": ambiguous_wasm * MIB,
                    "total_bytes": wasm_mb * MIB,
                },
                "successful_searches": index,
                "wasm_heap_capacity_bytes": int(wasm_mb * MIB),
            }
        )
    measured = [s for s in samples if s["timestamp_ms"] >= WARMUP_S * 1000]
    duration_ms = (measured[-1]["timestamp_ms"] - measured[0]["timestamp_ms"]) if measured else 0
    return {
        "profile": "sustained-10m",
        "budgets": dict(
            max_process_rss_bytes=2048 * MIB,
            max_js_heap_used_bytes=384 * MIB,
            max_cache_bytes=96 * MIB,
            max_workers=4,
            max_wasm_heap_capacity_bytes=128 * MIB,
        ),
        "server": dict(
            before={"active": 0}, after={"active": 0}, analysisCount=0, analysisRequests=[]
        ),
        "warmup_ms": WARMUP_S * 1000,
        "duration_ms": duration_ms,
        "samples": samples,
        "transitions": list(transitions),
        "afterDisposal": {
            "analysisWorkers": 0 if after_ok else 1,
            "disposed_ms": duration_ms + 61000,
            "samples": [
                dict(
                    timestamp_ms=duration_ms + 62000 + delta,
                    process_rss_bytes=900 * MIB,
                    js_heap_used_bytes=20 * MIB,
                )
                for delta in range(0, 31000, 5000)
            ],
            "runtime": dict(
                managedRuntimeInstances=0 if after_ok else 1,
                activeTransfers=0,
                transfers=0,
                queued=0,
                cacheVerifications=0,
                activeVerifications=0,
                reservedBytes=0,
                cacheOperations=0,
                loadedNeuralSessions=0,
                hasActiveRuntimeLease=False,
            ),
            "observed": {
                "runtime_reservations": 0 if after_ok else 1,
                "runtime_network_requests": 0,
                "runtime_admission": [],
                "pending_runtime_admission": [],
                "outstanding_cache_operations": {"document": 0 if after_ok else 1, "worker": 0},
            },
        },
        "work": {
            "jarl": 130 if work_ok else 0,
            "completedByMethod": dict(jarl=50, copenhagen=40, tablut=40, neural=10),
            "strengthByMethod": {
                kind: dict(
                    count=count,
                    strength=(
                        dict(
                            seconds=5,
                            algorithm="neural",
                            wrapper="mcts",
                            iterations=32,
                            temperature=0,
                        )
                        if kind == "neural"
                        else dict(
                            seconds=5, algorithm="alpha_beta", depth=3, heuristic="shield_maiden"
                        )
                    ),
                )
                for kind, count in dict(jarl=50, copenhagen=40, tablut=40, neural=10).items()
            },
            "controlledCancellations": 1,
            "failures": [],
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
            "available": True,
            "maximum_bytes": wasm_mb * MIB,
            "maximum_ambiguous_bytes": int(ambiguous_wasm * MIB),
            "maximum_independent_bytes": int((wasm_mb - ambiguous_wasm) * MIB),
            "maximum_shared_bytes": 0,
            "reason": None,
        },
        "identity": dict(
            application=dict(revision="a" * 40, fingerprint="b" * 64, dirty=False),
            runtime=dict(runtime_id="d" * 16),
            model=dict(publication_id="c" * 24, sha256="c" * 64),
            environment=dict(
                browser=dict(version="1", userAgent="test"),
                playwright="1",
                node="1",
                python="1",
                platform="linux",
            ),
            probe=dict(
                name="probe",
                revision="a" * 40,
                digests={
                    name: "b" * 64
                    for name in (
                        "verify_browser_analysis_storage.mjs",
                        "scripts/browser_analysis_storage_memory.mjs",
                        "scripts/browser_analysis_wasm_capacity.mjs",
                        "spikes/browser_offline/memory_validation.py",
                        "spikes/browser_offline/memory_acceptance_v2.py",
                    )
                },
            ),
        ),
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


def complete_trace(values=None):
    names = [
        "warm offline recovery",
        "cancellation and disposal",
        "cold neural model restoration",
        "runtime replacement",
        "native quota pressure and exact-grant repair",
        "signed expiry",
        "genuine session revocation and reacquisition",
        "policy retirement and reactivation",
    ]
    return payload(
        values or series(),
        transitions=[
            dict(
                transition(
                    name,
                    start,
                    240 if start == 180 else start + 5,
                    "replaced" if name.startswith("cold") else "preserved",
                ),
                ok=True,
            )
            for name, start in zip(names, (130, 180, 270, 330, 390, 450, 510, 570), strict=True)
        ],
    )


def test_stable_workload_passes_growth_criteria():
    result = evaluate(complete_trace())
    assert result["structural_ok"], result["failures"]
    assert result["criteria"]["D_steady_state"]["status"] == "pass"
    assert result["criteria"]["A_absolute_peak"]["status"] == "pass"
    assert result["proposed_acceptance_ok"], result["failures"]


def test_short_bounded_reconstruction_peak_passes_all_transient_limits():
    values = series(changes=[(180, 240, 1250)])
    result = evaluate(complete_trace(values))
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
    rows = result["criteria"]["C_settling"]["measurement"]["transitions"]
    assert len(rows) == 2
    assert all(row["status"] == "incomplete" for row in rows)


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


def test_delayed_peak_resets_the_post_transition_hold():
    trace = payload(
        series(changes=[(240, 260, 1650)]),
        transitions=[transition("restart", 180, 205, "replaced")],
    )
    criteria = evaluate(trace)["criteria"]
    row = criteria["B_transient_reconstruction"]["measurement"][0]
    assert row["peak_rss_bytes"] == 1650 * MIB
    assert row["status"] == "fail"
    assert row["elevated_ms"] == 20000
    assert criteria["C_settling"]["measurement"]["transitions"][0]["settled_ms"] == 75000


def test_pre_transition_hold_cannot_mask_an_exhausted_deadline():
    trace = payload(
        series(changes=[(205, 700, 1100)]), transitions=[transition("restart", 180, 205)]
    )
    criteria = evaluate(trace)["criteria"]
    assert criteria["C_settling"]["status"] == "fail"
    assert criteria["B_transient_reconstruction"]["status"] == "fail"


def test_interrupted_hold_does_not_count_as_recovery():
    for interruptions in ([665000, 670000, 675000], [680000, 685000, 690000]):
        trace = payload(series(), transitions=[transition("restart", 655, 665)], gaps=interruptions)
        result = evaluate(trace)
        assert result["criteria"]["C_settling"]["status"] == "unavailable"
        assert result["criteria"]["B_transient_reconstruction"]["status"] == "unavailable"


def test_post_disposal_observations_are_distinct_from_the_productive_tail():
    trace = payload(series())
    after = trace["afterDisposal"]
    after.pop("samples", None)
    criteria = evaluate(trace)["criteria"]
    assert criteria["F_post_disposal"]["status"] == "unavailable"
    assert criteria["G_js_heap"]["status"] == "unavailable"
    after["disposed_ms"] = 700000
    after["samples"] = [
        {"timestamp_ms": t, "process_rss_bytes": 1600 * MIB, "js_heap_used_bytes": 100 * MIB}
        for t in range(701000, 732000, 5000)
    ]
    criteria = evaluate(trace)["criteria"]
    assert criteria["F_post_disposal"]["status"] == "fail"
    assert criteria["G_js_heap"]["status"] == "fail"


def test_invariants_are_required_even_with_a_flat_trace():
    for path, replacement in (
        ("profile", "sustained-30m"),
        ("transitions", []),
        ("work.strengthByMethod.neural.count", 0),
        ("work.strengthByMethod.neural.strength.iterations", 16),
        ("work.strengthByMethod.jarl.strength.depth", 2),
        ("work.completedByMethod.tablut", 0),
        ("server.analysisCount", 1),
        ("afterDisposal.runtime.transfers", 1),
        ("afterDisposal.observed.outstanding_cache_operations.worker", 1),
        ("afterDisposal.observed.pending_runtime_admission", ["busy"]),
        ("identity.application.dirty", True),
        ("identity.probe.digests", {}),
        ("identity.environment.browser", {}),
        ("identity.runtime", {}),
        ("budgets.max_workers", 100),
        ("wasmCapacity.maximum_independent_bytes", 0),
    ):
        trace = complete_trace()
        target = trace
        *parents, field = path.split(".")
        for key in parents:
            target = target[key]
        target[field] = replacement
        assert not evaluate(trace)["proposed_acceptance_ok"], path


def test_disposal_samples_must_follow_disposal_and_cover_the_window():
    for field, value in (("disposed_ms", 800000), ("disposed_ms", 100000), ("samples", [])):
        trace = complete_trace()
        trace["afterDisposal"][field] = value
        assert evaluate(trace)["criteria"]["F_post_disposal"]["status"] == "unavailable"
    trace = complete_trace()
    trace["afterDisposal"]["samples"][1]["analysis_workers"] = 1
    assert evaluate(trace)["criteria"]["F_post_disposal"]["status"] == "fail"


def test_recovery_exactly_at_deadline_requires_a_complete_hold():
    for high_until, expected in ((270, "pass"), (275, "fail")):
        trace = payload(
            series(changes=[(180, high_until, 1200)]), transitions=[transition("restart", 180, 200)]
        )
        assert evaluate(trace)["criteria"]["C_settling"]["status"] == expected


def test_recovery_during_transition_still_needs_a_full_post_transition_hold():
    trace = payload(
        series(changes=[(180, 190, 1150)]), transitions=[transition("restart", 180, 210)]
    )
    criteria = evaluate(trace)["criteria"]
    assert criteria["B_transient_reconstruction"]["measurement"][0]["elevated_ms"] == 10000
    assert criteria["C_settling"]["measurement"]["transitions"][0]["settled_ms"] == 20000
