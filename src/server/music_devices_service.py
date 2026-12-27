"""In-memory IMAGEX Connect LAN Device Registry & Handoff Broker (Phase 12 / U8).

100% RAM-only (zero SQLite persistence): expires leases automatically after 90s
and purges all state & notifies SSE subscribers immediately when Safe Mode locks.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import queue
import threading
import time
from typing import Any

LEASE_SECONDS = 90.0
MAX_HANDOFF_QUEUE_ITEMS = 200
MAX_SUBSCRIBER_QUEUE = 64
_UNSET: Any = object()


def _sanitize_cover_url(raw: str | None) -> str | None:
    if not raw or not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    if not cleaned or len(cleaned) > 1000:
        return None
    if cleaned.startswith("/api/music/"):
        return cleaned
    lower = cleaned.lower()
    if lower.startswith("https://") and not any(ch.isspace() for ch in cleaned):
        return cleaned
    return None


@dataclass
class DeviceRecord:
    device_id: str
    label: str
    kind: str = "web"
    last_seen: float = field(default_factory=time.monotonic)
    is_playing: bool = False
    current_title: str | None = None
    current_artist: str | None = None
    recording_id: str | None = None
    cover_url: str | None = None
    position_sec: float = 0.0
    duration_sec: float | None = None
    volume: float = 0.9
    muted: bool = False
    shuffle: bool = False
    repeat: str = "off"
    active_jam_id: str | None = None

    def to_dict(
        self,
        now_mono: float,
        *,
        active_subscribers: int = 0,
        lease_seconds: float = LEASE_SECONDS,
    ) -> dict[str, Any]:
        remaining = max(0.0, float(lease_seconds) - (now_mono - self.last_seen))
        subs = max(0, int(active_subscribers))
        return {
            "device_id": self.device_id,
            "label": self.label,
            "kind": self.kind,
            "is_playing": self.is_playing,
            "current_title": self.current_title,
            "current_artist": self.current_artist,
            "recording_id": self.recording_id,
            "cover_url": self.cover_url,
            "position_sec": round(self.position_sec, 2),
            "duration_sec": round(self.duration_sec, 2) if self.duration_sec is not None else None,
            "volume": round(self.volume, 3),
            "muted": self.muted,
            "shuffle": self.shuffle,
            "repeat": self.repeat,
            "active_jam_id": self.active_jam_id,
            "sse_connected": subs > 0,
            "active_subscribers": subs,
            "lease_remaining_sec": round(remaining, 1),
            "server_ts": int(time.time() * 1000),
        }


class MusicDeviceRegistry:
    """Thread-safe ephemeral LAN Connect broker."""

    def __init__(self, *, lease_seconds: float = LEASE_SECONDS, clock=time.monotonic) -> None:
        self._lease_seconds = float(lease_seconds)
        self._clock = clock
        self._lock = threading.RLock()
        self._devices: dict[str, DeviceRecord] = {}
        # device_id -> {sub_id: Queue}
        self._subscribers: dict[str, dict[int, queue.Queue[dict[str, Any]]]] = {}
        self._next_sub_id = 1

    def _device_dict_locked(self, rec: DeviceRecord, now: float) -> dict[str, Any]:
        subs = self._subscribers.get(rec.device_id)
        return rec.to_dict(
            now,
            active_subscribers=len(subs) if subs else 0,
            lease_seconds=self._lease_seconds,
        )

    def _snapshot_locked(self, now: float) -> list[dict[str, Any]]:
        return [self._device_dict_locked(d, now) for d in self._devices.values()]

    def _prune_locked(self, now: float) -> list[str]:
        expired = [
            dev_id
            for dev_id, rec in self._devices.items()
            if (now - rec.last_seen) > self._lease_seconds
        ]
        if not expired:
            return []
        for dev_id in expired:
            del self._devices[dev_id]
        snapshot = self._snapshot_locked(now)
        self._broadcast_locked({"event": "devices_changed", "data": {"devices": snapshot}})
        return expired

    def prune_expired(self) -> list[str]:
        """Sweep expired leases and broadcast `devices_changed` if any dropped."""
        with self._lock:
            return self._prune_locked(self._clock())

    def _push_to_device_locked(self, device_id: str, event: dict[str, Any]) -> int:
        subs = self._subscribers.get(device_id)
        if not subs:
            return 0
        delivered = 0
        for q in list(subs.values()):
            try:
                q.put_nowait(event)
                delivered += 1
            except queue.Full:
                try:
                    q.get_nowait()
                    q.put_nowait(event)
                    delivered += 1
                except queue.Empty:
                    pass
        return delivered

    def _broadcast_locked(self, event: dict[str, Any], *, exclude_device_id: str | None = None) -> None:
        for dev_id in list(self._subscribers.keys()):
            if exclude_device_id and dev_id == exclude_device_id:
                continue
            self._push_to_device_locked(dev_id, event)

    def register(self, device_id: str, label: str, kind: str = "web") -> dict[str, Any]:
        with self._lock:
            now = self._clock()
            self._prune_locked(now)
            existing = self._devices.get(device_id)
            if existing:
                existing.label = label.strip()[:60] or existing.label
                existing.kind = kind
                existing.last_seen = now
                rec = existing
            else:
                rec = DeviceRecord(
                    device_id=device_id,
                    label=label.strip()[:60] or "IMAGEX Device",
                    kind=kind,
                    last_seen=now,
                )
                self._devices[device_id] = rec
            snapshot = self._snapshot_locked(now)
            self._broadcast_locked({"event": "devices_changed", "data": {"devices": snapshot}})
            return self._device_dict_locked(rec, now)

    def heartbeat(
        self,
        device_id: str,
        *,
        label: str | None = _UNSET,
        is_playing: bool | None = _UNSET,
        current_title: str | None = _UNSET,
        current_artist: str | None = _UNSET,
        recording_id: str | None = _UNSET,
        cover_url: str | None = _UNSET,
        position_sec: float | None = _UNSET,
        duration_sec: float | None = _UNSET,
        volume: float | None = _UNSET,
        muted: bool | None = _UNSET,
        shuffle: bool | None = _UNSET,
        repeat: str | None = _UNSET,
        active_jam_id: str | None = _UNSET,
    ) -> dict[str, Any] | None:
        with self._lock:
            now = self._clock()
            self._prune_locked(now)
            rec = self._devices.get(device_id)
            if rec is None:
                return None
            rec.last_seen = now
            if label is not _UNSET and label is not None and label.strip():
                rec.label = label.strip()[:60]
            if is_playing is not _UNSET and is_playing is not None:
                rec.is_playing = bool(is_playing)
            if current_title is not _UNSET:
                rec.current_title = current_title[:240] if current_title else None
            if current_artist is not _UNSET:
                rec.current_artist = current_artist[:240] if current_artist else None
            if recording_id is not _UNSET:
                rec.recording_id = recording_id[:240] if recording_id else None
            if cover_url is not _UNSET:
                rec.cover_url = _sanitize_cover_url(cover_url)
            if position_sec is not _UNSET and position_sec is not None:
                rec.position_sec = max(0.0, float(position_sec))
            if duration_sec is not _UNSET:
                rec.duration_sec = max(0.0, float(duration_sec)) if duration_sec is not None else None
            if volume is not _UNSET and volume is not None:
                rec.volume = max(0.0, min(1.0, float(volume)))
            if muted is not _UNSET and muted is not None:
                rec.muted = bool(muted)
            if shuffle is not _UNSET and shuffle is not None:
                rec.shuffle = bool(shuffle)
            if repeat is not _UNSET and repeat in ("off", "all", "one"):
                rec.repeat = repeat
            if active_jam_id is not _UNSET:
                rec.active_jam_id = active_jam_id or None

            out = self._device_dict_locked(rec, now)
            snapshot = self._snapshot_locked(now)
            self._broadcast_locked({"event": "devices_changed", "data": {"devices": snapshot}})
            return out

    def list_devices(self) -> list[dict[str, Any]]:
        with self._lock:
            now = self._clock()
            self._prune_locked(now)
            return sorted(
                (self._device_dict_locked(d, now) for d in self._devices.values()),
                key=lambda item: (not item["is_playing"], item["label"].lower()),
            )

    def send_handoff(
        self,
        target_device_id: str,
        from_device_id: str,
        payload: dict[str, Any],
    ) -> tuple[bool, int]:
        queue_items = payload.get("queue") or []
        if len(queue_items) > MAX_HANDOFF_QUEUE_ITEMS:
            raise ValueError("handoff_queue_too_large")
        with self._lock:
            now = self._clock()
            self._prune_locked(now)
            if target_device_id not in self._devices:
                return (False, 0)
            delivered = self._push_to_device_locked(
                target_device_id,
                {
                    "event": "handoff",
                    "data": {
                        "from_device_id": from_device_id,
                        "target_device_id": target_device_id,
                        "payload": payload,
                    },
                },
            )
            return (True, delivered)

    def send_command(
        self,
        target_device_id: str,
        from_device_id: str,
        command: str,
        value: Any = None,
    ) -> tuple[bool, int]:
        with self._lock:
            now = self._clock()
            self._prune_locked(now)
            if target_device_id not in self._devices:
                return (False, 0)
            delivered = self._push_to_device_locked(
                target_device_id,
                {
                    "event": "remote_command",
                    "data": {
                        "from_device_id": from_device_id,
                        "target_device_id": target_device_id,
                        "command": command,
                        "value": value,
                    },
                },
            )
            return (True, delivered)

    def subscribe(self, device_id: str) -> tuple[int, queue.Queue[dict[str, Any]]]:
        with self._lock:
            sub_id = self._next_sub_id
            self._next_sub_id += 1
            q: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=MAX_SUBSCRIBER_QUEUE)
            subs = self._subscribers.setdefault(device_id, {})
            was_empty = len(subs) == 0
            subs[sub_id] = q
            if was_empty and device_id in self._devices:
                snapshot = self._snapshot_locked(self._clock())
                self._broadcast_locked(
                    {"event": "devices_changed", "data": {"devices": snapshot}},
                    exclude_device_id=device_id,
                )
            return sub_id, q

    def unsubscribe(self, device_id: str, sub_id: int) -> None:
        with self._lock:
            subs = self._subscribers.get(device_id)
            if not subs:
                return
            subs.pop(sub_id, None)
            if not subs:
                self._subscribers.pop(device_id, None)
                if device_id in self._devices:
                    snapshot = self._snapshot_locked(self._clock())
                    self._broadcast_locked({"event": "devices_changed", "data": {"devices": snapshot}})

    def purge_for_safe_mode(self) -> int:
        """Immediately wipe all in-memory devices and notify active SSE streams."""
        with self._lock:
            count = len(self._devices)
            self._devices.clear()
            self._broadcast_locked(
                {"event": "safe_mode_revoke", "data": {"reason": "safe_mode"}}
            )
            return count

    def notify_library_changed(
        self,
        revision: int,
        *,
        source_device_id: str | None = None,
        entity_types: list[str] | None = None,
    ) -> None:
        """Broadcast `library_changed` over the existing Connect SSE channel."""
        with self._lock:
            self._broadcast_locked(
                {
                    "event": "library_changed",
                    "data": {
                        "revision": int(revision),
                        "source_device_id": source_device_id,
                        "entity_types": list(entity_types or []),
                    },
                },
                exclude_device_id=source_device_id,
            )
