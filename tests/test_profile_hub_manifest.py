"""Offline profile parsing checks; no application startup or personal data."""
import importlib.util
from pathlib import Path

import httpx
import pytest
from fastapi import HTTPException
from src.server import profile_hub_service

spec = importlib.util.spec_from_file_location(
    "profile_hub_manifest_unit", Path(__file__).resolve().parents[1] / "src/server/profile_hub_manifest.py"
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def run_immediate(coroutine):
    """Run mock-only async code without opening an event-loop socket."""
    try:
        coroutine.send(None)
    except StopIteration as completed:
        return completed.value
    finally:
        coroutine.close()
    raise AssertionError("Mock request unexpectedly suspended")


def test_profile_links_are_candidates_not_verified_profile_content():
    result = module.parse_profile_page("https://example.test/person/alex", """
      <meta property="og:title" content="Alex">
      <meta property="og:image" content="/cover.jpg">
      <a href="/playlist/123#part"><img src="/p.jpg" alt="Trips"></a>
      <a href="/playlist/123">Trips again</a>
      <a href="https://other.test/album/9">Other site</a>
      <a href="/gallery/7">Photos</a>
    """)
    assert result["name"] == "Alex"
    assert result["cover_url"] == "https://example.test/cover.jpg"
    assert [item["title"] for item in result["playlists"]["items"]] == ["Trips"]
    assert result["playlists"]["items"][0]["provenance"]["ownership"] == "unverified"
    assert len(result["albums"]["items"]) == 1


def test_unrecognized_or_empty_sections_are_unknown_not_absent():
    result = module.parse_profile_page("https://example.test/person", "<html></html>")
    for key in ("highlights", "playlists", "albums", "videos", "gifs"):
        assert result[key]["status"] == "partial"
        assert result[key]["items"] == []
        assert "reported_count" not in result[key]


def test_dangerous_urls_and_nameless_links_are_not_used():
    result = module.parse_profile_page("https://example.test/person", """
      <a href="javascript:alert(1)">bad</a>
      <a href="/playlist/blank"><img src="/x"></a>
      <a href="/playlist/ok"><img src="javascript:alert(1)" alt="OK"></a>
    """)
    assert len(result["playlists"]["items"]) == 1
    assert result["playlists"]["items"][0]["cover_url"] is None


def test_featured_content_requires_explicit_source_marker():
    result = module.parse_profile_page("https://example.test/profile", """
      <section data-section="featured">
        <a href="/playlist/1">Featured list</a>
        <a href="/watch/2" data-media-type="video">Featured video</a>
      </section>
      <a href="/playlist/3">Not marked</a>
    """)
    assert [item["kind"] for item in result["highlights"]["items"]] == ["playlist", "video"]
    assert all(item["evidence"] == "data-section=featured" for item in result["highlights"]["items"])
    assert len(result["playlists"]["items"]) == 2


def test_featured_link_is_not_lost_when_already_seen_in_catalog():
    result = module.parse_profile_page("https://example.test/profile", """
      <a href="/playlist/1">Ordinary</a>
      <section data-section="featured"><a href="/playlist/1">Featured</a></section>
    """)
    assert len(result["playlists"]["items"]) == 1
    assert result["highlights"]["items"][0]["collection_key"] == "https://example.test/playlist/1"


def test_scan_fetches_root_page_without_initializing_library(monkeypatch):
    requests = []
    def handler(request):
        requests.append(str(request.url))
        return httpx.Response(200, headers={"content-type": "text/html"}, text='<a href="/playlist/a">A</a>')
    real_client = httpx.AsyncClient
    monkeypatch.setattr(profile_hub_service.httpx, "AsyncClient", lambda **kwargs: real_client(transport=httpx.MockTransport(handler), **kwargs))
    result = run_immediate(profile_hub_service.scan_profile(profile_hub_service.ProfileScanRequest(url="https://example.test/profile")))
    assert requests == ["https://example.test/profile"]
    assert result["playlists"]["items"][0]["source_url"] == "https://example.test/playlist/a"


def test_scan_rejects_non_http_urls():
    with pytest.raises(HTTPException) as error:
        run_immediate(profile_hub_service.scan_profile(profile_hub_service.ProfileScanRequest(url="file:///private")))
    assert error.value.status_code == 400


@pytest.mark.asyncio
async def test_youtube_channel_profile_parsing_and_scan(monkeypatch):
    root_html = """
    <html>
      <head>
        <meta property="og:title" content="jacobfuckingjones">
        <meta property="og:description" content="This is a channel all about making videos.">
        <meta property="og:image" content="https://yt3.googleusercontent.com/ytc/avatar=s900">
      </head>
      <body>
        <script>var ytInitialData = {
          "header": {
            "pageHeaderRenderer": {
              "pageTitle": "jacobfuckingjones",
              "content": {
                "pageHeaderViewModel": {
                  "title": {
                    "dynamicTextViewModel": {
                      "text": {"content": "jacobfuckingjones"},
                      "rendererContext": {"accessibilityContext": {"label": "jacobfuckingjones Verified"}}
                    }
                  },
                  "image": {
                    "decoratedAvatarViewModel": {
                      "avatar": {"avatarViewModel": {"image": {"sources": [{"url": "https://yt3.googleusercontent.com/ytc/avatar=s160", "width": 160}]}}}
                    }
                  },
                  "banner": {
                    "imageBannerViewModel": {
                      "image": {"sources": [{"url": "https://yt3.googleusercontent.com/banner=w2560", "width": 2560}]}
                    }
                  },
                  "metadata": {
                    "contentMetadataViewModel": {
                      "metadataRows": [
                        {"metadataParts": [{"text": {"content": "@jacobfuckingjones"}}]},
                        {"metadataParts": [{"text": {"content": "502K subscribers"}}, {"text": {"content": "1.6K videos"}}]}
                      ]
                    }
                  }
                }
              }
            }
          }
        };</script>
      </body>
    </html>
    """
    videos_html = """
    <script>var ytInitialData = {
      "contents": {
        "richGridRenderer": {
          "contents": [
            {
              "richItemRenderer": {
                "content": {
                  "lockupViewModel": {
                    "contentId": "dQw4w9WgXcQ",
                    "contentType": "LOCKUP_CONTENT_TYPE_VIDEO",
                    "contentImage": {
                      "thumbnailViewModel": {
                        "image": {"sources": [{"url": "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg", "width": 480}]},
                        "overlays": [
                          {
                            "thumbnailOverlayBadgeViewModel": {
                              "thumbnailBadges": [{"thumbnailBadgeViewModel": {"text": "14:22"}}]
                            }
                          }
                        ]
                      }
                    },
                    "metadata": {
                      "lockupMetadataViewModel": {
                        "title": {"content": "Smoking a Cigarette in the Rain"},
                        "metadata": {
                          "contentMetadataViewModel": {
                            "metadataRows": [
                              {"metadataParts": [{"text": {"content": "42K views"}}, {"text": {"content": "2 days ago"}}]}
                            ]
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          ]
        }
      }
    };</script>
    """
    playlists_html = """
    <script>var ytInitialData = {
      "contents": {
        "gridRenderer": {
          "items": [
            {
              "lockupViewModel": {
                "contentId": "PL1234567890",
                "contentType": "LOCKUP_CONTENT_TYPE_PLAYLIST",
                "contentImage": {
                  "collectionThumbnailViewModel": {
                    "primaryThumbnail": {
                      "thumbnailViewModel": {
                        "image": {"sources": [{"url": "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg", "width": 480}]},
                        "overlays": [
                          {
                            "thumbnailOverlayBadgeViewModel": {
                              "thumbnailBadges": [{"thumbnailBadgeViewModel": {"text": "25 videos"}}]
                            }
                          }
                        ]
                      }
                    }
                  }
                },
                "metadata": {
                  "lockupMetadataViewModel": {
                    "title": {"content": "Cigarette Reviews"},
                    "metadata": {
                      "contentMetadataViewModel": {
                        "metadataRows": [
                          {"metadataParts": [{"text": {"content": "Updated 3 days ago"}}]}
                        ]
                      }
                    }
                  }
                }
              }
            }
          ]
        }
      }
    };</script>
    """
    posts_html = """
    <script>var ytInitialData = {
      "contents": {
        "itemSectionRenderer": {
          "contents": [
            {
              "backstagePostThreadRenderer": {
                "post": {
                  "backstagePostRenderer": {
                    "postId": "Ugkx1234567890",
                    "contentText": {"runs": [{"text": "Out and about in Tokyo today!"}]},
                    "publishedTimeText": {"runs": [{"text": "5 days ago"}]},
                    "backstageAttachment": {
                      "backstageImageRenderer": {
                        "image": {"thumbnails": [{"url": "https://yt3.ggpht.com/post_img=s800", "width": 800, "height": 800}]}
                      }
                    }
                  }
                }
              }
            }
          ]
        }
      }
    };</script>
    """

    def handler(request):
        u = str(request.url)
        if u.endswith("/videos"):
            return httpx.Response(200, headers={"content-type": "text/html"}, text=videos_html)
        if u.endswith("/playlists"):
            return httpx.Response(200, headers={"content-type": "text/html"}, text=playlists_html)
        if u.endswith("/posts"):
            return httpx.Response(200, headers={"content-type": "text/html"}, text=posts_html)
        return httpx.Response(200, headers={"content-type": "text/html"}, text=root_html)

    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        profile_hub_service.httpx,
        "AsyncClient",
        lambda **kwargs: real_client(transport=httpx.MockTransport(handler), **kwargs),
    )
    result = await profile_hub_service.scan_profile(
        profile_hub_service.ProfileScanRequest(url="https://www.youtube.com/@jacobfuckingjones")
    )
    assert result["name"] == "jacobfuckingjones"
    assert result["profile_data"]["handle"] == "@jacobfuckingjones"
    assert result["profile_data"]["verified"] is True
    assert result["profile_data"]["coverUrl"] == "https://yt3.googleusercontent.com/banner=w2560"
    assert result["profile_data"]["stats"]["videos"] == 1600
    assert result["profile_data"]["stats"]["playlists"] == 1
    assert result["profile_data"]["stats"]["albums"] == 1
    assert len(result["canonical_videos"]) == 1
    assert result["canonical_videos"][0]["title"] == "Smoking a Cigarette in the Rain"
    assert result["canonical_videos"][0]["duration"] == "14:22"
    assert result["canonical_videos"][0]["originalUrl"] == "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
    assert len(result["canonical_playlists"]) == 1
    assert result["canonical_playlists"][0]["title"] == "Cigarette Reviews"
    assert result["canonical_playlists"][0]["videoCount"] == 25
    assert len(result["canonical_albums"]) == 1
    assert result["canonical_albums"][0]["photoCount"] == 1
    assert result["canonical_albums"][0]["url"] == "https://www.youtube.com/post/Ugkx1234567890"


