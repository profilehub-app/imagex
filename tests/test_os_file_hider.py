from __future__ import annotations

import json
from pathlib import Path

from src.server.content_safety_service import ContentSafetyService
from src.server.os_file_hider import (
    FILE_ATTRIBUTE_HIDDEN,
    FILE_ATTRIBUTE_NOT_CONTENT_INDEXED,
    FILE_ATTRIBUTE_SYSTEM,
    apply_os_hide,
    apply_os_unhide,
    clear_os_hidden_before_write,
    get_win_attributes,
    is_os_hiding_supported,
    reconcile_os_hidden_files,
)


def test_hide_unhide_and_write_guard_on_windows(tmp_path):
    f = tmp_path / "clip.mp4"
    f.write_bytes(b"video")
    added = apply_os_hide(f, "hidden_and_system")
    if is_os_hiding_supported():
        attrs = get_win_attributes(f)
        assert attrs is not None
        assert attrs & FILE_ATTRIBUTE_HIDDEN
        assert attrs & FILE_ATTRIBUTE_SYSTEM
        assert attrs & FILE_ATTRIBUTE_NOT_CONTENT_INDEXED

        # Overwriting/replacing after clear_os_hidden_before_write MUST NOT raise PermissionError
        clear_os_hidden_before_write(f)
        f.write_bytes(b"updated")
        tmp = tmp_path / "clip.mp4.tmp"
        tmp.write_bytes(b"replaced")
        clear_os_hidden_before_write(f)
        tmp.replace(f)

        added2 = apply_os_hide(f, "hidden_and_system")
        assert apply_os_unhide(f, added | added2) is True
        attrs_after = get_win_attributes(f)
        assert attrs_after is not None
        assert not (attrs_after & FILE_ATTRIBUTE_HIDDEN)
        assert not (attrs_after & FILE_ATTRIBUTE_SYSTEM)
        assert not (attrs_after & FILE_ATTRIBUTE_NOT_CONTENT_INDEXED)
    else:
        assert added == 0


