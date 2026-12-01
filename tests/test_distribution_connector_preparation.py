from __future__ import annotations

import json

import pytest

from scripts.prepare_distribution_connectors import main, validate_defaults


def sample():
    payload = {
        "catalogs": [{"id": "catalog", "baseUrl": "https://catalog.example", "domains": ["catalog.example"], "contentRating": "mixed", "capabilities": {"supportsNativePlayback": True}}],
        "nativeAdapters": [{"id": "adapter", "originUrl": "https://portal.example", "domains": ["portal.example"], "contentRating": "auto", "extractor": "generic"}],
    }
    expected = {
        "catalogs": {"catalog": {"contentRating": "mixed", "capabilities": {"supportsNativePlayback": True}}},
        "nativeAdapters": {"adapter": {"contentRating": "auto", "properties": {"extractor": "generic", "origin_url": "https://portal.example"}}},
    }
    return payload, expected


def test_validates_runtime_ids_ratings_and_capabilities():
    payload, expected = sample()
    validate_defaults(payload, expected)


@pytest.mark.parametrize("mutation", ["missing_group", "missing_rating", "invalid_adapter", "wrong_capability", "wrong_rating"])
def test_rejects_incomplete_or_changed_inventory(mutation):
    payload, expected = sample()
    if mutation == "missing_group":
        payload.pop("nativeAdapters")
    elif mutation == "missing_rating":
        payload["nativeAdapters"][0].pop("contentRating")
    elif mutation == "invalid_adapter":
        payload["nativeAdapters"][0]["originUrl"] = "http://portal.example"
    elif mutation == "wrong_capability":
        expected["catalogs"]["catalog"]["capabilities"]["supportsNativePlayback"] = False
    else:
        expected["nativeAdapters"]["adapter"]["contentRating"] = "mixed"
    with pytest.raises(ValueError):
        validate_defaults(payload, expected)


def test_discovery_only_build_writes_empty_defaults(tmp_path, monkeypatch):
    monkeypatch.delenv("IMAGEX_DEFAULT_CONNECTORS_JSON", raising=False)
    monkeypatch.delenv("IMAGEX_DEFAULT_CONNECTORS_EXPECTATIONS_JSON", raising=False)
    output = tmp_path / "connectors.defaults.json"
    monkeypatch.setattr("sys.argv", ["prepare", "--output", str(output)])
    main()
    assert json.loads(output.read_text(encoding="utf-8")) == {}


def test_manifest_without_expectations_fails_without_writing(tmp_path, monkeypatch):
    monkeypatch.setenv("IMAGEX_DEFAULT_CONNECTORS_JSON", json.dumps(sample()[0]))
    monkeypatch.delenv("IMAGEX_DEFAULT_CONNECTORS_EXPECTATIONS_JSON", raising=False)
    output = tmp_path / "connectors.defaults.json"
    monkeypatch.setattr("sys.argv", ["prepare", "--output", str(output)])
    with pytest.raises(SystemExit):
        main()
    assert not output.exists()
