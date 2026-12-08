"""BM25-lite lexical relevance scoring, anti-noise filtering, and diversity ranking for Omni-Search."""

from __future__ import annotations

import re
import unicodedata
from datetime import datetime
from typing import Any

_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
_MULTI_SPACE_RE = re.compile(r"\s+")
_BADGE_ONLY_RE = re.compile(
    r"^(?:\d{1,2}:\d{2}(?::\d{2})?|4k|8k|hd|uhd|fhd|sd|\d{3,4}p|\d{2}fps|\s)+$",
    re.IGNORECASE,
)
_COMPACT_COUNT_RE = re.compile(r"^\s*([0-9]+(?:[.,][0-9]+)?)\s*([kmb]?)\s*$", re.IGNORECASE)
_MIN_HOMEPAGE_NOISE_DUMP = 4
_RELEVANCE_DIVERSITY_BAND = 1.5


def normalize_search_text(text: str) -> str:
    """Normalize text by stripping diacritics, lowercasing, and keeping alphanumeric tokens."""
    if not text:
        return ""
    decomposed = unicodedata.normalize("NFKD", str(text))
    ascii_str = "".join(ch for ch in decomposed if not unicodedata.combining(ch)).lower()
    cleaned = _NON_ALNUM_RE.sub(" ", ascii_str)
    return _MULTI_SPACE_RE.sub(" ", cleaned).strip()


def tokenize_search_query(query: str) -> list[str]:
    """Split a normalized search query into deduplicated ordered tokens."""
    norm = normalize_search_text(query)
    if not norm:
        return []
    raw_tokens = [tok for tok in norm.split(" ") if tok]
    long_tokens = [tok for tok in raw_tokens if len(tok) >= 2]
    chosen = long_tokens if long_tokens else raw_tokens
    seen: set[str] = set()
    out: list[str] = []
    for tok in chosen:
        if tok not in seen:
            seen.add(tok)
            out.append(tok)
    return out


def _extract_url_slug_text(item: dict[str, Any]) -> str:
    """Extract normalized descriptive words from trailing URL path segments."""
    raw_url = str(item.get("originalUrl") or item.get("profileUrl") or item.get("url") or "").strip()
    if not raw_url:
        return ""
    path = raw_url.split("?", 1)[0].split("#", 1)[0]
    parts = [p for p in path.split("/") if p]
    if not parts:
        return ""
    tail = " ".join(parts[-2:])
    return normalize_search_text(tail)


def _extract_fields(item: dict[str, Any]) -> tuple[str, str, str, str, str]:
    """Return raw title plus normalized (title, creator, tags, url_slug) strings."""
    raw_title = str(item.get("title") or item.get("name") or item.get("caption") or "").strip()
    norm_title = normalize_search_text(raw_title)

    creator_parts = [
        str(item.get(k) or "").strip()
        for k in ("creatorName", "creatorHandle", "displayName", "handle", "username", "authorName")
    ]
    norm_creator = normalize_search_text(" ".join(p for p in creator_parts if p))

    raw_tags = item.get("tags")
    if isinstance(raw_tags, (list, tuple, set)):
        tags_text = " ".join(str(t) for t in raw_tags if t)
    else:
        tags_text = str(raw_tags or "")
    desc_text = str(item.get("description") or item.get("bio") or "").strip()
    norm_tags = normalize_search_text(f"{tags_text} {desc_text}")
    norm_slug = _extract_url_slug_text(item)
    return raw_title, norm_title, norm_creator, norm_tags, norm_slug


def _field_token_contribution(words: list[str], token: str, weight: float) -> tuple[float, bool]:
    """Compute BM25-lite saturated token contribution and whether the token matched."""
    if not words:
        return 0.0, False
    exact_tf = sum(1 for w in words if w == token)
    if exact_tf > 0:
        saturated = exact_tf / (exact_tf + 1.2)
        return weight * saturated * 2.2, True
    if len(token) >= 3 and any(w.startswith(token) for w in words):
        saturated = 1.0 / (1.0 + 1.2)
        return weight * saturated * 2.2 * 0.55, True
    return 0.0, False


