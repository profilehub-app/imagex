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
