"""Outbound, leased training workers with isolated subprocesses and safe transfers.

The worker credential is read by the CLI from HNEFATAFL_WORKER_TOKEN. It is never
put in commands, URLs, training subprocess environments or progress messages.
"""

from __future__ import annotations

from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from typing import Any, Callable, Iterator
import urllib.error
import urllib.parse
import urllib.request
from uuid import uuid4

from .hyper_adaptation import COMPATIBLE_STATE_VERSIONS
from .training_parameters import validated_parameters


PROTOCOL_VERSION = 1
MAX_ARTIFACT_BYTES = 128 * 1024 * 1024
MAX_RESPONSE_BYTES = 4 * 1024 * 1024
# Upper bound for republishing a job's progress snapshot to the server. The
# training process refreshes its bounded heartbeat about once per second;
# forwarding that at the same cadence would multiply lease renewals for no
# visible benefit. A report that carries nothing new stays bounded: it forwards
# the child's liveness and freshness instead of its retained history.
PROGRESS_REPORT_SECONDS = 2.0
TOURNAMENT_PUBLICATION_RECOVERY_SECONDS = 60.0
_IDENTIFIER = re.compile(r"[0-9a-f]{32}\Z")
_TOKEN = re.compile(r"[A-Za-z0-9._~-]{16,512}\Z")
_BEST = re.compile(r"iteration-([0-9]{1,6})\.pt\Z")
_PRIVATE_KEYS = {
    "token",
    "lease_token",
    "output_dir",
    "registry_dir",
    "resume",
    "path",
    "checkpoint",
    "best_checkpoint",
    "inference_checkpoint",
}


class WorkerAPIError(RuntimeError):
    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status

    @property
    def retryable(self) -> bool:
        return self.status is None or self.status in {408, 429} or self.status >= 500


class _NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # urllib otherwise forwards bearer credentials to a redirected origin.
        return None


def safe_progress(value: Any) -> Any:
    """Remove worker paths/credentials without changing graph and metric values."""
    if isinstance(value, dict):
        return {
            key: validated_parameters(item) if key == "training_parameters" else safe_progress(item)
            for key, item in value.items()
            if isinstance(key, str) and key not in _PRIVATE_KEYS
        }
    if isinstance(value, list):
        return [safe_progress(item) for item in value]
    return value


def _read_json(path: Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except (OSError, UnicodeError, ValueError):
        return {}


def _write_private(path: Path, value: dict) -> None:
    temporary = path.with_name(f".{path.name}-{uuid4().hex}")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as output:
            json.dump(value, output, allow_nan=False)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def owned_job_directory(directory: Path, identifier: str) -> Path:
    """A server-issued identifier can only select a distinct local job directory."""
    if not _IDENTIFIER.fullmatch(identifier):
        raise ValueError("The server returned an invalid training job identifier")
    jobs = directory / "jobs"
    owned = jobs / identifier
    if jobs.is_symlink() or owned.is_symlink() or not owned.resolve().is_relative_to(directory):
        raise ValueError("The training job directory is not a safe local directory")
    owned.mkdir(parents=True, exist_ok=True, mode=0o700)
    return owned


@contextmanager
def worker_directory(path: Path) -> Iterator[Path]:
    """One supervisor owns a work directory, including restart recovery."""
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    path = path.resolve()
    with (path / ".worker.lock").open("a+b") as handle:
        if sys.platform != "win32":
            import fcntl

            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ValueError("Another remote worker already owns this work directory") from None
            try:
                yield path
            finally:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        else:
            import msvcrt

            handle.write(b"0")
            handle.flush()
            handle.seek(0)
            try:
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                raise ValueError("Another remote worker already owns this work directory") from None
            try:
                yield path
            finally:
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)


