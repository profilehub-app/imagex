"""Anti-regression tests for Phase 4: SQLite telemetry, 3-stage TimelineAlgoEngine, and Safe Mode isolation."""

from __future__ import annotations

import time


def test_telemetry_store_persists_events_dislikes_and_related_edges(tmp_path):
    from src.server.timeline_telemetry_store import TimelineTelemetryStore

    db_path = tmp_path / "timeline_algo.db"
    store1 = TimelineTelemetryStore(db_path=db_path)
    store1.record_event(
        event_type="watch_complete",
        item_id="v101",
        creator_id="clara",
        source_id="streamhub",
        title="Analog Synth Mastering Guide",
        tags=["analog synth", "mastering"],
        media_kind="video",
        dwell_ms=42000,
        completion_ratio=0.92,
        content_rating="sfw",
    )
    store1.record_related_edges(
        "v101",
        [
            {
                "id": "v102",
                "title": "Tape Saturation Workflow",
                "originalUrl": "https://streamhub.example/watch/v102",
                "creatorId": "clara",
                "source": "streamhub",
                "weight": 2.0,
            }
        ],
        content_rating="sfw",
    )
    store1.add_dislike("item", "bad-item-9", content_rating="sfw")

    store2 = TimelineTelemetryStore(db_path=db_path)
    assert len(store2.list_events()) == 1
    assert store2.list_events()[0]["title"] == "Analog Synth Mastering Guide"
    assert len(store2.list_related_edges()) == 1
    assert store2.list_related_edges()[0]["related_item_id"] == "v102"
    assert len(store2.list_dislikes()) == 1
    assert store2.list_dislikes()[0]["target_key"] == "bad-item-9"


def test_algo_engine_decay_tfidf_related_demotion_and_mmr_diversity(tmp_path):
    from src.server.timeline_algorithm import TimelineAlgoEngine
    from src.server.timeline_telemetry_store import TimelineTelemetryStore

    now = 1_750_000_000.0
    store = TimelineTelemetryStore(db_path=tmp_path / "algo.db")

    # Old stale interest (60 days ago) should decay well below recent strong activity.
    store.record_event(
        event_type="like",
        item_id="old-1",
        creator_id="old_creator",
        source_id="streamhub",
        title="Watercolor Landscapes",
        tags=["painting"],
        created_at=now - (60.0 * 86400.0),
    )
    # Recent strong activity on analog synth + search reinforcement + related graph.
    store.record_event(
        event_type="watch_complete",
        item_id="seed-synth",
        creator_id="clara",
        source_id="streamhub",
        title="Modular Analog Synth Patching",
        tags=["modular", "synthwave"],
        completion_ratio=0.95,
        dwell_ms=90000,
        created_at=now - 3600.0,
    )
    store.record_event(
        event_type="search",
        query_text="modular synthwave",
        created_at=now - 1800.0,
    )
    store.record_related_edges(
        "seed-synth",
        [{"id": "rel-1", "title": "Euclidean Sequencer Tutorial", "creatorId": "lucas", "weight": 2.5}],
        updated_at=now - 1800.0,
    )
    store.add_dislike("creator", "spam_creator", created_at=now - 600.0)
    store.record_event(
        event_type="quick_skip",
        item_id="skipped-1",
        creator_id="other",
        title="Modular Synth Pitch",
        dwell_ms=1200,
        created_at=now - 500.0,
    )

    engine = TimelineAlgoEngine(store)
    candidates = [
        {"id": "spam-1", "creatorId": "spam_creator", "creatorName": "Spam", "source": "streamhub", "title": "Modular Synth Spam", "tags": ["modular"], "date": "2026-06-05"},
        {"id": "old-topic", "creatorId": "old_creator", "creatorName": "Old", "source": "catalog", "title": "Watercolor Basics", "tags": ["painting"], "date": "2026-06-01"},
        {"id": "skipped-1", "creatorId": "other", "creatorName": "Other", "source": "streamhub", "title": "Modular Synth Pitch", "tags": ["modular"], "date": "2026-06-05"},
        {"id": "synth-a1", "creatorId": "clara", "creatorName": "Clara", "source": "streamhub", "title": "Modular Synth Basslines", "tags": ["modular", "synthwave"], "publishedAt": now - 7200},
        {"id": "synth-a2", "creatorId": "clara", "creatorName": "Clara", "source": "streamhub", "title": "Modular Synth Clock Sync", "tags": ["modular", "synthwave"], "publishedAt": now - 7200},
        {"id": "synth-a3", "creatorId": "clara", "creatorName": "Clara", "source": "streamhub", "title": "Modular Synth Filter Sweep", "tags": ["modular", "synthwave"], "publishedAt": now - 7200},
        {"id": "rel-1", "creatorId": "lucas", "creatorName": "Lucas", "source": "catalog", "title": "Euclidean Sequencer Tutorial", "tags": ["sequencer"], "publishedAt": now - 3600},
    ]

    result = engine.rank_candidates(candidates, safe_mode=False, limit=10, now=now)
    ranked_ids = [item["id"] for item in result["items"]]

    assert "spam-1" not in ranked_ids
    assert result["filteredDisliked"] == 1
    assert ranked_ids.index("synth-a1") < ranked_ids.index("old-topic")
    assert ranked_ids.index("synth-a1") < ranked_ids.index("skipped-1")
    assert "rel-1" in ranked_ids[:3]

    # Verify MMR diversity prevents >2 consecutive same-creator items when alternate creators exist.
    run = 0
    prev_creator = None
    for item in result["items"]:
        cid = item["creatorId"]
        run = run + 1 if cid == prev_creator else 1
        prev_creator = cid
        assert run <= 2


