"""Validate explicitly supplied distribution defaults before packaging."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import tempfile

from src.server import connector_registry as registry

_GROUPS = {
    "catalogs": "catalogs",
    "forums": "forums",
    "videoPortals": "video_portals",
    "nativeAdapters": "native_adapters",
    "imageHosts": "image_hosts",
}


def validate_defaults(payload: object, expectations: object) -> None:
    if not isinstance(payload, dict) or not isinstance(expectations, dict):
        raise ValueError("Connector input and expectations must be JSON objects.")
    if set(payload) - set(_GROUPS) or set(expectations) - set(_GROUPS):
        raise ValueError("Unknown connector group.")
    seen: set[str] = set()
    declared: dict[str, dict[str, dict]] = {}
    for group in _GROUPS:
        rows = payload.get(group, [])
        expected = expectations.get(group, {})
        if not isinstance(rows, list) or not isinstance(expected, dict):
            raise ValueError("Invalid connector group or expectation.")
        entries: dict[str, dict] = {}
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get("id"), str):
                raise ValueError("A connector row is missing its ID.")
            sid = row["id"].strip().lower()
            if not sid or sid in seen or row.get("enabled") is False:
                raise ValueError("A connector row is disabled or has a duplicate ID.")
            if row.get("contentRating") not in registry.VALID_CONTENT_RATINGS:
                raise ValueError("Every connector must declare a valid content rating, including auto.")
            seen.add(sid)
            entries[sid] = row
        if set(entries) != set(expected):
            raise ValueError("Connector IDs do not match the approved expectations.")
        declared[group] = entries

    with tempfile.TemporaryDirectory(prefix="imagex-connector-validation-") as temp:
        config = Path(temp) / "connectors.json"
        config.write_text(json.dumps(payload), encoding="utf-8")
        old_local = os.environ.get("IMAGEX_CONNECTORS_FILE")
        old_bundled = os.environ.get("IMAGEX_BUNDLED_CONNECTORS_FILE")
        try:
            os.environ["IMAGEX_CONNECTORS_FILE"] = str(config)
            os.environ["IMAGEX_BUNDLED_CONNECTORS_FILE"] = str(Path(temp) / "missing.json")
            bundle = registry.load_connector_bundle(force_reload=True)
            for group, attr in _GROUPS.items():
                loaded = {row.id: row for row in getattr(bundle, attr)}
                if set(loaded) != set(declared[group]):
                    raise ValueError("The runtime loader discarded connector rows.")
                for sid, row in loaded.items():
                    expected = expectations[group][sid]
                    if not isinstance(expected, dict) or expected.get("contentRating") != declared[group][sid]["contentRating"]:
                        raise ValueError("A declared content rating does not match expectations.")
                    if row.content_rating != expected["contentRating"]:
                        raise ValueError("The runtime content rating does not match expectations.")
                    if group != "imageHosts" and registry.get_content_rating_for_source(sid, _bundle=bundle) != row.content_rating:
                        raise ValueError("The effective source rating does not match expectations.")
                    domains = getattr(row, "domains", ())
                    if not domains:
                        raise ValueError("A connector has no usable domains.")
                    for domain in domains:
                        if registry.get_content_rating_for_host(str(domain).removeprefix("*."), _bundle=bundle) != row.content_rating:
                            raise ValueError("The effective host rating does not match expectations.")
                    capabilities = expected.get("capabilities", {})
                    if not isinstance(capabilities, dict):
                        raise ValueError("Invalid capability expectations.")
                    actual = getattr(row, "capabilities", None)
                    actual_values = actual.to_frontend_dict(row.search_categories) if actual is not None else {}
                    if any(actual_values.get(key) != value for key, value in capabilities.items()):
                        raise ValueError("The runtime capabilities do not match expectations.")
                    properties = expected.get("properties", {})
                    if not isinstance(properties, dict):
                        raise ValueError("Invalid property expectations.")
                    allowed_properties = {"extractor", "origin_url", "canonical_host"}
                    if set(properties) - allowed_properties or any(getattr(row, key, None) != value for key, value in properties.items()):
                        raise ValueError("Runtime adapter properties do not match expectations.")
        finally:
            for key, value in (("IMAGEX_CONNECTORS_FILE", old_local), ("IMAGEX_BUNDLED_CONNECTORS_FILE", old_bundled)):
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value
            registry.clear_connector_cache()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    raw = os.environ.get("IMAGEX_DEFAULT_CONNECTORS_JSON", "").strip()
    expected = os.environ.get("IMAGEX_DEFAULT_CONNECTORS_EXPECTATIONS_JSON", "").strip()
    if bool(raw) != bool(expected):
        raise SystemExit("Distribution defaults and their approved expectations must be supplied together.")
    try:
        payload = json.loads(raw) if raw else {}
        expectations = json.loads(expected) if expected else {}
        validate_defaults(payload, expectations)
    except (ValueError, TypeError, KeyError) as exc:
        raise SystemExit(f"Invalid distribution defaults: {exc}") from exc
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    print("Validated distribution defaults." if raw else "Discovery-only build; no distribution defaults supplied.")


if __name__ == "__main__":
    main()