def score_search_item_relevance(
    item: dict[str, Any],
    query: str,
    *,
    is_profile: bool = False,
) -> float:
    """Compute a BM25-lite lexical relevance score for a search result item or profile."""
    norm_query = normalize_search_text(query)
    if not norm_query:
        return 0.0
    tokens = tokenize_search_query(query)
    if not tokens:
        return 0.0

    raw_title, norm_title, norm_creator, norm_tags, norm_slug = _extract_fields(item)
    title_words = norm_title.split() if norm_title else []
    creator_words = norm_creator.split() if norm_creator else []
    tags_words = norm_tags.split() if norm_tags else []
    slug_words = norm_slug.split() if norm_slug else []

    primary_weight, secondary_weight = (3.5, 4.5) if is_profile else (4.5, 3.5)
    phrase_primary, phrase_secondary = (9.0, 12.0) if is_profile else (12.0, 9.0)

    lexical_score = 0.0
    if len(norm_query) >= 3:
        if norm_query in norm_title:
            lexical_score += phrase_primary
        if norm_query in norm_creator:
            lexical_score += phrase_secondary
        if norm_query in norm_tags or norm_query in norm_slug:
            lexical_score += 5.0

    matched_tokens = 0
    for tok in tokens:
        c_title, hit_title = _field_token_contribution(title_words, tok, primary_weight)
        c_creator, hit_creator = _field_token_contribution(creator_words, tok, secondary_weight)
        c_tags, hit_tags = _field_token_contribution(tags_words, tok, 2.2)
        c_slug, hit_slug = _field_token_contribution(slug_words, tok, 1.8)
        lexical_score += c_title + c_creator + c_tags + c_slug
        if hit_title or hit_creator or hit_tags or hit_slug:
            matched_tokens += 1

    if len(tokens) >= 2 and matched_tokens == len(tokens):
        lexical_score += 4.0

    if lexical_score <= 0.0:
        return 0.0

    tie_breaker = 0.0
    if raw_title and not _BADGE_ONLY_RE.fullmatch(raw_title):
        tie_breaker += 0.4
    has_verified_creator = (
        item.get("creatorAttribution") != "source_only"
        and bool(
            str(
                item.get("creatorName") or item.get("displayName") or (item.get("name") if is_profile else "") or ""
            ).strip()
        )
    )
    if has_verified_creator:
        tie_breaker += 0.3
    if str(item.get("thumbnail") or item.get("creatorAvatar") or item.get("avatar") or "").strip():
        tie_breaker += 0.2

    return round(lexical_score + tie_breaker, 4)


_RELATIVE_TIME_RE = re.compile(
    r"\b(\d+)\s*(second|sec|minute|min|hour|hr|day|week|month|year|segundo|minuto|hora|dia|semana|meses|mes|mês|ano)s?\b",
    re.IGNORECASE,
)
_EMBEDDED_COMPACT_COUNT_RE = re.compile(r"([0-9]+(?:\.[0-9]+)?)\s*([kmb])?\b", re.IGNORECASE)


def _parse_relative_timestamp(text: str) -> float:
    low = text.strip().lower()
    if not low:
        return 0.0
    now = datetime.now().timestamp()
    if low in {"just now", "today", "agora", "hoje"}:
        return now
    if low in {"yesterday", "ontem"}:
        return now - 86400.0
    m = _RELATIVE_TIME_RE.search(low)
    if not m:
        return 0.0
    qty = float(m.group(1))
    unit = m.group(2).lower()
    unit_sec = {
        "second": 1.0, "sec": 1.0, "segundo": 1.0,
        "minute": 60.0, "min": 60.0, "minuto": 60.0,
        "hour": 3600.0, "hr": 3600.0, "hora": 3600.0,
        "day": 86400.0, "dia": 86400.0,
        "week": 604800.0, "semana": 604800.0,
        "month": 2592000.0, "mes": 2592000.0, "mês": 2592000.0, "meses": 2592000.0,
        "year": 31536000.0, "ano": 31536000.0,
    }.get(unit, 0.0)
    return max(0.0, now - qty * unit_sec) if unit_sec > 0.0 else 0.0


