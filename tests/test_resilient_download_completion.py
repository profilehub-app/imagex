import pytest


@pytest.mark.parametrize("output_suffix", [".mp4.part", ".webm"])
async def test_resilient_download_only_accepts_final_files(tmp_path, monkeypatch, output_suffix):
    import yt_dlp
    from src.server import resilient_downloader

    target = tmp_path / "clip.mp4"
    source = "https://media.example/watch/clip"
    content = b"0" * 120_000
    options = {}

    class Downloader:
        def __init__(self, config):
            options.update(config)

        def __enter__(self):
            return self

        def __exit__(self, *_):
            pass

        def extract_info(self, url, *, download):
            assert url == source and download
            target.with_suffix(output_suffix).write_bytes(content)
            return {}

    monkeypatch.setattr(yt_dlp, "YoutubeDL", Downloader)
    monkeypatch.setattr(resilient_downloader, "get_ffmpeg_path", lambda: None)
    monkeypatch.setattr(resilient_downloader, "resolve_anti_hotlink_headers", lambda *_args, **_kwargs: {})

    if output_suffix == ".mp4.part":
        with pytest.raises(RuntimeError, match="Final video file was not generated"):
            await resilient_downloader.download_video_resilient(source, str(target))
        assert not target.exists()
    else:
        result = await resilient_downloader.download_video_resilient(source, str(target))
        assert result["success"] and target.read_bytes() == content
    assert options["skip_unavailable_fragments"] is False
