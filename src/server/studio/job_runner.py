"""Subprocess tree supervision (RT-06) and in-memory async SSE broker for IMAGEX Studio jobs.

Ensures zero orphaned child/grandchild processes (ffmpeg, chromium_headless_shell, ONNX workers)
on cancel or server shutdown:
- Windows: Win32 Job Objects with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE via ctypes.windll.kernel32
  and CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP creation flags.
- POSIX (Linux/macOS): start_new_session=True + os.killpg(pgid, SIGTERM/SIGKILL).
"""
from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import logging
import os
import signal
import subprocess
import sys
import threading
import time
from typing import Any

logger = logging.getLogger(__name__)

CREATE_NO_WINDOW = 0x08000000
CREATE_NEW_PROCESS_GROUP = 0x00000200
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x00000800
JobObjectExtendedLimitInformation = 9

TERMINAL_JOB_EVENTS = frozenset({"completed", "failed", "cancelled"})


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


class WinJobObject:
    """Windows Job Object wrapper guaranteeing automatic termination of the entire process tree."""

    def __init__(self) -> None:
        self._handle: int | None = None
        if sys.platform == "win32":
            import ctypes
            from ctypes import wintypes

            kernel32 = ctypes.windll.kernel32
            hjob = kernel32.CreateJobObjectW(None, None)
            if not hjob:
                raise OSError("CreateJobObjectW failed")

            class IO_COUNTERS(ctypes.Structure):
                _fields_ = [
                    ("ReadOperationCount", ctypes.c_uint64),
                    ("WriteOperationCount", ctypes.c_uint64),
                    ("OtherOperationCount", ctypes.c_uint64),
                    ("ReadTransferCount", ctypes.c_uint64),
                    ("WriteTransferCount", ctypes.c_uint64),
                    ("OtherTransferCount", ctypes.c_uint64),
                ]

            class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
                _fields_ = [
                    ("PerProcessUserTimeLimit", ctypes.c_int64),
                    ("PerJobUserTimeLimit", ctypes.c_int64),
                    ("LimitFlags", wintypes.DWORD),
                    ("MinimumWorkingSetSize", ctypes.c_size_t),
                    ("MaximumWorkingSetSize", ctypes.c_size_t),
                    ("ActiveProcessLimit", wintypes.DWORD),
                    ("Affinity", ctypes.c_size_t),
                    ("PriorityClass", wintypes.DWORD),
                    ("SchedulingClass", wintypes.DWORD),
                ]

            class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
                _fields_ = [
                    ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
                    ("IoInfo", IO_COUNTERS),
                    ("ProcessMemoryLimit", ctypes.c_size_t),
                    ("JobMemoryLimit", ctypes.c_size_t),
                    ("PeakProcessMemoryUsed", ctypes.c_size_t),
                    ("PeakJobMemoryUsed", ctypes.c_size_t),
                ]

            info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
            info.BasicLimitInformation.LimitFlags = (
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK
            )
            ok = kernel32.SetInformationJobObject(
                hjob,
                JobObjectExtendedLimitInformation,
                ctypes.byref(info),
                ctypes.sizeof(info),
            )
            if not ok:
                kernel32.CloseHandle(hjob)
                raise OSError("SetInformationJobObject failed")
            self._handle = int(hjob)

    @property
    def is_active(self) -> bool:
        return self._handle is not None

    def assign(self, proc: subprocess.Popen[Any]) -> None:
        if sys.platform == "win32" and self._handle is not None:
            import ctypes

            kernel32 = ctypes.windll.kernel32
            proc_handle = int(getattr(proc, "_handle", 0))
            if proc_handle:
                kernel32.AssignProcessToJobObject(self._handle, proc_handle)

    def terminate_all(self, exit_code: int = 1) -> None:
        if sys.platform == "win32" and self._handle is not None:
            import ctypes

            kernel32 = ctypes.windll.kernel32
            try:
                kernel32.TerminateJobObject(self._handle, int(exit_code))
            finally:
                kernel32.CloseHandle(self._handle)
                self._handle = None


@dataclass
class StudioJobRecord:
    job_id: str
    status: str = "queued"
    progress: float = 0.0
    pid: int | None = None
    pgid: int | None = None
    process: subprocess.Popen[Any] | None = None
    job_object: WinJobObject | None = None
    created_at: str = field(default_factory=_utc_now_iso)
    finished_at: str | None = None
    error: str | None = None


@dataclass(frozen=True)
class StudioSSEEvent:
    event_id: int
    event_type: str
    data: dict[str, Any]

    def format_sse(self) -> str:
        payload = json.dumps(self.data, ensure_ascii=False, separators=(",", ":"))
        return f"id: {self.event_id}\nevent: {self.event_type}\ndata: {payload}\n\n"