def _extract_sort_timestamp(item: dict[str, Any]) -> float:
    """Parse numeric, ISO-8601, or relative date/timestamp fields into epoch seconds."""
    for key in ("publishedAt", "createdAt", "date", "timestamp", "updatedAt"):
        val = item.get(key)
        if val is None or val == "":
            continue
        if isinstance(val, (int, float)):
            num = float(val)
            return num / 1000.0 if num > 1e12 else num
        text = str(val).strip()
        if not text:
            continue
        try:
            num = float(text)
            return num / 1000.0 if num > 1e12 else num
        except ValueError:
            pass
        try:
            iso = text[:-1] + "+00:00" if text.endswith("Z") else text
            return datetime.fromisoformat(iso).timestamp()
        except ValueError:
            pass
        rel_ts = _parse_relative_timestamp(text)
        if rel_ts > 0.0:
            return rel_ts
    return 0.0


def _parse_numeric_metric(val: Any) -> float:
    """Parse numeric counts including K/M/B suffixes and labeled/localized strings."""
    if val is None or val == "":
        return 0.0
    if isinstance(val, (int, float)):
        return float(val)
    raw = str(val).strip()
    if not raw:
        return 0.0
    # Handle pt-BR/EU decimal comma before suffix (e.g. '1,2M') and thousand separators ('4.500' or '4,500')
    norm = re.sub(r"(\d),(\d{1,2})\s*([kmb])\b", r"\1.\2\3", raw, flags=re.IGNORECASE)
    norm = re.sub(r"(?<=\d)[.,](?=\d{3}(?:\D|$))", "", norm)
    norm = norm.replace(",", "")
    m = _COMPACT_COUNT_RE.match(norm) or _EMBEDDED_COMPACT_COUNT_RE.search(norm)
    if not m:
        return 0.0
    base = float(m.group(1))
    suffix = (m.group(2) or "").lower()
    mult = {"": 1.0, "k": 1_000.0, "m": 1_000_000.0, "b": 1_000_000_000.0}.get(suffix, 1.0)
    return base * mult


def _extract_popularity(item: dict[str, Any]) -> float:
    """Extract comparable popularity metric across heterogeneous search items."""
    best = 0.0
    for key in ("views", "viewCount", "likes", "likeCount", "score", "followerCount", "subscribers"):
        val = _parse_numeric_metric(item.get(key))
        if val > best:
            best = val
    return best


def _normalize_sort_mode(sort_by: str) -> str:
    norm = (sort_by or "relevance").strip().lower()
    if norm in {"recent", "latest", "newest", "date"}:
        return "recent"
    if norm in {"popular", "views", "top", "likes"}:
        return "popular"
    return "relevance"


