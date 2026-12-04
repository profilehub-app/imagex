"""Run with python scripts/check_music_ui_chromium.py --channel chrome.

Requires Python Playwright and Chromium (or an installed Chromium channel).
Vite serves only localhost. The browser uses disposable local storage and stub APIs.
"""

import argparse
import socket
import subprocess
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]


def check_home_shortcuts(page, screenshots):
    page.set_viewport_size({"width": 1720, "height": 1100})
    pending = []
    pattern = "**/metadata/covers/qa-slow-cover"

    def hold_cover(route):
        pending.append(route)

    page.route(pattern, hold_cover)
    page.evaluate("""async () => {
      const { useAppStore } = await import('/src/store/useAppStore.ts');
      const { useMusicStore } = await import('/src/store/useMusicStore.ts');
      const { settings } = useAppStore.getState();
      useAppStore.setState({ settings: { ...settings, disableAllAnimations: true } });
      const store = useMusicStore.getState();
      const release = {
        album_artist: 'QA Artist', edition_label: null, release_year: null, release_date: null,
        total_tracks: 0, total_discs: 1, match_confidence: 1, verification_status: 'confirmed',
        manual_override_fields: [], tracks: [],
      };
      await store.upsertReleaseLocal({
        ...release, release_id: 'qa-album', album_title: 'QA Album',
        total_tracks: 2,
        tracks: ['local-b', 'local-a'].map((recording_id, index) => ({
          release_id: 'qa-album', recording_id, disc_number: 1, track_number: index + 1,
        })),
        cover_art: { cover_id: 'qa-slow-cover', width: 56, height: 56 },
      });
      await store.upsertReleaseLocal({
        ...release, release_id: 'qa-other', album_title: 'QA Other Album', cover_art: null,
      });
      await store.upsertReleaseLocal({
        ...release, release_id: 'qa-third', album_title: 'QA Third Album', cover_art: null,
      });
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="56" height="56"><rect width="56" height="56" fill="purple"/></svg>';
      await store.toggleSaveAlbum({
        album_key: 'device:qa-album', release_id: 'qa-album', ref: null, title: 'QA Album',
        artist_display: 'QA Artist', year: null, cover_blob_key: null, saved_at: Date.now(),
        art: { path: 'data:image/svg+xml,' + encodeURIComponent(svg), role: 'cover', width: 56, height: 56 },
      });
    }""")
    shortcuts = page.locator(".music-quick-access-grid")
    album = shortcuts.get_by_role("button", name="QA Album", exact=True)
    expect(album).to_have_count(1)
    cover = album.locator("img")
    expect(cover).to_have_css("visibility", "hidden")
    expect(album.locator("svg")).to_be_visible()
    assert pending, "the primary cover must be requested while the placeholder is visible"
    for route in pending:
        route.fulfill(status=200, body="invalid image", content_type="image/png")
    page.unroute(pattern, hold_cover)
    expect(cover).to_be_visible()
    assert cover.evaluate("image => image.naturalWidth") == 56
    assert cover.get_attribute("src").startswith("data:image/svg+xml,")

    profile = page.get_by_role("button", name="Music profile menu", exact=True)
    profile.click()
    menu = page.locator(".music-hub-desktop-topbar").get_by_role("menu")
    expect(menu).to_be_visible()
    overlap = menu.evaluate("""(menu) => {
      const grid = document.querySelector('.music-quick-access-grid').getBoundingClientRect();
      const rect = menu.getBoundingClientRect();
      const left = Math.max(rect.left, grid.left);
      const right = Math.min(rect.right, grid.right);
      const top = Math.max(rect.top, grid.top);
      const bottom = Math.min(rect.bottom, grid.bottom);
      return right > left && bottom > top &&
        menu.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
    }""")
    assert overlap, "the profile menu must receive clicks where it covers Home shortcuts"
    if screenshots:
        page.screenshot(path=screenshots / "music-home-profile-menu.png")
    page.keyboard.press("Escape")
    expect(menu).to_have_count(0)
    page.evaluate("""async () => {
      const { useAppStore } = await import('/src/store/useAppStore.ts');
      const { settings } = useAppStore.getState();
      useAppStore.setState({ settings: { ...settings, disableAllAnimations: false } });
    }""")
    page.set_viewport_size({"width": 580, "height": 900})


