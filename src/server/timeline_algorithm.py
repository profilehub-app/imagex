"""3-Stage Local Recommendation Engine (TF-IDF + Decay, Multi-Factor Scoring, MMR Diversity)."""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime
import math
import time
from typing import Any

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

from .content_safety_service import get_content_safety_service
from .timeline_search_ranking import normalize_search_text, tokenize_search_query
from .timeline_telemetry_store import TimelineTelemetryStore, get_timeline_telemetry_store

_HALF_LIFE_EVENTS_SEC = 14.0 * 86400.0
_HALF_LIFE_FRESHNESS_SEC = 7.0 * 86400.0

_ALGO_STOPWORDS = frozenset(
    {
        "the", "and", "for", "with", "from", "this", "that", "your", "you", "our", "all",
        "new", "best", "full", "official", "watch", "video", "videos", "clip", "clips",
        "hd", "uhd", "4k", "1080p", "720p", "60fps",
        "para", "com", "sem", "que", "uma", "dos", "das", "nos", "nas", "por", "como",
        "mais", "menos", "muito", "sobre", "entre", "novo", "nova", "melhor", "ver",
    }
)


def _extract_terms(*texts: Any) -> list[str]:
    """Extract normalized unigrams and adjacent bigrams excluding stopwords."""
    unigrams: list[str] = []
    for raw in texts:
        if not raw:
            continue
        if isinstance(raw, (list, tuple, set)):
            joined = " ".join(str(x) for x in raw if x)
        else:
            joined = str(raw)
        for tok in tokenize_search_query(joined):
            if len(tok) < 3 or tok.isdigit() or tok in _ALGO_STOPWORDS:
                continue
            unigrams.append(tok)

    seen: set[str] = set()
    terms: list[str] = []
    for u in unigrams:
        if u not in seen:
            seen.add(u)
            terms.append(u)
    for idx in range(len(unigrams) - 1):
        bigram = f"{unigrams[idx]} {unigrams[idx + 1]}"
        if bigram not in seen:
            seen.add(bigram)
            terms.append(bigram)
    return terms


def _event_signal_weight(ev: dict[str, Any]) -> float:
    """Map an engagement event row into a signed base signal weight."""
    etype = str(ev.get("event_type") or "").strip().lower()
    comp = ev.get("completion_ratio")
    dwell = ev.get("dwell_ms")

    if etype == "watch_complete":
        if comp is not None and float(comp) >= 0.85:
            return 5.0
        return 3.5 if (comp is None or float(comp) >= 0.6) else 2.2
    if etype == "replay":
        return 4.0
    if etype == "like":
        return 4.0
    if etype == "favorite":
        return 3.6
    if etype == "playlist_add":
        return 4.2
    if etype == "follow":
        return 3.8
    if etype == "save":
        return 3.2
    if etype == "search":
        return 2.2
    if etype == "profile_open":
        return 2.0
    if etype == "tag_click":
        return 1.8
    if etype == "watch_progress":
        ms = float(dwell or 0)
        return min(2.5, 0.5 + (ms / 30_000.0))
    if etype == "quick_skip":
        ms = float(dwell or 0)
        return -3.5 if ms < 5000 else -1.2
    if etype == "unlike":
        return -2.0
    if etype == "not_interested":
        return -8.0
    if etype == "less_creator":
        return -6.0
    if etype == "mute_source":
        return -6.0
    return 1.0


def _decay_factor(created_at: float, now: float, half_life_sec: float) -> float:
    age = max(0.0, now - created_at)
    return math.pow(0.5, age / half_life_sec)


def _parse_candidate_timestamp(item: dict[str, Any]) -> float | None:
    for key in ("publishedAt", "createdAt", "timestamp", "date"):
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
            continue
    return None


@dataclass
class UserAlgoProfile:
    term_weights: dict[str, float] = field(default_factory=dict)
    term_idf: dict[str, float] = field(default_factory=dict)
    term_norm: float = 0.0
    creator_weights: dict[str, float] = field(default_factory=dict)
    source_weights: dict[str, float] = field(default_factory=dict)
    source_counts: dict[str, int] = field(default_factory=dict)
    kind_weights: dict[str, float] = field(default_factory=dict)
    seen_penalties: dict[str, float] = field(default_factory=dict)
    related_item_weights: dict[str, float] = field(default_factory=dict)
    related_creator_weights: dict[str, float] = field(default_factory=dict)
    disliked_items: set[str] = field(default_factory=set)
    disliked_creators: set[str] = field(default_factory=set)
    disliked_topics: set[str] = field(default_factory=set)
    disliked_sources: set[str] = field(default_factory=set)
    total_positive_events: int = 0


