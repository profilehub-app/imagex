# -*- coding: utf-8 -*-
"""
Automated Regression Guard for IMAGEX Music Hub UI & i18n.

Protects the Music module from accidental regressions during future bugfixes,
refactors, or feature additions:
1. Enforces 100% key parity between pt-BR and en-US in musicHubTranslations.ts.
2. Ensures MusicPlaylist uses MusicPlaylistSortMenu (never a raw <select> bound
   to t.rail.sortRecent) and supports all 5 canonical playlist sort modes.
3. Verifies critical Music Hub UI modules and CSS contracts remain intact.
"""

import json
import os
import re
import subprocess
from pathlib import Path

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
MUSIC_I18N_PATH = os.path.join(
    REPO_ROOT, "frontend-mobile-preview", "src", "i18n", "musicHubTranslations.ts"
)
MUSIC_LIBRARY_PATH = os.path.join(
    REPO_ROOT,
    "frontend-mobile-preview",
    "src",
    "components",
    "music",
    "hub",
    "screens",
    "MusicLibrary.tsx",
)
MUSIC_PLAYLIST_PATH = os.path.join(
    REPO_ROOT,
    "frontend-mobile-preview",
    "src",
    "components",
    "music",
    "hub",
    "screens",
    "MusicPlaylist.tsx",
)
MUSIC_SORT_MENU_PATH = os.path.join(
    REPO_ROOT,
    "frontend-mobile-preview",
    "src",
    "components",
    "music",
    "hub",
    "parts",
    "MusicPlaylistSortMenu.tsx",
)
MUSIC_HUB_CSS_PATH = os.path.join(
    REPO_ROOT, "frontend-mobile-preview", "src", "components", "music", "music-hub.css"
)


def _extract_music_hub_translations():
    """Parses musicHubTranslationsPtBR and musicHubTranslationsEnUS via Node."""
    rel_path = "frontend-mobile-preview/src/i18n/musicHubTranslations.ts"
    script = f"""
    const fs = require('fs');
    let content = fs.readFileSync('{rel_path}', 'utf8');
    content = content
      .replace(/export\\s+type\\s+[\\s\\S]*?;/g, '')
      .replace(/export\\s+const\\s+musicHubTranslationsPtBR\\s*(?::\\s*[^=]+)?=/, 'global.musicHubTranslationsPtBR =')
      .replace(/export\\s+const\\s+musicHubTranslationsEnUS\\s*(?::\\s*[^=]+)?=/, 'global.musicHubTranslationsEnUS =')
      .replace(/\\s+as\\s+const;/g, ';');
    eval(content);
    process.stdout.write(JSON.stringify({{ pt: global.musicHubTranslationsPtBR, en: global.musicHubTranslationsEnUS }}));
    """
    res = subprocess.run(
        ["node", "-e", script],
        capture_output=True,
        text=True,
        encoding="utf-8",
        cwd=REPO_ROOT,
    )
    assert res.returncode == 0, f"Node failed to parse musicHubTranslations.ts: {res.stderr}"
    return json.loads(res.stdout)


def _flatten_keys(obj, prefix=""):
    keys = {}
    for k, v in obj.items():
        full = f"{prefix}.{k}" if prefix else k
        if isinstance(v, dict):
            keys.update(_flatten_keys(v, full))
        else:
            keys[full] = v
    return keys


def test_music_hub_translations_exact_parity():
    """pt-BR and en-US in musicHubTranslations.ts must have 100% mirrored, non-empty keys."""
    data = _extract_music_hub_translations()
    pt_flat = _flatten_keys(data["pt"])
    en_flat = _flatten_keys(data["en"])

    assert pt_flat, "musicHubPtBR must not be empty"
    assert en_flat, "musicHubEnUS must not be empty"

    missing_in_en = set(pt_flat) - set(en_flat)
    missing_in_pt = set(en_flat) - set(pt_flat)
    assert not missing_in_en, f"Music Hub keys in pt-BR missing in en-US: {sorted(missing_in_en)}"
    assert not missing_in_pt, f"Music Hub keys in en-US missing in pt-BR: {sorted(missing_in_pt)}"

    empty_pt = [k for k, v in pt_flat.items() if isinstance(v, str) and not v.strip()]
    empty_en = [k for k, v in en_flat.items() if isinstance(v, str) and not v.strip()]
    assert not empty_pt, f"Empty pt-BR Music Hub translation values: {empty_pt}"
    assert not empty_en, f"Empty en-US Music Hub translation values: {empty_en}"


