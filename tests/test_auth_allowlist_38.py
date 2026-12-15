"""Verification tests for the canonical 38 GET-only Studio ?auth= allowlist (Section 47.6)."""
from __future__ import annotations

import pytest

from src.server.studio.auth_allowlist import (
    STUDIO_QUERY_AUTH_GET_PATTERNS,
    is_studio_query_auth_allowed,
)

HEX12 = "9f22c8a104de"
HEX16 = "0123456789abcdef"
HEX32 = "0123456789abcdef0123456789abcdef"

# Exactly one concrete valid path per pattern #01..#38 in order
CANONICAL_38_SAMPLE_PATHS: tuple[str, ...] = (
    "/api/studio/assets/asset_01/proxy",                                         # 01
    "/api/studio/jobs/job_1234/events",                                          # 02
    "/api/studio/ai/models/whisper-small-int8/events",                           # 03
    f"/api/studio/ai/stabilize/stab_{HEX12}/preview",                            # 04 (FOR-07)
    f"/api/studio/restoration/preview-sample/{HEX16}",                           # 05
    f"/api/studio/ai/matte/{HEX16}",                                             # 06
    f"/api/studio/ai/face-mesh/{HEX16}/thumb/face_0.jpg",                        # 07
    f"/api/studio/ai/pose/{HEX16}",                                              # 08
    f"/api/studio/ai/depth/{HEX16}",                                             # 09
    "/api/studio/stickers/stk_01/media",                                         # 10
    f"/api/studio/tts/preview/{HEX16}",                                          # 11
    f"/api/studio/voice-fx/preview-sample/{HEX16}",                              # 12
    f"/api/studio/audio/stems/{HEX16}/vocals",                                   # 13
    f"/api/studio/audio/enhanced/{HEX16}",                                       # 14
    "/api/studio/fonts/inter-bold/file",                                         # 15
    f"/api/studio/ai/transcript/{HEX16}",                                        # 16
    "/api/studio/projects/proj_01/captions/export",                              # 17
    "/api/studio/projects/proj_01/subtitles/export",                             # 18
    "/api/studio/ai-writer/docs/doc_01/export",                                  # 19
    f"/api/studio/search/thumbs/{HEX16}",                                        # 20
    f"/api/studio/people/clusters/person_{HEX12}/avatar",                        # 21
    f"/api/studio/ai/eye-contact/{HEX16}",                                       # 22
    f"/api/studio/ai/inpaint/{HEX16}",                                           # 23
    f"/api/studio/transitions/render/{HEX16}",                                   # 24
    f"/api/studio/projects/proj_01/splitscreen/ssg_{HEX12}/preview",             # 25
    f"/api/studio/design/frames/{HEX16}",                                        # 26
    f"/api/studio/design/enhance/{HEX16}",                                       # 27
    "/api/studio/design/documents/dsgn_0001/preview",                            # 28
    "/api/studio/design/templates/dtpl_01/preview",                              # 29
    "/api/studio/design/exports/dexp_0001/download",                             # 30
    "/api/studio/export/download/job_0001",                                      # 31
    "/api/studio/projects/proj_01/sync/offline-bundle",                          # 32
    "/api/studio/audio-library/items/aud_0001/stream",                           # 33
    "/api/studio/presets/packages/preset/upre_0001/export",                      # 34
    "/api/studio/brand-kits/bkit_0001/logo",                                     # 35
    f"/api/studio/callouts/render/{HEX32}",                                      # 36
    f"/api/studio/audio-envelope/{HEX32}",                                       # 37
    "/api/studio/assets/asset_01/audio-stream",                                  # 38 (RT-11)
)


def test_allowlist_has_exact_38_patterns() -> None:
    assert len(STUDIO_QUERY_AUTH_GET_PATTERNS) == 38
    assert len(CANONICAL_38_SAMPLE_PATHS) == 38


@pytest.mark.parametrize("idx,path", list(enumerate(CANONICAL_38_SAMPLE_PATHS)))
def test_each_of_38_patterns_matches_on_get(idx: int, path: str) -> None:
    assert STUDIO_QUERY_AUTH_GET_PATTERNS[idx].fullmatch(path) is not None
    assert is_studio_query_auth_allowed("GET", path) is True
    assert is_studio_query_auth_allowed("get", path) is True


@pytest.mark.parametrize("method", ["POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"])
@pytest.mark.parametrize("path", CANONICAL_38_SAMPLE_PATHS)
def test_non_get_methods_rejected_for_all_38_routes(method: str, path: str) -> None:
    assert is_studio_query_auth_allowed(method, path) is False


def test_for07_stabilize_pattern_04_and_rt11_audio_stream_pattern_38() -> None:
    # Pattern #04 (index 3): accepts both stab_<12+ hex> and bare <12+ hex>
    assert STUDIO_QUERY_AUTH_GET_PATTERNS[3].fullmatch(f"/api/studio/ai/stabilize/stab_{HEX12}/preview") is not None
    assert is_studio_query_auth_allowed("GET", f"/api/studio/ai/stabilize/stab_{HEX12}/preview") is True
    assert is_studio_query_auth_allowed("GET", f"/api/studio/ai/stabilize/{HEX16}/preview") is True
    assert is_studio_query_auth_allowed("POST", f"/api/studio/ai/stabilize/stab_{HEX12}/preview") is False

    # Pattern #38 (index 37): audio-stream
    assert STUDIO_QUERY_AUTH_GET_PATTERNS[37].fullmatch("/api/studio/assets/clip_99/audio-stream") is not None
    assert is_studio_query_auth_allowed("GET", "/api/studio/assets/clip_99/audio-stream") is True
    assert is_studio_query_auth_allowed("POST", "/api/studio/assets/clip_99/audio-stream") is False


@pytest.mark.parametrize(
    "malicious_path",
    [
        "/api/studio/assets/../projects/proj_1/proxy",
        "/api/studio/assets/%2e%2e/proxy",
        "/api/studio/assets/%2E%2E/proxy",
        "/api/studio//assets/asset_01/proxy",
        "/api/studio/assets/asset_01/proxy\x00.mp4",
        "/api/studio/assets/asset_01/proxy%00",
        "/api/studio/assets/asset_01/proxy\n",
        "/api/studio/assets\\asset_01\\proxy",
        "/api/studio/capabilities",
        "/api/studio/codecs/catalog",
        "/api/studio/projects/proj_01/sidecars/sdc_12345678",
        "/api/studio/fonts/inter-bold",
        "/api/studio/health",
        "/api/studio/models",
    ],
)
def test_path_traversal_and_non_allowlisted_routes_rejected(malicious_path: str) -> None:
    assert is_studio_query_auth_allowed("GET", malicious_path) is False