class TimelineAlgoEngine:
    """Multi-stage recommendation & MMR ranking engine backed by TimelineTelemetryStore."""

    def __init__(self, store: TimelineTelemetryStore | None = None) -> None:
        self.store = store or get_timeline_telemetry_store()

    def build_user_profile(
        self,
        *,
        safe_mode: bool = False,
        now: float | None = None,
    ) -> UserAlgoProfile:
        now_ts = float(now) if now is not None else time.time()
        events = self.store.list_events(limit=1200, safe_mode=safe_mode)
        dislikes = self.store.list_dislikes(safe_mode=safe_mode)
        edges = self.store.list_related_edges(safe_mode=safe_mode, limit=600)

        profile = UserAlgoProfile()

        for dl in dislikes:
            kind = str(dl.get("kind") or "").lower()
            target = str(dl.get("target_key") or "").strip().lower()
            if not target:
                continue
            if kind == "item":
                profile.disliked_items.add(target)
            elif kind == "creator":
                profile.disliked_creators.add(target)
            elif kind == "topic":
                profile.disliked_topics.add(target)
            elif kind == "source":
                profile.disliked_sources.add(target)

        doc_terms_list: list[list[str]] = []
        df_counts: Counter[str] = Counter()
        raw_term_scores: dict[str, float] = {}
        positive_seed_weights: dict[str, float] = {}

        for ev in events:
            weight = _event_signal_weight(ev)
            decay = _decay_factor(float(ev.get("created_at") or now_ts), now_ts, _HALF_LIFE_EVENTS_SEC)
            signed = weight * decay

            item_id = str(ev.get("item_id") or "").strip().lower()
            creator_id = str(ev.get("creator_id") or "").strip().lower()
            source_id = str(ev.get("source_id") or "").strip().lower()
            media_kind = str(ev.get("media_kind") or "").strip().lower()

            if signed > 0:
                profile.total_positive_events += 1
                if item_id:
                    positive_seed_weights[item_id] = max(positive_seed_weights.get(item_id, 0.0), signed)

            etype = str(ev.get("event_type") or "").lower()
            if item_id:
                if etype in {"quick_skip", "not_interested"}:
                    profile.seen_penalties[item_id] = max(profile.seen_penalties.get(item_id, 0.0), 4.5 * decay)
                elif etype in {"watch_complete", "like", "favorite", "save"}:
                    profile.seen_penalties[item_id] = max(profile.seen_penalties.get(item_id, 0.0), 2.5 * decay)

            if creator_id:
                profile.creator_weights[creator_id] = profile.creator_weights.get(creator_id, 0.0) + signed
            if source_id:
                profile.source_weights[source_id] = profile.source_weights.get(source_id, 0.0) + signed
                profile.source_counts[source_id] = profile.source_counts.get(source_id, 0) + 1
            if media_kind:
                profile.kind_weights[media_kind] = profile.kind_weights.get(media_kind, 0.0) + signed

            terms = _extract_terms(ev.get("title"), ev.get("tags"), ev.get("query_text"))
            if terms:
                doc_terms_list.append(terms)
                for term in set(terms):
                    df_counts[term] += 1
                for term in terms:
                    raw_term_scores[term] = raw_term_scores.get(term, 0.0) + signed

        num_docs = max(1, len(doc_terms_list))
        for term, raw_score in raw_term_scores.items():
            if raw_score <= 0.0:
                continue
            df = df_counts.get(term, 0)
            idf = math.log((num_docs + 1.0) / (df + 1.0)) + 1.0
            profile.term_idf[term] = idf
            profile.term_weights[term] = raw_score * idf

        profile.term_norm = math.sqrt(sum(v * v for v in profile.term_weights.values()))

        # Populate Related Graph co-occurrence weights from positively engaged seed items.
        for edge in edges:
            seed = str(edge.get("seed_item_id") or "").strip().lower()
            seed_strength = positive_seed_weights.get(seed, 0.0)
            if seed_strength <= 0.0:
                continue
            decay = _decay_factor(float(edge.get("updated_at") or now_ts), now_ts, _HALF_LIFE_EVENTS_SEC)
            rel_id = str(edge.get("related_item_id") or "").strip().lower()
            rel_url = str(edge.get("related_url") or "").strip().lower()
            rel_creator = str(edge.get("related_creator") or "").strip().lower()
            boost = float(edge.get("weight") or 1.0) * math.log1p(seed_strength) * decay
            if rel_id:
                profile.related_item_weights[rel_id] = profile.related_item_weights.get(rel_id, 0.0) + boost
            if rel_url:
                profile.related_item_weights[rel_url] = profile.related_item_weights.get(rel_url, 0.0) + boost
            if rel_creator:
                profile.related_creator_weights[rel_creator] = (
                    profile.related_creator_weights.get(rel_creator, 0.0) + boost * 0.65
                )

        return profile

    def rank_candidates(
        self,
        candidates: list[dict[str, Any]],
        *,
        safe_mode: bool = False,
        limit: int = 80,
        now: float | None = None,
    ) -> dict[str, Any]:
        now_ts = float(now) if now is not None else time.time()
        safety = get_content_safety_service()
        profile = self.build_user_profile(safe_mode=safe_mode, now=now_ts)

        filtered_safety = 0
        filtered_disliked = 0
        scored: list[dict[str, Any]] = []

        for cand in candidates:
            item_id = str(cand.get("id") or "").strip()
            orig_url = str(cand.get("originalUrl") or cand.get("url") or "").strip()
            creator_id = str(cand.get("creatorId") or "").strip()
            creator_name = str(cand.get("creatorName") or "").strip()
            source_id = str(cand.get("source") or cand.get("site") or "").strip().lower()
            media_kind = str(cand.get("type") or cand.get("mediaKind") or "video").strip().lower()

            if safe_mode:
                if (source_id and safety.classify_source(source_id).is_nsfw) or safety.classify_library_item(cand).is_nsfw:
                    filtered_safety += 1
                    continue

            id_low = item_id.lower()
            url_low = orig_url.lower()
            creator_low = creator_id.lower()
            creator_name_low = creator_name.lower()
            if (
                (id_low and id_low in profile.disliked_items)
                or (url_low and url_low in profile.disliked_items)
                or (creator_low and creator_low in profile.disliked_creators)
                or (creator_name_low and creator_name_low in profile.disliked_creators)
                or (source_id and source_id in profile.disliked_sources)
            ):
                filtered_disliked += 1
                continue

            norm_title_tags = normalize_search_text(
                f"{cand.get('title') or ''} {' '.join(cand.get('tags') or [])}"
            )
            if profile.disliked_topics and any(
                topic in norm_title_tags for topic in profile.disliked_topics if topic
            ):
                filtered_disliked += 1
                continue

            cand_terms = _extract_terms(cand.get("title"), cand.get("tags"), cand.get("caption"))
            tfidf_score = 0.0
            if profile.term_norm > 0.0 and cand_terms:
                cand_vec: dict[str, float] = {}
                for t in cand_terms:
                    idf = profile.term_idf.get(t, 1.0)
                    cand_vec[t] = cand_vec.get(t, 0.0) + idf
                cand_norm = math.sqrt(sum(v * v for v in cand_vec.values()))
                if cand_norm > 0.0:
                    dot = sum(profile.term_weights.get(t, 0.0) * w for t, w in cand_vec.items())
                    cosine = dot / (profile.term_norm * cand_norm)
                    tfidf_score = cosine * 10.0

            creator_affinity = 0.0
            for key in (creator_low, creator_name_low):
                if key and key in profile.creator_weights:
                    creator_affinity = max(creator_affinity, profile.creator_weights[key])
            creator_component = min(6.0, max(-4.0, creator_affinity * 1.15))

            related_component = max(
                profile.related_item_weights.get(id_low, 0.0),
                profile.related_item_weights.get(url_low, 0.0),
                profile.related_creator_weights.get(creator_low, 0.0),
                profile.related_creator_weights.get(creator_name_low, 0.0),
            )

            ts = _parse_candidate_timestamp(cand)
            freshness = 2.0 * _decay_factor(ts, now_ts, _HALF_LIFE_FRESHNESS_SEC) if ts else 0.8

            kind_component = min(1.5, max(-1.0, profile.kind_weights.get(media_kind, 0.0) * 0.25))
            source_component = min(1.5, max(-1.5, profile.source_weights.get(source_id, 0.0) * 0.15))

            # UCB1 exploration bonus for under-explored sources
            src_seen = profile.source_counts.get(source_id, 0)
            ucb_explore = 1.6 * math.sqrt(math.log(profile.total_positive_events + 2.0) / (src_seen + 1.0))

            seen_penalty = max(
                profile.seen_penalties.get(id_low, 0.0),
                profile.seen_penalties.get(url_low, 0.0),
            )

            total_score = (
                tfidf_score
                + creator_component
                + related_component
                + freshness
                + kind_component
                + source_component
                + ucb_explore
                - seen_penalty
            )

            if related_component >= max(tfidf_score, creator_component, 0.8):
                reason_kind = "related"
            elif creator_component >= max(tfidf_score, 1.2):
                reason_kind = "creator"
            elif tfidf_score >= 1.2:
                reason_kind = "topic"
            elif ucb_explore >= 1.1:
                reason_kind = "explore"
            else:
                reason_kind = "fresh"

            item_copy = dict(cand)
            item_copy["algoScore"] = round(total_score, 4)
            item_copy["algoReason"] = {"kind": reason_kind}
            scored.append(
                {
                    "item": item_copy,
                    "score": total_score,
                    "creatorKey": creator_low or creator_name_low or f"{source_id}:{id_low}",
                    "sourceKey": source_id or "unknown",
                }
            )

        # Stage 3: MMR Diversity Re-ranking
        remaining = list(scored)
        remaining.sort(key=lambda e: -e["score"])
        chosen: list[dict[str, Any]] = []
        lambda_rel = 0.78

        while remaining and len(chosen) < max(1, int(limit)):
            last_creator = chosen[-1]["creatorKey"] if chosen else None
            has_alternate = last_creator is not None and any(
                c["creatorKey"] != last_creator for c in remaining
            )
            recent_sources = [c["sourceKey"] for c in chosen[-4:]]

            best_idx = 0
            best_mmr = -float("inf")
            for idx, cand in enumerate(remaining):
                ckey = cand["creatorKey"]
                tail_run = 0
                for prev in reversed(chosen):
                    if prev["creatorKey"] == ckey:
                        tail_run += 1
                    else:
                        break
                if tail_run >= 2 and has_alternate:
                    continue

                creator_redundancy = (3.5 if chosen and chosen[-1]["creatorKey"] == ckey else 0.0) + sum(
                    1.2 for prev in chosen[-4:] if prev["creatorKey"] == ckey
                )
                source_redundancy = sum(0.8 for src in recent_sources if src == cand["sourceKey"])
                mmr_val = lambda_rel * cand["score"] - (1.0 - lambda_rel) * (creator_redundancy + source_redundancy)
                if mmr_val > best_mmr:
                    best_mmr = mmr_val
                    best_idx = idx

            picked = remaining.pop(best_idx)
            chosen.append(picked)

        return {
            "ok": True,
            "items": [entry["item"] for entry in chosen],
            "filteredDisliked": filtered_disliked,
            "filteredSafety": filtered_safety,
            "safetySig": f"{int(safe_mode)}:{safety.get_revision()}",
        }