def test_reconcile_hides_physical_empty_nsfw_video_folder_and_mixed_children(tmp_path):
    data_dir = tmp_path / "data"
    config_dir = tmp_path / "config"
    (data_dir / "videos" / "CreatorNSFW").mkdir(parents=True)  # Empty physical folder mapped to NSFW creator!
    (data_dir / "videos" / "Geral").mkdir(parents=True)
    sfw_vid_file = data_dir / "videos" / "Geral" / "sfw.mp4"
    nsfw_vid_file = data_dir / "videos" / "Geral" / "nsfw.mp4"
    sfw_vid_file.write_bytes(b"sfw")
    nsfw_vid_file.write_bytes(b"nsfw")

    thumbs = data_dir / "videos" / ".thumbnails"
    thumbs.mkdir(parents=True)
    nsfw_thumb = thumbs / "v_nsfw.jpg"
    sfw_thumb = thumbs / "v_sfw.jpg"
    nsfw_thumb.write_bytes(b"t1")
    sfw_thumb.write_bytes(b"t2")

    (data_dir / "albums" / "alb_nsfw").mkdir(parents=True)
    alb_nsfw_json = data_dir / "albums" / "alb_nsfw.json"
    alb_nsfw_img = data_dir / "albums" / "alb_nsfw" / "pic.jpg"
    alb_sfw_json = data_dir / "albums" / "alb_sfw.json"
    alb_nsfw_json.write_text("{}", encoding="utf-8")
    alb_nsfw_img.write_bytes(b"p")
    alb_sfw_json.write_text("{}", encoding="utf-8")

    (data_dir / "trash" / "videos").mkdir(parents=True)
    (data_dir / "trash" / "albums").mkdir(parents=True)
    tr_vid = data_dir / "trash" / "videos" / "tv1_clip.mp4"
    tr_alb = data_dir / "trash" / "albums" / "ta1.json"
    tr_vid.write_bytes(b"trv")
    tr_alb.write_text(json.dumps({"album_id": "ta1", "source_page": "https://portal.example/a/1"}), encoding="utf-8")

    cache_imgs = data_dir / "cache" / "images"
    cache_mux = data_dir / "cache" / "muxed_videos"
    cache_anim = data_dir / "cache" / "animations"
    for cdir in (cache_imgs, cache_mux, cache_anim):
        cdir.mkdir(parents=True)

    kdir = data_dir / "knowledge"
    kdir.mkdir(parents=True)
    k_nsfw = kdir / "portal.example.json"
    k_sfw = kdir / "safe.example.json"
    k_nsfw.write_text("{}", encoding="utf-8")
    k_sfw.write_text("{}", encoding="utf-8")

    config_dir.mkdir(parents=True)
    local_cfg = config_dir / "connectors.local.json"
    local_cfg.write_text("{}", encoding="utf-8")

    svc = ContentSafetyService(data_dir / "content_safety.json")
    svc.record_learned_domain("portal.example", verdict="nsfw", reason="html_rta_meta")
    svc.toggle(True)

    albums = [
        {"session_id": "alb_nsfw", "source_page": "https://portal.example/a/2", "folder": "Geral"},
        {"session_id": "alb_sfw", "source_page": "https://safe.example/a/1", "folder": "Geral"},
    ]
    videos = [
        {"id": "v_sfw", "folder": "Geral", "rel_path": "Geral/sfw.mp4", "source_url": "https://safe.example/v1"},
        {"id": "v_nsfw", "folder": "Geral", "rel_path": "Geral/nsfw.mp4", "source_url": "https://portal.example/v2"},
    ]
    trash_items = [
        {
            "id": "trash_vid_tv1",
            "type": "video",
            "title": "Clip",
            "original_location": "Folder: Geral",
            "metadata": {"original_video_id": "tv1", "trash_filename": "tv1_clip.mp4", "source_url": "https://portal.example/v3"},
        },
        {
            "id": "trash_album_ta1",
            "type": "album",
            "title": "Album",
            "original_location": "Geral",
            "metadata": {"session_id": "ta1", "source_page": ""},
        },
    ]
    creator_folder_map = {"creatornsfw": "https://portal.example/creators/one"}

    res = reconcile_os_hidden_files(
        svc,
        data_dir=data_dir,
        config_dir=config_dir,
        albums=albums,
        videos=videos,
        trash_items=trash_items,
        favorite_profiles=[],
        creator_folder_map=creator_folder_map,
    )

    if is_os_hiding_supported():
        assert res["hidden"] >= 10
        assert (get_win_attributes(data_dir / "videos" / "CreatorNSFW") or 0) & FILE_ATTRIBUTE_HIDDEN
        assert not ((get_win_attributes(data_dir / "videos" / "Geral") or 0) & FILE_ATTRIBUTE_HIDDEN)
        assert not ((get_win_attributes(sfw_vid_file) or 0) & FILE_ATTRIBUTE_HIDDEN)
        assert (get_win_attributes(nsfw_vid_file) or 0) & FILE_ATTRIBUTE_HIDDEN
        assert (get_win_attributes(nsfw_thumb) or 0) & FILE_ATTRIBUTE_HIDDEN
        assert not ((get_win_attributes(sfw_thumb) or 0) & FILE_ATTRIBUTE_HIDDEN)
        assert (get_win_attributes(alb_nsfw_json) or 0) & FILE_ATTRIBUTE_HIDDEN
        assert (get_win_attributes(alb_nsfw_img) or 0) & FILE_ATTRIBUTE_HIDDEN
        assert not ((get_win_attributes(alb_sfw_json) or 0) & FILE_ATTRIBUTE_HIDDEN)
        assert (get_win_attributes(tr_vid) or 0) & FILE_ATTRIBUTE_HIDDEN
        assert (get_win_attributes(tr_alb) or 0) & FILE_ATTRIBUTE_HIDDEN
        assert (get_win_attributes(cache_imgs) or 0) & FILE_ATTRIBUTE_HIDDEN
        assert (get_win_attributes(k_nsfw) or 0) & FILE_ATTRIBUTE_HIDDEN
        assert not ((get_win_attributes(k_sfw) or 0) & FILE_ATTRIBUTE_HIDDEN)
        assert (get_win_attributes(local_cfg) or 0) & FILE_ATTRIBUTE_HIDDEN
        assert len(svc.get_os_hidden_paths()) >= 10

        # Toggle OFF restores every tracked path and clears osHiddenPaths
        svc.toggle(False)
        reconcile_os_hidden_files(
            svc,
            data_dir=data_dir,
            config_dir=config_dir,
            albums=albums,
            videos=videos,
            trash_items=trash_items,
            favorite_profiles=[],
            creator_folder_map=creator_folder_map,
        )
        assert svc.get_os_hidden_paths() == {}
        assert not ((get_win_attributes(data_dir / "videos" / "CreatorNSFW") or 0) & FILE_ATTRIBUTE_HIDDEN)
        assert not ((get_win_attributes(nsfw_vid_file) or 0) & FILE_ATTRIBUTE_HIDDEN)
        assert not ((get_win_attributes(cache_imgs) or 0) & FILE_ATTRIBUTE_HIDDEN)
        assert not ((get_win_attributes(local_cfg) or 0) & FILE_ATTRIBUTE_HIDDEN)


