"""User-created example profiles: metadata and remote links only."""
import json
import os
from pathlib import Path
import tempfile
from threading import RLock

from src.core.runtime_paths import get_app_base_dir

PROFILES_FILE = get_app_base_dir() / "data" / "local_profile_examples.json"
_lock = RLock()

def _entry_is_nsfw(safety, entry):
    if not isinstance(entry, dict):
        return False
    prof = (entry.get('snapshot') or {}).get('profile') or {}
    return safety.classify_creator({
        'url': entry.get('id'),
        'name': prof.get('name'),
        'handle': prof.get('handle'),
        'source': prof.get('source'),
    }).is_nsfw


def load_profiles(*, include_hidden: bool = False):
    with _lock:
        if not PROFILES_FILE.exists():
            return []
        value = json.loads(PROFILES_FILE.read_text(encoding='utf-8'))
        if not isinstance(value, list):
            raise ValueError('Invalid local profile storage')
        if include_hidden:
            return value
        from .content_safety_service import get_content_safety_service
        safety = get_content_safety_service()
        if safety.is_enabled():
            return [entry for entry in value if not _entry_is_nsfw(safety, entry)]
        return value

def _save(profiles):
    PROFILES_FILE.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(dir=PROFILES_FILE.parent, prefix='local_profile_', suffix='.tmp')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            json.dump(profiles, handle, ensure_ascii=False, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, PROFILES_FILE)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)

def create_example(identifier, snapshot):
    from .content_safety_service import SafeModeBlockedError, get_content_safety_service
    if not isinstance(identifier, str) or not identifier.startswith('demo:'):
        raise ValueError('Invalid example identity')
    if not isinstance(snapshot, dict) or not isinstance(snapshot.get('profile'), dict):
        raise ValueError('Invalid example snapshot')
    safety = get_content_safety_service()
    candidate = {'id': identifier, 'snapshot': snapshot, 'favorited': True}
    if safety.is_enabled() and _entry_is_nsfw(safety, candidate):
        safety._emit_blocked_event('creator_nsfw', 'local_profile')
        raise SafeModeBlockedError('creator_nsfw')
    with _lock:
        profiles = load_profiles(include_hidden=True)
        existing = next((item for item in profiles if item['id'] == identifier), None)
        if existing:
            return existing
        entry = candidate
        profiles.append(entry)
        _save(profiles)
        return entry

def set_example_favorite(identifier, favorited):
    from .content_safety_service import SafeModeBlockedError, get_content_safety_service
    safety = get_content_safety_service()
    with _lock:
        profiles = load_profiles(include_hidden=True)
        entry = next((item for item in profiles if item['id'] == identifier), None)
        if entry is None:
            raise ValueError('Local example not found')
        if safety.is_enabled() and _entry_is_nsfw(safety, entry):
            safety._emit_blocked_event('creator_nsfw', 'local_profile')
            raise SafeModeBlockedError('creator_nsfw')
        entry['favorited'] = bool(favorited)
        _save(profiles)
        return {'url': identifier, 'favorited': bool(favorited)}

def favorite_examples(*, include_hidden: bool = False):
    from .content_safety_service import get_content_safety_service
    safety = get_content_safety_service()
    raw = [
        {'url': entry['id'], 'name': entry['snapshot']['profile'].get('name'),
         'avatar_url': entry['snapshot']['profile'].get('avatarUrl'), 'local_example': True}
        for entry in load_profiles(include_hidden=True) if entry.get('favorited')
    ]
    if include_hidden:
        return raw
    if safety.is_enabled():
        return [item for item in raw if not safety.classify_creator(item).is_nsfw]
    out = []
    for item in raw:
        v = safety.classify_creator(item)
        out.append({**item, 'contentSafety': {'isNsfw': bool(v.is_nsfw), 'override': v.explicit_state, 'reason': v.reason, 'source': v.source}})
    return out
