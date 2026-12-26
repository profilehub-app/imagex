import json
import pytest

from src.server.profile_hub_comment_pages import _youtube_bootstrap
from src.server.profile_hub_engagement import youtube_confirmed_video_id, youtube_page_counts
from src.server.profile_hub_watch_sources import youtube_watch_data

VIDEO_ID = "3NFkbVk_S0Y"


def _make_html(player: dict, initial: dict, *, include_ytcfg: bool = True) -> str:
    ytcfg = (
        'ytcfg.set({"INNERTUBE_API_KEY":"fake_key","INNERTUBE_CONTEXT":{"client":{"clientName":"WEB","clientVersion":"2.20261226.00.00"}}});'
        if include_ytcfg
        else ""
    )
    return (
        "<!doctype html><html><head><script>"
        f"var ytInitialPlayerResponse = {json.dumps(player)};"
        f"var ytInitialData = {json.dumps(initial)};"
        f"{ytcfg}"
        "</script></head><body></body></html>"
    )


def _normal_player(video_id: str = VIDEO_ID, **overrides) -> dict:
    base = {
        "playabilityStatus": {"status": "OK"},
        "videoDetails": {
            "videoId": video_id,
            "title": "Normal Video Title",
            "shortDescription": "Normal description text",
            "author": "Normal Creator",
            "channelId": "UCQeRaTukNYft1_6AZPACnog",
        },
        "microformat": {
            "playerMicroformatRenderer": {
                "publishDate": "2026-12-26",
                "uploadDate": "2026-12-26",
            }
        },
    }
    base.update(overrides)
    return base


def _login_required_player() -> dict:
    return {
        "playabilityStatus": {
            "status": "LOGIN_REQUIRED",
            "reason": "Sign in to confirm you\u2019re not a bot",
        },
    }