def test_playlist_sort_labels_and_modes_contract():
    """Playlist sort must expose canonical custom/title/artist/album/recent options in both locales."""
    data = _extract_music_hub_translations()
    pt_sort = data["pt"]["library"]["playlistSort"]
    en_sort = data["en"]["library"]["playlistSort"]

    assert pt_sort["sortByTitle"] == "Classificar por"
    assert pt_sort["customOrder"] == "Ordem personalizada"
    assert pt_sort["title"] == "Título"
    assert pt_sort["artist"] == "Artista"
    assert pt_sort["album"] == "Álbum"
    assert pt_sort["recentlyAdded"] == "Adicionados recentemente"

    assert en_sort["sortByTitle"] == "Sort by"
    assert en_sort["customOrder"] == "Custom order"
    assert en_sort["title"] == "Title"
    assert en_sort["artist"] == "Artist"
    assert en_sort["album"] == "Album"
    assert en_sort["recentlyAdded"] == "Recently added"


def test_music_playlist_uses_adaptive_sort_menu_not_native_select():
    """Guards against regressing MusicPlaylist back to a misaligned native <select> or wrong label."""
    with open(MUSIC_PLAYLIST_PATH, "r", encoding="utf-8") as f:
        playlist_code = f.read()

    assert "MusicPlaylistSortMenu" in playlist_code, (
        "MusicPlaylist.tsx must render MusicPlaylistSortMenu instead of a raw <select>."
    )
    assert "<select" not in playlist_code, (
        "MusicPlaylist.tsx must not reintroduce a native <select> for playlist sorting."
    )
    assert "t.rail.sortRecent" not in playlist_code, (
        "MusicPlaylist.tsx must never bind custom playlist order to t.rail.sortRecent."
    )
    for mode in ("'custom'", "'title'", "'artist'", "'album'", "'recent'"):
        assert mode in playlist_code or mode in open(MUSIC_SORT_MENU_PATH, encoding="utf-8").read(), (
            f"Playlist sort mode {mode} missing from playlist sorting implementation."
        )


def test_music_sort_popover_css_and_reduced_motion_contract():
    """Ensures CSS Anchor Positioning, fallback, and reduced-motion guards stay in music-hub.css."""
    with open(MUSIC_HUB_CSS_PATH, "r", encoding="utf-8") as f:
        css = f.read()

    assert ".music-sort-popover[popover]" in css
    assert "position-area: block-end span-inline-end" in css
    assert "@supports not (position-area: block-end)" in css
    assert "@media (prefers-reduced-motion: reduce)" in css


def test_music_artwork_uses_shared_fallbacks():
    music_dir = Path(MUSIC_HUB_CSS_PATH).parent
    for path in music_dir.rglob("*.tsx"):
        code = path.read_text(encoding="utf-8")
        if path.name in {"MusicSafeImage.tsx", "MusicCoverMosaic.tsx"}:
            assert code.count("<img") == code.count("onError="), str(path)
        else:
            assert not re.search(r"<img\b", code), str(path)


def test_music_has_no_unsupported_tailwind_classes():
    music_dir = Path(MUSIC_HUB_CSS_PATH).parent
    unsupported = re.compile(r"(?<![\w-])(?:[wh]-13|outline-inset)(?![\w-])|\bxs:|/12(?=[\s\"'])")
    for path in music_dir.rglob("*.tsx"):
        assert not unsupported.search(path.read_text(encoding="utf-8")), str(path)