def test_mode_switch_system_to_hidden_only_and_off(tmp_path):
    data_dir = tmp_path / "data"
    config_dir = tmp_path / "config"
    (data_dir / "cache" / "images").mkdir(parents=True)
    target = data_dir / "cache" / "images"
    svc = ContentSafetyService(data_dir / "content_safety.json")
    svc.record_learned_domain("portal.example", verdict="nsfw", reason="html_rta_meta")
    svc.toggle(True)
    reconcile_os_hidden_files(
        svc, data_dir=data_dir, config_dir=config_dir, albums=[], videos=[], trash_items=[], favorite_profiles=[], creator_folder_map={}
    )
    if is_os_hiding_supported():
        assert (get_win_attributes(target) or 0) & FILE_ATTRIBUTE_SYSTEM
        svc.update_config(policies={"osFileHidingMode": "hidden_only"})
        reconcile_os_hidden_files(
            svc, data_dir=data_dir, config_dir=config_dir, albums=[], videos=[], trash_items=[], favorite_profiles=[], creator_folder_map={}
        )
        attrs = get_win_attributes(target) or 0
        assert attrs & FILE_ATTRIBUTE_HIDDEN
        assert not (attrs & FILE_ATTRIBUTE_SYSTEM)
        svc.update_config(policies={"osFileHidingMode": "off"})
        reconcile_os_hidden_files(
            svc, data_dir=data_dir, config_dir=config_dir, albums=[], videos=[], trash_items=[], favorite_profiles=[], creator_folder_map={}
        )
        assert not ((get_win_attributes(target) or 0) & FILE_ATTRIBUTE_HIDDEN)
        assert svc.get_os_hidden_paths() == {}


