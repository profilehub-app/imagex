"""Live diagnostic script for Pinterest extraction on pin.it/21ifbINVu and pin 894597913511159448."""
import json
import sys
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from src.server.pinterest_service import (
    PinterestClient,
    extract_pin,
    get_pinterest_session_manager,
    parse_pinterest_url,
    resolve_shortlink,
)

PIN_URL = "https://br.pinterest.com/pin/894597913511159448/"
SHORT_URL = "https://pin.it/21ifbINVu"

print("=== 1. SESSION STATUS ===")
mgr = get_pinterest_session_manager(Path("data"))
print(json.dumps(mgr.get_session_status(), indent=2))

print("\n=== 2. SHORTLINK RESOLUTION ===")
try:
    resolved = resolve_shortlink(SHORT_URL, mgr)
    print("Resolved:", resolved)
    print("Parsed:", parse_pinterest_url(resolved).to_dict())
except Exception as e:
    print("SHORTLINK ERR:", type(e).__name__, e)

print("\n=== 3. RAW PinResource API ===")
client = PinterestClient(session_mgr=mgr)
for fsk in ("unauth_react_main_pin", "detailed"):
    try:
        res = client.resource_get(
            "PinResource",
            source_url="/pin/894597913511159448/",
            options={"id": "894597913511159448", "field_set_key": fsk},
            pws_handler="www/pin/[id].js",
        )
        d = res.get("data") or {}
        print(f"FSK={fsk} KEYS:", sorted(list(d.keys()))[:30])
        print(f"  is_video={d.get('is_video')} videos={bool(d.get('videos'))} story={bool(d.get('story_pin_data'))} carousel={bool(d.get('carousel_data'))}")
        if d.get("videos"):
            print("  VIDEOS:", json.dumps(d.get("videos"), indent=2)[:1200])
        if d.get("story_pin_data"):
            print("  STORY:", json.dumps(d.get("story_pin_data"), indent=2)[:1200])
        if d.get("images"):
            print("  IMAGES.ORIG:", d.get("images", {}).get("orig"))
    except Exception as e:
        print(f"FSK={fsk} ERR:", type(e).__name__, e)

print("\n=== 4. extract_pin() RESULT ===")
try:
    out = extract_pin(PIN_URL, session_mgr=mgr)
    print(json.dumps({k: v for k, v in out.items() if k != "items"}, indent=2, ensure_ascii=False))
    print("ITEMS COUNT:", len(out.get("items") or []))
    for i, it in enumerate(out.get("items") or []):
        print(f"  ITEM[{i}]:", json.dumps(it, ensure_ascii=False)[:500])
except Exception:
    traceback.print_exc()