class StudioJobRunner:
    """Manages Studio background subprocesses and real-time SSE job event streaming."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._jobs: dict[str, StudioJobRecord] = {}
        self._global_win_job: WinJobObject | None = None
        if sys.platform == "win32":
            try:
                self._global_win_job = WinJobObject()
            except OSError as exc:
                logger.warning("Could not initialize global WinJobObject: %s", exc)

        self._event_seq = 0
        self._event_history: dict[str, list[StudioSSEEvent]] = {}
        self._subscribers: dict[str, set[tuple[asyncio.AbstractEventLoop, asyncio.Queue[StudioSSEEvent]]]] = {}

    def start_subprocess(
        self,
        job_id: str,
        cmd: Sequence[str],
        *,
        cwd: str | os.PathLike[str] | None = None,
        env: Mapping[str, str] | None = None,
        stdin: Any = subprocess.PIPE,
        stdout: Any = subprocess.PIPE,
        stderr: Any = subprocess.PIPE,
    ) -> subprocess.Popen[Any]:
        """Launch a subprocess attached to a kill-on-close Job Object (Win) or POSIX process group."""
        if not job_id or not isinstance(job_id, str):
            raise ValueError("job_id must be a non-empty string")
        cmd_list = [str(part) for part in cmd]
        if not cmd_list:
            raise ValueError("cmd must not be empty")

        popen_kwargs: dict[str, Any] = {
            "cwd": str(cwd) if cwd is not None else None,
            "env": dict(env) if env is not None else None,
            "stdin": stdin,
            "stdout": stdout,
            "stderr": stderr,
            "shell": False,
        }

        job_obj: WinJobObject | None = None
        if sys.platform == "win32":
            popen_kwargs["creationflags"] = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
            try:
                job_obj = WinJobObject()
            except OSError as exc:
                logger.warning("Could not create per-job WinJobObject for %s: %s", job_id, exc)
        else:
            popen_kwargs["start_new_session"] = True

        proc = subprocess.Popen(cmd_list, **popen_kwargs)

        pgid: int | None = None
        if sys.platform == "win32":
            if self._global_win_job is not None:
                try:
                    self._global_win_job.assign(proc)
                except OSError as exc:
                    logger.warning("Global WinJobObject assign failed for %s: %s", job_id, exc)
            if job_obj is not None:
                try:
                    job_obj.assign(proc)
                except OSError as exc:
                    logger.warning("Per-job WinJobObject assign failed for %s: %s", job_id, exc)
        else:
            try:
                pgid = os.getpgid(proc.pid)
            except OSError:
                pgid = proc.pid

        record = StudioJobRecord(
            job_id=job_id,
            status="running",
            progress=0.0,
            pid=proc.pid,
            pgid=pgid,
            process=proc,
            job_object=job_obj,
        )
        with self._lock:
            self._jobs[job_id] = record

        self.publish_event(
            job_id,
            "progress",
            {"jobId": job_id, "status": "running", "progress": 0.0, "pid": proc.pid},
        )
        return proc

    def get_job(self, job_id: str) -> StudioJobRecord | None:
        with self._lock:
            return self._jobs.get(job_id)

    def active_job_count(self) -> int:
        with self._lock:
            count = 0
            for rec in self._jobs.values():
                if rec.process is not None and rec.process.poll() is None:
                    count += 1
            return count

    def _terminate_record_tree(self, record: StudioJobRecord, *, grace_seconds: float = 2.0) -> bool:
        proc = record.process
        job_obj = record.job_object
        pgid = record.pgid

        if proc is None:
            if job_obj is not None:
                job_obj.terminate_all(1)
            return False

        already_exited = proc.poll() is not None
        if sys.platform == "win32":
            if not already_exited:
                try:
                    if proc.stdin is not None and not proc.stdin.closed:
                        proc.stdin.write(b"q\n")
                        proc.stdin.flush()
                except Exception:
                    pass
                try:
                    proc.wait(timeout=max(0.1, grace_seconds))
                except subprocess.TimeoutExpired:
                    pass
            if job_obj is not None:
                job_obj.terminate_all(1)
            if proc.poll() is None:
                try:
                    proc.kill()
                except OSError:
                    pass
                try:
                    proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    pass
        else:
            target_pgid = pgid or proc.pid
            # Stage 1: graceful SIGTERM to the entire process group (even if direct child exited
            # while grandchildren are still alive in the same process group).
            try:
                os.killpg(target_pgid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            except PermissionError:
                if not already_exited:
                    try:
                        proc.terminate()
                    except OSError:
                        pass

            # Stage 2: short grace wait for clean shutdown
            deadline = time.monotonic() + max(0.1, grace_seconds)
            if not already_exited:
                remaining = max(0.05, deadline - time.monotonic())
                try:
                    proc.wait(timeout=remaining)
                except subprocess.TimeoutExpired:
                    pass

            # Stage 3: hard SIGKILL to the entire process group to guarantee zero orphans
            try:
                os.killpg(target_pgid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            except PermissionError:
                if proc.poll() is None:
                    try:
                        proc.kill()
                    except OSError:
                        pass

            if proc.poll() is None:
                try:
                    proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    pass

        for stream in (proc.stdin, proc.stdout, proc.stderr):
            if stream is not None:
                try:
                    stream.close()
                except Exception:
                    pass
        return True

    def cancel_job(self, job_id: str, *, grace_seconds: float = 1.5) -> bool:
        """Cancel a running job and terminate its entire process tree."""
        with self._lock:
            record = self._jobs.get(job_id)
            if record is None:
                return False

        self._terminate_record_tree(record, grace_seconds=grace_seconds)

        with self._lock:
            record.status = "cancelled"
            record.finished_at = _utc_now_iso()

        self.publish_event(
            job_id,
            "cancelled",
            {"jobId": job_id, "status": "cancelled", "finishedAt": record.finished_at},
        )
        return True

    def shutdown_all_jobs(self, *, grace_seconds: float = 1.0) -> int:
        """Terminate all tracked Studio subprocesses and their child trees cleanly."""
        with self._lock:
            records = list(self._jobs.values())

        terminated = 0
        for record in records:
            try:
                if self._terminate_record_tree(record, grace_seconds=grace_seconds):
                    terminated += 1
                with self._lock:
                    if record.status in ("queued", "running"):
                        record.status = "cancelled"
                        record.finished_at = _utc_now_iso()
                self.publish_event(
                    record.job_id,
                    "cancelled",
                    {"jobId": record.job_id, "status": "cancelled", "reason": "server_shutdown"},
                )
            except Exception as exc:
                logger.warning("Error shutting down Studio job %s: %s", record.job_id, exc)

        if sys.platform == "win32" and self._global_win_job is not None:
            try:
                self._global_win_job.terminate_all(1)
            except OSError as exc:
                logger.warning("Error terminating global WinJobObject: %s", exc)
            finally:
                try:
                    self._global_win_job = WinJobObject()
                except OSError:
                    self._global_win_job = None

        return terminated

    def publish_event(self, job_id: str, event_type: str, payload: dict[str, Any]) -> StudioSSEEvent:
        """Publish a job event (`progress`, `completed`, `failed`, `cancelled`) to all SSE listeners."""
        clean_payload = dict(payload)
        clean_payload.setdefault("jobId", job_id)
        with self._lock:
            self._event_seq += 1
            evt = StudioSSEEvent(
                event_id=self._event_seq,
                event_type=event_type,
                data=clean_payload,
            )
            history = self._event_history.setdefault(job_id, [])
            history.append(evt)
            if len(history) > 200:
                del history[:-200]
            rec = self._jobs.get(job_id)
            if rec is not None:
                if "progress" in clean_payload:
                    try:
                        rec.progress = float(clean_payload["progress"])
                    except (TypeError, ValueError):
                        pass
                if event_type in TERMINAL_JOB_EVENTS:
                    rec.status = event_type
                    rec.finished_at = rec.finished_at or _utc_now_iso()
            subs = list(self._subscribers.get(job_id, ()))

        for loop, queue in subs:
            try:
                if not loop.is_closed():
                    loop.call_soon_threadsafe(queue.put_nowait, evt)
            except Exception:
                pass
        return evt

    async def subscribe(
        self,
        job_id: str,
        *,
        last_event_id: int | None = None,
        keepalive_interval: float = 15.0,
    ) -> AsyncIterator[str]:
        """Yield SSE frames for `job_id`, replaying missed events and emitting periodic keepalives."""
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[StudioSSEEvent] = asyncio.Queue(maxsize=128)

        with self._lock:
            self._subscribers.setdefault(job_id, set()).add((loop, queue))
            history = list(self._event_history.get(job_id, ()))

        try:
            terminal_sent = False
            for evt in history:
                if last_event_id is None or evt.event_id > last_event_id:
                    yield evt.format_sse()
                    if evt.event_type in TERMINAL_JOB_EVENTS:
                        terminal_sent = True

            if terminal_sent:
                return

            while True:
                try:
                    evt = await asyncio.wait_for(queue.get(), timeout=max(0.05, keepalive_interval))
                    if last_event_id is not None and evt.event_id <= last_event_id:
                        continue
                    yield evt.format_sse()
                    if evt.event_type in TERMINAL_JOB_EVENTS:
                        return
                except asyncio.TimeoutError:
                    yield ": keep-alive\n\n"
        finally:
            with self._lock:
                subs = self._subscribers.get(job_id)
                if subs is not None:
                    subs.discard((loop, queue))
                    if not subs:
                        self._subscribers.pop(job_id, None)


_DEFAULT_RUNNER: StudioJobRunner | None = None
_RUNNER_LOCK = threading.Lock()


def get_studio_job_runner() -> StudioJobRunner:
    global _DEFAULT_RUNNER
    with _RUNNER_LOCK:
        if _DEFAULT_RUNNER is None:
            _DEFAULT_RUNNER = StudioJobRunner()
        return _DEFAULT_RUNNER


def shutdown_all_jobs(*, grace_seconds: float = 1.0) -> int:
    global _DEFAULT_RUNNER
    with _RUNNER_LOCK:
        runner = _DEFAULT_RUNNER
    if runner is None:
        return 0
    return runner.shutdown_all_jobs(grace_seconds=grace_seconds)