router = APIRouter(tags=["timeline-algo"])


class AlgoEventRequest(BaseModel):
    eventType: str
    itemId: str | None = None
    creatorId: str | None = None
    sourceId: str | None = None
    title: str | None = None
    tags: list[str] = Field(default_factory=list)
    mediaKind: str | None = None
    durationSec: float | None = None
    dwellMs: int | None = None
    completionRatio: float | None = None
    queryText: str | None = None
    contentRating: str | None = None
    relatedItems: list[dict[str, Any]] = Field(default_factory=list)


class AlgoFeedbackRequest(BaseModel):
    kind: str  # not_interested | less_creator | mute_source | dislike_topic
    itemId: str | None = None
    creatorId: str | None = None
    sourceId: str | None = None
    topic: str | None = None
    title: str | None = None
    tags: list[str] = Field(default_factory=list)
    contentRating: str | None = None


class ForYouRequest(BaseModel):
    candidates: list[dict[str, Any]] = Field(default_factory=list)
    limit: int = 80


def _infer_rating(
    *,
    explicit: str | None,
    source_id: str | None,
    item_id: str | None,
    title: str | None,
    tags: list[str],
) -> str:
    if explicit and explicit.strip().lower() in {"sfw", "nsfw"}:
        return explicit.strip().lower()
    safety = get_content_safety_service()
    if source_id and safety.classify_source(source_id).is_nsfw:
        return "nsfw"
    if safety.classify_library_item(
        {"id": item_id or "", "source": source_id or "", "title": title or "", "tags": tags}
    ).is_nsfw:
        return "nsfw"
    return "sfw"