def test_youtube_playlist_and_post_album_detail_pages_and_execution_source():
    from src.server.profile_hub_collection_parser import parse_album_page, parse_playlist_page
    from src.server.profile_hub_execution_source import ExecutionSources

    playlist_html = """
    <script>var ytInitialData = {
      "header": {
        "pageHeaderRenderer": {
          "content": {
            "pageHeaderViewModel": {
              "metadata": {
                "contentMetadataViewModel": {
                  "metadataRows": [
                    {"metadataParts": [{"avatarStack": {"avatarStackViewModel": {"text": {"content": "by jacobfuckingjones"}}}}]},
                    {"metadataParts": [{"text": {"content": "2 videos"}}, {"text": {"content": "10K views"}}]}
                  ]
                }
              }
            }
          }
        }
      },
      "contents": {
        "playlistVideoListRenderer": {
          "contents": [
            {
              "playlistVideoRenderer": {
                "videoId": "vid11111111",
                "title": {"runs": [{"text": "First Video"}]},
                "lengthText": {"simpleText": "10:01"}
              }
            },
            {
              "playlistVideoRenderer": {
                "videoId": "vid22222222",
                "title": {"runs": [{"text": "Second Video"}]},
                "lengthText": {"simpleText": "12:34"}
              }
            }
          ]
        }
      }
    };</script>
    """
    pl_res = parse_playlist_page(playlist_html, "https://www.youtube.com/playlist?list=PL12345")
    assert pl_res["success"] is True
    assert pl_res["count"] == 2
    assert pl_res["author"] == "jacobfuckingjones"
    assert pl_res["reportedCount"] == 2
    assert pl_res["paginationComplete"] is True
    assert pl_res["videos"][0]["originalUrl"] == "https://www.youtube.com/watch?v=vid11111111"

    post_html = """
    <script>var ytInitialData = {
      "contents": {
        "backstagePostRenderer": {
          "postId": "Ugkx1234567890",
          "authorText": {"runs": [{"text": "jacobfuckingjones"}]},
          "contentText": {"runs": [{"text": "Photo post caption"}]},
          "publishedTimeText": {"runs": [{"text": "3 days ago"}]},
          "backstageAttachment": {
            "postMultiImageRenderer": {
              "images": [
                {"backstageImageRenderer": {"image": {"thumbnails": [{"url": "https://yt3.ggpht.com/img1=s800", "width": 800, "height": 600}]}}},
                {"backstageImageRenderer": {"image": {"thumbnails": [{"url": "https://yt3.ggpht.com/img2=s800", "width": 800, "height": 600}]}}}
              ]
            }
          }
        }
      }
    };</script>
    """
    alb_res = parse_album_page(post_html, "https://www.youtube.com/post/Ugkx1234567890")
    assert alb_res["success"] is True
    assert alb_res["count"] == 2
    assert alb_res["author"] == "jacobfuckingjones"
    assert alb_res["reportedCount"] == 2
    assert alb_res["paginationComplete"] is True
    assert alb_res["photos"][0]["originalUrl"] == "https://yt3.ggpht.com/img1=s0"

    sources = ExecutionSources()
    yt_adapter = sources.for_profile("https://www.youtube.com/@jacobfuckingjones")
    assert yt_adapter.id == "youtube"
    yt_adapter.validate_item({"kind": "video", "url": "https://www.youtube.com/watch?v=vid11111111"})
    yt_adapter.validate_item({"kind": "playlist", "url": "https://www.youtube.com/playlist?list=PL12345"})
    yt_adapter.validate_item({"kind": "album", "url": "https://www.youtube.com/post/Ugkx1234567890"})


