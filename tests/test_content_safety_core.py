from __future__ import annotations

import json
import pytest

from src.server import connector_registry
from src.server.content_safety_signals import (
    HtmlSafetySignal,
    inspect_html_safety,
    inspect_platform_item_flags,
    score_metadata_heuristics,
)
from src.server.content_safety_service import (
    ContentSafetyService,
    InvalidPinError,
    PinRequiredError,
    PinThrottledError,
)


def test_html_rta_headers_jsonld_and_age_gate_signals():
    rta = inspect_html_safety('<html><head><meta name="rating" content="RTA-5042-1996-1400-1577-RTA"></head></html>')
    assert isinstance(rta, HtmlSafetySignal)
    assert rta.is_nsfw is True
    assert rta.site_wide is True

    og_age = inspect_html_safety('<html><head><meta property="og:restrictions:age" content="18+"></head></html>')
    assert og_age.is_nsfw is True

    hdr = inspect_html_safety("<html><body>Hello</body></html>", headers={"X-Content-Rating": "mature"})
    assert hdr.is_nsfw is True

    jsonld = inspect_html_safety(
        '<script type="application/ld+json">{"@type":"VideoObject","isFamilyFriendly":false}</script>'
    )
    assert jsonld.is_nsfw is True

    age_gate = inspect_html_safety("<title>Age Verification - Are you 18+</title>")
    assert age_gate.is_nsfw is True
    assert age_gate.site_wide is True

    safe = inspect_html_safety("<title>Baking Recipes</title><body><p>Sourdough guide</p></body>")
    assert safe.is_nsfw is False
    assert safe.site_wide is False


def test_platform_flags_and_heuristics_false_positive_discipline():
    assert inspect_platform_item_flags({"possibly_sensitive": True})[0] is True
    assert inspect_platform_item_flags({"isSensitive": True})[0] is True
    assert inspect_platform_item_flags({"sensitive_media_warning": ["adult_content"]})[0] is True
    assert inspect_platform_item_flags({"nsfw": True})[0] is True
    assert inspect_platform_item_flags({"is_mature": True})[0] is True
    assert inspect_platform_item_flags({"age_limit": 18})[0] is True
    assert inspect_platform_item_flags({"age_limit": 0})[0] is False

    # Substring false-positive protection
    assert score_metadata_heuristics(title="Classic cocktail photography showcase")[0] is False
    assert score_metadata_heuristics(title="Sunset landscape architecture")[0] is False
    assert score_metadata_heuristics(title="Explicit NSFW 18+ gallery")[0] is True


@pytest.mark.parametrize("title", ["18+", "+18", "Galeria 18+", "Galeria +18 especial"])
def test_age_markers_are_explicit_without_visual_scanner(title):
    assert score_metadata_heuristics(title=title) == (True, "heuristic_explicit")


@pytest.mark.parametrize("title", ["18", "Natureza + paisagem", "118+", "+180"])
def test_age_marker_boundaries_and_neutral_plus(title):
    assert score_metadata_heuristics(title=title) == (False, "safe")


def test_age_marker_video_classification_without_scanner_and_override(tmp_path):
    svc = ContentSafetyService(tmp_path / "content_safety.json")
    svc.update_config(policies={"visualClassifierEnabled": False})
    for title in ("18+", "+18", "Natureza 18+"):
        verdict = svc.classify_video({"id": "sample", "title": title})
        assert verdict.is_nsfw is True
        assert verdict.reason == "heuristic_explicit"
    assert svc.classify_video({"title": "Paisagem"}).is_nsfw is False
    svc.set_override("videos", "sample", "sfw")
    assert svc.classify_video({"id": "sample", "title": "18+"}).is_nsfw is False