@router.post("/algo/event")
async def record_timeline_algo_event(req: AlgoEventRequest):
    store = get_timeline_telemetry_store()
    rating = _infer_rating(
        explicit=req.contentRating,
        source_id=req.sourceId,
        item_id=req.itemId,
        title=req.title,
        tags=req.tags,
    )
    ev_id = store.record_event(
        event_type=req.eventType,
        item_id=req.itemId,
        creator_id=req.creatorId,
        source_id=req.sourceId,
        title=req.title,
        tags=req.tags,
        media_kind=req.mediaKind,
        duration_sec=req.durationSec,
        dwell_ms=req.dwellMs,
        completion_ratio=req.completionRatio,
        query_text=req.queryText,
        content_rating=rating,
    )
    etype = req.eventType.strip().lower()
    if etype == "not_interested" and req.itemId:
        store.add_dislike("item", req.itemId, content_rating=rating)
    elif etype == "less_creator" and req.creatorId:
        store.add_dislike("creator", req.creatorId, content_rating=rating)
    elif etype == "mute_source" and req.sourceId:
        store.add_dislike("source", req.sourceId, content_rating=rating)

    edges_added = 0
    if req.itemId and req.relatedItems:
        edges_added = store.record_related_edges(req.itemId, req.relatedItems, content_rating=rating)
    return {"ok": True, "eventId": ev_id, "edgesAdded": edges_added}