def test_linux_hidden_only_uses_hidden_list_and_nomedia_and_restores(tmp_path, monkeypatch):
    from src.server import os_file_hider

    monkeypatch.setattr(os_file_hider, "get_os_platform_kind", lambda: "linux")
    assert is_os_hiding_supported() is True

    data_dir = tmp_path / "data"
    config_dir = tmp_path / "config"
    nsfw_sub = data_dir / "videos" / "CreatorNSFW"
    geral_sub = data_dir / "videos" / "Geral"
    nsfw_sub.mkdir(parents=True)
    geral_sub.mkdir(parents=True)
    (nsfw_sub / "secret.mp4").write_bytes(b"s")
    (geral_sub / "sfw.mp4").write_bytes(b"sfw")
    nsfw_mixed = geral_sub / "nsfw.mp4"
    nsfw_mixed.write_bytes(b"nsfw")
    # Pre-existing user .hidden entry in Geral must be preserved on unlock
    (geral_sub / ".hidden").write_text("user_custom_note.txt\n", encoding="utf-8")

    (data_dir / "albums" / "alb_nsfw").mkdir(parents=True)
    (data_dir / "albums" / "alb_nsfw" / "img.jpg").write_bytes(b"img")
    (data_dir / "albums" / "alb_nsfw.json").write_text("{}", encoding="utf-8")
    (data_dir / "cache" / "images").mkdir(parents=True)
    # Pre-existing .nomedia in cache/images must NOT be removed on unlock
    (data_dir / "cache" / "images" / ".nomedia").write_text("", encoding="utf-8")
    config_dir.mkdir(parents=True)
    (config_dir / "connectors.local.json").write_text("{}", encoding="utf-8")

    svc = ContentSafetyService(data_dir / "content_safety.json")
    svc.record_learned_domain("portal.example", verdict="nsfw", reason="html_rta_meta")
    assert svc.get_status_payload()["osFileHidingSupported"] is True
    svc.update_config(policies={"osFileHidingMode": "hidden_only"})
    svc.toggle(True)

    albums = [{"session_id": "alb_nsfw", "source_page": "https://portal.example/a/1", "folder": "Geral"}]
    videos = [
        {"id": "v_s", "folder": "Geral", "rel_path": "Geral/sfw.mp4", "source_url": "https://safe.example/v1"},
        {"id": "v_n", "folder": "Geral", "rel_path": "Geral/nsfw.mp4", "source_url": "https://portal.example/v2"},
    ]
    creator_map = {"creatornsfw": "https://portal.example/creators/one"}

    res = reconcile_os_hidden_files(
        svc,
        data_dir=data_dir,
        config_dir=config_dir,
        albums=albums,
        videos=videos,
        trash_items=[],
        favorite_profiles=[],
        creator_folder_map=creator_map,
    )
    assert res["supported"] == 1
    assert res["hidden"] >= 6

    # Paths stay un-renamed in hidden_only on Linux
    assert nsfw_sub.exists()
    assert nsfw_mixed.exists()
    assert (data_dir / "videos" / ".hidden").is_file()
    assert "CreatorNSFW" in (data_dir / "videos" / ".hidden").read_text(encoding="utf-8").splitlines()
    geral_hidden = (geral_sub / ".hidden").read_text(encoding="utf-8").splitlines()
    assert "nsfw.mp4" in geral_hidden
    assert "sfw.mp4" not in geral_hidden
    assert "user_custom_note.txt" in geral_hidden
    assert "connectors.local.json" in (config_dir / ".hidden").read_text(encoding="utf-8").splitlines()
    assert (nsfw_sub / ".nomedia").is_file()
    assert not (geral_sub / ".nomedia").exists()

    # Unlock restores cleanly without dropping pre-existing .hidden lines or pre-existing .nomedia
    svc.toggle(False)
    reconcile_os_hidden_files(
        svc,
        data_dir=data_dir,
        config_dir=config_dir,
        albums=albums,
        videos=videos,
        trash_items=[],
        favorite_profiles=[],
        creator_folder_map=creator_map,
    )
    assert not (data_dir / "videos" / ".hidden").exists()
    assert not (nsfw_sub / ".nomedia").exists()
    assert (geral_sub / ".hidden").read_text(encoding="utf-8").splitlines() == ["user_custom_note.txt"]
    assert (data_dir / "cache" / "images" / ".nomedia").exists()
    assert svc.get_os_hidden_paths() == {}