def test_music_hibrida_viva_ecosystem_contracts():
    """Ensures living wave hosts, neighbor slot wrappers, 3D relief & Harpa Doce stay wired."""
    music_dir = Path(MUSIC_HUB_CSS_PATH).parent
    css = Path(MUSIC_HUB_CSS_PATH).read_text(encoding="utf-8")
    for token in (
        ".music-btn-3d",
        ".music-btn-shell.is-sculpted",
        ".music-wave-backdrop",
        ".music-aura-love",
        ".music-blush-love",
        "rotateX(22deg)",
    ):
        assert token in css, f"Missing CSS token {token} in music-hub.css"

    for rel in (
        "player/MusicPlayerBar.tsx",
        "player/MusicNowPlaying.tsx",
        "player/MusicDriveMode.tsx",
        "hub/parts/MusicHero.tsx",
        "hub/parts/MusicTrackList.tsx",
        "hub/screens/MusicSearch.tsx",
    ):
        code = (music_dir / rel).read_text(encoding="utf-8")
        assert "data-music-wave-host" in code, f"{rel} missing data-music-wave-host"
        if rel != "hub/parts/MusicHero.tsx":
            assert "music-slot-wrap" in code, f"{rel} missing music-slot-wrap"

    for screen_rel in ("hub/screens/MusicPlaylist.tsx", "hub/screens/MusicRelease.tsx", "hub/screens/MusicArtist.tsx"):
        screen_code = (music_dir / screen_rel).read_text(encoding="utf-8")
        assert "music-slot-wrap" in screen_code, f"{screen_rel} missing music-slot-wrap"

    artist_code = (music_dir / "hub/screens/MusicArtist.tsx").read_text(encoding="utf-8")
    assert 'sound="bell"' in artist_code and "music-slot-wrap" in artist_code

    sound_ts = Path(REPO_ROOT, "frontend-mobile-preview", "src", "services", "soundEffects.ts").read_text(encoding="utf-8")
    assert "heartLike(" in sound_ts and "523.25" in sound_ts and "1567.98" in sound_ts

    for play_rel in (
        "hub/parts/MusicEntityCard.tsx",
        "hub/parts/MusicQuickAccessGrid.tsx",
        "hub/parts/MusicRecommendationShelf.tsx",
        "hub/screens/MusicLibrary.tsx",
        "hub/screens/MusicPodcast.tsx",
    ):
        assert "MusicPlayButton" in (music_dir / play_rel).read_text(encoding="utf-8"), f"{play_rel} missing MusicPlayButton"

    for no_fake_scale_rel in (
        "hub/parts/MusicEntityCard.tsx",
        "hub/parts/MusicQuickAccessGrid.tsx",
        "hub/MusicMobileNav.tsx",
    ):
        assert "active:scale-95" not in (music_dir / no_fake_scale_rel).read_text(encoding="utf-8"), (
            f"{no_fake_scale_rel} must not use active:scale-95"
        )


def test_music_library_header_groups_playlist_actions_and_utility_controls():
    """Ensures MusicLibrary header pairs playlist actions (Playlists tab only for Import) and separates utility controls."""
    code = Path(MUSIC_LIBRARY_PATH).read_text(encoding="utf-8")

    assert re.search(
        r"import\s*\{[^}]*\bLink2\b[^}]*\}\s*from\s*['\"]lucide-react['\"]",
        code,
    ), "MusicLibrary.tsx must import Link2 from lucide-react."

    header_match = re.search(
        r"\{/\* Header \+ Actions \*/\}(?P<header>[\s\S]*?)\{/\* Scrollable Tabs \*/\}",
        code,
    )
    assert header_match, "Header + Actions section not found in MusicLibrary.tsx."
    header = header_match.group("header")

    subgroup_marker = '<div className="flex items-center gap-1.5 shrink-0">'
    assert subgroup_marker in header, (
        f"Utility controls must be grouped separately in {subgroup_marker}."
    )
    playlist_group, utility_group = header.split(subgroup_marker, 1)

    # Subgroup 1: playlist actions grouped together with flex-wrap
    assert playlist_group.count('<div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">') == 2
    assert "setNewPlaylistOpen(true)" in playlist_group
    assert "activeTab === 'playlists'" in playlist_group
    assert "<Link2 size={15}" in playlist_group
    assert "{t.nav.imports}" in playlist_group
    assert "onNavigate({ screen: 'imports' })" in playlist_group
    assert playlist_group.count("min-h-[40px]") >= 2, (
        "Both Nova playlist and Importar buttons must use min-h-[40px]."
    )

    # Subgroup 2: utility controls (List/Grid toggle + MusicActionMenu) separated to yield first
    assert "setViewMode(viewMode === 'list' ? 'grid' : 'list')" in utility_group
    assert "w-10 h-10 shrink-0" in utility_group
    assert "<MusicActionMenu" in utility_group
    assert "setNewPlaylistOpen(true)" not in utility_group
    assert "{t.nav.imports}" not in utility_group