def test_detect_structural_profile_platform_and_nested_window_initials():
    from src.server.profile_hub_workers import (
        detect_structural_profile_platform,
        extract_portal_state_videos_lexbor,
    )

    state_html = """
    <html><head><title>Creator Alpha</title></head><body>
      <script>
        window.initials = {
          "displayUserModel": {"name": "Creator Alpha", "thumbURL": ""},
          "userProfileLayout": {
            "nestedSection": {
              "videoListProps": {
                "videoThumbProps": [
                  {
                    "id": 101,
                    "title": "Clip; with semicolon",
                    "pageURL": "https://state-portal.example/videos/clip-101",
                    "thumbURL": "https://cdn.state-portal.example/101.jpg",
                    "duration": 125
                  }
                ]
              }
            }
          }
        };
      </script>
    </body></html>
    """
    assert detect_structural_profile_platform(state_html) == "portal_state"
    canon, _ = extract_portal_state_videos_lexbor("https://state-portal.example/users/creator-alpha", state_html)
    assert len(canon) == 1
    assert canon[0]["title"] == "Clip; with semicolon"
    assert canon[0]["thumbnailUrl"] == "https://cdn.state-portal.example/101.jpg"

    tube_html = '<html><body><div class="pornstarName">Alice</div><ul><li class="videoBox"></li></ul></body></html>'
    assert detect_structural_profile_platform(tube_html) == "portal_tube"

    grid_html = '<html><body><div class="psbio-card">Bio</div></body></html>'
    assert detect_structural_profile_platform(grid_html) == "portal_grid"

    generic_html = "<html><body><h1>Plain Page</h1></body></html>"
    assert detect_structural_profile_platform(generic_html) is None