def filter_and_rank_search_items(
    items_by_source: dict[str, list[dict[str, Any]]],
    query: str,
    *,
    sort_by: str = "relevance",
    is_profile: bool = False,
) -> tuple[list[dict[str, Any]], int]:
    """Filter homepage-fallback noise and rank items with source-diverse tie breaking."""
    mode = _normalize_sort_mode(sort_by)
    source_order = list(items_by_source.keys())

    scored_by_source: dict[str, list[tuple[float, float, float, int, dict[str, Any]]]] = {}
    any_global_match = False

    for src_id in source_order:
        raw_list = items_by_source.get(src_id) or []
        entries: list[tuple[float, float, float, int, dict[str, Any]]] = []
        for idx, raw_item in enumerate(raw_list):
            score = score_search_item_relevance(raw_item, query, is_profile=is_profile)
            if score > 0.0:
                any_global_match = True
            ts = _extract_sort_timestamp(raw_item)
            pop = _extract_popularity(raw_item)
            annotated = dict(raw_item)
            annotated["relevanceScore"] = score
            entries.append((score, ts, pop, idx, annotated))
        scored_by_source[src_id] = entries

    filtered_noise = 0
    queues: dict[str, list[tuple[float, float, float, int, dict[str, Any]]]] = {}

    for src_id in source_order:
        entries = scored_by_source[src_id]
        drop_zero = (
            len(entries) >= _MIN_HOMEPAGE_NOISE_DUMP
            if is_profile
            else (any_global_match or len(entries) >= _MIN_HOMEPAGE_NOISE_DUMP)
        )
        kept: list[tuple[float, float, float, int, dict[str, Any]]] = []
        for entry in entries:
            item_obj = entry[4]
            is_catalog_album = (
                not is_profile
                and (
                    str(item_obj.get("type") or "").lower() == "album"
                    or bool(item_obj.get("needsEnrichment"))
                )
            )
            if drop_zero and entry[0] <= 0.0 and not is_catalog_album:
                filtered_noise += 1
            else:
                kept.append(entry)
        if not kept:
            continue
        if mode == "recent":
            kept.sort(key=lambda e: (-e[1], -e[0], e[3]))
        elif mode == "popular":
            kept.sort(key=lambda e: (-e[2], -e[0], e[3]))
        else:
            kept.sort(key=lambda e: (-e[0], e[3]))
        queues[src_id] = kept

    if not queues:
        return [], filtered_noise

    positions: dict[str, int] = {sid: 0 for sid in source_order if sid in queues}
    rr_cursor = 0
    ranked: list[dict[str, Any]] = []
    num_sources = len(source_order)

    while positions:
        active_sids = [sid for sid in source_order if sid in positions]
        if not active_sids:
            break

        if mode == "recent":
            max_ts = max(queues[sid][positions[sid]][1] for sid in active_sids)
            if max_ts > 0.0:
                eligible_sids = [sid for sid in active_sids if queues[sid][positions[sid]][1] == max_ts]
                max_rel = max(queues[sid][positions[sid]][0] for sid in eligible_sids)
                eligible_set = {
                    sid for sid in eligible_sids if queues[sid][positions[sid]][0] == max_rel
                }
            else:
                max_rel = max(queues[sid][positions[sid]][0] for sid in active_sids)
                eligible_set = {
                    sid
                    for sid in active_sids
                    if queues[sid][positions[sid]][0] >= max_rel - _RELEVANCE_DIVERSITY_BAND
                }
        elif mode == "popular":
            max_pop = max(queues[sid][positions[sid]][2] for sid in active_sids)
            if max_pop > 0.0:
                eligible_sids = [sid for sid in active_sids if queues[sid][positions[sid]][2] == max_pop]
                max_rel = max(queues[sid][positions[sid]][0] for sid in eligible_sids)
                eligible_set = {
                    sid for sid in eligible_sids if queues[sid][positions[sid]][0] == max_rel
                }
            else:
                max_rel = max(queues[sid][positions[sid]][0] for sid in active_sids)
                eligible_set = {
                    sid
                    for sid in active_sids
                    if queues[sid][positions[sid]][0] >= max_rel - _RELEVANCE_DIVERSITY_BAND
                }
        else:
            max_rel = max(queues[sid][positions[sid]][0] for sid in active_sids)
            eligible_set = {
                sid
                for sid in active_sids
                if queues[sid][positions[sid]][0] >= max_rel - _RELEVANCE_DIVERSITY_BAND
            }

        chosen_sid = active_sids[0]
        for offset in range(num_sources):
            cand_idx = (rr_cursor + offset) % num_sources
            cand_sid = source_order[cand_idx]
            if cand_sid in eligible_set:
                chosen_sid = cand_sid
                rr_cursor = (cand_idx + 1) % num_sources
                break

        pos = positions[chosen_sid]
        ranked.append(queues[chosen_sid][pos][4])
        if pos + 1 >= len(queues[chosen_sid]):
            del positions[chosen_sid]
        else:
            positions[chosen_sid] = pos + 1

    return ranked, filtered_noise
