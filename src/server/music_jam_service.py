"""In-memory LAN Jam Listening Session Broker (Phase 13 / U9).

100% RAM-only (zero SQLite persistence). Immediately broadcasts `jam_ended` and
wipes all active sessions when Safe Mode locks.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import queue
import secrets
import threading
import time
from typing import Any

MAX_JAM_QUEUE = 200
MAX_JAM_SUBSCRIBER_QUEUE = 64


@dataclass
class JamSession:
    jam_id: str
    join_code: str
    host_device_id: str
    host_name: str
    allow_guest_controls: bool = True
    is_playing: bool = False
    position_sec: float = 0.0
    current_track: dict[str, Any] | None = None
    shared_queue: list[dict[str, Any]] = field(default_factory=list)
    participants: dict[str, dict[str, Any]] = field(default_factory=dict)
    created_at: float = field(default_factory=time.time)

    def to_dict(self) -> dict[str, Any]:
        return {
            "jam_id": self.jam_id,
            "join_code": self.join_code,
            "host_device_id": self.host_device_id,
            "host_name": self.host_name,
            "allow_guest_controls": self.allow_guest_controls,
            "is_playing": self.is_playing,
            "position_sec": round(self.position_sec, 2),
            "current_track": self.current_track,
            "shared_queue": list(self.shared_queue),
            "participants": list(self.participants.values()),
            "created_at": self.created_at,
        }


class MusicJamRegistry:
    """Thread-safe ephemeral LAN Jam session registry."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._sessions: dict[str, JamSession] = {}
        self._by_code: dict[str, str] = {}
        self._subscribers: dict[str, dict[int, queue.Queue[dict[str, Any]]]] = {}
        self._next_sub_id = 1

    def _broadcast_locked(self, jam_id: str, event: str, data: dict[str, Any]) -> None:
        subs = self._subscribers.get(jam_id)
        if not subs:
            return
        payload = {"event": event, "data": data}
        for q in list(subs.values()):
            try:
                q.put_nowait(payload)
            except queue.Full:
                try:
                    q.get_nowait()
                    q.put_nowait(payload)
                except queue.Empty:
                    pass

    def create_jam(
        self,
        *,
        host_device_id: str,
        host_name: str,
        allow_guest_controls: bool = True,
        current_track: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            jam_id = f"jam_{secrets.token_hex(6)}"
            join_code = secrets.token_hex(3).upper()
            clean_name = host_name.strip()[:60] or "Host"
            session = JamSession(
                jam_id=jam_id,
                join_code=join_code,
                host_device_id=host_device_id,
                host_name=clean_name,
                allow_guest_controls=allow_guest_controls,
                current_track=current_track,
                participants={
                    host_device_id: {
                        "device_id": host_device_id,
                        "name": clean_name,
                        "role": "host",
                        "joined_at": time.time(),
                    }
                },
            )
            self._sessions[jam_id] = session
            self._by_code[join_code] = jam_id
            return session.to_dict()

    def join_by_code(
        self,
        *,
        join_code: str,
        device_id: str,
        display_name: str,
    ) -> dict[str, Any] | None:
        with self._lock:
            jam_id = self._by_code.get(join_code.strip().upper())
            if not jam_id:
                return None
            session = self._sessions.get(jam_id)
            if session is None:
                return None
            clean_name = display_name.strip()[:60] or "Guest"
            role = "host" if device_id == session.host_device_id else "guest"
            session.participants[device_id] = {
                "device_id": device_id,
                "name": clean_name,
                "role": role,
                "joined_at": time.time(),
            }
            snap = session.to_dict()
            self._broadcast_locked(jam_id, "jam_state", snap)
            return snap

    def get_jam(self, jam_id: str) -> dict[str, Any] | None:
        with self._lock:
            session = self._sessions.get(jam_id)
            return session.to_dict() if session else None

    def add_to_queue(
        self,
        *,
        jam_id: str,
        actor_name: str,
        track: dict[str, Any],
    ) -> dict[str, Any] | None:
        with self._lock:
            session = self._sessions.get(jam_id)
            if session is None:
                return None
            if len(session.shared_queue) >= MAX_JAM_QUEUE:
                raise ValueError("jam_queue_full")
            item = {
                **track,
                "jam_entry_id": secrets.token_hex(6),
                "added_by": actor_name.strip()[:60] or "Guest",
            }
            if session.current_track is None:
                session.current_track = item
            else:
                session.shared_queue.append(item)
            snap = session.to_dict()
            self._broadcast_locked(jam_id, "jam_state", snap)
            return snap

    def update_playback(
        self,
        *,
        jam_id: str,
        device_id: str,
        is_playing: bool | None = None,
        position_sec: float | None = None,
        advance_next: bool = False,
    ) -> dict[str, Any] | None:
        with self._lock:
            session = self._sessions.get(jam_id)
            if session is None:
                return None
            if not session.allow_guest_controls and device_id != session.host_device_id:
                raise PermissionError("host_only_controls")
            if advance_next and session.shared_queue:
                session.current_track = session.shared_queue.pop(0)
                session.position_sec = 0.0
                session.is_playing = True
            if is_playing is not None:
                session.is_playing = bool(is_playing)
            if position_sec is not None:
                session.position_sec = max(0.0, float(position_sec))
            snap = session.to_dict()
            self._broadcast_locked(jam_id, "jam_state", snap)
            return snap

    def end_jam(self, *, jam_id: str, device_id: str) -> bool:
        with self._lock:
            session = self._sessions.get(jam_id)
            if session is None:
                return False
            if device_id != session.host_device_id:
                raise PermissionError("host_required")
            self._by_code.pop(session.join_code, None)
            del self._sessions[jam_id]
            self._broadcast_locked(jam_id, "jam_ended", {"jam_id": jam_id, "reason": "host_ended"})
            return True

    def subscribe(self, jam_id: str) -> tuple[int, queue.Queue[dict[str, Any]]]:
        with self._lock:
            sub_id = self._next_sub_id
            self._next_sub_id += 1
            q: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=MAX_JAM_SUBSCRIBER_QUEUE)
            self._subscribers.setdefault(jam_id, {})[sub_id] = q
            return sub_id, q

    def unsubscribe(self, jam_id: str, sub_id: int) -> None:
        with self._lock:
            subs = self._subscribers.get(jam_id)
            if not subs:
                return
            subs.pop(sub_id, None)
            if not subs:
                self._subscribers.pop(jam_id, None)

    def purge_for_safe_mode(self) -> int:
        with self._lock:
            count = len(self._sessions)
            jam_ids = list(self._sessions.keys())
            self._sessions.clear()
            self._by_code.clear()
            for jid in jam_ids:
                self._broadcast_locked(jid, "jam_ended", {"jam_id": jid, "reason": "safe_mode"})
            for jid in list(self._subscribers.keys()):
                if jid not in jam_ids:
                    self._broadcast_locked(jid, "jam_ended", {"jam_id": jid, "reason": "safe_mode"})
            return count