def _rich_initial(
    video_id: str | None = VIDEO_ID,
    *,
    title: str = "Fallback Video Title",
    description: str | None = "Fallback attributed description",
    author_name: str = "Asmongold TV  ",
    channel_id: str | None = "UCQeRaTukNYft1_6AZPACnog",
    canonical_base_url: str | None = "/@AsmonTV",
    include_likes: bool = True,
    include_comments_count: bool = True,
) -> dict:
    top_level_buttons = []
    if include_likes:
        top_level_buttons.append(
            {
                "segmentedLikeDislikeButtonViewModel": {
                    "likeButtonViewModel": {
                        "likeButtonViewModel": {
                            "toggleButtonViewModel": {
                                "toggleButtonViewModel": {
                                    "defaultButtonViewModel": {
                                        "buttonViewModel": {
                                            "accessibilityText": "like this video along with 31,452 other people"
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        )
    owner_browse = {}
    if channel_id:
        owner_browse["browseId"] = channel_id
    if canonical_base_url:
        owner_browse["canonicalBaseUrl"] = canonical_base_url

    secondary_info: dict = {
        "owner": {
            "videoOwnerRenderer": {
                "title": {
                    "runs": [
                        {
                            "text": author_name,
                            "navigationEndpoint": {"browseEndpoint": owner_browse},
                        }
                    ]
                },
                "navigationEndpoint": {"browseEndpoint": owner_browse},
                "subscriberCountText": {"simpleText": "4.8M subscribers"},
                "thumbnail": {
                    "thumbnails": [
                        {"url": "https://yt3.googleusercontent.com/avatar=s88-c-k-c0x00ffffff-no-rj"}
                    ]
                },
            }
        }
    }
    if description is not None:
        secondary_info["attributedDescription"] = {"content": description}

    contents = [
        {
            "videoPrimaryInfoRenderer": {
                "title": {"runs": [{"text": title}]},
                "dateText": {"simpleText": "Dec 26, 2026"},
                "videoActions": {"menuRenderer": {"topLevelButtons": top_level_buttons}},
            }
        },
        {"videoSecondaryInfoRenderer": secondary_info},
        {
            "itemSectionRenderer": {
                "sectionIdentifier": "comment-item-section",
                "contents": [
                    {
                        "continuationItemRenderer": {
                            "continuationEndpoint": {
                                "continuationCommand": {"token": "fake_comment_token"}
                            }
                        }
                    }
                ],
            }
        },
    ]

    initial: dict = {
        "contents": {
            "twoColumnWatchNextResults": {
                "results": {"results": {"contents": contents}},
                "secondaryResults": {
                    "secondaryResults": {
                        "results": [
                            {
                                "compactVideoRenderer": {
                                    "videoId": "dQw4w9WgXcQ",
                                    "title": {"simpleText": "Related One"},
                                    "thumbnail": {
                                        "thumbnails": [
                                            {"url": "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"}
                                        ]
                                    },
                                    "lengthText": {"simpleText": "3:33"},
                                    "shortBylineText": {
                                        "runs": [
                                            {
                                                "text": "Related Channel",
                                                "navigationEndpoint": {
                                                    "browseEndpoint": {
                                                        "canonicalBaseUrl": "/@RelatedChannel"
                                                    }
                                                },
                                            }
                                        ]
                                    },
                                }
                            }
                        ]
                    }
                },
            }
        }
    }
    if include_comments_count:
        initial["engagementPanels"] = [
            {
                "engagementPanelSectionListRenderer": {
                    "panelIdentifier": "engagement-panel-comments-section",
                    "content": {
                        "sectionListRenderer": {
                            "contents": [
                                {
                                    "commentsHeaderRenderer": {
                                        "commentsCount": {"simpleText": "3,489"}
                                    }
                                }
                            ]
                        }
                    },
                }
            }
        ]
    if video_id is not None:
        initial["currentVideoEndpoint"] = {"watchEndpoint": {"videoId": video_id}}
    return initial


def test_normal_path_unchanged():
    player = _normal_player()
    initial = _rich_initial(
        VIDEO_ID,
        title="Should Not Override Normal Title",
        description="Should Not Override Normal Description",
        author_name="Should Not Override Normal Author",
    )
    assert youtube_confirmed_video_id(player, initial) == (VIDEO_ID, False)

    html = _make_html(player, initial)
    data = youtube_watch_data(VIDEO_ID, html)
    details = data["details"]
    assert details["title"] == "Normal Video Title"
    assert details["description"] == "Normal description text"
    assert details["author_name"] == "Normal Creator"
    assert details["author_url"] == "https://www.youtube.com/@AsmonTV"
    assert details["upload_date"] == "2026-12-26"
    assert details["like_count"] == 31452
    assert details["comment_count"] == 3489
    assert len(data["videos"]) == 1

    counts = youtube_page_counts(VIDEO_ID, html, require_identity=True)
    assert counts == {"like_count": 31452, "comment_count": 3489}

    config, query = _youtube_bootstrap(VIDEO_ID, html)
    assert config.get("INNERTUBE_API_KEY") == "fake_key"
    assert query.get("continuation") == "fake_comment_token"


def test_login_required_fallback_extracts_verified_initial_data():
    player = _login_required_player()
    initial = _rich_initial(VIDEO_ID)
    assert youtube_confirmed_video_id(player, initial) == (VIDEO_ID, True)

    html = _make_html(player, initial)
    data = youtube_watch_data(VIDEO_ID, html)
    details = data["details"]
    assert details["title"] == "Fallback Video Title"
    assert details["description"] == "Fallback attributed description"
    assert details["author_name"] == "Asmongold TV"
    assert details["author_url"] == "https://www.youtube.com/@AsmonTV"
    assert details["author_avatar_url"] == "https://yt3.googleusercontent.com/avatar=s88-c-k-c0x00ffffff-no-rj"
    assert details["audience_count_text"] == "4.8M subscribers"
    assert details["audience_kind"] == "subscribers"
    assert details["upload_date"] == "2026-12-26"
    assert details["like_count"] == 31452
    assert details["comment_count"] == 3489
    assert len(data["videos"]) == 1
    assert data["related_present"] is True

    counts = youtube_page_counts(VIDEO_ID, html, require_identity=True)
    assert counts == {"like_count": 31452, "comment_count": 3489}

    config, query = _youtube_bootstrap(VIDEO_ID, html)
    assert config.get("INNERTUBE_API_KEY") == "fake_key"
    assert query.get("continuation") == "fake_comment_token"


def test_login_required_fallback_channel_id_without_canonical_url():
    player = _login_required_player()
    initial = _rich_initial(VIDEO_ID, canonical_base_url=None)
    html = _make_html(player, initial)
    data = youtube_watch_data(VIDEO_ID, html)
    assert data["details"]["author_url"] == "https://www.youtube.com/channel/UCQeRaTukNYft1_6AZPACnog"
    assert data["details"]["author_name"] == "Asmongold TV"


def test_login_required_mismatched_endpoint_rejects_all():
    html = _make_html(_login_required_player(), _rich_initial("OTHER_VIDEO"))
    with pytest.raises(ValueError, match="watch_context_changed"):
        youtube_watch_data(VIDEO_ID, html)
    with pytest.raises(ValueError, match="engagement_context_changed"):
        youtube_page_counts(VIDEO_ID, html, require_identity=True)
    with pytest.raises(ValueError, match="comments_context_changed"):
        _youtube_bootstrap(VIDEO_ID, html)


def test_login_required_missing_endpoint_rejects_all():
    html = _make_html(_login_required_player(), _rich_initial(None))
    with pytest.raises(ValueError, match="watch_context_changed"):
        youtube_watch_data(VIDEO_ID, html)
    with pytest.raises(ValueError, match="engagement_identity_unconfirmed"):
        youtube_page_counts(VIDEO_ID, html, require_identity=True)
    with pytest.raises(ValueError, match="comments_context_changed"):
        _youtube_bootstrap(VIDEO_ID, html)


@pytest.mark.parametrize("status", ["ERROR", "UNPLAYABLE", "OK"])
def test_non_login_required_missing_video_details_still_rejects(status):
    player = {"playabilityStatus": {"status": status}}
    initial = _rich_initial(VIDEO_ID)
    assert youtube_confirmed_video_id(player, initial) == (None, False)

    html = _make_html(player, initial)
    with pytest.raises(ValueError, match="watch_context_changed"):
        youtube_watch_data(VIDEO_ID, html)
    with pytest.raises(ValueError, match="engagement_identity_unconfirmed"):
        youtube_page_counts(VIDEO_ID, html, require_identity=True)
    with pytest.raises(ValueError, match="comments_context_changed"):
        _youtube_bootstrap(VIDEO_ID, html)


def test_mismatched_player_video_id_always_rejects_even_if_initial_matches():
    player = _normal_player(video_id="WRONG_PLAYER_ID")
    initial = _rich_initial(VIDEO_ID)
    assert youtube_confirmed_video_id(player, initial) == ("WRONG_PLAYER_ID", False)

    html = _make_html(player, initial)
    with pytest.raises(ValueError, match="watch_context_changed"):
        youtube_watch_data(VIDEO_ID, html)
    with pytest.raises(ValueError, match="engagement_context_changed"):
        youtube_page_counts(VIDEO_ID, html, require_identity=True)
    with pytest.raises(ValueError, match="comments_context_changed"):
        _youtube_bootstrap(VIDEO_ID, html)


def test_login_required_missing_optional_fields_return_none():
    player = _login_required_player()
    initial = _rich_initial(
        VIDEO_ID,
        description=None,
        include_likes=False,
        include_comments_count=False,
    )
    html = _make_html(player, initial)
    data = youtube_watch_data(VIDEO_ID, html)
    details = data["details"]
    assert details["title"] == "Fallback Video Title"
    assert details["description"] is None
    assert details["like_count"] is None
    assert details["comment_count"] is None
    assert details["dislike_count"] is None


def test_login_required_rejects_unidentified_owner_none_eq_none():
    player = _login_required_player()
    initial = _rich_initial(VIDEO_ID)
    owner = initial["contents"]["twoColumnWatchNextResults"]["results"]["results"]["contents"][1]["videoSecondaryInfoRenderer"]["owner"]["videoOwnerRenderer"]
    owner["title"] = {}
    owner["navigationEndpoint"] = {"browseEndpoint": {"canonicalBaseUrl": "/@SneakyChannel"}}
    owner["thumbnail"] = {"thumbnails": [{"url": "https://yt3.googleusercontent.com/evil.jpg"}]}
    owner["subscriberCountText"] = {"simpleText": "999K subscribers"}

    data = youtube_watch_data(VIDEO_ID, _make_html(player, initial))
    details = data["details"]
    assert details["author_name"] is None
    assert details["author_url"] is None
    assert details["author_avatar_url"] is None
    assert details["audience_count_text"] is None


def test_login_required_rejects_non_channel_browse_id():
    player = _login_required_player()
    initial = _rich_initial(VIDEO_ID, channel_id="FEwhat_to_watch", canonical_base_url="/@SomeHandle")
    data = youtube_watch_data(VIDEO_ID, _make_html(player, initial))
    details = data["details"]
    assert details["author_name"] is None
    assert details["author_url"] is None


def test_login_required_collab_multi_channel_omits_single_author_url():
    player = _login_required_player()
    initial = _rich_initial(VIDEO_ID)
    owner = initial["contents"]["twoColumnWatchNextResults"]["results"]["results"]["contents"][1]["videoSecondaryInfoRenderer"]["owner"]["videoOwnerRenderer"]
    owner["navigationEndpoint"] = {"browseEndpoint": {"canonicalBaseUrl": "/@WrongOwnerHandle"}}
    owner["title"] = {
        "runs": [
            {"text": "Chan A", "navigationEndpoint": {"browseEndpoint": {"browseId": "UC1111111111111111111111", "canonicalBaseUrl": "/@ChanA"}}},
            {"text": " and "},
            {"text": "Chan B", "navigationEndpoint": {"browseEndpoint": {"browseId": "UC2222222222222222222222", "canonicalBaseUrl": "/@ChanB"}}},
        ]
    }
    data = youtube_watch_data(VIDEO_ID, _make_html(player, initial))
    assert data["details"]["author_name"] == "Chan A and Chan B"
    assert data["details"]["author_url"] is None


def test_login_required_mismatched_endpoint_canonical_url_ignored():
    player = _login_required_player()
    initial = _rich_initial(VIDEO_ID)
    owner = initial["contents"]["twoColumnWatchNextResults"]["results"]["results"]["contents"][1]["videoSecondaryInfoRenderer"]["owner"]["videoOwnerRenderer"]
    owner["navigationEndpoint"] = {
        "browseEndpoint": {"browseId": "UC9999999999999999999999", "canonicalBaseUrl": "/@DifferentChan"}
    }
    owner["title"] = {
        "runs": [
            {
                "text": "Real Chan",
                "navigationEndpoint": {"browseEndpoint": {"browseId": "UC1111111111111111111111", "canonicalBaseUrl": "/@RealChan"}},
            }
        ]
    }
    data = youtube_watch_data(VIDEO_ID, _make_html(player, initial))
    # Multiple distinct UC IDs => cannot confirm single owner URL.
    assert data["details"]["author_url"] is None

    # Same UC ID across run & owner, but conflicting canonicalBaseUrl => falls back to /channel/UC...
    owner["navigationEndpoint"] = {
        "browseEndpoint": {"browseId": "UC1111111111111111111111", "canonicalBaseUrl": "/@DifferentChan"}
    }
    data2 = youtube_watch_data(VIDEO_ID, _make_html(player, initial))
    assert data2["details"]["author_url"] == "https://www.youtube.com/channel/UC1111111111111111111111"


def test_login_required_ignores_partial_player_video_details_without_id():
    player = {
        "playabilityStatus": {"status": "LOGIN_REQUIRED"},
        "videoDetails": {
            "title": "PoisonedTitle",
            "shortDescription": "PoisonedDesc",
            "author": "PoisonedAuthor",
            "channelId": "UC9999999999999999999999",
        },
    }
    data = youtube_watch_data(VIDEO_ID, _make_html(player, _rich_initial(VIDEO_ID)))
    details = data["details"]
    assert details["title"] == "Fallback Video Title"
    assert details["description"] == "Fallback attributed description"
    assert details["author_name"] == "Asmongold TV"
    assert details["author_url"] == "https://www.youtube.com/@AsmonTV"


def test_login_required_empty_attributed_desc_falls_back_to_legacy_desc():
    player = _login_required_player()
    initial = _rich_initial(VIDEO_ID, description="")
    secondary = initial["contents"]["twoColumnWatchNextResults"]["results"]["results"]["contents"][1]["videoSecondaryInfoRenderer"]
    secondary["description"] = {"runs": [{"text": "Legacy description"}]}
    data = youtube_watch_data(VIDEO_ID, _make_html(player, initial))
    assert data["details"]["description"] == "Legacy description"


@pytest.mark.parametrize("bad_endpoint_id", ["", " 3NFkbVk_S0Y ", 123, None])
def test_login_required_invalid_fallback_endpoint_id_rejected(bad_endpoint_id):
    initial = _rich_initial(VIDEO_ID)
    initial["currentVideoEndpoint"] = {"watchEndpoint": {"videoId": bad_endpoint_id}}
    html = _make_html(_login_required_player(), initial)
    with pytest.raises(ValueError, match="watch_context_changed"):
        youtube_watch_data(VIDEO_ID, html)
    with pytest.raises(ValueError, match="comments_context_changed"):
        _youtube_bootstrap(VIDEO_ID, html)


def test_login_required_null_video_details_and_case_sensitive_status():
    player_null = {"playabilityStatus": {"status": "LOGIN_REQUIRED"}, "videoDetails": None}
    assert youtube_confirmed_video_id(player_null, _rich_initial(VIDEO_ID)) == (VIDEO_ID, True)

    player_lower = {"playabilityStatus": {"status": "login_required"}, "videoDetails": None}
    assert youtube_confirmed_video_id(player_lower, _rich_initial(VIDEO_ID)) == (None, False)

    player_empty_id = {"playabilityStatus": {"status": "LOGIN_REQUIRED"}, "videoDetails": {"videoId": ""}}
    assert youtube_confirmed_video_id(player_empty_id, _rich_initial(VIDEO_ID)) == ("", False)


def test_engagement_require_identity_false_still_rejects_mismatched_login_fallback():
    html = _make_html(_login_required_player(), _rich_initial("OTHER_VIDEO"))
    with pytest.raises(ValueError, match="engagement_context_changed"):
        youtube_page_counts(VIDEO_ID, html, require_identity=False)


def test_login_required_datetext_edge_cases():
    player = _login_required_player()
    for raw_date, expected in [
        ("Dec 26, 2026", "2026-12-26"),
        ("Premiered Dec 26, 2026", "2026-12-26"),
        ("26 de dez. de 2026", "2026-12-26"),
        ("5 hours ago", None),
        ("Premiered 5 hours ago", None),
        ("Scheduled for Dec 26, 2027", None),
    ]:
        initial = _rich_initial(VIDEO_ID)
        initial["contents"]["twoColumnWatchNextResults"]["results"]["results"]["contents"][0]["videoPrimaryInfoRenderer"]["dateText"] = {
            "simpleText": raw_date
        }
        data = youtube_watch_data(VIDEO_ID, _make_html(player, initial))
        assert data["details"]["upload_date"] == expected, f"failed for {raw_date!r}"


def test_upload_date_source_provenance_without_altering_details_schema():
    # 1. Normal YouTube HTML with microformat -> youtube_microformat
    normal_html = _make_html(_normal_player(), _rich_initial(VIDEO_ID))
    normal_data = youtube_watch_data(VIDEO_ID, normal_html)
    assert normal_data["upload_date_source"] == "youtube_microformat"
    assert "upload_date_source" not in normal_data["details"]

    # 2. LOGIN_REQUIRED HTML with dateText only -> youtube_datetext
    login_html = _make_html(_login_required_player(), _rich_initial(VIDEO_ID))
    login_data = youtube_watch_data(VIDEO_ID, login_html)
    assert login_data["upload_date_source"] == "youtube_datetext"
    assert "upload_date_source" not in login_data["details"]

    # 3. HTML with meta itemprop="uploadDate" and no microformat -> json_ld
    meta_html = login_html.replace(
        "<head>",
        '<head><meta itemprop="uploadDate" content="2026-12-26">',
        1,
    )
    meta_data = youtube_watch_data(VIDEO_ID, meta_html)
    assert meta_data["upload_date_source"] == "json_ld"
    assert "upload_date_source" not in meta_data["details"]