def test_precedence_and_remote_asset_rescue_and_mixed_non_escalation(tmp_path, monkeypatch):
    svc = ContentSafetyService(tmp_path / "content_safety.json")
    svc.record_learned_domain("portal.example", verdict="nsfw", reason="html_rta_meta")

    # Mixed connectors never escalate to a learned domain block.
    monkeypatch.setattr(connector_registry, "get_content_rating_for_host",
                        lambda host: "mixed" if host == "catalog.example" else "auto")
    svc.record_learned_domain("catalog.example", verdict="nsfw", reason="platform_flag")
    assert svc.classify_url("https://catalog.example/gallery/1").is_nsfw is False

    # Explicit sfw override rescues album AND populates safe asset allowlist
    album = {
        "session_id": "alb1",
        "title": "Set",
        "source_page": "https://portal.example/a/1",
        "folder": "Geral",
        "images": [{"url": "https://cdn.portal.example/img1.jpg"}],
    }
    assert svc.classify_album(album).is_nsfw is True
    svc.set_override("albums", "alb1", "sfw")
    assert svc.classify_album(album).is_nsfw is False

    svc.rebuild_safe_asset_allowlist([album], [], [], [])
    assert svc.classify_url("https://cdn.portal.example/img1.jpg", allow_safe_asset_rescue=True).is_nsfw is False

    # Strict domain block disables remote asset rescue
    svc.update_config(policies={"allowRemoteAssetsForSafeOverrides": False})
    assert svc.classify_url("https://cdn.portal.example/img1.jpg", allow_safe_asset_rescue=True).is_nsfw is True


def test_learned_domain_regional_subdomains_and_safe_suffixes(tmp_path):
    state_path = tmp_path / "content_safety.json"
    svc = ContentSafetyService(state_path)

    # Learning a regional subdomain stores the registrable root domain and matches siblings.
    svc.record_learned_domain("pt.xhamster.example", verdict="nsfw", reason="html_rta_meta")
    assert "xhamster.example" in svc._state["learnedDomains"]
    assert "pt.xhamster.example" not in svc._state["learnedDomains"]
    assert svc.classify_url("https://en.xhamster.example/videos/1").is_nsfw is True
    assert svc.classify_url("https://xhamster.example/").is_nsfw is True

    # Legacy on-disk regional entries still match sibling subdomains without mutating state.
    svc._state["learnedDomains"]["pt.legacyadult.example"] = {
        "verdict": "nsfw",
        "reason": "html_rta_meta",
        "updatedAt": "2026-12-01T00:00:00Z",
    }
    assert svc.classify_url("https://en.legacyadult.example/watch/1").is_nsfw is True
    assert svc.classify_url("https://legacyadult.example/").is_nsfw is True
    assert "pt.legacyadult.example" in svc._state["learnedDomains"]

    # Shared multi-tenant platforms never collapse to parent suffix.
    svc.record_learned_domain("alice.blogspot.com", verdict="nsfw", reason="html_rta_meta")
    svc.record_learned_domain("alice.github.io", verdict="nsfw", reason="html_rta_meta")
    assert "alice.blogspot.com" in svc._state["learnedDomains"]
    assert "blogspot.com" not in svc._state["learnedDomains"]
    assert svc.classify_url("https://alice.blogspot.com/post").is_nsfw is True
    assert svc.classify_url("https://bob.blogspot.com/post").is_nsfw is False
    assert svc.classify_url("https://alice.github.io/page").is_nsfw is True
    assert svc.classify_url("https://bob.github.io/page").is_nsfw is False

    # Multi-label public suffixes stay isolated across different sites, while matching siblings.
    svc.record_learned_domain("pt.site-a.com.br", verdict="nsfw", reason="html_rta_meta")
    assert "site-a.com.br" in svc._state["learnedDomains"]
    assert "com.br" not in svc._state["learnedDomains"]
    assert svc.classify_url("https://en.site-a.com.br/gallery").is_nsfw is True
    assert svc.classify_url("https://site-b.com.br/gallery").is_nsfw is False

    # Bare or www-prefixed legacy multi-tenant entries never over-block unrelated tenants.
    svc._state["learnedDomains"]["blogspot.com"] = {"verdict": "nsfw", "reason": "legacy"}
    svc._state["learnedDomains"]["www.github.io"] = {"verdict": "nsfw", "reason": "legacy"}
    svc._rebuild_learned_domain_index_locked()
    assert svc.classify_url("https://safe-blog.blogspot.com/post").is_nsfw is False
    assert svc.classify_url("https://safe-org.github.io/site").is_nsfw is False
    svc.record_learned_domain("nsfw-blog.blogspot.jp", verdict="nsfw", reason="html_rta_meta")
    assert svc.classify_url("https://nsfw-blog.blogspot.jp/post").is_nsfw is True
    assert svc.classify_url("https://safe-blog.blogspot.jp/post").is_nsfw is False

    # Deleting via a regional alias removes the canonical learned entry symmetrically without hitting other tenants.
    assert svc.delete_learned_domain("pt.xhamster.example") is True
    assert svc.classify_url("https://en.xhamster.example/videos/1").is_nsfw is False
    assert svc.delete_learned_domain("alice.blogspot.com") is True
    assert svc.classify_url("https://alice.blogspot.com/post").is_nsfw is False
    assert svc.classify_url("https://nsfw-blog.blogspot.jp/post").is_nsfw is True


