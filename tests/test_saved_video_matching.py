"""Tests for saved media lookup (frontend TypeScript) and backend video matching."""
from __future__ import annotations

import ast
from pathlib import Path
import re
import subprocess
from threading import RLock
from types import SimpleNamespace
from typing import Optional
import urllib.parse

import pytest


REPO_ROOT = Path(__file__).resolve().parents[1]
FRONTEND_DIR = REPO_ROOT / "frontend-mobile-preview"


def test_timeline_status_classifies_only_requested_saved_videos(monkeypatch, tmp_path):
    from src.server import timeline_video_save

    target = "https://catalog.example/videos/target"
    other = "https://catalog.example/videos/other"
    calls = []

    def classify(entry):
        calls.append(entry["id"])
        return SimpleNamespace(is_nsfw=entry["id"] == "blocked")

    safety = SimpleNamespace(
        is_enabled=lambda: True,
        classify_url=lambda url, **kwargs: SimpleNamespace(is_nsfw=False),
        classify_video=classify,
    )
    monkeypatch.setattr(timeline_video_save, "get_content_safety_service", lambda: safety)
    monkeypatch.setattr(timeline_video_save, "video_identity", lambda url: url or None)
    saver = timeline_video_save.TimelineVideoSaver(SimpleNamespace(_meta_lock=RLock()), None, None, tmp_path / "folders.db")
    monkeypatch.setattr(saver, "read_metadata", lambda: {
        "unrelated": {"id": "unrelated", "source_url": other},
        "blocked": {"id": "blocked", "source_url": target},
        "allowed": {"id": "allowed", "source_url": target, "folder": "Saved"},
        "later": {"id": "later", "source_url": target},
    })

    expected = {"id": "allowed", "folder": "Saved"}
    assert saver.statuses([target, target]) == [expected, expected]
    assert calls == ["blocked", "allowed"]


def _load_server_video_matchers():
    source_path = REPO_ROOT / "src" / "server" / "server.py"
    source_text = source_path.read_text(encoding="utf-8")
    tree = ast.parse(source_text)

    wanted_assigns = {"_GENERIC_VIDEO_ID_TOKENS", "_GENERIC_NORMALIZED_VIDEO_TITLES"}
    wanted_funcs = {
        "_unwrap_proxy_video_url",
        "_normalize_title_for_comparison",
        "_find_matching_existing_video",
    }

    selected = []
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id in wanted_assigns for t in node.targets
        ):
            selected.append(node)
        elif isinstance(node, ast.FunctionDef) and node.name in wanted_funcs:
            selected.append(node)

    ns = {"Optional": Optional, "re": re, "urllib": urllib}
    exec(compile(ast.Module(body=selected, type_ignores=[]), str(source_path), "exec"), ns)
    return ns


def test_frontend_saved_media_lookup_fixture(tmp_path: Path):
    fixture = FRONTEND_DIR / "test-fixtures" / "saved-media-lookup.test.ts"
    bundle = tmp_path / "saved-media-lookup.test.mjs"

    esbuild_bin = FRONTEND_DIR / "node_modules" / "esbuild" / "bin" / "esbuild"
    if not esbuild_bin.exists():
        esbuild_bin = FRONTEND_DIR / "node_modules" / ".bin" / "esbuild.cmd"

    if (FRONTEND_DIR / "node_modules" / "esbuild" / "lib" / "main.js").exists():
        build_cmd = [
            "node",
            "-e",
            (
                "import('esbuild').then(async ({ build }) => {"
                f"await build({{ entryPoints: [{str(fixture)!r}], bundle: true, platform: 'node', format: 'esm', outfile: {str(bundle)!r} }});"
                "})"
            ),
        ]
        subprocess.run(build_cmd, cwd=FRONTEND_DIR, check=True)
        run_target = bundle
    else:
        pytest.skip("esbuild is not installed in frontend-mobile-preview/node_modules")

    res = subprocess.run(["node", str(run_target)], cwd=FRONTEND_DIR, check=True, capture_output=True, text=True)
    assert "all precedence, sanitization, proxy, and isolation assertions passed" in res.stdout


def test_backend_find_matching_existing_video_rejects_generic_collisions():
    ns = _load_server_video_matchers()
    unwrap = ns["_unwrap_proxy_video_url"]
    find_match = ns["_find_matching_existing_video"]

    assert (
        unwrap("/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example%2Fclip.mp4&referer=https%3A%2F%2Fportal.example%2F")
        == "https://cdn.example/clip.mp4"
    )

    existing = [
        {
            "id": "v_alpha",
            "title": "Video",
            "filename": "remote_stream.mp4",
            "rel_path": "Folder Alpha/remote_stream.mp4",
            "folder": "Folder Alpha",
            "source_url": "https://portal.example/post/alpha-1",
        },
        {
            "id": "v_geral",
            "title": "Video by creator01",
            "filename": "Video_by_creator01.mp4",
            "rel_path": "Geral/Video_by_creator01.mp4",
            "folder": "Geral",
            "source_url": "/api/proxy-video-stream?url=https%3A%2F%2Fportal.example%2Freel%2Fcreator01",
            "source_id": "creator01_reel",
        },
    ]

    # Generic ID token ("stream") and generic title ("Video") must never collide with Folder Alpha.
    assert find_match("stream", "https://cdn.example/new_clip.mp4", "Video", existing) is None

    # Proxy-wrapped source URL unwraps and matches the real Geral entry.
    matched = find_match(
        "",
        "/api/proxy-video-stream?url=https%3A%2F%2Fportal.example%2Freel%2Fcreator01",
        "Video by creator01 (1080p FHD)",
        existing,
    )
    assert matched is not None
    assert matched["folder"] == "Geral"


def test_stream_to_local_dedup_excludes_self_and_prioritizes_stream_url_orphan():
    ns = _load_server_video_matchers()
    find_match = ns["_find_matching_existing_video"]

    vid_id = "256cf6b6c7fb"
    source_url = "https://portal.example/videos/sample-video-xh9F1AG"
    # Simulate list_all_videos() returning the newly written local file BEFORE the orphaned stream_url entry.
    candidates = [
        {
            "id": vid_id,
            "title": "Sample Video",
            "filename": "Sample Video.mp4",
            "rel_path": "Creator/Sample Video.mp4",
            "storage_location": "local",
            "source_id": "sample-video-xh9F1AG",
            "source_url": source_url,
        },
        {
            "id": "e46e1d342b20",
            "title": "Sample Video",
            "filename": "remote_e46e1d342b20.mp4",
            "rel_path": "Creator/remote_e46e1d342b20.mp4",
            "storage_location": "stream_url",
            "source_id": "xh9F1AG",
            "source_url": source_url,
        },
    ]

    other_candidates = [c for c in candidates if c.get("id") != vid_id]
    stream_candidates = [c for c in other_candidates if c.get("storage_location") == "stream_url"]
    matched_prev = (
        find_match("sample-video-xh9F1AG", source_url, "Sample Video", stream_candidates)
        or find_match("sample-video-xh9F1AG", source_url, "Sample Video", other_candidates)
    )

    assert matched_prev is not None
    assert matched_prev["id"] == "e46e1d342b20"
    assert matched_prev["storage_location"] == "stream_url"
