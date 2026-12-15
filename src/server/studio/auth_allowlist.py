"""Canonical GET-only query-auth (?auth=) allowlist for IMAGEX Studio routes.

Source of truth: Master Plan v12.0, Section 47.6 (IND-03, IND-08, IND-10, FOR-04, FOR-07, RT-11).
Only the 38 explicitly allowlisted GET endpoints may authenticate via `?auth=`.
All mutations (POST, PUT, PATCH, DELETE) and all non-allowlisted GET routes
must authenticate via `Authorization: Basic` or the `album_agent_auth` cookie.
"""
from __future__ import annotations

import re

STUDIO_QUERY_AUTH_GET_PATTERNS: tuple[re.Pattern[str], ...] = (
    # --- Core & Lotes 1..6 (35 regexes da v7, com correção FOR-07 na #4) ---
    re.compile(r"^/api/studio/assets/[a-zA-Z0-9_-]{4,64}/(proxy|filmstrip|waveform|reverse-proxy)$"),          # 01 (proxy serve também derived_image_path HEIC/AVIF/RAW)
    re.compile(r"^/api/studio/jobs/[a-zA-Z0-9_-]{4,64}/(events|download)$"),                                   # 02 (cobre também SSE codec_install e download .imagex-proj.zip)
    re.compile(r"^/api/studio/ai/models/[a-z0-9._-]{2,64}/events$"),                                           # 03
    re.compile(r"^/api/studio/ai/stabilize/(?:stab_)?[a-f0-9]{12,64}/preview$"),                               # 04 [CORRIGIDA FOR-07]
    re.compile(r"^/api/studio/restoration/preview-sample/[a-f0-9]{16,64}$"),                                   # 05 [contrato MIME video/mp4 Range 206 formalizado FOR-10]
    re.compile(r"^/api/studio/ai/matte/[a-f0-9]{16,64}$"),                                                     # 06
    re.compile(r"^/api/studio/ai/face-mesh/[a-f0-9]{16,64}(/thumb/face_\d+\.jpg)?$"),                          # 07
    re.compile(r"^/api/studio/ai/pose/[a-f0-9]{16,64}$"),                                                      # 08
    re.compile(r"^/api/studio/ai/depth/[a-f0-9]{16,64}$"),                                                     # 09
    re.compile(r"^/api/studio/stickers/[a-zA-Z0-9_-]{2,64}/(media|atlas)$"),                                   # 10
    re.compile(r"^/api/studio/tts/preview/[a-f0-9]{16,64}$"),                                                  # 11
    re.compile(r"^/api/studio/voice-fx/preview-sample/[a-f0-9]{16,64}$"),                                      # 12
    re.compile(r"^/api/studio/audio/stems/[a-f0-9]{16,64}/(vocals|instrumental)$"),                            # 13
    re.compile(r"^/api/studio/audio/enhanced/[a-f0-9]{16,64}$"),                                               # 14
    re.compile(r"^/api/studio/fonts/[a-z0-9_-]{2,64}/(file|atlas)$"),                                          # 15 [FOR-08: /fonts/{font_id} legado removido]
    re.compile(r"^/api/studio/ai/transcript/[a-f0-9]{16,64}$"),                                                # 16
    re.compile(r"^/api/studio/projects/[a-zA-Z0-9_-]{4,64}/captions/export$"),                                 # 17
    re.compile(r"^/api/studio/projects/[a-zA-Z0-9_-]{4,64}/subtitles/export$"),                                # 18
    re.compile(r"^/api/studio/ai-writer/docs/[a-zA-Z0-9_-]{4,64}/export$"),                                    # 19
    re.compile(r"^/api/studio/search/thumbs/[a-f0-9]{16,64}$"),                                                # 20
    re.compile(r"^/api/studio/people/clusters/person_[a-f0-9]{8,16}/avatar$"),                                 # 21
    re.compile(r"^/api/studio/ai/eye-contact/[a-f0-9]{16,64}$"),                                               # 22
    re.compile(r"^/api/studio/ai/inpaint/[a-f0-9]{16,64}$"),                                                   # 23
    re.compile(r"^/api/studio/transitions/render/[a-f0-9]{16,64}$"),                                           # 24
    re.compile(r"^/api/studio/projects/[a-zA-Z0-9_-]{4,64}/splitscreen/ssg_[a-f0-9]{8,16}/preview$"),          # 25
    re.compile(r"^/api/studio/design/frames/[a-f0-9]{16,64}$"),                                                # 26
    re.compile(r"^/api/studio/design/enhance/[a-f0-9]{16,64}$"),                                               # 27
    re.compile(r"^/api/studio/design/documents/dsgn_[a-zA-Z0-9_-]{4,64}/preview$"),                            # 28
    re.compile(r"^/api/studio/design/templates/dtpl_[a-zA-Z0-9_-]{2,64}/preview$"),                            # 29
    re.compile(r"^/api/studio/design/exports/dexp_[a-zA-Z0-9_-]{4,64}/download$"),                             # 30
    re.compile(r"^/api/studio/export/download/[a-zA-Z0-9_-]{4,64}$"),                                          # 31
    re.compile(r"^/api/studio/projects/[a-zA-Z0-9_-]{4,64}/sync/offline-bundle$"),                             # 32
    re.compile(r"^/api/studio/audio-library/items/aud_[a-zA-Z0-9_-]{4,64}/(stream|waveform)$"),                # 33
    re.compile(r"^/api/studio/presets/packages/(preset|brand_kit)/(upre|bkit)_[a-zA-Z0-9_-]{4,64}/export$"),   # 34
    re.compile(r"^/api/studio/brand-kits/bkit_[a-zA-Z0-9_-]{4,64}/logo$"),                                     # 35
    # --- v8 / v11.0 (2 regexes — I-08 & I-09, contratos MIME formalizados FOR-10) ---
    re.compile(r"^/api/studio/callouts/render/[a-f0-9]{16,64}$"),                                              # 36 (video/webm alpha ou PNG sequence)
    re.compile(r"^/api/studio/audio-envelope/[a-f0-9]{16,64}$"),                                               # 37 (application/octet-stream Float32Array + X-Envelope-Sample-Rate)
    # --- v9 / v12.0 (1 nova regex — RT-11 & Sec 44.1.3) ---
    re.compile(r"^/api/studio/assets/[a-zA-Z0-9_-]{4,64}/audio-stream$"),                                      # 38 (audio/mp4 AAC 48kHz Range 206 para clipes > 120s / Opus / AC-3)
)

_FORBIDDEN_PATH_TOKENS = (
    "..",
    "%2e",
    "//",
    "\\",
    "%2f",
    "%5c",
    "\x00",
    "%00",
    "\r",
    "\n",
)


def is_studio_query_auth_allowed(method: str, path: str) -> bool:
    """Return True iff `method` is GET and `path` strictly matches one of the 38 allowlisted Studio routes."""
    if not isinstance(method, str) or method.strip().upper() != "GET":
        return False
    if not isinstance(path, str) or not path.startswith("/api/studio/"):
        return False

    lowered = path.lower()
    if any(token in lowered for token in _FORBIDDEN_PATH_TOKENS):
        return False

    return any(pattern.fullmatch(path) is not None for pattern in STUDIO_QUERY_AUTH_GET_PATTERNS)