@router.post("/algo/feedback")
async def record_timeline_algo_feedback(req: AlgoFeedbackRequest):
    store = get_timeline_telemetry_store()
    rating = _infer_rating(
        explicit=req.contentRating,
        source_id=req.sourceId,
        item_id=req.itemId,
        title=req.title,
        tags=req.tags,
    )
    kind_norm = req.kind.strip().lower()
    if kind_norm in {"not_interested", "item"} and req.itemId:
        store.add_dislike("item", req.itemId, content_rating=rating)
        store.record_event(
            event_type="not_interested",
            item_id=req.itemId,
            creator_id=req.creatorId,
            source_id=req.sourceId,
            title=req.title,
            tags=req.tags,
            content_rating=rating,
        )
    elif kind_norm in {"less_creator", "creator"} and req.creatorId:
        store.add_dislike("creator", req.creatorId, content_rating=rating)
        store.record_event(
            event_type="less_creator",
            creator_id=req.creatorId,
            source_id=req.sourceId,
            content_rating=rating,
        )
    elif kind_norm in {"mute_source", "source"} and req.sourceId:
        store.add_dislike("source", req.sourceId, content_rating=rating)
        store.record_event(
            event_type="mute_source",
            source_id=req.sourceId,
            content_rating=rating,
        )
    elif kind_norm in {"dislike_topic", "topic"} and req.topic:
        norm_topic = normalize_search_text(req.topic)
        if norm_topic:
            store.add_dislike("topic", norm_topic, content_rating=rating)
    return {"ok": True}


@router.get("/algo/profile")
async def get_timeline_algo_profile():
    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()
    store = get_timeline_telemetry_store()
    engine = TimelineAlgoEngine(store)
    profile = engine.build_user_profile(safe_mode=safe_locked)
    top_terms = [
        {"term": k, "weight": round(v, 3)}
        for k, v in sorted(profile.term_weights.items(), key=lambda kv: -kv[1])[:20]
    ]
    top_creators = [
        {"creator": k, "weight": round(v, 3)}
        for k, v in sorted(profile.creator_weights.items(), key=lambda kv: -kv[1])[:15]
        if v > 0
    ]
    return {
        "ok": True,
        "summary": store.get_profile_summary(safe_mode=safe_locked),
        "topTerms": top_terms,
        "topCreators": top_creators,
        "safetySig": f"{int(safe_locked)}:{safety.get_revision()}",
    }


@router.post("/algo/reset")
async def reset_timeline_algo_profile():
    get_timeline_telemetry_store().reset_profile()
    return {"ok": True}


@router.post("/for-you")
async def rank_timeline_for_you(req: ForYouRequest, request: Request):
    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()
    engine = TimelineAlgoEngine(get_timeline_telemetry_store())
    return engine.rank_candidates(
        req.candidates,
        safe_mode=safe_locked,
        limit=max(1, min(int(req.limit or 80), 250)),
    )