def test_linux_hidden_and_system_also_dot_prefixes_and_restores_losslessly(tmp_path, monkeypatch):
    from src.server import os_file_hider

    monkeypatch.setattr(os_file_hider, "get_os_platform_kind", lambda: "linux")
    data_dir = tmp_path / "data"
    config_dir = tmp_path / "config"
    nsfw_sub = data_dir / "videos" / "CreatorNSFW"
    geral_sub = data_dir / "videos" / "Geral"
    nsfw_sub.mkdir(parents=True)
    geral_sub.mkdir(parents=True)
    (nsfw_sub / "secret.mp4").write_bytes(b"s")
    (geral_sub / "sfw.mp4").write_bytes(b"sfw")
    nsfw_mixed = geral_sub / "nsfw.mp4"
    nsfw_mixed.write_bytes(b"nsfw")

    (data_dir / "albums" / "alb_nsfw").mkdir(parents=True)
    (data_dir / "albums" / "alb_nsfw" / "pic.jpg").write_bytes(b"p")
    alb_json = data_dir / "albums" / "alb_nsfw.json"
    alb_json.write_text('{"album_id": "alb_nsfw", "source_page": "https://portal.example/a/1"}', encoding="utf-8")
    (data_dir / "cache" / "images").mkdir(parents=True)
    config_dir.mkdir(parents=True)
    local_cfg = config_dir / "connectors.local.json"
    local_cfg.write_text("{}", encoding="utf-8")

    svc = ContentSafetyService(data_dir / "content_safety.json")
    svc.record_learned_domain("portal.example", verdict="nsfw", reason="html_rta_meta")
    svc.toggle(True)

    albums = [{"session_id": "alb_nsfw", "source_page": "https://portal.example/a/1", "folder": "Geral"}]
    videos = [
        {"id": "v_s", "folder": "Geral", "rel_path": "Geral/sfw.mp4", "source_url": "https://safe.example/v1"},
        {"id": "v_n", "folder": "Geral", "rel_path": "Geral/nsfw.mp4", "source_url": "https://portal.example/v2"},
    ]
    creator_map = {"creatornsfw": "https://portal.example/creators/one"}

    reconcile_os_hidden_files(
        svc,
        data_dir=data_dir,
        config_dir=config_dir,
        albums=albums,
        videos=videos,
        trash_items=[],
        favorite_profiles=[],
        creator_folder_map=creator_map,
    )

    # Reversible dot-prefix hiding on NSFW subdirs & mixed NSFW files, while config stays directly readable
    assert not nsfw_sub.exists()
    assert (data_dir / "videos" / ".CreatorNSFW").is_dir()
    assert (data_dir / "videos" / ".CreatorNSFW" / ".nomedia").is_file()
    assert not nsfw_mixed.exists()
    assert (geral_sub / ".nsfw.mp4").is_file()
    assert (geral_sub / "sfw.mp4").is_file()
    assert (data_dir / "albums" / ".alb_nsfw").is_dir()
    assert (data_dir / "albums" / ".alb_nsfw.json").is_file()
    assert local_cfg.is_file()  # local connector config never renamed away
    assert (data_dir / "cache" / "images").is_dir()  # cache dir stays writable

    # Second reconcile is idempotent (no ..CreatorNSFW, keys remain tracked)
    reconcile_os_hidden_files(
        svc,
        data_dir=data_dir,
        config_dir=config_dir,
        albums=albums,
        videos=videos,
        trash_items=[],
        favorite_profiles=[],
        creator_folder_map=creator_map,
    )
    assert (data_dir / "videos" / ".CreatorNSFW").is_dir()
    assert not (data_dir / "videos" / "..CreatorNSFW").exists()

    # Write guard restores dot-prefixed path cleanly before mutation
    clear_os_hidden_before_write(nsfw_mixed)
    assert nsfw_mixed.is_file()

    # Unlock restores every dot-prefixed directory/file losslessly
    svc.toggle(False)
    reconcile_os_hidden_files(
        svc,
        data_dir=data_dir,
        config_dir=config_dir,
        albums=albums,
        videos=videos,
        trash_items=[],
        favorite_profiles=[],
        creator_folder_map=creator_map,
    )
    assert nsfw_sub.is_dir()
    assert (nsfw_sub / "secret.mp4").is_file()
    assert nsfw_mixed.is_file()
    assert (data_dir / "albums" / "alb_nsfw" / "pic.jpg").is_file()
    assert alb_json.is_file()
    assert not (data_dir / "videos" / ".CreatorNSFW").exists()
    assert svc.get_os_hidden_paths() == {}


def test_android_nomedia_and_dot_prefix_hiding_and_ios_excluded(tmp_path, monkeypatch):
    from src.server import os_file_hider

    monkeypatch.setattr(os_file_hider, "get_os_platform_kind", lambda: "android")
    assert is_os_hiding_supported() is True

    data_dir = tmp_path / "data"
    config_dir = tmp_path / "config"
    nsfw_sub = data_dir / "videos" / "CreatorNSFW"
    geral_sub = data_dir / "videos" / "Geral"
    thumbs_dir = data_dir / "videos" / ".thumbnails"
    nsfw_sub.mkdir(parents=True)
    geral_sub.mkdir(parents=True)
    thumbs_dir.mkdir(parents=True)
    (nsfw_sub / "a.mp4").write_bytes(b"a")
    (geral_sub / "sfw.mp4").write_bytes(b"sfw")
    (geral_sub / "nsfw.mp4").write_bytes(b"nsfw")
    (data_dir / "cache" / "images").mkdir(parents=True)
    config_dir.mkdir(parents=True)

    svc = ContentSafetyService(data_dir / "content_safety.json")
    svc.record_learned_domain("portal.example", verdict="nsfw", reason="html_rta_meta")
    assert svc.get_status_payload()["osFileHidingSupported"] is True
    svc.update_config(policies={"osFileHidingMode": "hidden_only"})
    svc.toggle(True)

    videos = [
        {"id": "v_s", "folder": "Geral", "rel_path": "Geral/sfw.mp4", "source_url": "https://safe.example/v1"},
        {"id": "v_n", "folder": "Geral", "rel_path": "Geral/nsfw.mp4", "source_url": "https://portal.example/v2"},
    ]
    creator_map = {"creatornsfw": "https://portal.example/creators/one"}

    reconcile_os_hidden_files(
        svc,
        data_dir=data_dir,
        config_dir=config_dir,
        albums=[],
        videos=videos,
        trash_items=[],
        favorite_profiles=[],
        creator_folder_map=creator_map,
    )
    assert (nsfw_sub / ".nomedia").is_file()
    assert (thumbs_dir / ".nomedia").is_file()
    assert (data_dir / "cache" / "images" / ".nomedia").is_file()
    assert not (geral_sub / ".nomedia").exists()
    assert (geral_sub / ".nsfw.mp4").is_file()  # mixed folder item hidden from Android gallery/file apps
    assert (geral_sub / "sfw.mp4").is_file()

    svc.toggle(False)
    reconcile_os_hidden_files(
        svc,
        data_dir=data_dir,
        config_dir=config_dir,
        albums=[],
        videos=videos,
        trash_items=[],
        favorite_profiles=[],
        creator_folder_map=creator_map,
    )
    assert not (nsfw_sub / ".nomedia").exists()
    assert (geral_sub / "nsfw.mp4").is_file()

    # iOS remains excluded
    monkeypatch.setattr(os_file_hider, "get_os_platform_kind", lambda: "ios")
    assert is_os_hiding_supported() is False
    assert svc.get_status_payload()["osFileHidingSupported"] is False


