"""Sustained memory profile validator: coverage, progress and acceptance."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

SPIKE = Path(__file__).resolve().parents[1] / "spikes/browser_offline"
if str(SPIKE) not in sys.path:
    sys.path.insert(0, str(SPIKE))

import memory_validation as mv  # noqa: E402


def _report(profile="sustained-10m", samples=12, duration_ms=600000):
    report = {
        "kind": "browser-analysis-memory-profile",
        "schema": 2,
        "profile": profile,
        "status": "measured",
        "duration_ms": duration_ms,
        "budgets": {
            "max_process_rss_bytes": 512 * 1024 * 1024,
            "max_js_heap_used_bytes": 256 * 1024 * 1024,
            "max_cache_bytes": 16 * 1024 * 1024,
            "max_wasm_heap_capacity_bytes": 64 * 1024 * 1024,
            "max_workers": 2,
        },
        "warmup_samples": 1,
        "samples": [
            {
                "timestamp_ms": index * 60000,
                "process_rss_bytes": 100 * 1024 * 1024 + index * 1024,
                "js_heap_used_bytes": 20 * 1024 * 1024,
                "wasm_heap_capacity_bytes": 32 * 1024 * 1024,
                "cache_entries": 10,
                "cache_bytes": 1000,
                "workers": 2,
                "completed_requests": index,
            }
            for index in range(samples)
        ],
    }
    if profile == "cancel-restart":
        report["events"] = {"cancellations": 2}
    if profile == "model-reload":
        report["events"] = {"reloads": 1}
    if profile == "worker-replacement":
        report["events"] = {"worker_replacements": 1}
    return report


def test_valid_measured_profile_is_accepted():
    result = mv.validate_report(_report())
    assert result["structural_ok"] is True, result["failures"]
    assert result["measurement_ok"] is True
    assert result["acceptance_ok"] is True
    assert result["status"] == "accepted"


def test_blocked_profile_is_explicit_and_cannot_be_accepted():
    report = {
        "kind": "browser-analysis-memory-profile",
        "schema": 2,
        "profile": "sustained-30m",
        "status": "blocked",
        "blocked_reasons": ["no 30-minute window"],
    }
    result = mv.validate_report(report)
    assert result["structural_ok"] is True
    assert result["acceptance_ok"] is False
    assert result["status"] == "blocked"


def test_blocked_profile_cli_exit_code_is_not_success(tmp_path):
    report = {
        "kind": "browser-analysis-memory-profile",
        "schema": 2,
        "profile": "sustained-30m",
        "status": "blocked",
        "blocked_reasons": ["no 30-minute window"],
    }
    path = tmp_path / "blocked.json"
    path.write_text(json.dumps(report))
    result = subprocess.run(
        [sys.executable, str(SPIKE / "memory_validation.py"), str(path)],
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 2
    assert json.loads(result.stdout)["acceptance_ok"] is False


def test_one_valid_rss_sample_is_insufficient_for_acceptance():
    report = _report()
    for index, sample in enumerate(report["samples"]):
        sample["process_rss_bytes"] = None
        sample["rss_unavailable_reason"] = "process metrics were not exposed"
    report["samples"][5]["process_rss_bytes"] = 100 * 1024 * 1024
    report["unavailable_metrics"] = {
        "process_rss_bytes": "only one process RSS observation was exposed"
    }
    result = mv.validate_report(report)
    assert result["structural_ok"] is True, result["failures"]
    assert result["acceptance_ok"] is False
    assert any("RSS" in reason for reason in result["partial_reasons"])


def test_missing_js_heap_and_cache_series_require_explanation():
    report = _report()
    for sample in report["samples"]:
        sample.pop("js_heap_used_bytes")
        sample.pop("cache_bytes")
        sample.pop("cache_entries")
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    assert any("js_heap_used_bytes" in failure for failure in result["failures"])

    report = _report()
    for sample in report["samples"]:
        sample.pop("js_heap_used_bytes")
        sample.pop("cache_bytes")
        sample.pop("cache_entries")
    report["unavailable_metrics"] = {
        "js_heap_used_bytes": "performance.memory is unavailable in headless Chromium",
        "cache_bytes": "inference cache was not enabled",
    }
    result = mv.validate_report(report)
    assert result["structural_ok"] is True
    assert result["measurement_ok"] is False
    assert result["acceptance_ok"] is False


def test_unavailable_rss_must_be_explained_and_not_zero_substituted():
    report = _report()
    for sample in report["samples"]:
        sample["process_rss_bytes"] = None
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    assert any("RSS" in failure for failure in result["failures"])
    for sample in report["samples"]:
        sample["rss_unavailable_reason"] = "playwright did not expose process RSS"
    report["rss_acceptance_unavailable_reason"] = "process RSS not exposed by harness"
    structural = mv.validate_report(report)
    assert structural["structural_ok"] is True
    assert structural["acceptance_ok"] is False
    report.pop("rss_acceptance_unavailable_reason")
    assert mv.validate_report(report)["structural_ok"] is False


def test_excessive_metric_gaps_are_rejected():
    report = _report()
    base = report["samples"][5]["timestamp_ms"]
    for index in range(6, len(report["samples"])):
        report["samples"][index]["timestamp_ms"] = base + 120000 + (index - 6) * 60000
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    assert any("gap" in failure for failure in result["failures"])


def test_idle_workload_is_rejected_even_with_a_brief_activity_event():
    report = _report()
    for index, sample in enumerate(report["samples"]):
        sample["completed_requests"] = 1 if index >= 1 else 0
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    assert any("brief workload activity" in failure for failure in result["failures"])

    report = _report()
    for sample in report["samples"]:
        sample["completed_requests"] = 0
    result = mv.validate_report(report)
    assert result["structural_ok"] is False


def test_activity_confined_to_one_half_is_rejected():
    report = _report()
    for index, sample in enumerate(report["samples"]):
        sample["completed_requests"] = index if index <= 6 else 6
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    assert any("not distributed" in failure for failure in result["failures"])


def test_zero_baseline_growth_is_evaluated():
    report = _report()
    report["samples"][0]["process_rss_bytes"] = 0
    for index, sample in enumerate(report["samples"]):
        sample["process_rss_bytes"] = index * 400 * 1024
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    assert any("grew" in failure for failure in result["failures"])


def test_worker_and_cache_budgets_are_enforced():
    report = _report()
    report["samples"][4]["workers"] = 9
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    assert any("worker budget" in failure for failure in result["failures"])

    report = _report()
    report["samples"][4]["cache_bytes"] = 32 * 1024 * 1024
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    assert any("cache_bytes exceeds" in failure for failure in result["failures"])

    report = _report()
    report["samples"][4]["wasm_heap_capacity_bytes"] = 128 * 1024 * 1024
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    assert any("wasm_heap_capacity_bytes exceeds" in failure for failure in result["failures"])


def test_profile_specific_lifecycle_requirements_are_enforced():
    report = _report("worker-replacement")
    assert mv.validate_report(report)["structural_ok"] is True
    report.pop("events")
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    assert any("worker_replacements" in failure for failure in result["failures"])


def test_growth_and_budget_are_rejected():
    report = _report()
    report["samples"][-1]["process_rss_bytes"] = 600 * 1024 * 1024
    result = mv.validate_report(report)
    assert result["ok"] is False
    assert any("budget" in failure or "grew" in failure for failure in result["failures"])


def test_timestamps_and_counters_are_validated():
    report = _report()
    report["samples"][2]["timestamp_ms"] = report["samples"][1]["timestamp_ms"]
    report["samples"][3]["cache_entries"] = -1
    result = mv.validate_report(report)
    assert result["ok"] is False
    assert any("strictly increasing" in failure for failure in result["failures"])
    assert any("cache_entries" in failure for failure in result["failures"])

    for invalid in (True, "17", float("nan"), float("inf")):
        report = _report()
        report["samples"][3]["process_rss_bytes"] = invalid
        assert mv.validate_report(report)["ok"] is False, invalid


def test_short_duration_and_insufficient_warmup_are_rejected():
    report = _report()
    report["duration_ms"] = 300000
    assert mv.validate_report(report)["ok"] is False

    report = _report()
    report["warmup_samples"] = len(report["samples"])
    assert mv.validate_report(report)["ok"] is False


def test_positive_observable_budgets_are_required():
    report = _report()
    report["budgets"]["max_js_heap_used_bytes"] = None
    assert mv.validate_report(report)["ok"] is False

    report = _report()
    report["budgets"].pop("max_workers")
    assert mv.validate_report(report)["ok"] is False


def test_malformed_reports_are_structured(tmp_path):
    raw = tmp_path / "raw.json"
    raw.write_text("[1, 2, 3]")
    result = subprocess.run(
        [sys.executable, str(SPIKE / "memory_validation.py"), str(raw)],
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 1
    assert "Traceback" not in result.stderr
    assert json.loads(result.stdout)["ok"] is False

    for malformed in (
        {
            "kind": "browser-analysis-memory-profile",
            "schema": 2,
            "profile": [],
            "status": "measured",
        },
        {
            "kind": "browser-analysis-memory-profile",
            "schema": 2,
            "profile": "sustained-10m",
            "status": "measured",
            "budgets": [],
            "samples": [],
        },
        {
            "kind": "browser-analysis-memory-profile",
            "schema": 2,
            "profile": "sustained-10m",
            "status": "measured",
            "samples": [{"timestamp_ms": 0, "process_rss_bytes": "big", "workers": True}],
        },
    ):
        assert mv.validate_report(malformed)["ok"] is False


def _schema3_report(**overrides):
    report = {
        "kind": "browser-analysis-memory-profile",
        "schema": 3,
        "profile": "cancel-restart",
        "status": "measured",
        "warmup_ms": 60000,
        "duration_ms": 120000,
        "total_duration_ms": 180000,
        "budgets": {
            "max_process_rss_bytes": 512 * 1024 * 1024,
            "max_js_heap_used_bytes": 256 * 1024 * 1024,
            "max_cache_bytes": 16 * 1024 * 1024,
            "max_wasm_heap_capacity_bytes": 64 * 1024 * 1024,
            "max_workers": 8,
        },
        "features": {"inference_cache": True},
        "approved_model_sha256": ["a" * 64],
        "events": {"cancellations": 1},
        "events_source": "telemetry",
        "telemetry": {
            "identity": {
                "session_id": "session-a",
                "model_sha256": "a" * 64,
                "workload": "brandubh-opening",
            }
        },
        "progress_consistency": {"verified": True},
        "expected_identity": {
            "session_id": "session-a",
            "model_sha256": "a" * 64,
            "workload": "brandubh-opening",
        },
        "root_process": {
            "pid": 1234,
            "identity": {
                "pid": 1234,
                "start_time": "100",
                "cmdline_sha256": "d" * 64,
            },
        },
        "completion_evidence": {
            "kind": "browser-sustained-workload-completion",
            "schema": 1,
            "actual_process_exit_status": 0,
            "reported_exit_status": 0,
            "exit_status_consistent": True,
            "pid": 1234,
            "process_identity": {
                "pid": 1234,
                "start_time": "100",
                "cmdline_sha256": "d" * 64,
            },
            "session_id": "session-a",
            "workload": "brandubh-opening",
            "profile": "cancel-restart",
            "mode": "cancel-restart",
            "model_sha256": "a" * 64,
            "summary_sha256": "f" * 64,
            "summary_reconciled": True,
            "finalized_at_ms": 180000,
            "source": "parent-wait",
        },
        "workload_telemetry": {
            "successful_searches": 15,
            "workload_failures": 0,
            "neural_searches": 15,
            "completed_simulations": 960,
            "neural_inferences": 960,
            "no_inference_shortcuts": 0,
            "client_disposals": 0,
            "model_replacements": 0,
            "cache_evictions": 0,
            "cache_invalidation_failures": 0,
            "batches": 0,
            "multi_request_batches": 0,
            "batch_rounds": 0,
            "batch_successful_rounds": 0,
            "batch_counter_resets": 0,
            "observed_max_batch": 0,
            "peak_search_workers": 2,
            "peak_inference_workers": 1,
            "peak_total_workers": 3,
            "batch_elapsed_ms_total": 0,
            "batch_max_elapsed_ms": 0,
            "batch_search_elapsed_ms_total": 0,
            "batch_search_max_elapsed_ms": 0,
            "cleanup_failures": 0,
            "provider_placements": ["wasm"],
            "model_transitions": [],
            "model_transition_history": {
                "limit": 1024,
                "total": 0,
                "retained": 0,
                "truncated": False,
                "first_retained_sequence": None,
                "first_retained_from": None,
                "last_sequence": None,
                "final_model": "a" * 64,
                "last_timestamp_ms": None,
                "chain_digest_sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                "retained_chain_digest_sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            },
            "workload_complete": True,
            "workload_exit_status": 0,
            "cleanup_complete": True,
            "session_id": "session-a",
            "model_sha256": "a" * 64,
            "workload": "brandubh-opening",
            "acceptance_window": {
                "start_ms": 60000,
                "end_ms": 180000,
                "duration_ms": 120000,
                "counters": {
                    "completed_requests": 15,
                    "successful_searches": 15,
                    "workload_failures": 0,
                    "neural_searches": 15,
                    "completed_simulations": 960,
                    "neural_inferences": 960,
                    "no_inference_shortcuts": 0,
                    "client_disposals": 0,
                    "model_replacements": 0,
                    "cache_evictions": 0,
                    "cache_invalidation_failures": 0,
                    "cleanup_failures": 0,
                    "batches": 0,
                    "multi_request_batches": 0,
                    "batch_rounds": 0,
                    "batch_successful_rounds": 0,
                    "batch_counter_resets": 0,
                    "observed_max_batch": 0,
                    "peak_search_workers": 2,
                    "peak_inference_workers": 1,
                    "peak_total_workers": 3,
                    "batch_elapsed_ms_total": 0,
                    "batch_max_elapsed_ms": 0,
                    "batch_search_elapsed_ms_total": 0,
                    "batch_search_max_elapsed_ms": 0,
                },
                "model_transitions": [],
                "provider_placements": ["wasm"],
                "completion_reasons": {"simulations": 15},
            },
            "final_session": {
                "profile": "cancel-restart",
                "session_id": "session-a",
                "model_sha256": "a" * 64,
                "workload": "brandubh-opening",
                "recorded_at_ms": 180000,
                "after_last_sample": False,
                "workload_complete": True,
                "workload_exit_status": 0,
                "cleanup_complete": True,
                "counters": {
                    "completed_requests": 15,
                    "successful_searches": 15,
                    "workload_failures": 0,
                    "neural_searches": 15,
                    "completed_simulations": 960,
                    "neural_inferences": 960,
                    "no_inference_shortcuts": 0,
                    "client_disposals": 0,
                    "model_replacements": 0,
                    "cache_evictions": 0,
                    "cache_invalidation_failures": 0,
                    "cleanup_failures": 0,
                    "batches": 0,
                    "multi_request_batches": 0,
                    "batch_rounds": 0,
                    "batch_successful_rounds": 0,
                    "batch_counter_resets": 0,
                    "observed_max_batch": 0,
                    "peak_search_workers": 2,
                    "peak_inference_workers": 1,
                    "peak_total_workers": 3,
                    "batch_elapsed_ms_total": 0,
                    "batch_max_elapsed_ms": 0,
                    "batch_search_elapsed_ms_total": 0,
                    "batch_search_max_elapsed_ms": 0,
                },
                "provider_placements": ["wasm"],
                "completion_reasons": {"simulations": 15},
                "actual_process_exit_status": 0,
                "actual_process_exit_status_source": "parent-wait",
            },
            "process_observation": {
                "root_alive_at_end": False,
                "final_cleanup_incomplete": False,
                "premature_termination": False,
                "actual_process_exit_status": 0,
                "actual_process_exit_status_source": "parent-wait",
            },
        },
        "samples": [
            {
                "timestamp_ms": index * 12000,
                "process_rss_bytes": 100 * 1024 * 1024 + index * 1024,
                "js_heap_used_bytes": 20 * 1024 * 1024,
                "wasm_heap_capacity_bytes": 32 * 1024 * 1024,
                "cache_entries": 10,
                "cache_bytes": 1000,
                "workers": 3,
                "os_processes": 9,
                "completed_requests": index,
                "completed_requests_source": "telemetry",
                "successful_searches": index,
                "workload_failures": 0,
                "neural_searches": index,
                "completed_simulations": index * 64,
                "neural_inferences": index * 64,
                "no_inference_shortcuts": 0,
                "client_disposals": 0,
                "model_replacements": 0,
                "cache_evictions": 0,
                "cache_invalidation_failures": 0,
                "batches": 0,
                "batch_rounds": 0,
                "batch_successful_rounds": 0,
                "observed_max_batch": 0,
                "peak_search_workers": 2,
                "peak_inference_workers": 1,
                "peak_total_workers": 3,
                "multi_request_batches": 0,
                "cleanup_failures": 0,
                "workload_complete": index == 15,
                "telemetry": {
                    "session_id": "session-a",
                    "model_sha256": "a" * 64,
                    "workload": "brandubh-opening",
                },
            }
            for index in range(16)
        ],
    }
    report.update(overrides)
    return report


def test_warmup_window_is_excluded_by_timestamp():
    report = _schema3_report()
    assert mv.validate_report(report)["acceptance_ok"] is True
    # Only the warmup samples carry RSS: the acceptance window is unobservable.
    for sample in report["samples"]:
        if sample["timestamp_ms"] >= 60000:
            sample["process_rss_bytes"] = None
            sample["rss_unavailable_reason"] = "not sampled after warmup"
    report["unavailable_metrics"] = {"process_rss_bytes": "warmup-only RSS"}
    result = mv.validate_report(report)
    assert result["structural_ok"] is True
    assert result["acceptance_ok"] is False


def test_acceptance_window_must_be_complete():
    report = _schema3_report()
    for index, sample in enumerate(report["samples"]):
        sample["timestamp_ms"] = index * 7000
        sample["completed_requests"] = index
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    assert any(
        "ends before" in failure or "do not cover" in failure for failure in result["failures"]
    )

    report = _schema3_report()
    report["duration_ms"] = 160000
    assert mv.validate_report(report)["structural_ok"] is False


def test_per_metric_coverage_and_longest_gap_are_enforced():
    report = _schema3_report()
    for index, sample in enumerate(report["samples"]):
        if index not in (2, 10):
            sample.pop("js_heap_used_bytes")
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    assert any("js_heap_used_bytes coverage" in failure for failure in result["failures"])

    report = _schema3_report()
    for index, sample in enumerate(report["samples"]):
        if index not in (2, 10):
            sample.pop("js_heap_used_bytes")
    report["unavailable_metrics"] = {"js_heap_used_bytes": "sparse browser sampling"}
    result = mv.validate_report(report)
    assert result["structural_ok"] is True
    assert result["measurement_ok"] is False
    assert result["acceptance_ok"] is False

    report = _schema3_report()
    report["samples"] = report["samples"][:14]
    for index, sample in enumerate(report["samples"]):
        sample["timestamp_ms"] = [
            0,
            12000,
            24000,
            36000,
            48000,
            60000,
            72000,
            84000,
            96000,
            120000,
            132000,
            144000,
            156000,
            180000,
        ][index]
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    assert any("gap between usable observations" in failure for failure in result["failures"])


def test_worker_cache_and_wasm_coverage_policies():
    report = _schema3_report()
    for index, sample in enumerate(report["samples"]):
        if index not in (1, 9):
            sample.pop("workers")
    report["unavailable_metrics"] = {"workers": "worker telemetry was sparse"}
    result = mv.validate_report(report)
    assert result["measurement_ok"] is False
    assert any("workers coverage" in reason for reason in result["partial_reasons"])

    report = _schema3_report(features={"inference_cache": True})
    for sample in report["samples"]:
        sample.pop("cache_bytes")
        sample.pop("cache_entries")
    assert mv.validate_report(report)["structural_ok"] is False
    report["unavailable_metrics"] = {"cache_bytes": "cache counters unavailable"}
    result = mv.validate_report(report)
    assert result["structural_ok"] is True
    assert result["acceptance_ok"] is False

    report = _schema3_report()
    for sample in report["samples"]:
        sample.pop("wasm_heap_capacity_bytes")
    assert mv.validate_report(report)["structural_ok"] is False
    report["unavailable_metrics"] = {"wasm_heap_capacity_bytes": "not exposed"}
    assert mv.validate_report(report)["acceptance_ok"] is False


def test_lifecycle_events_must_be_observed_from_telemetry():
    report = _schema3_report()
    report["events_source"] = "manual"
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    assert any("live telemetry" in failure for failure in result["failures"])


def test_observation_window_boundary_gaps_are_enforced():
    # Sufficient overall coverage but the first usable JS-heap observation is
    # 24 s after the acceptance window starts (policy max gap is 12 s).
    report = _schema3_report()
    for sample in report["samples"]:
        if sample["timestamp_ms"] < 84000:
            sample.pop("js_heap_used_bytes")
    report["unavailable_metrics"] = {"js_heap_used_bytes": "late JS telemetry"}
    result = mv.validate_report(report)
    assert result["structural_ok"] is True
    assert result["measurement_ok"] is False
    assert any("js_heap_used_bytes has a" in reason for reason in result["partial_reasons"])

    # Same coverage, but the last usable observation is 24 s before the window end.
    report = _schema3_report()
    for sample in report["samples"]:
        if sample["timestamp_ms"] > 156000:
            sample.pop("js_heap_used_bytes")
    report["unavailable_metrics"] = {"js_heap_used_bytes": "early JS telemetry stop"}
    result = mv.validate_report(report)
    assert result["structural_ok"] is True
    assert result["measurement_ok"] is False
    assert any("js_heap_used_bytes has a" in reason for reason in result["partial_reasons"])


def test_boundary_gap_at_the_permitted_maximum_is_accepted():
    report = _schema3_report()
    next(sample for sample in report["samples"] if sample["timestamp_ms"] == 60000).pop(
        "js_heap_used_bytes"
    )
    # First usable JS heap is now exactly 12000 ms after the window start.
    result = mv.validate_report(report)
    assert result["structural_ok"] is True, result["failures"]
    assert result["measurement_ok"] is True, result["partial_reasons"]
    assert result["acceptance_ok"] is True


def test_cache_fill_is_bounded_by_the_cache_budget_not_growth_threshold():
    report = _schema3_report()
    for index, sample in enumerate(report["samples"]):
        sample["cache_bytes"] = 1024 + index * 512 * 1024
        sample["cache_entries"] = index * 100
    report["budgets"]["max_cache_bytes"] = 16 * 1024 * 1024
    result = mv.validate_report(report)
    assert result["structural_ok"] is True, result["failures"]
    assert result["acceptance_ok"] is True

    report["samples"][-1]["cache_bytes"] = 32 * 1024 * 1024
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    assert any("cache_bytes exceeded" in failure for failure in result["failures"])


def _sustained_report(neural_series=None):
    report = _schema3_report(profile="sustained-10m", duration_ms=600000)
    report["samples"] = []
    for index in range(12):
        report["samples"].append(
            {
                "timestamp_ms": index * 60000,
                "process_rss_bytes": 100 * 1024 * 1024 + index * 1024,
                "js_heap_used_bytes": 20 * 1024 * 1024,
                "wasm_heap_capacity_bytes": 32 * 1024 * 1024,
                "cache_entries": 10,
                "cache_bytes": 1000,
                "workers": 3,
                "os_processes": 9,
                "completed_requests": index,
                "completed_requests_source": "telemetry",
                "successful_searches": (
                    neural_series[index] if neural_series is not None else index
                ),
                "workload_failures": 0,
                "neural_searches": (neural_series[index] if neural_series is not None else index),
                "completed_simulations": index * 64,
                "neural_inferences": index * 64,
                "no_inference_shortcuts": 0,
                "client_disposals": 0,
                "model_replacements": 0,
                "cache_evictions": 0,
                "cache_invalidation_failures": 0,
                "batches": 0,
                "batch_rounds": 0,
                "batch_successful_rounds": 0,
                "observed_max_batch": 0,
                "peak_search_workers": 2,
                "peak_inference_workers": 1,
                "peak_total_workers": 3,
                "workload_complete": index == 11,
                "telemetry": {
                    "session_id": "session-a",
                    "model_sha256": "a" * 64,
                    "workload": "brandubh-opening",
                },
            }
        )
    report["workload_telemetry"].update(
        {
            "successful_searches": report["samples"][-1]["successful_searches"],
            "neural_searches": report["samples"][-1]["neural_searches"],
            "completed_simulations": report["samples"][-1]["completed_simulations"],
            "neural_inferences": report["samples"][-1]["neural_inferences"],
            "workload_complete": True,
            "workload_exit_status": 0,
        }
    )
    counters = {field: 0 for field in mv.WORKLOAD_COUNTERS}
    for field in mv.WORKLOAD_COUNTERS:
        values = [
            sample[field] for sample in report["samples"][1:] if type(sample.get(field)) is int
        ]
        if values:
            counters[field] = max(values)
    report["workload_telemetry"]["acceptance_window"].update(
        {
            "start_ms": 60000,
            "end_ms": 600000,
            "duration_ms": 540000,
            "counters": counters,
        }
    )
    final = report["workload_telemetry"]["final_session"]
    final["profile"] = report["profile"]
    report["completion_evidence"]["profile"] = report["profile"]
    report["completion_evidence"]["mode"] = mv.PROFILE_MODES[report["profile"]]
    final.update(
        {
            "recorded_at_ms": 660000,
            "counters": dict(counters),
            "workload_complete": True,
            "workload_exit_status": 0,
            "cleanup_complete": True,
        }
    )
    return report


def test_warmup_only_neural_activity_cannot_accept_sustained_profile():
    series = [0, 1, 2, 3, 4, 5, 5, 5, 5, 5, 5, 5]
    report = _sustained_report(series)
    result = mv.validate_report(report)
    assert result["structural_ok"] is True, result["failures"]
    assert result["acceptance_ok"] is False
    assert any("neural search activity" in reason for reason in result["partial_reasons"])


def test_workload_completion_consistency_and_cache_invalidation_are_required():
    report = _sustained_report()
    assert mv.validate_report(report)["acceptance_ok"] is True
    report["workload_telemetry"]["final_session"]["workload_complete"] = False
    assert mv.validate_report(report)["acceptance_ok"] is False

    report = _sustained_report()
    report["workload_telemetry"]["final_session"]["counters"]["cache_invalidation_failures"] = 1
    result = mv.validate_report(report)
    assert result["acceptance_ok"] is False
    assert any("cache" in reason.lower() for reason in result["partial_reasons"])

    report = _sustained_report()
    report["workload_telemetry"]["final_session"]["counters"]["successful_searches"] += 1
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    assert any("successful searches" in failure for failure in result["failures"])


def test_peak_worker_budget_uses_actual_peak_not_ordinary_samples():
    report = _schema3_report()
    assert mv.validate_report(report)["structural_ok"] is True
    report["workload_telemetry"]["peak_total_workers"] = 9
    report["workload_telemetry"]["final_session"]["counters"]["peak_total_workers"] = 9
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    assert any("peak worker" in failure for failure in result["failures"])


def test_peak_and_worker_classification_types_are_validated():
    report = _schema3_report()
    report["workload_telemetry"]["peak_search_workers"] = True
    result = mv.validate_report(report)
    assert result["structural_ok"] is False
    report = _schema3_report()
    report["samples"][4]["search_workers"] = -1
    result = mv.validate_report(report)
    assert result["structural_ok"] is False


def test_cleanup_failure_blocks_acceptance():
    report = _schema3_report()
    report["workload_telemetry"]["final_session"]["counters"]["cleanup_failures"] = 1
    result = mv.validate_report(report)
    assert result["acceptance_ok"] is False
    assert any("cleanup" in reason.lower() for reason in result["partial_reasons"])


def _phase6_profile():
    report = _report()
    report["warmup_ms"] = 60_000
    report["unavailable_metrics"] = {"wasm_heap_capacity_bytes": "not exposed by this fixture"}
    report["budgets"]["max_wasm_heap_capacity_bytes"] = None
    for index, sample in enumerate(report["samples"]):
        sample["successful_searches"] = index
        sample["wasm_heap_capacity_bytes"] = None
    return report


def test_phase6_distinguishes_unavailable_wasm_from_measurable_failure():
    report = _phase6_profile()
    result = mv.validate_phase6_sustained(report)
    assert result["status"] == "partial"
    assert result["failures"] == []
    assert result["blocked_reasons"]
    assert not result["acceptance_ok"]

    report["samples"][6]["js_heap_used_bytes"] *= 2
    measured = subprocess.run(
        [sys.executable, str(SPIKE / "memory_validation.py"), "-", "--phase6"],
        input=json.dumps(report),
        capture_output=True,
        text=True,
        check=False,
    )
    assert measured.returncode == 1
    result = json.loads(measured.stdout)
    assert any("growth threshold" in failure for failure in result["failures"])
    assert result["blocked_reasons"]


def test_phase6_elapsed_profiler_progress_requires_successful_computation():
    report = _phase6_profile()
    for index, sample in enumerate(report["samples"]):
        sample["completed_requests"] = index
        sample["successful_searches"] = 0
    result = mv.validate_phase6_sustained(report)
    assert result["status"] == "invalid"
    assert any("workload activity" in failure for failure in result["failures"])