def test_folder_playlist_trash_and_creator_inheritance(tmp_path):
    svc = ContentSafetyService(tmp_path / "content_safety.json")
    svc.record_learned_domain("portal.example", verdict="nsfw", reason="html_rta_meta")

    # Mixed folder stays visible; all-NSFW folder hides; creator_folder_map propagates source
    albums = [
        {"session_id": "a_sfw", "title": "Nature", "source_page": "https://safe.example/1", "folder": "Geral"},
        {"session_id": "a_nsfw", "title": "Night", "source_page": "https://portal.example/2", "folder": "Geral"},
        {"session_id": "a_only", "title": "Vip", "source_page": "https://portal.example/3", "folder": "CreatorX"},
    ]
    assert svc.classify_album_folder("Geral", albums).is_nsfw is False
    assert svc.classify_album_folder("CreatorX", albums).is_nsfw is True

    # Playlist filters NSFW items & swaps NSFW coverUrl
    playlist = {
        "id": "pl1",
        "name": "Mix",
        "coverUrl": "https://cdn.portal.example/bad-cover.jpg",
        "items": [
            {"key": "1", "title": "Bad", "sourceUrl": "https://portal.example/v1", "thumbnailUrl": "https://cdn.portal.example/t1.jpg"},
            {"key": "2", "title": "Good", "sourceUrl": "https://safe.example/v2", "thumbnailUrl": "https://cdn.safe.example/t2.jpg"},
        ],
    }
    verdict, safe_items, safe_cover = svc.classify_playlist(playlist)
    assert verdict.is_nsfw is False
    assert [it["key"] for it in safe_items] == ["2"]
    assert safe_cover == "https://cdn.safe.example/t2.jpg"

    # Trash item with empty summary source_page falls back to underlying trashed album JSON
    trash_albums = tmp_path / "trash_albums"
    trash_albums.mkdir()
    (trash_albums / "alb_t1.json").write_text(
        json.dumps({"album_id": "alb_t1", "source_page": "https://portal.example/a/99"}),
        encoding="utf-8",
    )
    trash_entry = {
        "id": "trash_album_alb_t1",
        "type": "album",
        "title": "Plain Title",
        "original_location": "Geral",
        "metadata": {"session_id": "alb_t1", "source_page": ""},
    }
    assert svc.classify_trash_item(trash_entry, trash_albums_dir=trash_albums).is_nsfw is True


def test_pin_scrypt_throttle_and_start_locked_on_boot(tmp_path):
    path = tmp_path / "content_safety.json"
    svc = ContentSafetyService(path)
    svc.update_config(new_pin="2468", start_locked_on_boot=True)
    svc.toggle(True)

    # Disabling without PIN raises PinRequiredError
    with pytest.raises(PinRequiredError):
        svc.toggle(False)

    for _ in range(5):
        with pytest.raises(InvalidPinError):
            svc.toggle(False, pin="0000")
    with pytest.raises(PinThrottledError) as exc_info:
        svc.toggle(False, pin="2468")
    assert exc_info.value.retry_after >= 1

    # Status payload never exposes overrides
    status = svc.get_status_payload()
    assert status["enabled"] is True
    assert "overrides" not in status

    # Fresh boot forces enabled=True when startLockedOnBoot=True
    svc2 = ContentSafetyService(path)
    assert svc2.is_enabled() is True


