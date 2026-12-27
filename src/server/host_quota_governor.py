"""Persistent per-host circuit breaker, retry-after backoff, forum pacing, and ImgurQuotaGovernor."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
import logging
import threading
import time
from typing import Any, Literal
from urllib.parse import urlsplit

from .notifications_store import NotificationsStore

logger = logging.getLogger("imagex_notifications")

# Circuit breaker exponential backoff schedule triggered after 3 consecutive real HTTP errors
_CIRCUIT_BACKOFF_STEPS: tuple[int, ...] = (
    15 * 60,   # 15m
    30 * 60,   # 30m
    60 * 60,   # 1h
    4 * 3600,  # 4h
)
# Gradual backoff ladder for local timeouts / transport errors (status_code is None)
_LOCAL_TIMEOUT_BACKOFF_STEPS: tuple[int, ...] = (
    30,        # 30s
    60,        # 1m
    120,       # 2m
    300,       # 5m
    900,       # 15m
    3600,      # 1h
)
_ERROR_THRESHOLD = 3
_MAX_BACKOFF_SECONDS = 4 * 3600
_MIN_429_BACKOFF_SECONDS = 60
_FORUM_MIN_SPACING_SECONDS = 2.0

# Imgur strict daily Client-ID budget thresholds (avoid 5 monthly overages blocking Client-ID)
_IMGUR_EMERGENCY_RESERVE_RATIO = 0.05  # bottom 5% reserved for emergencies
_IMGUR_TIER3_DATE_FLOOR_RATIO = 0.15   # stop Tier-3 date hydration below 15%
_IMGUR_LOW_WATCH_FLOOR_RATIO = 0.20    # stop LOW background watchers below 20%

Lane = Literal["high", "low", "tier3"]


def _normalize_host(host_or_url: str) -> str:
    raw = (host_or_url or "").strip()
    if not raw:
        return ""
    if "://" in raw:
        host = (urlsplit(raw).hostname or "").strip().lower()
    else:
        host = raw.split("/", 1)[0].split(":", 1)[0].strip().lower()
    if host.startswith("www."):
        host = host[4:]
    elif host.startswith("m.") and host.count(".") >= 2:
        host = host[2:]
    return host


def _parse_iso_utc(raw: str | None) -> datetime | None:
    if not raw or not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
        return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)
    except ValueError:
        return None


def parse_retry_after_seconds(retry_after: str | None, *, now: datetime | None = None) -> int | None:
    if not retry_after or not isinstance(retry_after, str):
        return None
    raw = retry_after.strip()
    if not raw:
        return None
    if raw.isdigit():
        return max(0, min(_MAX_BACKOFF_SECONDS, int(raw)))
    try:
        target = parsedate_to_datetime(raw)
        if target.tzinfo is None:
            target = target.replace(tzinfo=timezone.utc)
        ref = now or datetime.now(timezone.utc)
        if ref.tzinfo is None:
            ref = ref.replace(tzinfo=timezone.utc)
        delta = int((target - ref).total_seconds())
        if delta > 0:
            return min(_MAX_BACKOFF_SECONDS, delta)
    except Exception:
        return None
    return None


class HostQuotaGovernor:
    """Thread-safe, SQLite-persisted host rate limiter, circuit breaker, and Imgur quota guard."""

    def __init__(self, store: NotificationsStore | None = None) -> None:
        self._store = store
        self._lock = threading.RLock()
        self._mem_backoff: dict[str, tuple[datetime, int]] = {}
        self._last_low_request_mono: dict[str, float] = {}
        self._mem_imgur_quota: dict[str, Any] = {}

    def bind_store(self, store: NotificationsStore) -> None:
        with self._lock:
            self._store = store

    def _get_row(self, host: str) -> dict[str, Any] | None:
        clean = _normalize_host(host)
        if not clean:
            return None
        if self._store is not None:
            try:
                return self._store.get_host_quota(clean)
            except Exception:
                pass
        with self._lock:
            if clean in self._mem_backoff:
                until, streak = self._mem_backoff[clean]
                return {
                    "host": clean,
                    "backoff_until": until.isoformat(),
                    "consecutive_errors": streak,
                    "remaining": None,
                    "limit_total": None,
                    "reset_at": None,
                }
        return None

    def is_backed_off(self, host_or_url: str, *, now: datetime | None = None) -> tuple[bool, int]:
        """Return (blocked, remaining_seconds) for a host under circuit breaker or Retry-After."""
        host = _normalize_host(host_or_url)
        if not host:
            return False, 0
        ref = now or datetime.now(timezone.utc)
        if ref.tzinfo is None:
            ref = ref.replace(tzinfo=timezone.utc)
        row = self._get_row(host)
        if not row:
            return False, 0
        until = _parse_iso_utc(row.get("backoff_until"))
        if until is None or until <= ref:
            return False, 0
        return True, max(1, int((until - ref).total_seconds()))

    def record_error(
        self,
        host_or_url: str,
        *,
        status_code: int | None = None,
        retry_after: str | None = None,
        now: datetime | None = None,
    ) -> int:
        """Record an error for a host. Returns applied backoff seconds (0 if below threshold)."""
        host = _normalize_host(host_or_url)
        if not host:
            return 0
        ref = now or datetime.now(timezone.utc)
        if ref.tzinfo is None:
            ref = ref.replace(tzinfo=timezone.utc)
        prev = self._get_row(host) or {}
        streak = min(20, int(prev.get("consecutive_errors") or 0) + 1)

        retry_sec = parse_retry_after_seconds(retry_after, now=ref)
        backoff_sec = 0
        if status_code == 429:
            step_idx = min(len(_CIRCUIT_BACKOFF_STEPS) - 1, max(0, streak - 1))
            base = _MIN_429_BACKOFF_SECONDS if streak == 1 else _CIRCUIT_BACKOFF_STEPS[step_idx]
            backoff_sec = min(_MAX_BACKOFF_SECONDS, max(base, retry_sec or 0))
        elif status_code is None:
            step_idx = min(len(_LOCAL_TIMEOUT_BACKOFF_STEPS) - 1, max(0, streak - 1))
            backoff_sec = min(_MAX_BACKOFF_SECONDS, max(_LOCAL_TIMEOUT_BACKOFF_STEPS[step_idx], retry_sec or 0))
        elif streak >= _ERROR_THRESHOLD:
            step_idx = min(len(_CIRCUIT_BACKOFF_STEPS) - 1, streak - _ERROR_THRESHOLD)
            backoff_sec = min(_MAX_BACKOFF_SECONDS, max(_CIRCUIT_BACKOFF_STEPS[step_idx], retry_sec or 0))
        elif retry_sec and retry_sec > 0:
            backoff_sec = retry_sec

        backoff_until_iso = (ref + timedelta(seconds=backoff_sec)).isoformat() if backoff_sec > 0 else None
        if self._store is not None:
            try:
                self._store.upsert_host_quota(
                    host,
                    backoff_until=backoff_until_iso,
                    consecutive_errors=streak,
                    last_status_code=status_code,
                )
            except Exception:
                pass
        with self._lock:
            if backoff_sec > 0:
                self._mem_backoff[host] = (ref + timedelta(seconds=backoff_sec), streak)
            else:
                self._mem_backoff.pop(host, None)

        if backoff_sec > 0:
            logger.warning(
                "[QUOTA] host=%s status=%s streak=%d backoff_sec=%d",
                host,
                status_code,
                streak,
                backoff_sec,
            )
        return backoff_sec

    def record_success(self, host_or_url: str, *, status_code: int = 200) -> None:
        host = _normalize_host(host_or_url)
        if not host:
            return
        with self._lock:
            self._mem_backoff.pop(host, None)
        if self._store is not None:
            try:
                self._store.upsert_host_quota(
                    host,
                    consecutive_errors=0,
                    last_status_code=status_code,
                    clear_backoff=True,
                )
            except Exception:
                pass

    # ── ImgurQuotaGovernor ──────────────────────────────────────────────────

    def update_imgur_headers(self, headers: Any, *, now: datetime | None = None) -> dict[str, Any] | None:
        """Persist X-RateLimit-ClientRemaining / ClientLimit / UserReset from Imgur API responses."""
        if headers is None:
            return None

        def _get_int(name: str) -> int | None:
            val = headers.get(name) or headers.get(name.lower())
            if val is None:
                return None
            try:
                return int(str(val).strip())
            except (TypeError, ValueError):
                return None

        client_rem = _get_int("X-RateLimit-ClientRemaining")
        client_lim = _get_int("X-RateLimit-ClientLimit")
        user_rem = _get_int("X-RateLimit-UserRemaining")
        user_reset = _get_int("X-RateLimit-UserReset")

        if client_rem is None and user_rem is None:
            return None

        ref = now or datetime.now(timezone.utc)
        if ref.tzinfo is None:
            ref = ref.replace(tzinfo=timezone.utc)
        user_reset_iso: str | None = None
        if user_reset and user_reset > 1_000_000_000:
            user_reset_iso = datetime.fromtimestamp(user_reset, tz=timezone.utc).isoformat()

        # Keep daily ClientRemaining/ClientLimit strictly separated from hourly UserRemaining/UserReset.
        # Do NOT let an hourly UserReset masquerade as the daily Client quota reset.
        daily_reset_iso: str | None = None
        if client_rem is not None:
            next_utc_midnight = (ref + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
            daily_reset_iso = next_utc_midnight.isoformat()

        effective_rem = client_rem if client_rem is not None else user_rem
        effective_lim = client_lim if (client_lim and client_lim > 0) else 12500
        effective_reset_iso = daily_reset_iso if client_rem is not None else user_reset_iso

        snap = {
            "remaining": effective_rem,
            "limit_total": effective_lim,
            "reset_at": effective_reset_iso,
            "client_remaining": client_rem,
            "client_limit": effective_lim if client_rem is not None else None,
            "client_reset_at": daily_reset_iso,
            "user_remaining": user_rem,
            "user_reset_at": user_reset_iso,
        }
        with self._lock:
            merged = dict(self._mem_imgur_quota)
            if client_rem is not None:
                merged["client_remaining"] = client_rem
                merged["client_limit"] = effective_lim
                merged["client_reset_at"] = daily_reset_iso
                merged["remaining"] = client_rem
                merged["limit_total"] = effective_lim
                merged["reset_at"] = daily_reset_iso
            if user_rem is not None:
                merged["user_remaining"] = user_rem
                if client_rem is None and "client_remaining" not in merged:
                    merged["remaining"] = user_rem
            if user_reset_iso is not None:
                merged["user_reset_at"] = user_reset_iso
                if client_rem is None and "client_remaining" not in merged:
                    merged["reset_at"] = user_reset_iso
            self._mem_imgur_quota = merged
            snap = dict(merged)
        if self._store is not None:
            try:
                self._store.upsert_host_quota(
                    "api.imgur.com",
                    remaining=snap.get("remaining"),
                    limit_total=snap.get("limit_total"),
                    reset_at=snap.get("reset_at"),
                )
            except Exception:
                pass
        return snap

    def allow_imgur_request(self, lane: Lane = "low", *, now: datetime | None = None) -> tuple[bool, str]:
        """Enforce strict Imgur daily budget: 5% emergency reserve, 15% Tier-3 floor, 20% LOW floor."""
        blocked, rem_sec = self.is_backed_off("api.imgur.com", now=now)
        if blocked:
            return False, f"backoff:{rem_sec}s"

        ref = now or datetime.now(timezone.utc)
        if ref.tzinfo is None:
            ref = ref.replace(tzinfo=timezone.utc)

        with self._lock:
            mem = dict(self._mem_imgur_quota) if self._mem_imgur_quota else {}

        # Enforce hourly user window separately when present (never bypasses daily Client quota!)
        user_rem = mem.get("user_remaining")
        user_reset_dt = _parse_iso_utc(mem.get("user_reset_at"))
        if user_rem is not None and int(user_rem) <= 0:
            if user_reset_dt is None or user_reset_dt > ref:
                return False, f"imgur_user_hourly_exhausted({user_rem})"

        row = self._get_row("api.imgur.com")
        if mem.get("client_remaining") is not None:
            remaining = int(mem["client_remaining"])
            limit_total = max(1, int(mem.get("client_limit") or 12500))
            reset_dt = _parse_iso_utc(mem.get("client_reset_at"))
        elif row is not None and row.get("remaining") is not None:
            remaining = int(row["remaining"])
            limit_total = max(1, int(row.get("limit_total") or 12500))
            reset_dt = _parse_iso_utc(row.get("reset_at"))
        elif mem.get("remaining") is not None:
            remaining = int(mem["remaining"])
            limit_total = max(1, int(mem.get("limit_total") or 12500))
            reset_dt = _parse_iso_utc(mem.get("reset_at"))
        else:
            return True, "ok"

        ratio = remaining / limit_total

        # Reset window expired? Allow probing again.
        if reset_dt is not None and reset_dt <= ref:
            return True, "reset_elapsed"

        if ratio <= _IMGUR_EMERGENCY_RESERVE_RATIO:
            return False, f"imgur_emergency_reserve({remaining}/{limit_total})"
        if lane == "tier3" and ratio <= _IMGUR_TIER3_DATE_FLOOR_RATIO:
            return False, f"imgur_tier3_floor({remaining}/{limit_total})"
        if lane == "low" and ratio <= _IMGUR_LOW_WATCH_FLOOR_RATIO:
            return False, f"imgur_low_floor({remaining}/{limit_total})"
        return True, "ok"

    # ── Forum / Domain LOW-lane spacing ─────────────────────────────────────

    async def pace_low_request(self, host_or_url: str, *, min_spacing: float = _FORUM_MIN_SPACING_SECONDS) -> None:
        host = _normalize_host(host_or_url)
        if not host or min_spacing <= 0:
            return
        wait_for = 0.0
        with self._lock:
            now_mono = time.monotonic()
            prev = self._last_low_request_mono.get(host, 0.0)
            elapsed = now_mono - prev
            if elapsed < min_spacing:
                wait_for = min_spacing - elapsed
            self._last_low_request_mono[host] = max(now_mono, prev + min_spacing)
        if wait_for > 0:
            await asyncio.sleep(wait_for)


_governor_lock = threading.Lock()
_governor_singleton: HostQuotaGovernor | None = None


def get_host_quota_governor(store: NotificationsStore | None = None) -> HostQuotaGovernor:
    global _governor_singleton
    with _governor_lock:
        if _governor_singleton is None:
            _governor_singleton = HostQuotaGovernor(store)
        elif store is not None:
            _governor_singleton.bind_store(store)
        return _governor_singleton


__all__ = [
    "HostQuotaGovernor",
    "get_host_quota_governor",
    "parse_retry_after_seconds",
]
