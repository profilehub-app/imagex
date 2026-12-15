"""Pure classification checks: no server startup or personal storage."""
from src.server.video_playback_diagnostics import resolution_failure
import httpx


def test_timeout_in_exception_chain_is_safe():
    try:
        try:
            raise TimeoutError('private temporary URL')
        except TimeoutError as original:
            raise RuntimeError('extractor failure') from original
    except RuntimeError as wrapped:
        assert resolution_failure(wrapped) == {
            'stage': 'resolution', 'code': 'resolution_timeout'
        }


def test_unknown_extraction_error_is_not_invented_or_exposed():
    assert resolution_failure(ValueError('secret')) == {
        'stage': 'resolution', 'code': 'extraction_failed'
    }


def test_http_timeout_is_classified_without_interpreting_its_message():
    assert resolution_failure(httpx.ReadTimeout('private URL')) == {
        'stage': 'resolution', 'code': 'resolution_timeout'
    }


def test_source_unavailable_markers_are_classified_without_leaking_text():
    assert resolution_failure(RuntimeError('Video has been deleted https://secret.invalid/v/1')) == {
        'stage': 'resolution', 'code': 'source_unavailable'
    }
    # Cloudflare/interstitial hash extraction failures are transient, never source_unavailable
    assert resolution_failure(RuntimeError('ERROR: [Extractor] abc: Unable to extract hash')) == {
        'stage': 'resolution', 'code': 'extraction_failed'
    }


def test_rate_limit_markers_are_classified_safely():
    assert resolution_failure(RuntimeError('HTTP Error 429: Too Many Requests at https://secret.invalid')) == {
        'stage': 'resolution', 'code': 'rate_limited'
    }