class WorkerAPI:
    def __init__(self, server: str, token: str, timeout: float = 20):
        parsed = urllib.parse.urlsplit(server)
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.hostname
            or parsed.username is not None
            or parsed.password is not None
            or parsed.query
            or parsed.fragment
        ):
            raise ValueError("Use an HTTP(S) server URL without credentials, query or fragment")
        if not _TOKEN.fullmatch(token):
            raise ValueError("HNEFATAFL_WORKER_TOKEN must contain a valid worker credential")
        self.server = server.rstrip("/")
        self.token = token
        self.timeout = timeout
        self.opener = urllib.request.build_opener(_NoRedirects())

    def redact(self, message: str, lease_token: str = "") -> str:
        for secret in (self.token, lease_token):
            if secret:
                message = message.replace(secret, "[redacted]")
        return message[:1000]

    def _request(self, request: urllib.request.Request):
        try:
            return self.opener.open(request, timeout=self.timeout)
        except urllib.error.HTTPError as error:
            message = f"Worker API request failed ({error.code})"
            if 300 <= error.code < 400:
                message = "Worker API redirects are disabled; use the final server URL"
            else:
                try:
                    detail = json.loads(error.read(16000)).get("detail")
                    if isinstance(detail, str):
                        message = detail
                except (OSError, ValueError, AttributeError):
                    pass
            raise WorkerAPIError(self.redact(message), error.code) from None
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            raise WorkerAPIError(self.redact(f"Worker API connection failed: {error}")) from None

    @staticmethod
    def _response(response) -> dict:
        try:
            content = response.read(MAX_RESPONSE_BYTES + 1)
        except (OSError, http.client.HTTPException) as error:
            raise WorkerAPIError("The worker API response was interrupted") from error
        if len(content) > MAX_RESPONSE_BYTES:
            raise WorkerAPIError("Worker API response exceeds the size limit")
        try:
            value = json.loads(content)
        except ValueError:
            raise WorkerAPIError("Worker API returned invalid JSON") from None
        if not isinstance(value, dict):
            raise WorkerAPIError("Worker API response must be an object")
        return value

    def request(self, route: str, payload: dict | None = None, *, method: str = "POST") -> dict:
        data = json.dumps(payload or {}, allow_nan=False).encode() if method != "GET" else None
        request = urllib.request.Request(
            self.server + route,
            data=data,
            method=method,
            headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"},
        )
        with self._request(request) as response:
            return self._response(response)

    def artifact(self, job_id: str, lease: str, kind: str, path: Path) -> dict:
        size = path.stat().st_size
        if not 0 < size <= MAX_ARTIFACT_BYTES:
            raise ValueError("Training artifacts must contain at most 128 MiB")
        boundary = "tafl-" + uuid4().hex
        prefix = (
            f'--{boundary}\r\nContent-Disposition: form-data; name="lease_token"\r\n\r\n'
            f"{lease}\r\n--{boundary}\r\n"
            'Content-Disposition: form-data; name="file"; filename="artifact.pt"\r\n'
            "Content-Type: application/octet-stream\r\n\r\n"
        ).encode()
        suffix = f"\r\n--{boundary}--\r\n".encode()

        def chunks():
            yield prefix
            with path.open("rb") as source:
                while chunk := source.read(1024 * 1024):
                    yield chunk
            yield suffix

        request = urllib.request.Request(
            f"{self.server}/api/worker/jobs/{job_id}/artifacts/{kind}",
            data=chunks(),
            method="POST",
            headers={
                "Authorization": f"Bearer {self.token}",
                "Content-Type": f"multipart/form-data; boundary={boundary}",
                "Content-Length": str(len(prefix) + size + len(suffix)),
            },
        )
        with self._request(request) as response:
            return self._response(response)

    def download_resume(self, job_id: str, lease: str, path: Path) -> None:
        self.download_checkpoint(f"/api/worker/jobs/{job_id}/resume", lease, path)

    def download_checkpoint(
        self,
        route: str,
        lease: str,
        path: Path,
        *,
        require_digest: bool = False,
        should_stop: Callable[[], bool] | None = None,
    ) -> None:
        request = urllib.request.Request(
            f"{self.server}{route}",
            headers={"Authorization": f"Bearer {self.token}", "X-Lease-Token": lease},
        )
        temporary = path.with_suffix(".download")
        digest = hashlib.sha256()
        try:
            with self._request(request) as response, temporary.open("wb") as output:
                expected = response.headers.get("X-Checkpoint-SHA256") if require_digest else None
                length = response.headers.get("Content-Length") if require_digest else None
                total = 0
                while True:
                    if should_stop and should_stop():
                        raise InterruptedError("Tournament checkpoint transfer cancelled")
                    try:
                        read = (
                            getattr(response, "read1", response.read)
                            if should_stop
                            else response.read
                        )
                        chunk = read(1024 * 1024)
                    except (OSError, http.client.HTTPException) as error:
                        raise WorkerAPIError("The checkpoint transfer was interrupted") from error
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_ARTIFACT_BYTES:
                        raise ValueError("Checkpoint exceeds the 128 MiB size limit")
                    if require_digest:
                        digest.update(chunk)
                    output.write(chunk)
                if length and length.isdecimal() and total != int(length):
                    raise WorkerAPIError("The checkpoint transfer ended early")
                if total == 0:
                    raise ValueError("Checkpoint is empty")
                if require_digest and digest.hexdigest() != expected:
                    raise ValueError("Tournament checkpoint failed digest validation")
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


@dataclass
class Lease:
    job: dict
    interval: float
    seconds: float