def test_reconcile_os_hidden_files_concurrent_with_safety_save_never_deadlocks(tmp_path):
    """Regression: reconcile_os_hidden_files must never hold _ATTR_LOCK while acquiring ContentSafetyService._lock."""
    import threading
    import time

    data_dir = tmp_path / "data"
    config_dir = tmp_path / "config"
    (data_dir / "albums").mkdir(parents=True)
    (data_dir / "videos" / "Geral").mkdir(parents=True)
    (data_dir / "cache" / "images").mkdir(parents=True)
    config_dir.mkdir(parents=True)

    albums = [
        {"session_id": f"alb_{i}", "source_page": f"https://adult-site-{i % 5}.example/a/{i}", "folder": "Geral", "title": "xxx explicit"}
        for i in range(25)
    ]
    for i in range(25):
        (data_dir / "albums" / f"alb_{i}.json").write_text("{}", encoding="utf-8")

    svc = ContentSafetyService(data_dir / "content_safety.json")
    svc.toggle(True)

    orig_classify_album = svc.classify_album
    reconcile_entered = threading.Event()

    def slow_classify_album(album, **kwargs):
        reconcile_entered.set()
        time.sleep(0.002)
        return orig_classify_album(album, **kwargs)

    svc.classify_album = slow_classify_album  # type: ignore[method-assign]

    errors: list[BaseException] = []

    def run_reconcile():
        try:
            for _ in range(5):
                reconcile_os_hidden_files(
                    svc,
                    data_dir=data_dir,
                    config_dir=config_dir,
                    albums=albums,
                    videos=[],
                    trash_items=[],
                    favorite_profiles=[],
                    creator_folder_map={},
                )
        except BaseException as exc:
            errors.append(exc)

    def run_saves():
        try:
            reconcile_entered.wait(timeout=2.0)
            for i in range(10):
                svc.record_learned_domain(f"new-site-{i}.example", verdict="nsfw", reason="test")
                svc.learn_domains_from_explicit_items([
                    {
                        "session_id": f"learn_{i}",
                        "source_page": f"https://batch-site-{i}.example/post",
                        "title": "explicit nsfw xxx",
                        "tags": ["nsfw"],
                    }
                ])
                svc._save()
        except BaseException as exc:
            errors.append(exc)

    def run_readers():
        try:
            reconcile_entered.wait(timeout=2.0)
            for _ in range(100):
                _ = svc.is_enabled()
                _ = svc.is_music_hub_blocked()
        except BaseException as exc:
            errors.append(exc)

    threads = [
        threading.Thread(target=run_reconcile, name="test-reconcile"),
        threading.Thread(target=run_saves, name="test-saves"),
        threading.Thread(target=run_readers, name="test-readers"),
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=5.0)
        assert not t.is_alive(), f"Thread {t.name} deadlocked or hung > 5s"

    assert errors == []
    learned = svc._state.get("learnedDomains") or {}
    assert "new-site-0.example" in learned
    assert "batch-site-0.example" in learned

