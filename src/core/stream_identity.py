"""Signals that a saved progressive stream must be resolved from its source.

This detects a changed delivery route, not the visual identity of arbitrary
media. No site names, fallback filenames or size thresholds are assumed.
"""
from urllib.parse import urlsplit

from .media_classification import VIDEO_FORMATS, media_source_format
from .network_profiles import extract_canonical_target_page


def redirected_progressive_video(response, requested_url: str, source_page: str | None) -> bool:
    if response.status_code not in (200, 206, 416) or not getattr(response, 'history', None):
        return False
    if media_source_format(requested_url) not in VIDEO_FORMATS - {'m3u8'}:
        return False
    # Adaptive segments refer to their manifest, not a canonical watch page.
    if not source_page or media_source_format(source_page):
        return False
    if not extract_canonical_target_page(source_page):
        return False
    source = urlsplit(source_page)
    requested = urlsplit(requested_url)
    final = urlsplit(str(getattr(response, 'url', '') or ''))
    host_changed = bool(
        source.scheme in ('http', 'https')
        and source.hostname
        and requested.hostname
        and final.hostname
        and requested.hostname != final.hostname
    )
    if response.status_code == 416:
        return host_changed
    req_segs = [seg.lower() for seg in requested.path.split('/') if seg]
    fin_segs = [seg.lower() for seg in final.path.split('/') if seg]
    same_media_asset = False
    if req_segs and fin_segs and req_segs[-1] == fin_segs[-1]:
        leaf_stem = req_segs[-1].rsplit('.', 1)[0]
        req_labels = (requested.hostname or '').lower().rstrip('.').split('.')
        fin_labels = (final.hostname or '').lower().rstrip('.').split('.')
        same_parent = len(req_segs) >= 2 and len(fin_segs) >= 2 and req_segs[-2:] == fin_segs[-2:]
        same_root_domain = len(req_labels) >= 2 and len(fin_labels) >= 2 and req_labels[-2:] == fin_labels[-2:]
        same_media_asset = same_parent or len(leaf_stem) >= 16 or same_root_domain
    content_type = response.headers.get('content-type', '').lower().split(';', 1)[0]
    return host_changed and not same_media_asset and bool(content_type.startswith('video/') or content_type == 'application/octet-stream')