@pytest.mark.asyncio
async def test_auto_discovered_video_portal_does_not_bypass_structural_state_engine(tmp_path, monkeypatch):
    import json
    import httpx
    from src.server import profile_hub_service
    from src.server.connector_registry import load_connector_bundle
    from src.server.profile_hub_manifest import parse_profile_page

    cfg_path = tmp_path / "connectors.local.json"
    cfg_path.write_text(
        json.dumps(
            {
                "catalogs": [],
                "forums": [],
                "videoPortals": [
                    {
                        "id": "state_portal_example",
                        "displayName": "State Portal",
                        "domains": ["state-portal.example"],
                        "canonicalOrigin": "https://state-portal.example",
                        "autoDiscovered": True,
                        "videoCards": {"cardSelector": "div.home-card", "thumbSelector": "img"},
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg_path))
    load_connector_bundle(force_reload=True)

    user_html = """
    <html><head><title>Creator Alpha</title></head><body>
      <script>
        window.initials = {
          "displayUserModel": {"name": "Creator Alpha", "thumbURL": "https://cdn.state-portal.example/av.jpg"},
          "counters": {"videos": 2},
          "videosSection": {
            "videoListProps": {
              "videoThumbProps": [
                {
                  "id": 1,
                  "title": "First Upload",
                  "pageURL": "https://state-portal.example/videos/first-1",
                  "thumbURL": "https://cdn.state-portal.example/v1.jpg",
                  "duration": 90
                },
                {
                  "id": 2,
                  "title": "Second Upload",
                  "pageURL": "https://state-portal.example/videos/second-2",
                  "thumbURL": "https://cdn.state-portal.example/v2.jpg",
                  "duration": 180
                }
              ]
            }
          }
        };
      </script>
    </body></html>
    """
    parsed_manifest = parse_profile_page("https://state-portal.example/users/creator-alpha", user_html)
    assert parsed_manifest["name"] == "Creator Alpha"
    assert parsed_manifest["profile_data"]["avatarUrl"] == "https://cdn.state-portal.example/av.jpg"
    assert len(parsed_manifest["canonical_videos"]) == 2

    def handler(request):
        return httpx.Response(200, headers={"content-type": "text/html"}, text=user_html)

    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        profile_hub_service.httpx,
        "AsyncClient",
        lambda **kwargs: real_client(transport=httpx.MockTransport(handler), **kwargs),
    )
    scanned = await profile_hub_service.scan_profile(
        profile_hub_service.ProfileScanRequest(url="https://state-portal.example/users/creator-alpha")
    )
    assert scanned["name"] == "Creator Alpha"
    assert scanned["profile_data"]["avatarUrl"] == "https://cdn.state-portal.example/av.jpg"
    assert len(scanned["canonical_videos"]) == 2
    assert scanned["canonical_videos"][1]["thumbnailUrl"] == "https://cdn.state-portal.example/v2.jpg"


def test_assemble_video_portal_profile_never_falls_back_to_video_thumbnail_for_avatar_or_banner():
    from src.server.connector_registry import VideoPortalDescriptor
    from src.server.profile_hub_manifest import assemble_video_portal_profile

    desc = VideoPortalDescriptor(
        id="vid_portal",
        display_name="VidPortal",
        canonical_origin="https://portal.example",
        domains=("portal.example",),
    )
    manifest = assemble_video_portal_profile(
        "https://portal.example/users/no-avatar",
        desc,
        {"name": "No Avatar", "avatarUrl": "", "bannerUrl": ""},
        videos=[
            {
                "id": "v1",
                "title": "First Video",
                "thumbnailUrl": "https://cdn.portal.example/thumbs/v1.jpg",
                "originalUrl": "https://portal.example/videos/v1",
            }
        ],
    )
    assert manifest["profile_data"]["avatarUrl"] == ""
    assert manifest["profile_data"]["bannerUrl"] == ""
    assert manifest["profile_data"]["coverUrl"] == ""
    assert manifest["cover_url"] == ""
