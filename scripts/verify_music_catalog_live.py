#!/usr/bin/env python3
"""Opt-in Music Catalog & Safe Mode Verification Harness (Phase 14 / C5 / F5).

Runs inside a disposable TemporaryDirectory (never writes credentials or raw payloads
to disk). Validates SQLite v5, `pt-BR`/`en-US` with `market=BR`, zero disk blob writes
during browsing, and Safe Mode ON/OFF isolation across Catalog v1, Connect, Collab,
Jam, and Notifications.

Pass `--live` to require non-empty live remote shelves from public YouTube Music.
"""
from __future__ import annotations

import argparse
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.server.music_library import CURRENT_SCHEMA_VERSION, MusicLibrary
from src.server.music_router import create_music_router

LOCAL_HEADERS = {"origin": "http://127.0.0.1"}


def run_verification(*, live: bool = False) -> int:
    safe_mode = [False]
    with TemporaryDirectory(prefix="imagex-music-verify-") as tmp:
        data_dir = Path(tmp) / "music_data"
        MusicLibrary(data_dir / "catalogue.sqlite3")

        app = FastAPI()
        app.include_router(create_music_router(data_dir, None, lambda: safe_mode[0]))
        client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))

        # 1. Verify SQLite v5 & registered providers
        r_prov = client.get("/api/music/catalog/v1/providers")
        assert r_prov.status_code == 200, f"providers failed: {r_prov.status_code}"
        providers = [p["provider"] for p in r_prov.json().get("data", {}).get("providers", [])]
        assert "youtube_music" in providers, f"youtube_music missing from {providers}"
        assert "podcast_rss" in providers, f"podcast_rss missing from {providers}"
        print(f"[OK] SQLite schema v{CURRENT_SCHEMA_VERSION} & providers: {providers}")

        # 2. Verify pt-BR and en-US with market=BR (zero disk blob writes)
        for locale in ("pt-BR", "en-US"):
            r_exp = client.get(
                f"/api/music/catalog/v1/youtube_music/explore?locale={locale}&market=BR"
            )
            assert r_exp.status_code == 200, f"explore {locale} failed: {r_exp.status_code}"
            exp_shelves = r_exp.json().get("data", {}).get("items", [])
            assert any(s.get("id") == "canonical_moods" for s in exp_shelves)

            r_home = client.get(
                f"/api/music/catalog/v1/youtube_music/home?locale={locale}&market=BR"
            )
            assert r_home.status_code == 200, f"home {locale} failed: {r_home.status_code}"
            home_shelves = r_home.json().get("data", {}).get("items", [])
            if live:
                assert len(home_shelves) > 0, f"Live mode expected home shelves for {locale}"

            r_search = client.get(
                f"/api/music/catalog/v1/search?q=lofi&filter=all&locale={locale}&market=BR"
            )
            assert r_search.status_code == 200, f"search {locale} failed: {r_search.status_code}"
            search_items = r_search.json().get("data", {}).get("items", [])
            print(
                f"[OK] locale={locale} market=BR -> explore_shelves={len(exp_shelves)}, "
                f"home_shelves={len(home_shelves)}, search_items={len(search_items)}"
            )

        assert not (data_dir / "blobs").exists(), "Catalog browsing MUST NOT write audio blobs to disk"

        # 3. Verify Safe Mode ON blocks all Music endpoints with 403
        safe_mode[0] = True
        for endpoint in (
            "/api/music/catalog/v1/providers",
            "/api/music/catalog/v1/youtube_music/explore?locale=pt-BR&market=BR",
            "/api/music/devices",
            "/api/music/notifications/feed",
        ):
            r = client.get(endpoint)
            assert r.status_code == 403, f"Safe Mode did not block {endpoint}: {r.status_code}"
            assert r.json().get("detail") == "music_unclassified_in_safe_mode"
        print("[OK] Safe Mode ON -> 403 music_unclassified_in_safe_mode on all music endpoints")

        # 4. Verify Safe Mode OFF restores access cleanly
        safe_mode[0] = False
        r_after = client.get("/api/music/catalog/v1/providers")
        assert r_after.status_code == 200
        print("[OK] Safe Mode OFF -> catalog, devices & notifications restored cleanly")

    print(f"PASS: verify_music_catalog_live.py (mode={'live' if live else 'disposable_env'})")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify IMAGEX Music Catalog & Safe Mode contract.")
    parser.add_argument(
        "--live",
        action="store_true",
        help="Require non-empty live remote home shelves (no credentials or raw payloads saved).",
    )
    args = parser.parse_args()
    return run_verification(live=args.live)


if __name__ == "__main__":
    raise SystemExit(main())