def check_music(page, origin, screenshots):
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("console", lambda message: errors.append(message.text) if message.type == "error" else None)
    page.route("https://fonts.**/*", lambda route: route.fulfill(body="", content_type="text/css"))

    def respond(route):
        if "/events" in route.request.url:
            route.fulfill(body=": test\n\n", content_type="text/event-stream")
        else:
            route.fulfill(json={})

    page.route("**/api/**", respond)
    home_ready = False

    def respond_home(route):
        shelves = [{
            "id": "qa-public-releases", "title": "Public new releases", "has_more": False,
            "items": [{
                "ref": {"provider": "youtube_music", "kind": "album", "id": "qa-release"},
                "title": "QA Public Release", "art": None, "artists": [], "release_type": "album",
            }],
        }] if home_ready else []
        issues = [] if home_ready else [{
            "section": "editorial_remote", "code": "catalog_provider_unavailable", "retryable": True,
        }]
        route.fulfill(json={
            "schema_version": 1, "partial": not home_ready, "freshness": "fresh",
            "data": {"items": shelves, "next_cursor": None}, "issues": issues,
        })

    page.route("**/api/music/catalog/v1/youtube_music/home?*", respond_home)
    page.goto(origin + "/#/music-lab", wait_until="domcontentloaded", timeout=40_000)
    page.locator('[data-music-screen="home"]').wait_for(timeout=30_000)
    assert page.title().startswith("IMAGEX")
    playlist_id = page.evaluate("""async () => {
      const { useMusicStore } = await import('/src/store/useMusicStore.ts');
      const { useAppStore } = await import('/src/store/useAppStore.ts');
      const { settings } = useAppStore.getState();
      useAppStore.setState({ settings: {
        ...settings, language: 'en-US', soundEnabled: false, disableAllAnimations: false,
      } });
      const music = useMusicStore.getState();
      const playlist = await music.createPlaylist('Chromium UI audit', '');
      for (const [id, title] of [['local-a', 'Zulu Track'], ['local-b', 'Alpha Track']]) {
        await music.upsertRecordingLocal({
          recording_id: id, track_id: null, title, version_tag: null,
          recording_type: 'unknown', track_artists: ['QA Artist'], featuring_artists: [],
          duration_ms: 180000, cover_url: 'data:image/png;base64,AA==',
          source_ref: null, manual_override_fields: [],
        });
        await music.addToPlaylist(playlist.playlist_id, id, null);
      }
      return playlist.playlist_id;
    }""")
    retry = page.get_by_role("button", name="Try again", exact=True)
    expect(retry).to_be_visible()
    home_ready = True
    retry.click()
    expect(page.get_by_text("QA Public Release", exact=True)).to_be_visible()
    expect(retry).to_have_count(0)
    check_home_shortcuts(page, screenshots)
    page.evaluate("(id) => location.hash = '#/music-lab?screen=playlist&scope=device&id=' + encodeURIComponent(id)", playlist_id)
    screen = page.locator('[data-music-screen="playlist"]')
    expect(screen.get_by_role("heading", name="Chromium UI audit")).to_be_visible()
    hero = screen.locator("section").first
    controls = hero.locator(".music-slot-wrap > button")
    assert controls.evaluate_all("buttons => buttons.map(button => button.offsetHeight)") == [44, 44, 44]

    like = screen.get_by_role("button", name="Like", exact=True).first
    page.wait_for_function("!document.querySelector('.music-screen-enter')?.getAnimations().some(a => a.playState === 'running')")
    box = like.bounding_box()
    assert box and box["height"] == 36
    x, y = box["x"] + box["width"] / 2, box["y"] + 3
    shell = like.locator(".music-btn-shell")
    page.mouse.move(x, y)
    expect(shell).to_have_css("scale", "1.07")
    assert like.bounding_box() == box
    assert shell.evaluate("el => new DOMMatrix(getComputedStyle(el).transform).m22") == 1
    page.mouse.down()
    page.wait_for_function("""() => {
      const el = document.querySelector('button.music-btn-3d:active > .music-btn-shell');
      const matrix = el && new DOMMatrix(getComputedStyle(el).transform);
      return matrix && matrix.m11 === 1 && Math.abs(matrix.m22 - .927184) < .001;
    }""")
    page.mouse.up()
    expect(screen.get_by_role("button", name="Remove like", exact=True)).to_have_attribute("aria-pressed", "true")

    more = screen.get_by_role("button", name="More options", exact=True)
    more.first.press("Enter")
    expect(page.get_by_role("dialog").get_by_text("Edit playlist", exact=True)).to_be_visible()
    page.keyboard.press("Escape")
    expect(more.first).to_be_focused()
    more.nth(1).click()
    page.get_by_role("menuitem", name="Move down").click()
    expect(screen.get_by_role("button", name="Alpha Track", exact=False).first).to_be_visible()
    assert screen.get_by_text("Alpha Track", exact=True).first.bounding_box()["y"] < screen.get_by_text("Zulu Track", exact=True).first.bounding_box()["y"]
    more.nth(1).click()
    page.get_by_role("menuitem", name="Remove", exact=True).click()
    confirm = page.get_by_role("dialog", name="Remove", exact=True)
    expect(confirm).to_be_visible()
    confirm.get_by_role("button", name="Cancel", exact=True).click()
    expect(screen.get_by_text("Alpha Track", exact=True)).to_be_visible()

    sort = screen.get_by_role("button", name="Custom order", exact=False).first
    sort.click()
    expect(page.get_by_role("dialog").get_by_text("Recently added", exact=True)).to_be_visible()
    if screenshots:
        page.screenshot(path=screenshots / "music-playlist-mobile-sort.png")
    page.keyboard.press("Escape")
    for width in (320, 580, 768, 1280):
        page.set_viewport_size({"width": width, "height": 900})
        assert page.evaluate("document.documentElement.scrollWidth === innerWidth"), width
        assert not screen.locator("img").evaluate_all("images => images.some(img => img.complete && !img.naturalWidth)"), width

    sort.click()
    popover = page.locator(".music-sort-popover:popover-open")
    expect(popover.get_by_role("menuitemradio")).to_have_count(5)
    expect(popover).to_have_css("opacity", "1")
    if screenshots:
        page.screenshot(path=screenshots / "music-playlist-desktop-sort.png")
    popover.get_by_role("menuitemradio", name="Title", exact=True).click()
    expect(screen.get_by_role("button", name="Title", exact=False).first).to_be_visible()

    # The selected playlist contains the paused song, but another screen owns
    # the queue. Play must start the selected playlist.
    await_queue = """async () => {
      const { useMusicPlayerStore } = await import('/src/store/useMusicPlayerStore.ts');
      const player = useMusicPlayerStore.getState();
      player.playEntries([{
        kind: 'song', ref: { provider: 'device', kind: 'song', id: 'local-a' },
        recording_id: 'local-a', title: 'Zulu Track', artist_display: 'QA Artist', duration_ms: 180000,
      }], 0, { kind: 'playlist', id: 'another-playlist', title: 'Another playlist', scope: 'device' },
      { autoOpenContext: false });
      player.setPlaying(false);
    }"""
    page.evaluate(await_queue)
    play_playlist = hero.locator("button.music-btn-3d").first
    expect_started_track = """async ({ kind, id, title }) => {
      const { useMusicPlayerStore } = await import('/src/store/useMusicPlayerStore.ts');
      const state = useMusicPlayerStore.getState();
      return state.contextSource?.kind === kind && state.contextSource.id === id
        && state.currentEntry?.title === title;
    }"""
    play_playlist.click()
    page.wait_for_function(expect_started_track, arg={"kind": "playlist", "id": playlist_id, "title": "Alpha Track"})

    hero.locator('input[type="search"]').fill("Zulu")
    play_playlist.click()
    page.wait_for_function(expect_started_track, arg={"kind": "playlist", "id": playlist_id, "title": "Zulu Track"})

    page.set_viewport_size({"width": 320, "height": 900})
    page.evaluate("""async () => {
      const { useMusicPlayerStore } = await import('/src/store/useMusicPlayerStore.ts');
      useMusicPlayerStore.getState().setDriveModeOpen(true);
    }""")
    drive = page.get_by_role("dialog", name="Drive Mode", exact=False)
    expect(drive).to_be_visible()
    assert drive.evaluate("""dialog => {
      const buttons = Array.from(dialog.querySelectorAll('button')).slice(-5);
      return buttons.map(button => button.offsetWidth).join(',') === '56,60,72,60,56'
        && buttons.every(button => {
          const box = button.getBoundingClientRect();
          return box.left >= 0 && box.right <= innerWidth;
        });
    }""")
    drive.get_by_role("button", name="Exit", exact=True).click()

    page.set_viewport_size({"width": 580, "height": 900})
    page.evaluate("location.hash = '#/music-lab?screen=album&scope=device&id=qa-album'")
    album = page.locator('[data-music-screen="album"]')
    expect(album.get_by_role("heading", name="QA Album", exact=True)).to_be_visible()
    play_album = album.locator("section").first.locator("button.music-btn-3d").first
    page.evaluate(await_queue)
    play_album.click()
    page.wait_for_function(expect_started_track, arg={"kind": "album", "id": "qa-album", "title": "Alpha Track"})

    album.locator('input[type="search"]').last.fill("Zulu")
    play_album.click()
    page.wait_for_function(expect_started_track, arg={"kind": "album", "id": "qa-album", "title": "Zulu Track"})

    page.evaluate("location.hash = '#/music-lab?screen=artist&scope=device&id=QA%20Artist'")
    artist = page.locator('[data-music-screen="artist"]')
    expect(artist.get_by_role("heading", name="QA Artist", exact=True)).to_be_visible()
    artist.get_by_role("button", name="Follow", exact=True).click()
    expect(artist.get_by_role("button", name="Following", exact=True)).to_have_attribute("aria-pressed", "true")
    artist.get_by_role("button", name="More options", exact=True).first.click()
    bell = page.get_by_role("dialog").get_by_role("button", name="Music notifications", exact=True)
    bell.click()
    expect(bell).to_have_attribute("aria-pressed", "true")
    bell.click()
    expect(bell).to_have_attribute("aria-pressed", "false")
    page.keyboard.press("Escape")
    expect(artist.get_by_role("button", name="Following", exact=True)).to_have_attribute("aria-pressed", "true")

    page.evaluate("""async () => {
      const { useAppStore } = await import('/src/store/useAppStore.ts');
      const { settings } = useAppStore.getState();
      useAppStore.setState({ settings: { ...settings, disableAllAnimations: true } });
    }""")
    expect(page.locator('[data-music-motion="off"]')).to_be_visible()
    play = artist.locator("section").first.locator("button.music-btn-3d").first
    play.hover()
    expect(play.locator(".music-btn-shell")).to_have_css("scale", "none")
    page.evaluate(await_queue)
    play.click()
    page.wait_for_function(expect_started_track, arg={"kind": "artist", "id": "QA Artist", "title": "Zulu Track"})

    page.evaluate("""async () => {
      const { useMusicPlayerStore } = await import('/src/store/useMusicPlayerStore.ts');
      const player = useMusicPlayerStore.getState();
      player.playEntries([{
        kind: 'episode', ref: { provider: 'device', kind: 'episode', id: 'qa-episode' },
        recording_id: null, title: 'QA Episode', artist_display: 'QA Podcast', duration_ms: 180000,
      }], 0, { kind: 'podcast', id: 'qa-podcast', title: 'QA Podcast', scope: 'device' },
      { autoOpenContext: false });
      player.setPlaying(false);
      player.setNowPlayingOpen(true);
    }""")
    podcast_player = page.get_by_role("dialog", name="Now playing", exact=True)
    rewind = podcast_player.get_by_role("button", name="Back 15s", exact=True)
    forward = podcast_player.get_by_role("button", name="Forward 30s", exact=True)
    podcast_play = rewind.locator("..").locator("button.music-btn-3d")
    for control, size in ((rewind, "44px"), (forward, "44px"), (podcast_play, "64px")):
        expect(control).to_be_visible()
        expect(control).to_have_css("width", size)
        expect(control).to_have_css("height", size)
    page.keyboard.press("Escape")
    expect(podcast_player).not_to_be_visible()

    page.evaluate("location.hash = '#/music-lab?screen=preferences'")
    gapless = page.get_by_role("switch", name="Gapless playback", exact=True)
    expect(gapless).to_be_visible()
    before = gapless.get_attribute("aria-checked")
    gapless.press("Space")
    expect(gapless).to_have_attribute("aria-checked", "false" if before == "true" else "true")

    page.evaluate("location.hash = '#/music-lab?screen=imports'")
    imports = page.locator('[data-music-screen="imports"]')
    imports.locator('input[type="url"]').fill("https://music.youtube.com/")
    imports.get_by_role("button", name="Load preview", exact=True).click()
    expect(imports.get_by_role("alert")).to_contain_text("Paste a public YouTube Music playlist link")
    assert not errors, errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", help="Installed Chromium channel, such as chrome or msedge")
    parser.add_argument("--screenshots", type=Path)
    args = parser.parse_args()
    if args.screenshots:
        args.screenshots.mkdir(parents=True, exist_ok=True)
    with socket.socket() as address:
        address.bind(("127.0.0.1", 0))
        port = address.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    vite = subprocess.Popen(
        ["node", "node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", str(port), "--strictPort"],
        cwd=ROOT / "frontend-mobile-preview",
    )
    try:
        for _ in range(20):
            try:
                with urllib.request.urlopen(origin, timeout=1):
                    break
            except OSError:
                if vite.poll() is not None:
                    raise RuntimeError("Vite exited before serving the Music Hub") from None
                time.sleep(0.25)
        else:
            raise RuntimeError("Vite did not start")
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(channel=args.channel, args=["--no-proxy-server"])
            page = browser.new_page(viewport={"width": 580, "height": 900})
            page.set_default_timeout(12_000)
            check_music(page, origin, args.screenshots)
            browser.close()
        print("Music Hub Chromium checks passed.")
    finally:
        if vite.poll() is None:
            vite.terminate()
            vite.wait(timeout=10)


if __name__ == "__main__":
    main()