class JobRunner:
    def __init__(
        self,
        api: WorkerAPI,
        lease: Lease,
        directory: Path,
        stop: threading.Event,
        *,
        recover: bool = False,
    ):
        self.api = api
        self.job = lease.job
        self.directory = directory
        self.stop = stop
        self.interval = max(0.05, min(float(lease.interval), 30))
        # Progress is republished independently of the lease/heartbeat interval so
        # intermediate counters reach the server while a long phase runs. Each
        # report also renews the lease, which is harmless.
        self.progress_interval = min(self.interval, PROGRESS_REPORT_SECONDS)
        self.lease_seconds = max(1.0, float(lease.seconds))
        self.token = self.job["lease_token"]
        self.job_id = self.job["id"]
        self.recover = recover
        self.cancel = threading.Event()
        self.lost = threading.Event()
        self.report_stop = threading.Event()
        self.process: subprocess.Popen | None = None
        self.last_ack = time.monotonic()
        self.sequence = int(self.job.get("sequence", 0))
        self.history_sent = 0
        # The child revision whose full snapshot the server already holds. While it
        # is unchanged only the bounded liveness projection needs to travel.
        self.sent_revision: int | None = None
        # Identity of the log tail the server already holds, so an unchanged tail
        # is neither re-read nor retransmitted.
        self.log_key: tuple[int, int] | None = None
        # A server that merges partial snapshots advertises it on every report, so
        # an older server always keeps receiving complete ones.
        self.server_merges = False
        self.uploaded: dict[str, tuple[int, int]] = {}
        self.manifest_lock = threading.Lock()
        self.manifest: dict[str, Any] = {
            "job": self.job,
            "interval": self.interval,
            "lease_seconds": self.lease_seconds,
            "credential": hashlib.sha256(api.token.encode()).hexdigest(),
            "phase": "claimed",
        }
        self.error = ""

    def _save(self, **changes) -> None:
        with self.manifest_lock:
            updated = {**self.manifest, **changes}
            _write_private(self.directory / "lease.json", updated)
            self.manifest = updated

    def _log(self) -> str:
        """Bounded log tail; empty when the file has not changed since the last read.

        The server keeps the tail it already has, so an unchanged tail is neither
        re-read nor retransmitted.
        """
        path = self.directory / "worker.log"
        try:
            stat = path.stat()
        except OSError:
            return ""
        key = (stat.st_size, stat.st_mtime_ns)
        if key == self.log_key:
            return ""
        try:
            with path.open("rb") as log:
                log.seek(max(0, stat.st_size - 16000))
                text = self.api.redact(log.read().decode(errors="replace"), self.token)
        except OSError:
            return ""
        self.log_key = key
        return text

    def _report(self) -> None:
        pending = None
        while not self.report_stop.is_set():
            if self.stop.is_set():
                self.cancel.set()
                self._signal_child()
            if pending is None:
                pending, history_end, _ = self._progress_report()
            try:
                response = self.api.request(f"/api/worker/jobs/{self.job_id}/progress", pending)
                self.last_ack = time.monotonic()
                self.lease_seconds = float(response.get("lease_seconds", self.lease_seconds))
                self.sequence += 1
                self.history_sent = history_end
                self.sent_revision = self._reported_revision(pending)
                self.server_merges = bool(response.get("merge"))
                self._save(sequence=self.sequence)
                pending = None
                if response.get("cancel_requested"):
                    self.cancel.set()
                    self._signal_child()
            except WorkerAPIError as error:
                if not error.retryable or time.monotonic() - self.last_ack >= self.lease_seconds:
                    self.error = self.api.redact(str(error), self.token)
                    self.lost.set()
                    self.cancel.set()
                    self._signal_child()
                    return
            except (ValueError, OSError) as error:
                self.error = self.api.redact(str(error), self.token)
                self.lost.set()
                self.cancel.set()
                self._signal_child()
                return
            self.report_stop.wait(
                self.progress_interval if pending is None else min(2, self.interval)
            )

    def _progress_report(self, *, force_full: bool = False) -> tuple[dict, int, bool]:
        """Keep the original small-report contract; stream large history in chunks.

        A child snapshot that has not changed since the last acknowledged report
        travels as a bounded liveness projection instead of the retained history,
        metrics and logs. A server that advertises the merge (``merge`` in its
        reply) applies it over the snapshot it already holds, so no monitoring
        information is lost while a long phase runs; an older server keeps
        receiving complete snapshots.
        """
        from .training_monitoring import (
            heartbeat_projection,
            overlay_heartbeat,
            publication_age,
            read_heartbeat,
        )

        # Measured on the worker host, which is also the child's host, so it is a
        # trustworthy duration: the supervisor may stay connected while the child
        # stops publishing, and the server must not read that as a fresh child.
        child_age = publication_age(self.directory)
        heartbeat = read_heartbeat(self.directory)
        revision = heartbeat.get("revision") if isinstance(heartbeat, dict) else None
        if (
            not force_full
            and self.server_merges
            and isinstance(heartbeat, dict)
            and isinstance(revision, int)
            and revision == self.sent_revision
        ):
            progress = heartbeat_projection(heartbeat)
            if child_age is not None:
                progress["publication_age_seconds"] = child_age
            payload = {
                "lease_token": self.token,
                "sequence": self.sequence,
                "progress": progress,
                "logs": self._log(),
            }
            return payload, self.history_sent, False

        progress = safe_progress(
            overlay_heartbeat(
                _read_json(self.directory / "progress.json") or {"stage": "starting"},
                heartbeat,
            )
        )
        if child_age is not None:
            progress["publication_age_seconds"] = child_age
        history = progress.get("history", [])
        offset = None
        end = len(history)
        if (len(json.dumps(progress)) > 400_000 or len(history) > 2000) and history:
            offset = min(self.history_sent, len(history))
            chunk: list[dict] = []
            size = 0
            for point in history[offset : offset + 1000]:
                point_size = len(json.dumps(point))
                if chunk and size + point_size > 128_000:
                    break
                chunk.append(point)
                size += point_size
            progress["history"] = chunk
            end = offset + len(chunk)
        elif self.server_merges and end and self.history_sent >= end:
            # Every retained row already reached the server; keep the report small.
            progress.pop("history", None)
        payload = {
            "lease_token": self.token,
            "sequence": self.sequence,
            "progress": progress,
            "logs": self._log(),
        }
        if offset is not None:
            payload["history_offset"] = offset
        return payload, end, end < len(history)

    def _reported_revision(self, payload: dict) -> int | None:
        """The child revision a report describes, so an unchanged one stays bounded."""
        progress = payload.get("progress")
        revision = progress.get("revision") if isinstance(progress, dict) else None
        return revision if isinstance(revision, int) else None

    def _final_report(self) -> None:
        """Flush a short run's final metrics after the periodic reporter has stopped."""
        while True:
            # The last flush always carries the retained snapshot, so a publication
            # that raced the child's exit can never be missed.
            payload, history_end, more = self._progress_report(force_full=True)
            response = self._retry(
                lambda: self.api.request(f"/api/worker/jobs/{self.job_id}/progress", payload)
            )
            self.last_ack = time.monotonic()
            self.sequence += 1
            self.history_sent = history_end
            self.sent_revision = self._reported_revision(payload)
            self.server_merges = bool(response.get("merge"))
            self._save(sequence=self.sequence)
            if response.get("cancel_requested"):
                self.cancel.set()
            if not more:
                break

    def _retry(
        self,
        operation: Callable[[], Any],
        *,
        timeout: float | None = None,
        should_stop: Callable[[], bool] | None = None,
        wake_on: threading.Event | None = None,
    ) -> Any:
        delay = 0.5
        deadline = time.monotonic() + timeout if timeout is not None else None
        while not self.lost.is_set():
            if should_stop and should_stop():
                raise InterruptedError("Worker operation cancelled")
            try:
                return operation()
            except WorkerAPIError as error:
                if not error.retryable:
                    raise
                now = time.monotonic()
                if deadline is not None and now >= deadline:
                    raise
                if now - self.last_ack >= self.lease_seconds:
                    raise WorkerAPIError("The training lease could not be renewed") from None
                pause = delay if deadline is None else min(delay, deadline - now)
                if wake_on is not None:
                    wake_on.wait(pause)
                elif self.report_stop.wait(pause):
                    # Completion retries remain valid after heartbeat reporting stops.
                    time.sleep(pause)
                delay = min(delay * 2, 5)
        raise WorkerAPIError(self.error or "The training lease was lost", 409)

    def _upload(self, kind: str, source: Path) -> None:
        if source.is_symlink() or not source.resolve().is_relative_to(self.directory):
            raise ValueError("Training artifact is outside this job's directory")
        current = source.stat()
        if not 0 < current.st_size <= MAX_ARTIFACT_BYTES:
            raise ValueError("Training artifacts must contain at most 128 MiB")
        signature = (current.st_mtime_ns, current.st_size)
        if self.uploaded.get(kind) == signature:
            return
        temporary = self.directory / f".upload-{uuid4().hex}.pt"
        try:
            # Training atomically replaces checkpoints; retain the same inode/bytes
            # across HTTP retries even if the next iteration finishes meanwhile.
            with source.open("rb") as incoming, temporary.open("wb") as outgoing:
                shutil.copyfileobj(incoming, outgoing, length=1024 * 1024)
            self._retry(lambda: self.api.artifact(self.job_id, self.token, kind, temporary))
            self.uploaded[kind] = signature
        finally:
            temporary.unlink(missing_ok=True)

    def _artifacts(self, *, final: bool = False, completed: bool = False) -> None:
        checkpoint = self.directory / "last.pt"
        if checkpoint.is_file():
            self._upload("checkpoint", checkpoint)
        for path in sorted((self.directory / "best").glob("iteration-*.pt")):
            match = _BEST.fullmatch(path.name)
            if match:
                self._upload(f"best-{int(match.group(1))}", path)
        if final and completed:
            inference = self.directory / "inference.pt"
            if not inference.is_file():
                raise ValueError("Completed training did not produce an inference model")
            self._upload("inference", inference)

    def _signal_child(self) -> None:
        if self.process is None or self.process.poll() is not None:
            return
        try:
            if os.name == "posix":
                os.killpg(self.process.pid, signal.SIGTERM)
            else:
                self.process.terminate()
        except ProcessLookupError:
            pass

    def _reap(self) -> None:
        if self.process is None:
            return
        try:
            self.process.wait(timeout=30)
        except subprocess.TimeoutExpired:
            try:
                if os.name == "posix":
                    os.killpg(self.process.pid, signal.SIGKILL)
                else:
                    self.process.kill()
            except ProcessLookupError:
                pass
            self.process.wait(timeout=5)

    def _recover_process(self) -> None:
        previous = _read_json(self.directory / "lease.json")
        self.manifest.update(previous)
        self.sequence = int(previous.get("sequence", 0))
        pid = previous.get("pid")
        candidates = {pid} if isinstance(pid, int) and pid > 1 else set()
        if os.name == "posix" and Path("/proc").is_dir():
            # A hard kill can occur between Popen and persisting the child's PID.
            candidates.update(
                int(path.name) for path in Path("/proc").iterdir() if path.name.isdecimal()
            )

        def wait_for_exit(candidate: int, command: list[bytes], seconds: float) -> bool:
            path = Path(f"/proc/{candidate}")
            deadline = time.monotonic() + seconds
            while time.monotonic() < deadline:
                try:
                    if "State:\tZ" in (path / "status").read_text():
                        return True
                    if (path / "cmdline").read_bytes().split(b"\0") != command:
                        return True
                except OSError:
                    return True
                time.sleep(0.1)
            return False

        tournament = self.job.get("kind") == "tournament"
        for candidate in candidates:
            try:
                command = Path(f"/proc/{candidate}/cmdline").read_bytes().split(b"\0")
                config_index = command.index(b"--config")
                matches = (
                    b"hnefatafl.tournaments" if tournament else b"hnefatafl.cli"
                ) in command and command[config_index + 1] == str(
                    self.directory / "config.json"
                ).encode()
            except (OSError, ValueError, IndexError):
                continue
            if not matches:
                continue
            # Only a matching owned configuration identifies a child; PID reuse
            # must never terminate another process.
            try:
                if tournament:
                    os.kill(candidate, signal.SIGTERM)
                else:
                    os.killpg(candidate, signal.SIGTERM)
            except ProcessLookupError:
                continue
            if not wait_for_exit(candidate, command, 30):
                try:
                    os.killpg(candidate, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                if tournament and not wait_for_exit(candidate, command, 5):
                    raise TimeoutError("The recovered tournament executor did not stop")

    def run(self) -> dict:
        reporter = threading.Thread(target=self._report, daemon=True)
        status = "failed"
        try:
            self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
            if self.recover:
                self._recover_process()
                if self.manifest.get("phase") == "finishing":
                    # The earlier finish may have committed before its response was lost.
                    status = self.manifest.get("status", "failed")
                    payload = {"lease_token": self.token, "status": status}
                    if self.manifest.get("error"):
                        payload["error"] = self.manifest["error"]
                    reply = self._retry(
                        lambda: self.api.request(f"/api/worker/jobs/{self.job_id}/finish", payload)
                    )
                    status = self._finished_status(reply, status)
                    self._save(phase="finished", status=status)
                    return {"id": self.job_id, "status": status}
            else:
                self._save()
            reporter.start()
            if not self.recover:
                config = {
                    key: value
                    for key, value in self.job["config"].items()
                    if key not in {"output_dir", "registry_dir", "resume"}
                }
                config.update(
                    output_dir=str(self.directory), registry_dir=str(self.directory / "models")
                )
                if config.get("optimizer") == "adamw_schedulefree":
                    from .training import normalize_config
                    from .training_optimizers import (
                        SCHEDULE_FREE_DEPENDENCY_ERROR,
                        schedule_free_available,
                    )

                    normalize_config(config)
                    if not schedule_free_available():
                        raise ValueError(SCHEDULE_FREE_DEPENDENCY_ERROR)
                if self.job.get("resume_available"):
                    source = self.directory / "resume.pt"
                    self._retry(lambda: self.api.download_resume(self.job_id, self.token, source))
                    config["resume"] = str(source)
                configuration = self.directory / "config.json"
                _write_private(configuration, config)
                environment = dict(os.environ)
                environment.pop("HNEFATAFL_WORKER_TOKEN", None)
                with (self.directory / "worker.log").open("ab") as log:
                    self.process = subprocess.Popen(
                        [
                            sys.executable,
                            "-m",
                            "hnefatafl.cli",
                            "train",
                            "--config",
                            str(configuration),
                        ],
                        stdout=log,
                        stderr=subprocess.STDOUT,
                        env=environment,
                        start_new_session=os.name == "posix",
                    )
                self._save(pid=self.process.pid, phase="running")
                signalled = False
                stopped_at = None
                while self.process.poll() is None:
                    if self.stop.is_set() or self.cancel.is_set() or self.lost.is_set():
                        if not signalled:
                            self._signal_child()
                            signalled = True
                            stopped_at = time.monotonic()
                        elif stopped_at is not None and time.monotonic() - stopped_at > 30:
                            self._reap()
                    elif not self.lost.is_set():
                        self._artifacts()
                    self.cancel.wait(0.25)
                self._reap()
            result = _read_json(self.directory / "result.json")
            if self.stop.is_set() or self.cancel.is_set():
                status = "cancelled"
            elif result.get("status") == "completed":
                status = "completed"
            elif result.get("status") == "cancelled":
                status = "cancelled"
            else:
                self.error = (
                    "The remote supervisor restarted before this run finished. Resume its checkpoint."
                    if self.recover
                    else "The training process failed. Inspect its retained worker log."
                )
            if not self.lost.is_set():
                self._artifacts(final=True, completed=status == "completed")
        except Exception as error:
            status = "failed"
            self.error = self.api.redact(str(error), self.token)
            self._signal_child()
            self._reap()
        finally:
            self.report_stop.set()
            if reporter.is_alive():
                reporter.join(timeout=self.api.timeout + 2)
                if reporter.is_alive():
                    self.error = "The training progress request did not stop before completion"
                    self.lost.set()
        if self.lost.is_set():
            self._save(phase="abandoned", error=self.error)
            return {"id": self.job_id, "status": "failed", "error": self.error}
        try:
            self._final_report()
            if self.cancel.is_set():
                status = "cancelled"
        except Exception as error:
            self.error = self.api.redact(str(error), self.token)
            self._save(phase="abandoned", error=self.error)
            return {"id": self.job_id, "status": "failed", "error": self.error}
        self._save(phase="finishing", status=status, error=self.error)
        try:
            payload = {"lease_token": self.token, "status": status}
            if self.error:
                payload["error"] = self.error
            reply = self._retry(
                lambda: self.api.request(f"/api/worker/jobs/{self.job_id}/finish", payload)
            )
            status = self._finished_status(reply, status)
            self._save(phase="finished", status=status)
        except Exception as error:
            self.error = self.api.redact(str(error), self.token)
            self._save(phase="finishing", error=self.error)
            return {"id": self.job_id, "status": "failed", "error": self.error}
        return {"id": self.job_id, "status": status}

    @staticmethod
    def _finished_status(reply: dict, requested: str) -> str:
        status = reply.get("status", requested)
        if not isinstance(status, str) or status not in {"completed", "cancelled", "failed"}:
            raise ValueError("The server returned an invalid training completion status")
        return status


class TournamentRunner(JobRunner):
    """Supervise the tournament child within one exclusive worker lease."""

    _publication_deadline: float | None = None

    def _publish_tournament(self, snapshot: tuple[dict, int] | None = None) -> tuple[bool, int]:
        from .remote_tournaments import REPORT_GAMES, TournamentReport

        pending = self.manifest.get("pending_tournament_report")
        if pending is None:
            pending = self._prepare_tournament_report(
                REPORT_GAMES,
                TournamentReport.model_fields.keys(),
                snapshot if snapshot is not None else self._tournament_snapshot(),
            )
            self._save(pending_tournament_report=pending)
        payload = pending["payload"]
        reply = self.api.request(f"/api/worker/tournaments/{self.job_id}/report", payload)
        self.last_ack = time.monotonic()
        sequence = payload["sequence"] + 1
        self._save(
            sequence=sequence,
            tournament_offset=pending["end_offset"],
            pending_tournament_report=None,
        )
        self.sequence = sequence
        if reply.get("cancel_requested"):
            self.cancel.set()
        return self.cancel.is_set(), len(payload["games"])

    def _tournament_snapshot(self, *, stopped: bool = False) -> tuple[dict, int]:
        progress = _read_json(self.directory / "progress.json")
        offset = self.manifest.get("tournament_offset", 0)
        version = self.manifest.get("tournament_spool_version")
        if version not in (1, None):
            raise ValueError("Unsupported tournament result spool version")
        if "spool_offset" in progress:
            boundary = progress["spool_offset"]
            if (
                type(boundary) is not int
                or boundary < offset
                or (boundary and progress.get("execution") is None)
            ):
                raise ValueError("Invalid tournament result spool boundary")
            return progress, boundary
        if version == 1:
            if progress or offset:
                raise ValueError("Missing tournament result spool boundary")
        elif stopped and progress.get("execution") is not None:
            # Retained legacy executors had no boundary. Once stopped, no
            # more records can arrive, and the effective execution is fixed
            # for all their complete records.
            with (self.directory / "games.jsonl").open("rb") as stream:
                stream.seek(offset)
                while stream.readline().endswith(b"\n"):
                    offset = stream.tell()
        return progress, offset

    def _prepare_tournament_report(self, limit: int, fields, snapshot: tuple[dict, int]) -> dict:
        progress, boundary = snapshot
        offset = self.manifest.get("tournament_offset", 0)
        if offset > boundary:
            raise ValueError("Tournament result spool precedes an acknowledged report")
        games = []
        if offset < boundary:
            with (self.directory / "games.jsonl").open("rb") as stream:
                stream.seek(offset)
                for _ in range(limit):
                    if offset == boundary:
                        break
                    line = stream.readline(boundary - offset)
                    if not line.endswith(b"\n"):
                        raise ValueError(
                            "Incomplete record within the tournament result spool boundary"
                        )
                    games.append(json.loads(line))
                    offset = stream.tell()
        payload = {
            **{key: progress[key] for key in fields & progress.keys()},
            "lease_token": self.token,
            "sequence": self.sequence,
            "games": games,
        }
        return {"payload": payload, "end_offset": offset}

    def _drain_tournament(self) -> None:
        if self.manifest.get("pending_tournament_report") is not None:
            self._exchange_final(self._publish_tournament)
        snapshot = self._tournament_snapshot(stopped=True)
        # Send the final metadata even if a pending report acknowledged every
        # game. Every fresh report advances toward the fixed byte boundary or
        # acknowledges that we have reached it.
        while True:
            self._exchange_final(lambda: self._publish_tournament(snapshot))
            if self.manifest["tournament_offset"] == snapshot[1]:
                return

    def _renew_tournament(self) -> None:
        interval = min(self.interval, self.lease_seconds / 3)
        while not self.report_stop.is_set():
            delay = interval
            try:
                reply = self._renew_request()
            except WorkerAPIError as error:
                if not error.retryable or time.monotonic() - self.last_ack >= self.lease_seconds:
                    self.error = self._tournament_diagnostic(error)
                    self.lost.set()
                    self.cancel.set()
                    return
                delay = min(interval, 0.5)
            else:
                self.last_ack = time.monotonic()
                if reply.get("terminal"):
                    return
            self.report_stop.wait(delay)

    def _renew_request(self) -> dict:
        reply = self.api.request(
            f"/api/worker/tournaments/{self.job_id}/renew", {"lease_token": self.token}
        )
        if reply.get("cancel_requested"):
            self.cancel.set()
        return reply

    def _exchange(self, operation: Callable[[], Any], *, cancellable: bool = False) -> Any:
        return self._retry(
            operation,
            timeout=self.lease_seconds,
            should_stop=self._transfer_stopped if cancellable else None,
        )

    def _exchange_final(self, operation: Callable[[], Any]) -> Any:
        deadline = self._publication_deadline
        if deadline is None:
            try:
                return self._exchange(operation)
            except WorkerAPIError as error:
                if not error.retryable or self.stop.is_set() or self.lost.is_set():
                    raise
                # The runner keeps its slot and lease renewal during one extra
                # window shared by every remaining report and finish request.
                deadline = time.monotonic() + min(
                    self.lease_seconds, TOURNAMENT_PUBLICATION_RECOVERY_SECONDS
                )
                self._publication_deadline = deadline
                self._save(publication_error=self._tournament_diagnostic(error))

        def attempt():
            if self.stop.is_set():
                raise InterruptedError("Worker stopped during final tournament publication")
            if time.monotonic() >= deadline:
                raise InterruptedError("The final tournament publication recovery deadline expired")
            return operation()

        return self._retry(attempt, timeout=deadline - time.monotonic(), wake_on=self.stop)

    def _tournament_diagnostic(self, error: Exception) -> str:
        message = str(error).replace(str(self.directory), "[worker directory]")
        if isinstance(error, InterruptedError) and (
            earlier := self.manifest.get("publication_error")
        ):
            message = f"{message}. Last publication error: {earlier}"
        return self.api.redact(message, self.token)

    def _publication_failed(self, error: Exception) -> dict:
        message = self._tournament_diagnostic(error)
        retryable = not isinstance(error, WorkerAPIError) or error.retryable
        phase = self.manifest.get("phase")
        if not retryable:
            phase = "abandoned"
        elif phase != "finishing":
            phase = "reporting"
        # A finishing manifest already holds the outcome sent over the wire.
        # Keep it even when the lease is lost or the server rejects the request.
        self._save(phase=phase, publication_error=message)
        return {
            "id": self.job_id,
            "status": "failed",
            "error": message,
            "publication_pending": retryable,
        }

    def _finish_tournament(self) -> str:
        payload = {"lease_token": self.token, "status": self.manifest["status"]}

        def submit() -> str:
            reply = self.api.request(f"/api/worker/tournaments/{self.job_id}/finish", payload)
            try:
                return self._finished_status(reply, "")
            except ValueError:
                raise WorkerAPIError(
                    "The tournament completion acknowledgement was invalid"
                ) from None

        status = self._exchange_final(submit)
        self._save(phase="finished", status=status, publication_error=None)
        return status

    def _transfer_stopped(self) -> bool:
        return self.stop.is_set() or self.cancel.is_set() or self.lost.is_set()

    def _signal_child(self) -> None:
        if self.process is not None and self.process.poll() is None:
            # The executor signals its search actors after draining completed
            # games. The hard-kill escalation still covers the whole group.
            try:
                self.process.terminate()
            except ProcessLookupError:
                pass

    def _start_tournament(self, checkpoints: list[Path]) -> bool:
        from .tournament_execution import execution_settings

        config = dict(self.job["config"])
        execution_settings(config)
        directory = self.directory
        players = []
        held: dict[str, Path] = {}
        for player in config["players"]:
            player = dict(player)
            if model_id := player.get("model_id"):
                if not re.fullmatch(r"[0-9a-f]{24}", model_id):
                    raise ValueError("Invalid tournament model identity")
                if model_id not in held:
                    path = directory / f"{model_id}.pt"
                    checkpoints.append(path)
                    self._exchange(
                        lambda: self.api.download_checkpoint(
                            f"/api/worker/tournaments/{self.job_id}/models/{model_id}",
                            self.token,
                            path,
                            require_digest=True,
                            should_stop=self._transfer_stopped,
                        ),
                        cancellable=True,
                    )
                    held[model_id] = path
                player["model_path"] = str(held[model_id])
            players.append(player)
        if self.stop.is_set() or self.cancel.is_set():
            return False
        config["players"] = players
        configuration = directory / "config.json"
        _write_private(configuration, config)
        self._save(tournament_spool_version=1)
        environment = dict(os.environ)
        environment.pop("HNEFATAFL_WORKER_TOKEN", None)
        with (directory / "worker.log").open("ab") as log:
            self.process = subprocess.Popen(
                [sys.executable, "-m", "hnefatafl.tournaments", "--config", str(configuration)],
                stdout=log,
                stderr=subprocess.STDOUT,
                env=environment,
                start_new_session=os.name == "posix",
            )
        self._save(pid=self.process.pid, phase="running")
        return True

    def run(self) -> dict:
        status = "failed"
        checkpoints: list[Path] = []
        renewal = threading.Thread(
            target=self._renew_tournament, name="tournament-lease", daemon=True
        )
        renewal.start()
        try:
            if self.recover:
                self._recover_process()
            if self.manifest.get("phase") == "finishing":
                if "tournament_final_reported" not in self.manifest and not self._exchange_final(
                    self._renew_request
                ).get("terminal"):
                    # Older manifests can predate the final spool boundary.
                    self._drain_tournament()
                    self._save(tournament_final_reported=True)
            else:
                started = False
                if not self.recover:
                    cancelled, _ = self._exchange(self._publish_tournament)
                    if not cancelled and not self.stop.is_set():
                        try:
                            started = self._start_tournament(checkpoints)
                        except InterruptedError:
                            if not self._transfer_stopped():
                                raise
                        except WorkerAPIError as error:
                            # A transfer rejected just after the operator cancels
                            # may beat the next periodic renewal to the worker.
                            if error.status != 409 or not self._renew_request().get(
                                "cancel_requested"
                            ):
                                raise
                if started:
                    next_report = time.monotonic()
                    assert self.process is not None
                    while self.process.poll() is None:
                        if self.cancel.is_set() or self.stop.is_set():
                            self._signal_child()
                            break
                        now = time.monotonic()
                        if now >= next_report:
                            try:
                                self._publish_tournament()
                            except WorkerAPIError as error:
                                if not error.retryable or now - self.last_ack >= self.lease_seconds:
                                    raise
                            next_report = now + self.progress_interval
                        self.cancel.wait(0.25)
                    self._reap()
                self._drain_tournament()
                result = _read_json(self.directory / "result.json")
                if result.get("status") == "failed":
                    status = "failed"
                elif self.stop.is_set() or self.cancel.is_set():
                    status = "cancelled"
                elif result.get("status") in {"completed", "cancelled"}:
                    status = result["status"]
                self._save(phase="finishing", status=status, tournament_final_reported=True)
            status = self._finish_tournament()
        except Exception as error:
            self._signal_child()
            self._reap()
            authority_denied = isinstance(error, WorkerAPIError) and error.status in (
                401,
                403,
                404,
                409,
            )
            if self.manifest.get("phase") == "finishing" or authority_denied:
                return self._publication_failed(error)
            if (
                self.manifest.get("pending_tournament_report") is not None
                or self._publication_deadline is not None
            ) and (not isinstance(error, WorkerAPIError) or error.retryable):
                return self._publication_failed(error)
            message = self._tournament_diagnostic(error)
            # A local execution or permanent report failure can settle as
            # failed. Journal that request before sending it, too.
            self._save(
                phase="finishing", status="failed", tournament_final_reported=False, error=message
            )
            try:
                status = self._finish_tournament()
            except Exception as publication_error:
                return self._publication_failed(publication_error)
            return {"id": self.job_id, "status": status, "error": message}
        finally:
            self.report_stop.set()
            renewal.join(timeout=self.api.timeout + 1)
            if self.recover:
                checkpoints.extend(self.directory.glob("*.pt"))
            for checkpoint in checkpoints:
                checkpoint.unlink(missing_ok=True)
        return {"id": self.job_id, "status": status}


def _runner(
    api, lease: Lease, directory: Path, stop: threading.Event, *, recover=False
) -> JobRunner:
    runner = TournamentRunner if lease.job.get("kind") == "tournament" else JobRunner
    return runner(api, lease, directory, stop, recover=recover)


def run_worker(
    server: str,
    token: str,
    work_dir: str | Path,
    *,
    concurrency: int = 1,
    once: bool = False,
    max_jobs: int | None = None,
    should_stop: threading.Event | None = None,
    emit: Callable[[dict], None] | None = None,
) -> dict:
    if type(concurrency) is not int or not 1 <= concurrency <= 16:
        raise ValueError("Worker concurrency must be an integer between 1 and 16")
    if max_jobs is not None and (type(max_jobs) is not int or max_jobs < 1):
        raise ValueError("--max-jobs must be a positive integer")
    api = WorkerAPI(server, token)
    stop = should_stop or threading.Event()
    emit = emit or (lambda event: print(json.dumps(event, allow_nan=False), flush=True))
    from .models import device_info

    from .versioning import application_metadata
    from .training_optimizers import schedule_free_available

    capabilities = {
        "protocol_version": PROTOCOL_VERSION,
        "ai_tournaments": True,
        "ai_tournament_protocol": 2,
        **application_metadata(),
        **device_info(),
        "schedule_free_adamw": schedule_free_available(),
        # Advertised so a server never offers an adaptation-enabled job to a
        # worker whose training binary cannot run the controller.
        "hyper_adaptation": True,
        # A worker that predates Champion support rejects that evaluation
        # opponent with the controller, so it advertises the narrower capability
        # separately and is never offered a Champion-adapted job.
        "hyper_adaptation_champion": True,
        # The persistent, Champion-aware controller keeps the learned predictors
        # and dwell counters across promotions. A worker that only advertises the
        # earlier reset-based Champion controller is not offered such a job.
        "hyper_adaptation_champion_transition": True,
        # The controller state schema versions this worker can read. A resume
        # checkpoint with a newer version is never offered, so this worker's
        # migration cannot silently discard the learned predictors.
        "hyper_adaptation_state_versions": list(COMPATIBLE_STATE_VERSIONS),
        # The iteration-based minimum dwell (adaptation_min_dwell_iterations).
        # Older adapted workers reject the field, so it is advertised separately.
        "hyper_adaptation_iteration_dwell": True,
    }
    results: list[dict] = []
    with (
        worker_directory(Path(work_dir)) as directory,
        ThreadPoolExecutor(max_workers=concurrency) as pool,
    ):
        futures: dict[Future, JobRunner] = {}
        count = 0
        next_heartbeat = 0.0
        interval = 10.0
        limit = concurrency
        fingerprint = hashlib.sha256(token.encode()).hexdigest()
        for path in sorted((directory / "jobs").glob("*/lease.json")):
            saved = _read_json(path)
            job = saved.get("job", {})
            if not _IDENTIFIER.fullmatch(str(job.get("id", ""))) or not _TOKEN.fullmatch(
                str(job.get("lease_token", ""))
            ):
                continue
            owned = owned_job_directory(directory, job["id"])
            if path.parent != owned or saved.get("phase") == "finished":
                continue
            runner = _runner(
                api,
                Lease(job, saved.get("interval", 10), saved.get("lease_seconds", 120)),
                path.parent,
                stop,
                recover=True,
            )
            if saved.get("credential") != fingerprint or saved.get("phase") == "abandoned":
                # Credential rotation cannot leave the old supervisor's children
                # running. No requests are made using the previous credential.
                runner._recover_process()
                runner._save(
                    phase="abandoned", error="The worker credential changed or its lease was lost"
                )
                continue
            futures[pool.submit(runner.run)] = runner
            count += 1
        pending_path = directory / "pending-claim.json"
        saved_pending = _read_json(pending_path)
        claim_id = (
            saved_pending.get("request_id")
            if saved_pending.get("credential") == fingerprint
            else None
        )
        try:
            while True:
                for future, runner in list(futures.items()):
                    if future.done():
                        result = future.result()
                        results.append(result)
                        emit({"event": "job_finished", **result})
                        del futures[future]
                if stop.is_set() and not futures:
                    break
                if max_jobs is not None and count >= max_jobs and not futures:
                    break
                now = time.monotonic()
                if now >= next_heartbeat:
                    try:
                        response = api.request(
                            "/api/worker/heartbeat", {"capabilities": capabilities}
                        )
                        interval = max(0.25, min(float(response.get("heartbeat_interval", 10)), 30))
                        capacity = response.get("worker", {}).get("capacity", concurrency)
                        limit = min(concurrency, capacity) if type(capacity) is int else concurrency
                        next_heartbeat = now + interval
                    except WorkerAPIError as error:
                        if not error.retryable:
                            raise
                        next_heartbeat = now + min(interval, 2)
                        stop.wait(0.5)
                        continue
                if (
                    not stop.is_set()
                    and len(futures) < limit
                    and not any(
                        runner.job.get("kind") == "tournament" for runner in futures.values()
                    )
                    and (max_jobs is None or count < max_jobs)
                ):
                    if not claim_id:
                        claim_id = uuid4().hex
                        _write_private(
                            pending_path, {"request_id": claim_id, "credential": fingerprint}
                        )
                    try:
                        response = api.request("/api/worker/claim", {"request_id": claim_id})
                        job = response.get("job")
                        if job is None:
                            pending_path.unlink(missing_ok=True)
                            claim_id = None
                            if once and not futures:
                                break
                        else:
                            if (
                                not isinstance(job, dict)
                                or not _IDENTIFIER.fullmatch(str(job.get("id", "")))
                                or not _TOKEN.fullmatch(str(job.get("lease_token", "")))
                                or job.get("kind") not in {"train", "tournament"}
                                or not isinstance(job.get("config"), dict)
                            ):
                                raise ValueError("The server returned an invalid training lease")
                            owned = owned_job_directory(directory, job["id"])
                            duplicate = next(
                                (
                                    runner
                                    for runner in futures.values()
                                    if runner.job_id == job["id"]
                                ),
                                None,
                            )
                            if duplicate:
                                if duplicate.token != job["lease_token"]:
                                    raise ValueError(
                                        "The server replaced an already active training lease"
                                    )
                                pending_path.unlink(missing_ok=True)
                                claim_id = None
                                continue
                            runner = _runner(
                                api,
                                Lease(
                                    job,
                                    response.get("heartbeat_interval", interval),
                                    response.get("lease_seconds", 120),
                                ),
                                owned,
                                stop,
                            )
                            runner._save()
                            futures[pool.submit(runner.run)] = runner
                            count += 1
                            pending_path.unlink(missing_ok=True)
                            claim_id = None
                            emit({"event": "job_claimed", "id": job["id"]})
                            continue
                    except WorkerAPIError as error:
                        if error.status == 409:
                            # An interrupted claim can outlive its lease. Its
                            # assignment stays terminal; use a new claim nonce.
                            pending_path.unlink(missing_ok=True)
                            claim_id = None
                            continue
                        if not error.retryable:
                            raise
                stop.wait(min(interval, 1))
        finally:
            stop.set()
            for future, runner in list(futures.items()):
                runner.cancel.set()
                runner._signal_child()
            for future in list(futures):
                result = future.result()
                results.append(result)
                emit({"event": "job_finished", **result})
    return {"status": "stopped", "jobs": results}