def test_connector_registry_parses_content_rating_across_all_types(tmp_path, monkeypatch):
    cfg = tmp_path / "connectors.json"
    cfg.write_text(
        json.dumps(
            {
                "catalogs": [
                    {
                        "id": "cat1",
                        "displayName": "Cat",
                        "baseUrl": "https://catalog.example",
                        "domains": ["catalog.example"],
                        "contentRating": "nsfw",
                    }
                ],
                "forums": [
                    {
                        "id": "for1",
                        "displayName": "Board",
                        "baseUrl": "https://board.example",
                        "domains": ["board.example"],
                        "contentRating": "sfw",
                    }
                ],
                "videoPortals": [
                    {
                        "id": "vp1",
                        "displayName": "Portal",
                        "canonicalOrigin": "https://portal.example",
                        "domains": ["portal.example"],
                        "contentRating": "nsfw",
                    }
                ],
                "imageHosts": [
                    {
                        "id": "ih1",
                        "domains": ["imgcdn.example"],
                        "contentRating": "nsfw",
                    }
                ],
                "nativeAdapters": [
                    {
                        "id": "nat1",
                        "displayName": "Nat",
                        "originUrl": "https://native.example",
                        "domains": ["native.example"],
                        "contentRating": "mixed",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg))
    connector_registry.clear_connector_cache()

    assert connector_registry.get_content_rating_for_host("catalog.example") == "nsfw"
    assert connector_registry.get_content_rating_for_host("board.example") == "sfw"
    assert connector_registry.get_content_rating_for_host("portal.example") == "nsfw"
    assert connector_registry.get_content_rating_for_host("imgcdn.example") == "nsfw"
    assert connector_registry.get_content_rating_for_host("native.example") == "mixed"
    assert connector_registry.get_content_rating_for_source("vp1") == "nsfw"
    assert connector_registry.get_content_rating_for_source("nat1") == "mixed"


def test_heuristics_multilingual_camelcase_and_filename():
    explicit_samples = [
        {"title": "ANAL ONLY Getting In"},
        {"title": "Anal Gape ATM"},
        {"title": "ALL ANAL Showcase"},
        {"title": "Pawg Fucks Hard 1080p"},
        {"title": "Deepthroats Latina"},
        {"title": "Big Tit Babe Tight Ass"},
        {"title": "Perfeito Busty MILFs obter seus butthole"},
        {"filename": "BigTitBabe_TightAss.mp4"},
        {"rel_path": "Archive/AnalOnlyClip.mp4"},
        {"title": "Fixação anal fodido"},
        {"title": "Garganta Profunda Sem Censura"},
        {"title": "Suruba e boquete explícito"},
        {"title": "Creampie Compilation 4K"},
        {"title": "Angel Wicky - Punished With a Huge Cock For Her Crimes"},
        {"title": "Sophie Reade cheats on husband with BBC & gets Pissed on"},
    ]
    for kwargs in explicit_samples:
        is_nsfw, _ = score_metadata_heuristics(**kwargs)
        assert is_nsfw is True, f"Expected NSFW for {kwargs}"


def test_heuristics_benign_zero_false_positives():
    benign_samples = [
        {"title": "Data Analysis 101"},
        {"title": "Classic Cocktail Recipe"},
        {"title": "Quarterly Assessment Review"},
        {"title": "NASA Roman Space Telescope"},
        {"title": "Tight Budget Schedule"},
        {"title": "Assassin's Creed Gameplay"},
        {"title": "Wildlife Documentary 4K"},
        {"title": "Classic Rock Hits"},
        {"title": "Mature Oak Tree Care"},
        {"title": "Adult Swim Animation"},
        {"title": "Moby Dick Chapter 3"},
        {"title": "The Fucking Truth About Politics"},
        {"title": "Why Creators Are Leaving OnlyFans"},
    ]
    for kwargs in benign_samples:
        is_nsfw, _ = score_metadata_heuristics(**kwargs)
        assert is_nsfw is False, f"Unexpected false positive for {kwargs}"


def test_learn_domains_from_explicit_items_protects_mixed_hosts(tmp_path):
    svc = ContentSafetyService(state_path=tmp_path / "content_safety.json")
    items = [
        {
            "id": "sib_1",
            "title": "Model Solo 2 x104 3000px",
            "source_page": "https://adult-forum.example/threads/111-solo",
        },
        {
            "id": "sib_2",
            "title": "Model Punished With a Huge Cock",
            "source_page": "https://adult-forum.example/threads/222-explicit",
        },
        {
            "id": "mix_1",
            "title": "Clip cheats on husband with BBC & gets Pissed on",
            "source_page": "https://yandex.com/video/preview/123",
        },
        {
            "id": "mix_2",
            "title": "Creampie post",
            "source_page": "https://www.instagram.com/p/abc/",
        },
    ]
    learned = svc.learn_domains_from_explicit_items(items)
    assert learned == ["adult-forum.example"]
    # Sibling album on the non-mixed adult forum is now classified NSFW automatically.
    assert svc.classify_album(items[0]).is_nsfw is True
    # Mixed search/social platforms MUST NEVER be learned site-wide.
    assert svc.classify_url("https://yandex.com/search?text=cats").is_nsfw is False
    assert svc.classify_url("https://www.instagram.com/nasa/").is_nsfw is False
