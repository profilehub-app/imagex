"""4-Layer Real Change Detection Engine for multi-section creator, album, portal, social, and forum watches.

Evaluates every `(target_key, section)` independently so undated album/gallery sections never get
suppressed by older videos in a flattened list, and undated items on sorted or stable feeds are
detected accurately without phantom/backfill spam.

Decision Layers:
  - Layer 1 (Verified Temporal Proof): confirmed published_at + trusted precision within freshness window.
  - Layer 2 (Monotonic Numeric ID Proof): numeric_id strictly above baseline high-water mark (forums, X Snowflakes).
  - Layer 3 (Structural Head-Diff Proof): unseen non-pinned items strictly above surviving previous head anchors;
      confirmed immediately on `verified_latest` feeds, or after 2 consistent scans on `unverified_top` feeds.
  - Layer 4 (`drift_guard` Anti-Redesign): suppresses mass alerts when >60% unseen & 0 anchors survive
      without Layer 1/Layer 2 proof.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import logging
from typing import Any, Mapping, Sequence

logger = logging.getLogger("imagex_notifications")

_MAX_HEAD_ANCHORS = 5
_MAX_PENDING_PER_SECTION = 40
_SNOWFLAKE_THRESHOLD = 10**15
_MAX_SNOWFLAKE_JUMP = 150_000_000_000_000_000  # ~365 days of 64-bit X/Twitter Snowflakes
_MAX_SEQUENTIAL_JUMP = 10_000_000
_APPROX_MAX_AGE = timedelta(days=14)
_APPROX_GREY_ZONE_MIN = timedelta(days=2)
_TRUSTED_DATE_PRECISIONS = frozenset({"exact", "day", "rss", "api"})


def _max_numeric_jump(prev_max_nid: int) -> int:
    if prev_max_nid > _SNOWFLAKE_THRESHOLD:
        return _MAX_SNOWFLAKE_JUMP
    return _MAX_SEQUENTIAL_JUMP


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _infer_monotonic_max_id(non_pinned_items: Sequence[Any]) -> int | None:
    """Return high-water numeric_id only when top items genuinely follow a non-increasing sequence."""
    nums: list[int] = []
    for item in non_pinned_items:
        nid = getattr(item, "numeric_id", None)
        if isinstance(nid, int) and not isinstance(nid, bool) and nid > 0:
            nums.append(nid)
    if not nums:
        return None
    if len(nums) == 1:
        return nums[0]
    # Check top window (up to 6 items) is mostly descending/non-increasing (tolerating 1 minor anomaly)
    sample = nums[:6]
    inversions = sum(1 for i in range(len(sample) - 1) if sample[i] < sample[i + 1])
    if inversions <= 1:
        return max(nums)
    return None


@dataclass
class SectionEvaluation:
    section: str
    is_first_scan: bool = False
    confirmed_new: list[Any] = field(default_factory=list)
    pending_items: list[Any] = field(default_factory=list)
    drift_guard_triggered: bool = False
    items_to_mark_seen: list[Any] = field(default_factory=list)
    new_head_anchors: list[str] = field(default_factory=list)
    new_max_numeric_id: int | None = None
    new_pending_map: dict[str, str] = field(default_factory=dict)
    reasons: dict[str, str] = field(default_factory=dict)


@dataclass
class TargetChangeReport:
    fresh_items: list[Any] = field(default_factory=list)
    is_first_scan: bool = False
    needs_fast_recheck: bool = False
    drift_guard_triggered: bool = False
    section_reports: dict[str, SectionEvaluation] = field(default_factory=dict)
    updated_head_anchors: dict[str, list[str]] = field(default_factory=dict)
    updated_max_numeric_id: dict[str, int] = field(default_factory=dict)
    updated_pending_candidates: dict[str, dict[str, str]] = field(default_factory=dict)
    items_to_mark_seen: list[tuple[str, str | None, str, int | None]] = field(default_factory=list)


def _item_section(item: Any) -> str:
    sec = str(getattr(item, "section", "") or "").strip().lower()
    if sec:
        return sec
    kind = str(getattr(item, "kind", "") or "video").strip().lower()
    return {
        "video": "videos",
        "short": "shorts",
        "album": "albums",
        "photo": "albums",
        "gif": "gifs",
        "playlist": "playlists",
        "post": "posts",
        "pin": "pins",
        "forum_thread": "threads",
        "forum_post": "replies",
    }.get(kind, "default")


def evaluate_target_changes(
    items: Sequence[Any],
    *,
    seen_ids_by_section: Mapping[str, set[str]],
    section_seen_counts: Mapping[str, int] | None = None,
    section_orders: Mapping[str, str] | None = None,
    previous_head_anchors: Mapping[str, list[str]] | None = None,
    previous_max_numeric_id: Mapping[str, int] | None = None,
    previous_pending_candidates: Mapping[str, dict[str, str]] | None = None,
    watched_sections: Sequence[str] | None = None,
    enabled_at: datetime | None = None,
    now: datetime | None = None,
    force_first_scan: bool = False,
    max_age_exact: timedelta = timedelta(hours=24),
    max_age_day: timedelta = timedelta(hours=48),
    enabled_grace: timedelta = timedelta(minutes=5),
    allow_monotonic_id: bool = True,
    is_truncated: bool = False,
) -> TargetChangeReport:
    """Evaluate new items across all sections independently using the 4-layer proof engine."""
    ref_now = _ensure_utc(now) if now is not None else datetime.now(timezone.utc)
    ref_enabled = _ensure_utc(enabled_at) if enabled_at is not None else None
    cutoff_enabled = (ref_enabled - enabled_grace) if ref_enabled is not None else None
    now_iso = ref_now.isoformat()

    orders = {str(k).lower(): str(v) for k, v in (section_orders or {}).items()}
    prev_anchors_map: dict[str, list[str]] = {
        str(k).lower(): [str(x) for x in v if str(x).strip()]
        for k, v in (previous_head_anchors or {}).items()
        if isinstance(v, list)
    }
    prev_max_id_map: dict[str, int] = {
        str(k).lower(): int(v)
        for k, v in (previous_max_numeric_id or {}).items()
        if isinstance(v, int) and not isinstance(v, bool) and v > 0
    }
    prev_pending_map: dict[str, dict[str, str]] = {
        str(k).lower(): {str(ik): str(iv) for ik, iv in v.items() if str(ik).strip()}
        for k, v in (previous_pending_candidates or {}).items()
        if isinstance(v, dict)
    }
    counts_map = {str(k).lower(): int(v) for k, v in (section_seen_counts or {}).items()}

    allowed_sections = {str(s).strip().lower() for s in (watched_sections or ()) if str(s).strip()}

    # Partition items by section while preserving relative source order within each section
    grouped: dict[str, list[Any]] = {}
    for item in items:
        item_id = str(getattr(item, "item_id", "") or "").strip()
        if not item_id:
            continue
        sec = _item_section(item)
        if allowed_sections and sec not in allowed_sections:
            continue
        grouped.setdefault(sec, []).append(item)

    report = TargetChangeReport(
        updated_head_anchors=dict(prev_anchors_map),
        updated_max_numeric_id=dict(prev_max_id_map) if allow_monotonic_id else {},
        updated_pending_candidates=dict(prev_pending_map),
    )

    if not grouped:
        return report

    target_has_prior_history = (
        any(v > 0 for v in counts_map.values())
        or any(bool(s) for s in seen_ids_by_section.values())
        or any(bool(v) for v in prev_anchors_map.values())
        or any(v > 0 for v in prev_max_id_map.values())
    )

    all_first = True
    for sec, sec_items in grouped.items():
        seen_set = set(seen_ids_by_section.get(sec) or set())
        prev_anchors = prev_anchors_map.get(sec, [])
        prev_max_nid = prev_max_id_map.get(sec) if allow_monotonic_id else None
        prev_pending = dict(prev_pending_map.get(sec, {}))
        seen_count = counts_map.get(sec, len(seen_set))
        order_mode = orders.get(sec, "verified_latest")
        if not allow_monotonic_id:
            report.updated_max_numeric_id.pop(sec, None)

        # Separate pinned/sticky items (record as seen, never treat as head anchors or new alerts)
        pinned_items = [it for it in sec_items if getattr(it, "is_pinned", False)]
        regular_items: list[Any] = []
        seen_in_batch: set[str] = set()
        for it in sec_items:
            if getattr(it, "is_pinned", False):
                continue
            iid = str(getattr(it, "item_id", "")).strip()
            if not iid or iid in seen_in_batch:
                continue
            seen_in_batch.add(iid)
            regular_items.append(it)

        sec_first_scan = force_first_scan or (seen_count == 0 and not prev_anchors and prev_max_nid is None)
        sec_report = SectionEvaluation(section=sec, is_first_scan=sec_first_scan)
        sec_report.items_to_mark_seen.extend(pinned_items)

        if sec_first_scan:
            sec_report.items_to_mark_seen.extend(regular_items)
            # If the target ALREADY completed its first scan in another section (and not force_first_scan),
            # still alert items in this newly-appearing section that carry verified Layer 1 freshness proof.
            if not force_first_scan and target_has_prior_history:
                for it in regular_items:
                    pub = getattr(it, "published_at", None)
                    prec = str(getattr(it, "date_precision", "unknown") or "unknown").lower()
                    if pub is None or prec == "approx_relative" or prec not in _TRUSTED_DATE_PRECISIONS:
                        continue
                    pub_utc = _ensure_utc(pub)
                    if pub_utc > ref_now + timedelta(days=1):
                        continue
                    if prec == "day":
                        if cutoff_enabled is not None and pub_utc.date() < cutoff_enabled.date():
                            continue
                        if pub_utc.date() < (ref_now - max_age_day).date():
                            continue
                    else:
                        if cutoff_enabled is not None and pub_utc < cutoff_enabled:
                            continue
                        if pub_utc < (ref_now - max_age_exact):
                            continue
                    sec_report.confirmed_new.append(it)
                    sec_report.reasons[str(it.item_id).strip()] = "layer1_temporal"
                    report.fresh_items.append(it)
                    all_first = False
            sec_report.new_head_anchors = [str(it.item_id).strip() for it in regular_items[:_MAX_HEAD_ANCHORS]]
            sec_report.new_max_numeric_id = _infer_monotonic_max_id(regular_items) if allow_monotonic_id else None
            sec_report.new_pending_map = {}
            report.section_reports[sec] = sec_report
            report.updated_head_anchors[sec] = sec_report.new_head_anchors
            if allow_monotonic_id and sec_report.new_max_numeric_id is not None:
                report.updated_max_numeric_id[sec] = sec_report.new_max_numeric_id
            else:
                report.updated_max_numeric_id.pop(sec, None)
            report.updated_pending_candidates[sec] = {}
            for it in sec_report.items_to_mark_seen:
                pub = getattr(it, "published_at", None)
                nid = getattr(it, "numeric_id", None)
                report.items_to_mark_seen.append(
                    (
                        str(it.item_id).strip(),
                        _ensure_utc(pub).isoformat() if pub is not None else None,
                        sec,
                        nid if isinstance(nid, int) and not isinstance(nid, bool) else None,
                    )
                )
            continue

        all_first = False

        # Compute structural signals for Layer 3 & Layer 4
        unseen_regular = [it for it in regular_items if str(it.item_id).strip() not in seen_set]
        unseen_ratio = (len(unseen_regular) / len(regular_items)) if regular_items else 0.0
        regular_id_set = {str(it.item_id).strip() for it in regular_items}
        surviving_anchors = [a for a in prev_anchors if a in regular_id_set]

        # Find index of first previously seen (or surviving anchor) non-pinned item
        anchor_set = set(prev_anchors)
        first_seen_idx = len(regular_items)
        for idx, it in enumerate(regular_items):
            iid = str(it.item_id).strip()
            if iid in seen_set or iid in anchor_set:
                first_seen_idx = idx
                break

        # Helper to check Layer 1 & Layer 2 proofs for an item
        def _has_layer1_proof(it: Any) -> bool:
            pub = getattr(it, "published_at", None)
            if pub is None:
                return False
            prec = str(getattr(it, "date_precision", "unknown") or "unknown").lower()
            if prec == "approx_relative" or prec not in _TRUSTED_DATE_PRECISIONS:
                return False
            pub_utc = _ensure_utc(pub)
            # Reject nonsensical future dates (> 1 day ahead of reference clock)
            if pub_utc > ref_now + timedelta(days=1):
                return False
            if prec == "day":
                if cutoff_enabled is not None and pub_utc.date() < cutoff_enabled.date():
                    return False
                if pub_utc.date() < (ref_now - max_age_day).date():
                    return False
                return True
            if cutoff_enabled is not None and pub_utc < cutoff_enabled:
                return False
            if pub_utc < (ref_now - max_age_exact):
                return False
            return True

        def _has_layer2_proof(it: Any) -> bool:
            if prev_max_nid is None:
                return False
            nid = getattr(it, "numeric_id", None)
            if not isinstance(nid, int) or isinstance(nid, bool) or nid <= 0:
                return False
            return prev_max_nid < nid <= (prev_max_nid + _max_numeric_jump(prev_max_nid))

        strong_proof_ids = {
            str(it.item_id).strip()
            for it in unseen_regular
            if _has_layer1_proof(it) or _has_layer2_proof(it)
        }
        unseen_without_proof = [
            it for it in unseen_regular if str(it.item_id).strip() not in strong_proof_ids
        ]

        # Layer 4: Drift Guard (anti-redesign / URL format change / sudden sort switch)
        # Do NOT let a single item with strong proof disable drift_guard for unrelated unproved items.
        drift_active = (
            seen_count >= 8
            and len(prev_anchors) >= 3
            and len(regular_items) >= 6
            and unseen_ratio > 0.60
            and len(surviving_anchors) == 0
            and len(unseen_without_proof) > 0
        )
        if drift_active:
            sec_report.drift_guard_triggered = True
            report.drift_guard_triggered = True
            # Still confirm any items that genuinely carry Layer 1 or Layer 2 proof
            strong_confirmed = [it for it in unseen_regular if str(it.item_id).strip() in strong_proof_ids]
            for sit in strong_confirmed:
                siid = str(sit.item_id).strip()
                sec_report.confirmed_new.append(sit)
                sec_report.reasons[siid] = "layer1_temporal" if _has_layer1_proof(sit) else "layer2_monotonic_id"
                sec_report.items_to_mark_seen.append(sit)
            # Track drift signature in pending map; only re-anchor silently if seen twice consistently
            sig_key = f"__drift__:{'|'.join(str(it.item_id).strip() for it in regular_items[:3])}"
            if sig_key in prev_pending:
                logger.warning(
                    "[NOTIF-WATCH] section=%s action=drift_reanchor ratio=%.2f items=%d",
                    sec,
                    unseen_ratio,
                    len(regular_items),
                )
                sec_report.items_to_mark_seen.extend(regular_items)
                sec_report.new_head_anchors = [str(it.item_id).strip() for it in regular_items[:_MAX_HEAD_ANCHORS]]
                sec_report.new_pending_map = {}
            else:
                logger.warning(
                    "[NOTIF-WATCH] section=%s action=drift_guard ratio=%.2f items=%d (holding unproved alerts)",
                    sec,
                    unseen_ratio,
                    len(regular_items),
                )
                sec_report.new_head_anchors = list(prev_anchors)
                sec_report.new_pending_map = {sig_key: now_iso}
            # Advance high-water mark only if monotonic IDs are allowed and a confirmed strong-proof item pushed it higher
            new_max_nid = prev_max_nid if allow_monotonic_id else None
            if allow_monotonic_id:
                for sit in strong_confirmed:
                    snid = getattr(sit, "numeric_id", None)
                    if isinstance(snid, int) and not isinstance(snid, bool) and snid > 0:
                        if new_max_nid is None:
                            new_max_nid = snid
                        elif new_max_nid < snid <= (new_max_nid + _max_numeric_jump(new_max_nid)):
                            new_max_nid = snid
            sec_report.new_max_numeric_id = new_max_nid
            report.section_reports[sec] = sec_report
            report.fresh_items.extend(sec_report.confirmed_new)
            report.updated_head_anchors[sec] = sec_report.new_head_anchors
            if allow_monotonic_id and sec_report.new_max_numeric_id is not None:
                report.updated_max_numeric_id[sec] = sec_report.new_max_numeric_id
            else:
                report.updated_max_numeric_id.pop(sec, None)
            report.updated_pending_candidates[sec] = sec_report.new_pending_map
            for it in sec_report.items_to_mark_seen:
                pub = getattr(it, "published_at", None)
                nid = getattr(it, "numeric_id", None)
                report.items_to_mark_seen.append(
                    (
                        str(it.item_id).strip(),
                        _ensure_utc(pub).isoformat() if pub is not None else None,
                        sec,
                        nid if isinstance(nid, int) and not isinstance(nid, bool) else None,
                    )
                )
            continue

        # Minimum surviving anchors required for Layer 3 structural head-diff proof
        min_required_anchors = min(2, len(prev_anchors)) if prev_anchors else 0
        # Allow Layer 3 when either enough anchors survive OR the top has enough seen items underneath
        has_seen_continuity = (
            (len(surviving_anchors) >= min_required_anchors and min_required_anchors > 0)
            or (not prev_anchors and first_seen_idx < len(regular_items))
        )

        new_pending: dict[str, str] = {}
        pending_id_set: set[str] = set()
        confirmed_seen_items: list[Any] = list(pinned_items)
        undated_unseen_count = sum(
            1 for x in unseen_regular if getattr(x, "published_at", None) is None
        )

        for idx, it in enumerate(regular_items):
            iid = str(it.item_id).strip()
            if iid in seen_set:
                confirmed_seen_items.append(it)
                continue

            pub = getattr(it, "published_at", None)
            prec = str(getattr(it, "date_precision", "unknown") or "unknown").lower()
            nid = getattr(it, "numeric_id", None)
            layer1 = _has_layer1_proof(it)
            layer2 = _has_layer2_proof(it)

            if layer1:
                sec_report.confirmed_new.append(it)
                sec_report.reasons[iid] = "layer1_temporal"
                confirmed_seen_items.append(it)
                continue

            if layer2:
                sec_report.confirmed_new.append(it)
                sec_report.reasons[iid] = "layer2_monotonic_id"
                confirmed_seen_items.append(it)
                continue

            # Reject items with numeric_id <= prev_max_nid before Layer 3 (stops forum bump false alerts)
            if (
                prev_max_nid is not None
                and isinstance(nid, int)
                and not isinstance(nid, bool)
                and 0 < nid <= prev_max_nid
            ):
                sec_report.reasons[iid] = "stale_numeric_id"
                confirmed_seen_items.append(it)
                continue

            # Close approx_relative loophole:
            # - > 14d: permanently reject (stale_approx_relative) and mark seen
            # - 2d..14d: depends on JSON-LD probe; do NOT mark seen if transient error or deferred by cap
            # - <= 2d: only allow Layer 3 when order_mode == "verified_latest"
            if prec == "approx_relative" and pub is not None:
                approx_age = ref_now - _ensure_utc(pub)
                if approx_age > _APPROX_MAX_AGE:
                    sec_report.reasons[iid] = "stale_approx_relative"
                    confirmed_seen_items.append(it)
                    continue
                if approx_age > _APPROX_GREY_ZONE_MIN:
                    probe_status = str(getattr(it, "probe_status", "") or "").strip().lower()
                    if probe_status in ("not_found", "blocked", "geo_blocked"):
                        sec_report.reasons[iid] = "approx_relative_probe_negative"
                        confirmed_seen_items.append(it)
                    else:
                        # Deferred by cap or transient error: leave unseen so next cycle can probe
                        sec_report.reasons[iid] = "approx_relative_grey_zone_pending"
                    continue
                if order_mode != "verified_latest":
                    sec_report.reasons[iid] = "approx_relative_unverified_order"
                    confirmed_seen_items.append(it)
                    continue

            # If item has an explicit timestamp and FAILED Layer 1 (it is old/backfill/future), reject permanently!
            if pub is not None and prec != "approx_relative":
                confirmed_seen_items.append(it)
                continue

            # Deferred by CDN probe cap: do NOT blindly confirm or mark seen (probe on next cycle)
            if pub is None and str(getattr(it, "probe_status", "") or "").strip().lower() == "deferred":
                sec_report.reasons[iid] = "cdn_probe_deferred"
                continue

            # Layer 3: Structural Head-Diff Proof for undated items (or <=2d approx_relative on verified_latest)
            is_above_seen = idx < first_seen_idx
            if order_mode != "non_chronological" and is_above_seen and has_seen_continuity:
                if order_mode == "verified_latest":
                    sec_report.confirmed_new.append(it)
                    sec_report.reasons[iid] = "layer3_verified_head_diff"
                    confirmed_seen_items.append(it)
                elif order_mode == "unverified_top":
                    if iid in prev_pending:
                        # Confirmed on 2nd consistent scan!
                        sec_report.confirmed_new.append(it)
                        sec_report.reasons[iid] = "layer3_two_scan_confirmed"
                        confirmed_seen_items.append(it)
                    else:
                        # Stage as pending candidate (do NOT mark seen yet!)
                        sec_report.pending_items.append(it)
                        new_pending[iid] = now_iso
                        pending_id_set.add(iid)
                        report.needs_fast_recheck = True
                else:
                    confirmed_seen_items.append(it)
            elif (
                order_mode == "non_chronological"
                and pub is None
                and not is_truncated
                and 1 <= undated_unseen_count <= 3
            ):
                # Conservative fallback for future gallery sites without /recent/ and without CDN Last-Modified
                if iid in prev_pending:
                    sec_report.confirmed_new.append(it)
                    sec_report.reasons[iid] = "layer3_non_chrono_two_scan"
                    confirmed_seen_items.append(it)
                else:
                    sec_report.pending_items.append(it)
                    new_pending[iid] = now_iso
                    pending_id_set.add(iid)
                    report.needs_fast_recheck = True
            else:
                # Below anchors (deletion shift) or non-chronological feed -> silently mark seen
                confirmed_seen_items.append(it)

        # Keep new_pending bounded
        if len(new_pending) > _MAX_PENDING_PER_SECTION:
            trimmed_keys = list(new_pending.keys())[:_MAX_PENDING_PER_SECTION]
            new_pending = {k: new_pending[k] for k in trimmed_keys}

        # Update head anchors excluding unconfirmed pending candidates
        stable_ids = [
            str(it.item_id).strip()
            for it in regular_items
            if str(it.item_id).strip() not in pending_id_set
        ]
        new_anchors = stable_ids[:_MAX_HEAD_ANCHORS] if stable_ids else list(prev_anchors)

        # Update monotonic numeric high-water mark (only advance upward on confirmed items)
        new_max_nid = prev_max_nid if allow_monotonic_id else None
        if allow_monotonic_id:
            inferred_now = _infer_monotonic_max_id([it for it in regular_items if str(it.item_id).strip() not in pending_id_set])
            if inferred_now is not None:
                if new_max_nid is None:
                    new_max_nid = inferred_now
                elif inferred_now > new_max_nid and inferred_now <= (new_max_nid + _max_numeric_jump(new_max_nid)):
                    new_max_nid = inferred_now

        sec_report.items_to_mark_seen = confirmed_seen_items
        sec_report.new_head_anchors = new_anchors
        sec_report.new_max_numeric_id = new_max_nid
        sec_report.new_pending_map = new_pending

        report.section_reports[sec] = sec_report
        report.fresh_items.extend(sec_report.confirmed_new)
        report.updated_head_anchors[sec] = new_anchors
        if allow_monotonic_id and new_max_nid is not None:
            report.updated_max_numeric_id[sec] = new_max_nid
        else:
            report.updated_max_numeric_id.pop(sec, None)
        report.updated_pending_candidates[sec] = new_pending

        for it in confirmed_seen_items:
            pub = getattr(it, "published_at", None)
            nid = getattr(it, "numeric_id", None)
            report.items_to_mark_seen.append(
                (
                    str(it.item_id).strip(),
                    _ensure_utc(pub).isoformat() if pub is not None else None,
                    sec,
                    nid if isinstance(nid, int) and not isinstance(nid, bool) else None,
                )
            )

    report.is_first_scan = all_first
    return report


__all__ = [
    "SectionEvaluation",
    "TargetChangeReport",
    "evaluate_target_changes",
]
