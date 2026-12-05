"""Exercise the packaged IMAGEX WebView2 with data isolated beside a copied executable."""

import argparse
from io import BytesIO
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
from tempfile import TemporaryDirectory
import time
from urllib.request import ProxyHandler, Request, build_opener

from playwright.sync_api import expect, sync_playwright

from scripts.test_ios_offline_browser import AUDIO, PHOTO_BYTES, SONG_IDS, SONG_TITLES
from src.server.music_library import MusicLibrary
from src.server.music_metadata_models import MusicRecording, MusicReleaseEdition, MusicReleaseTrack
from src.server.music_sources.local import LocalMusicImport


def free_port():
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        return listener.getsockname()[1]


def listening(port):
    with socket.socket() as connection:
        connection.settimeout(.2)
        return connection.connect_ex(('127.0.0.1', port)) == 0


def poll(predicate, seconds=30):
    deadline = time.monotonic() + seconds
    while not predicate():
        if time.monotonic() >= deadline:
            raise AssertionError('Timed out waiting for the test listener or process')
        time.sleep(.2)


def seed_music(folder):
    root = folder / 'data' / 'music'
    root.mkdir(parents=True)
    library = MusicLibrary(root / 'catalogue.sqlite3')
    importer = LocalMusicImport(library, root / 'blobs', ffprobe=Path(shutil.which('ffprobe')))
    tracks = []
    release_id = 'windows-fixture'
    for position, (song, title) in enumerate(zip(SONG_IDS, SONG_TITLES), 1):
        media = importer.import_audio(f'fixture-{position}.wav', BytesIO(AUDIO[song]))
        recording = MusicRecording(recording_id=f'fixture-{position}', track_id=media['id'], title=title,
                                   track_artists=['Fixture Artist'], duration_ms=5000)
        tracks.append(MusicReleaseTrack(release_id=release_id, recording_id=recording.recording_id,
                                        track_number=position, recording=recording))
    library.upsert_release_edition(MusicReleaseEdition(release_id=release_id, album_title='Windows Fixture Album',
                                    album_artist='Fixture Artist', total_tracks=3, tracks=tracks))


def json_request(path, payload=None):
    headers = {'Content-Type': 'application/json'}
    request = Request(path, json.dumps(payload).encode() if payload is not None else None, headers)
    with build_opener(ProxyHandler({})).open(request, timeout=5) as response:
        return json.load(response)


def run_test(exe, folder, playwright):
    port, cdp_port = free_port(), free_port()
    origin = f'http://127.0.0.1:{port}'
    release = origin + '/#/music-lab?screen=album&scope=device&id=windows-fixture'
    env = {**os.environ,
           'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS': f'--remote-debugging-port={cdp_port} --disable-background-networking --proxy-server=http://127.0.0.1:1',
           'NO_PROXY': 'localhost,127.0.0.1', 'HTTP_PROXY': 'http://127.0.0.1:1', 'HTTPS_PROXY': 'http://127.0.0.1:1'}

    def start():
        process = subprocess.Popen([str(exe), '--background', '--host', '127.0.0.1', '--port', str(port)],
                                   cwd=folder, env=env, creationflags=subprocess.CREATE_NO_WINDOW)
        try:
            poll(lambda: listening(port) and listening(cdp_port) or process.poll() is not None)
            assert process.poll() is None, f'IMAGEX exited during startup: {process.returncode}'
            browser = playwright.chromium.connect_over_cdp(f'http://127.0.0.1:{cdp_port}')
            context = browser.contexts[0]
            return process, context, context.pages[0]
        except BaseException:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=10)
            raise

    def stop(process):
        try:
            assert json_request(origin + '/api/desktop/background/action', {'action': 'quit'})['ok']
            assert process.wait(timeout=25) == 0
            poll(lambda: not listening(port) and not listening(cdp_port))
            print(f'Exited PID {process.pid}; both loopback listeners are closed.')
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=10)

    process, context, page = start()
    try:
        boundary = b'ImageXOfflineWindowsFixture'
        fields = [b'Content-Disposition: form-data; name="title"\r\n\r\nWindows Fixture Photos']
        for i, data in enumerate(PHOTO_BYTES, 1):
            fields.append(f'Content-Disposition: form-data; name="files"; filename="fixture-{i}.png"\r\nContent-Type: image/png\r\n\r\n'.encode() + data)
        body = b''.join(b'--' + boundary + b'\r\n' + field + b'\r\n' for field in fields) + b'--' + boundary + b'--\r\n'
        response = context.request.post(origin + '/api/albums/upload', data=body, headers={
            'Content-Type': 'multipart/form-data; boundary=' + boundary.decode(),
        })
        assert response.ok, response.text()
        uploaded = response.json()
        assert len(uploaded['album']['images']) == 3, 'All three originals must exist on the server before the UI save'
        album_id = uploaded['session_id']
        page.goto(origin + '/#/album-detail?id=' + album_id)
        page.get_by_role('button', name=re.compile('Download album for offline use|Baixar álbum para uso offline')).click()
        expect(page.get_by_text(re.compile('Album saved on this device|Álbum salvo neste aparelho'))).to_be_visible()
        page.goto(release)
        page.get_by_role('button', name=re.compile('More options|Mais opções')).first.click()
        page.get_by_text(re.compile('^Download to listen offline$|^Baixar para ouvir offline$')).click()
        page.get_by_role('button', name=re.compile('^Download now$|^Baixar agora$')).click()
        expect(page.get_by_text(re.compile('3 of 3 tracks saved|3 de 3 faixas salvas'))).to_be_visible(timeout=15000)
    finally:
        stop(process)

    process, context, page = start()
    try:
        assert (folder / 'data' / 'desktop-webview2').is_dir()
        context.route('**/api/music/tracks/**/audio*', lambda route: route.abort())
        page.goto(release)
        expect(page.get_by_text(re.compile('3 of 3 tracks saved|3 de 3 faixas salvas'))).to_be_visible()
        page.get_by_text(SONG_TITLES[0], exact=True).first.click()
        page.wait_for_function('Array.from(document.querySelectorAll("audio")).some(a => !a.paused && a.src.startsWith("blob:"))')
        page.goto(origin + '/#/gallery')
        page.get_by_role('button', name=re.compile('Albums saved offline|Álbuns salvos offline')).click()
        page.get_by_role('button', name=re.compile('Windows Fixture Photos')).click()
        buttons = page.locator('main ol button')
        expect(buttons).to_have_count(3)
        for i, data in enumerate(PHOTO_BYTES, 1):
            buttons.nth(i - 1).click()
            dialog = page.get_by_role('dialog')
            photo = dialog.get_by_role('img')
            assert bytes(photo.evaluate('async img => Array.from(new Uint8Array(await (await fetch(img.src)).arrayBuffer()))')) == data
            dialog.get_by_role('button', name=re.compile('Fechar|Close')).click()
        print(f'Reopened PID {process.pid}; WebView2 kept IndexedDB on {origin}. Bundled HTTP is listening on loopback.')
    finally:
        stop(process)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('exe', type=Path)
    parser.add_argument('--profile-root', type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix='imx-win-', dir=args.profile_root) as temp, sync_playwright() as playwright:
        folder = Path(temp)
        exe = folder / 'IMAGEX.exe'
        shutil.copyfile(args.exe, exe)
        seed_music(folder)
        run_test(exe, folder, playwright)


if __name__ == '__main__':
    main()