def test_algo_endpoints_and_safe_mode_isolation_without_restart(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from src.server import server as server_mod
    from src.server import timeline_algorithm as algo_mod
    from src.server import timeline_omni_service as omni_mod
    from src.server.content_safety_service import ContentSafetyService
    from src.server.timeline_search_providers import SearchPageResult, SearchProviderCapabilities

    monkeypatch.setenv("IMAGEX_TIMELINE_ALGO_DB", str(tmp_path / "endpoints_algo.db"))

    isolated_safety = ContentSafetyService(state_path=tmp_path / "safety.json")
    isolated_safety._state["enabled"] = True
    isolated_safety._state["revision"] = 10
    isolated_safety._state["overrides"] = {"sources": {"nsfw_portal": "nsfw", "clean_src": "safe"}}
    isolated_safety._refresh_snapshots_locked()
    monkeypatch.setattr(algo_mod, "get_content_safety_service", lambda: isolated_safety)
    monkeypatch.setattr(omni_mod, "get_content_safety_service", lambda: isolated_safety)

    omni_mod._OMNI_SEARCH_CACHE.clear()

    class _MockSafetyProvider:
        def __init__(self, sid: str, title: str):
            self.capabilities = SearchProviderCapabilities(
                source_id=sid,
                display_name=sid.title(),
                categories=("videos",),
                supports_live_connector=False,
            )
            self._title = title

        def available(self) -> bool:
            return True

        async def search(self, client, query, category, cursor=None, options=None):
            return SearchPageResult(
                source_id=self.capabilities.source_id,
                category=category,
                items=[
                    {
                        "id": f"{self.capabilities.source_id}:1",
                        "type": "video",
                        "source": self.capabilities.source_id,
                        "title": self._title,
                        "originalUrl": f"https://streamhub.example/{self.capabilities.source_id}/1",
                    }
                ],
                has_more=False,
            )

    monkeypatch.setattr(
        omni_mod,
        "_available_timeline_search_providers",
        lambda: [
            _MockSafetyProvider("clean_src", "Horizon Acoustic Live"),
            _MockSafetyProvider("nsfw_portal", "Horizon After Hours"),
        ],
    )

    client = TestClient(server_mod.app)

    # Record one SFW event and one explicit NSFW event
    r_ev1 = client.post(
        "/api/profile-hub/timeline/algo/event",
        json={
            "eventType": "like",
            "itemId": "sfw-item",
            "creatorId": "acoustic_artist",
            "sourceId": "clean_src",
            "title": "Acoustic Fingerstyle Etude",
            "tags": ["acoustic"],
            "contentRating": "sfw",
        },
    )
    assert r_ev1.status_code == 200 and r_ev1.json()["ok"] is True

    r_ev2 = client.post(
        "/api/profile-hub/timeline/algo/event",
        json={
            "eventType": "like",
            "itemId": "nsfw-item",
            "creatorId": "nsfw_artist",
            "sourceId": "nsfw_portal",
            "title": "Restricted Studio Session",
            "tags": ["restricted"],
            "contentRating": "nsfw",
        },
    )
    assert r_ev2.status_code == 200

    # Under Safe Mode: /algo/profile hides NSFW events/terms; /for-you drops nsfw_portal; /omni-search & /search-sources exclude nsfw_portal
    prof_safe = client.get("/api/profile-hub/timeline/algo/profile").json()
    assert prof_safe["summary"]["eventCount"] == 1
    assert all(t["term"] != "restricted" for t in prof_safe["topTerms"])

    for_you_safe = client.post(
        "/api/profile-hub/timeline/for-you",
        json={
            "candidates": [
                {"id": "c-sfw", "source": "clean_src", "creatorId": "acoustic_artist", "title": "Acoustic Guitar Cover", "type": "video"},
                {"id": "c-nsfw", "source": "nsfw_portal", "creatorId": "nsfw_artist", "title": "Restricted Clip", "type": "video"},
            ]
        },
    ).json()
    assert [i["id"] for i in for_you_safe["items"]] == ["c-sfw"]
    assert for_you_safe["filteredSafety"] == 1

    sources_safe = client.get("/api/profile-hub/timeline/search-sources").json()
    assert [s["id"] for s in sources_safe["sources"]] == ["clean_src"]

    search_safe = client.post(
        "/api/profile-hub/timeline/omni-search",
        json={"query": "horizon", "source": "all", "category": "all"},
    ).json()
    assert [p["source"] for p in search_safe["posts"]] == ["clean_src"]

    # Disable Safe Mode (revision increments): full catalog & profile restore immediately without restarting!
    isolated_safety._state["enabled"] = False
    isolated_safety._state["revision"] = 11
    isolated_safety._refresh_snapshots_locked()

    prof_open = client.get("/api/profile-hub/timeline/algo/profile").json()
    assert prof_open["summary"]["eventCount"] == 2

    sources_open = client.get("/api/profile-hub/timeline/search-sources").json()
    assert {s["id"] for s in sources_open["sources"]} == {"clean_src", "nsfw_portal"}

    search_open = client.post(
        "/api/profile-hub/timeline/omni-search",
        json={"query": "horizon", "source": "all", "category": "all"},
    ).json()
    assert {p["source"] for p in search_open["posts"]} == {"clean_src", "nsfw_portal"}

    # Feedback & reset work cleanly
    r_fb = client.post(
        "/api/profile-hub/timeline/algo/feedback",
        json={"kind": "not_interested", "itemId": "c-sfw", "sourceId": "clean_src"},
    )
    assert r_fb.status_code == 200
    after_fb = client.post(
        "/api/profile-hub/timeline/for-you",
        json={"candidates": [{"id": "c-sfw", "source": "clean_src", "title": "Acoustic Guitar Cover", "type": "video"}]},
    ).json()
    assert after_fb["items"] == []

    r_reset = client.post("/api/profile-hub/timeline/algo/reset")
    assert r_reset.status_code == 200
    assert client.get("/api/profile-hub/timeline/algo/profile").json()["summary"]["eventCount"] == 0
