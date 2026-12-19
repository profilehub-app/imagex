"""Production-bundle browser checks with a disposable origin and profile."""

import argparse
from functools import partial
from hashlib import sha256
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
import json
import math
from pathlib import Path
import re
import threading
import time
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit
import wave
from array import array

from playwright.sync_api import TimeoutError as PlaywrightTimeout, expect, sync_playwright
from PIL import Image


PHOTO_BYTES = []
for i, color in enumerate(('red', 'green', 'blue')):
    out = BytesIO()
    Image.new('RGB', (120 + i, 180), color).save(out, 'PNG')
    PHOTO_BYTES.append(out.getvalue())
PHOTO_IDS = [sha256(data).hexdigest() for data in PHOTO_BYTES]
PHOTO_MANIFEST = {
    'id': 'fixture-photos', 'title': 'Fixture Photos', 'coverIndex': 1, 'revision': 'a' * 64,
    'photos': [{'id': value, 'title': f'Original {i + 1}'} for i, value in enumerate(PHOTO_IDS)],
}
PHOTO_ALBUM = {
    'session_id': 'fixture-photos', 'title': 'Fixture Photos', 'source_page': 'Local',
    'images': [{
        'id': value, 'original_url': f'/api/fixture-images/{value}', 'thumbnail_url': f'/api/fixture-images/{value}',
        'position': i + 1, 'title': f'Original {i + 1}', 'format': 'png', 'media_type': 'image',
        'width': 120 + i, 'height': 180, 'validation_status': 'PASS',
    } for i, value in enumerate(PHOTO_IDS)],
}
PHOTO_ALBUM['cover_image_url'] = PHOTO_ALBUM['images'][1]['original_url']

MUSIC_HASH = '#/music-lab?screen=album&p=youtube_music&id=fixture-release'
PLAYLIST_HASH = '#/music-lab?screen=playlist&p=youtube_music&id=fixture-playlist'
SHARED_PLAYLIST_HASH = '#/music-lab?screen=playlist&scope=device&id=catalog-playlist%3Ayoutube_music%3Afixture-playlist'
SONG_IDS = ('YE7VzlLtp-4', '7YcW25PHnAA', 'PcfgP1_CzZQ')
SONG_TITLES = ('Fixture One', 'Fixture Two', 'Fixture Three')
ALBUM_REF = {'provider': 'youtube_music', 'kind': 'album', 'id': 'fixture-release'}
ART = {'path': '/api/music/fixture-cover', 'role': 'cover', 'width': 121, 'height': 180}
ARTISTS = [{'name': 'Fixture Artist', 'artist': None}]
MUSIC_ALBUM = {
    'album': {'ref': ALBUM_REF, 'title': 'Fixture Music Album', 'artists': ARTISTS, 'art': ART,
              'release_type': 'album', 'edition_label': None, 'year': 2020, 'track_count': 3},
    'release_date': '2020', 'total_discs': 1, 'alternate_editions': [],
    'tracks': {'next_cursor': None, 'items': [
        {'track_number': i + 1, 'disc_number': 1, 'song': {
            'ref': {'provider': 'youtube_music', 'kind': 'song', 'id': song}, 'title': SONG_TITLES[i],
            'art': ART, 'artists': ARTISTS, 'featuring': [], 'version_tag': None, 'album': ALBUM_REF,
            'duration_ms': 5000, 'available': True, 'can_stream': True, 'can_save_offline': True, 'can_export': False,
        }} for i, song in enumerate(SONG_IDS)
    ]},
}
MUSIC_PLAYLIST = {
    'playlist': {'ref': {**ALBUM_REF, 'kind': 'playlist', 'id': 'fixture-playlist'},
                 'title': 'Fixture Music Playlist', 'art': ART, 'track_count': 3},
    'description': 'Offline fixture',
    'entries': {'next_cursor': None, 'items': [
        {'entry_id': f'fixture-{i}', 'position': i + 1, 'song': track['song']}
        for i, track in enumerate(reversed(MUSIC_ALBUM['tracks']['items']))
    ]},
}


def tone(frequency):
    out = BytesIO()
    with wave.open(out, 'wb') as wav:
        wav.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
        samples = array('h', (round(1000 * math.sin(i * math.tau * frequency / 8000)) for i in range(40000)))
        wav.writeframes(samples.tobytes())
    return out.getvalue()


AUDIO = {song: tone((220, 330, 440)[i]) for i, song in enumerate(SONG_IDS)}


class FixtureHandler(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, '.js': 'application/javascript'}

    def log_message(self, *_args):
        pass

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/sw.js' or path == '/index.html' or path.startswith('/assets/'):
            self.server.shell_requests.append(path)
        if not path.startswith('/api/'):
            return super().do_GET()
        if path == '/api/content-safety/status':
            self.reply(self.server.safety_status, {'enabled': False, 'revision': 1})
        elif path == '/api/albums/fixture-photos/offline':
            self.reply(200, PHOTO_MANIFEST)
        elif path.rsplit('/', 1)[-1] in PHOTO_IDS:
            index = PHOTO_IDS.index(path.rsplit('/', 1)[-1])
            if '/offline/' in path and self.server.bad_photo and index == 1:
                return self.reply(200, b'invalid', 'image/png')
            self.reply(200, PHOTO_BYTES[index], 'image/png')
        elif path == '/api/albums/fixture-photos':
            self.reply(200, PHOTO_ALBUM)
        elif path == '/api/albums':
            self.reply(200, [PHOTO_ALBUM])
        elif path == '/api/profile-hub/favorites':
            self.reply(200, {'favorites': []})
        elif path == '/api/music/metadata/releases':
            self.reply(200, {'releases': list(self.server.saved_releases.values())})
        elif path == '/api/music/playlists/saved-catalog':
            self.reply(200, {'playlists': list(self.server.saved_playlists.values())})
        elif path == '/api/music/catalog/v1/youtube_music/albums/fixture-release':
            self.reply(200, {'schema_version': 1, 'data': MUSIC_ALBUM, 'partial': False, 'issues': [],
                             'freshness': 'fresh', 'fetched_at': '2026-12-04T00:00:00Z'})
        elif path == '/api/music/catalog/v1/youtube_music/playlists/fixture-playlist':
            self.reply(200, {'schema_version': 1, 'data': MUSIC_PLAYLIST, 'partial': False, 'issues': [],
                             'freshness': 'fresh', 'fetched_at': '2026-12-04T00:00:00Z'})
        elif path == ART['path']:
            self.reply(200, PHOTO_BYTES[1], 'image/png')
        else:
            self.reply(200, [])

    def do_PUT(self):
        path = urlsplit(self.path).path
        if path not in ('/api/music/metadata/library-albums', '/api/music/playlists/saved-catalog'):
            return self.reply(404, {})
        snapshot = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if path.endswith('library-albums'):
            saved = self.server.saved_releases.setdefault(snapshot['release_id'], snapshot)
        else:
            saved = self.server.saved_playlists.setdefault(snapshot['playlist_id'], snapshot)
        self.reply(200, saved)

    def do_POST(self):
        rest = urlsplit(self.path).path.split('/')
        if len(rest) < 3 or rest[-1] != 'offline' or rest[-2] not in AUDIO:
            return self.reply(404, {})
        song = rest[-2]
        request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        assert request['device_only'] is True
        self.server.music_fetches.append(song)
        time.sleep(.65)
        if song == SONG_IDS[1] and self.server.bad_song:
            return self.reply(502, {'detail': 'fixture_temporarily_unavailable'})
        data = AUDIO[song]
        self.reply(200, data, 'audio/wav', {'X-ImageX-Audio-SHA256': sha256(data).hexdigest()})

    def reply(self, status, body, content_type='application/json', headers=None):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(data)))
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        try:
            self.wfile.write(data)
        except ConnectionError:
            pass  # A deliberately cancelled browser request.


def button_near_top(page, selector, inset):
    cdp = page.context.new_cdp_session(page)
    cdp.send('Emulation.setSafeAreaInsetsOverride', {'insets': {'top': 0, 'left': 0, 'right': 0}})
    button = page.locator(selector).first
    expect(button).to_be_visible()
    page.evaluate('async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); }')
    original = button.bounding_box()
    cdp.send('Emulation.setSafeAreaInsetsOverride', {'insets': {'top': inset, 'left': 21, 'right': 21}})
    page.wait_for_function(
        '([selector, y]) => Math.abs(document.querySelector(selector).getBoundingClientRect().y - y) < .03',
        arg=[selector, original['y'] + inset], timeout=1500,
    )
    adjusted = button.bounding_box()
    assert abs(adjusted['y'] - original['y'] - inset) < .5, (original, adjusted)
    assert adjusted['x'] >= 20.5, adjusted
    x, y = adjusted['x'] + adjusted['width'] / 2, adjusted['y'] + 3
    assert page.evaluate('([selector, x, y]) => Boolean(document.elementFromPoint(x, y)?.closest(selector))', [selector, x, y])
    page.touchscreen.tap(x, y)
    print(f'{selector}: top {original["y"]} -> {adjusted["y"]}')


def check_timeline_safe_area(page, base):
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(base + '/#/timeline-preview')
    surface = page.locator('main.timeline-scroll-surface')
    header = surface.locator('[data-timeline-toolbar="mobile"]')
    menu = header.get_by_role('button', name=re.compile('Open navigation menu|Abrir menu de navegação'))
    expect(menu).to_be_visible()
    cdp = page.context.new_cdp_session(page)
    cdp.send('Emulation.setSafeAreaInsetsOverride', {'insets': {'top': 0, 'bottom': 0, 'left': 0, 'right': 0}})
    baseline = menu.bounding_box()
    surface_top = surface.bounding_box()['y']

    for top, bottom in ((20, 0), (47, 34), (62, 34)):
        cdp.send('Emulation.setSafeAreaInsetsOverride', {'insets': {'top': top, 'bottom': bottom}})
        expect(surface).to_have_css('margin-top', f'{top}px', timeout=2000)
        expect(surface).to_have_css('padding-bottom', f'{bottom}px')
        assert abs(menu.bounding_box()['y'] - baseline['y'] - top) < .5
        assert abs(surface.bounding_box()['y'] - surface_top - top) < .5

    bounds = menu.bounding_box()
    page.touchscreen.tap(bounds['x'] + bounds['width'] / 2, bounds['y'] + 3)
    drawer = page.locator('[aria-hidden="false"]').get_by_role('button', name=re.compile('Music|Música')).first
    expect(drawer).to_be_visible()

    page.set_viewport_size({'width': 320, 'height': 568})
    cdp.send('Emulation.setSafeAreaInsetsOverride', {'insets': {'top': 20, 'bottom': 0, 'left': 0, 'right': 0}})
    page.reload()
    expect(menu).to_be_visible()
    assert header.evaluate('node => node.scrollWidth === node.clientWidth')
    assert header.locator('button:visible').evaluate_all('buttons => buttons.every(button => button.offsetWidth >= 44 && button.offsetHeight === 44)')

    page.set_viewport_size({'width': 844, 'height': 390})
    cdp.send('Emulation.setSafeAreaInsetsOverride', {'insets': {'top': 0, 'bottom': 21, 'left': 59, 'right': 59}})
    expect(surface).to_have_css('margin-left', '59px')
    expect(surface).to_have_css('margin-right', '59px')
    expect(surface).to_have_css('padding-bottom', '21px')
    before_dock = surface.bounding_box()
    assert before_dock['x'] == 59 and before_dock['width'] == 844 - 2 * 59, before_dock
    assert before_dock['y'] + before_dock['height'] == 390, before_dock
    assert header.evaluate('node => node.scrollWidth === node.clientWidth')
    assert header.locator('button:visible').evaluate_all('buttons => new Set(buttons.map(button => button.offsetHeight)).size === 1')

    bounds = menu.bounding_box()
    page.touchscreen.tap(bounds['x'] + bounds['width'] / 2, bounds['y'] + 3)
    overlay = page.locator('[data-timeline-sidebar-overlay]')
    expect(drawer).to_be_visible()
    expect(overlay.locator('[data-sidebar-panel]')).to_have_css('padding-left', '59px')
    overlay.get_by_role('button', name=re.compile('Close navigation menu|Fechar menu de navegação')).click()
    expect(overlay).to_have_attribute('aria-hidden', 'true')

    # Use the dock's public CSS property and a tall fixture to test the scroll end.
    surface.evaluate('''node => {
      node.style.setProperty('--music-dock-height', '72px');
      const last = document.createElement('div');
      last.style.flex = '0 0 1000px';
      node.append(last);
      node.scrollTop = node.scrollHeight;
    }''')
    expect(surface).to_have_css('padding-bottom', '93px')
    assert surface.bounding_box() == before_dock
    clearance = surface.evaluate('node => node.getBoundingClientRect().bottom - node.lastElementChild.getBoundingClientRect().bottom')
    assert abs(clearance - 93) <= 1, clearance
    assert not errors, errors
    print('Timeline: 20/47/62px top insets, 320px portrait, 844px landscape drawer, and 93px bottom clearance with dock')


def wait_for_shell(page):
    diagnostic = page.context.new_cdp_session(page)
    diagnostic.on('ServiceWorker.workerErrorReported', lambda event: print(event.get('errorMessage')))
    diagnostic.send('ServiceWorker.enable')
    try:
        page.wait_for_function('navigator.serviceWorker.controller !== null', timeout=8000)
    except PlaywrightTimeout:
        print(page.evaluate('async () => ({ready: document.readyState, regs: (await navigator.serviceWorker.getRegistrations()).map(r => r.installing?.state ?? r.active?.state), caches: await caches.keys(), registration: await navigator.serviceWorker.register("/sw.js").then(r => r.installing?.state || r.active?.state, e => e.message)})'))
        raise


def start_music_download(page):
    page.get_by_role('button', name=re.compile('More options|Mais opções')).first.click()
    page.get_by_text(re.compile('^Download to listen offline$|^Baixar para ouvir offline$')).click()
    page.get_by_role('button', name=re.compile('^Download now$|^Baixar agora$')).click()


def check_download_errors(page, server, base):
    server.bad_song = False
    page.goto(base + '/' + MUSIC_HASH)
    start_music_download(page)
    expect(page.get_by_text(re.compile('1 of 3 tracks saved|1 de 3 faixas salvas'))).to_be_visible()
    page.get_by_role('button', name=re.compile('Cancel download|Cancelar download')).click()
    expect(page.get_by_text(re.compile('^Interrupted$|^Interrompida$')).first).to_be_visible()
    page.reload()
    expect(page.get_by_text(re.compile('1 of 3 tracks saved|1 de 3 faixas salvas'))).to_be_visible()
    page.evaluate("""() => {
      window.fixtureOriginalPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (record, ...args) {
        if (this.name === 'offline_index') throw new DOMException('Fixture full storage', 'QuotaExceededError');
        return window.fixtureOriginalPut.call(this, record, ...args);
      };
    }""")
    retry = page.get_by_role('button', name=re.compile('Download remaining tracks|Baixar faixas faltantes'))
    retry.click()
    expect(page.get_by_role('alert').get_by_text(re.compile('^Storage is full|^Espaço insuficiente'))).to_be_visible()
    sizes = page.evaluate("""() => new Promise((resolve, reject) => {
      const open = indexedDB.open('imagex_music_offline_v1');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction(['offline_index', 'audio_blobs']);
        const recordings = tx.objectStore('offline_index').count();
        const audio = tx.objectStore('audio_blobs').count();
        tx.oncomplete = () => { db.close(); resolve([recordings.result, audio.result]); };
      };
    })""")
    assert sizes == [1, 1], sizes
    page.evaluate('() => { IDBObjectStore.prototype.put = window.fixtureOriginalPut; }')
    retry.click()
    expect(page.get_by_text(re.compile('3 of 3 tracks saved|3 de 3 faixas salvas'))).to_be_visible()
    assert server.music_fetches.count(SONG_IDS[0]) == 1


def check_shared_playlist(page, other_context, server, base):
    server.bad_song = False
    page.goto(base + '/' + PLAYLIST_HASH)
    page.get_by_role('button', name=re.compile('Save to library|Salvar na biblioteca', re.I)).click()
    page.get_by_role('button', name=re.compile('Saved in library|Salv[ao] na biblioteca', re.I)).click()
    expect(page.get_by_role('heading', name='Fixture Music Playlist')).to_be_visible()
    assert server.music_fetches == []
    page.get_by_role('button', name=re.compile('More options|Mais opções')).first.click()
    page.get_by_text(re.compile('^Download to listen offline$|^Baixar para ouvir offline$')).click()
    expect(page.get_by_text(re.compile('3 of 3 tracks saved|3 de 3 faixas salvas'))).to_be_visible()
    assert server.music_fetches == list(reversed(SONG_IDS))
    other = other_context.new_page()
    other.goto(base + '/' + SHARED_PLAYLIST_HASH)
    expect(other.get_by_role('heading', name='Fixture Music Playlist')).to_be_visible()
    positions = [other.get_by_text(name, exact=True).first.bounding_box()['y'] for name in reversed(SONG_TITLES)]
    assert positions == sorted(positions) and len(set(positions)) == 3
    expect(other.get_by_text(re.compile('3 of 3 tracks saved|3 de 3 faixas salvas'))).to_have_count(0)
    assert server.music_fetches == list(reversed(SONG_IDS))


def check_offline(open_browser, server, base, *, airplane):
    context = open_browser()
    page = context.new_page()
    page.goto(base + '/#/gallery')
    wait_for_shell(page)
    page.get_by_text('Fixture Photos', exact=True).first.click()
    save = page.get_by_role('button', name=re.compile('Download album for offline use|Baixar álbum para uso offline'))
    server.bad_photo = True
    save.click()
    expect(page.get_by_text(re.compile('Could not save the complete album|Não foi possível salvar o álbum completo')).first).to_be_visible()
    server.bad_photo = False
    save.click()
    expect(page.get_by_text(re.compile('Album saved on this device|Álbum salvo neste aparelho')).first).to_be_visible()
    page.goto(base + '/' + MUSIC_HASH)
    page.wait_for_function("localStorage.getItem('imagex_offline_music_access_v1') === 'allowed'")
    start_music_download(page)
    expect(page.get_by_text(re.compile('^Downloading$|^Baixando$')).first).to_be_visible()
    expect(page.get_by_text(re.compile('^Waiting$|^Aguardando$')).first).to_be_visible()
    page.goto(base + '/#/gallery')
    page.goto(base + '/' + MUSIC_HASH)
    expect(page.get_by_text(re.compile('2 of 3 tracks saved|2 de 3 faixas salvas'))).to_be_visible()
    assert server.music_fetches == list(SONG_IDS)
    context.close()
    context = open_browser()
    page = context.new_page()
    page.goto(base + '/' + MUSIC_HASH)
    expect(page.get_by_text(re.compile('2 of 3 tracks saved|2 de 3 faixas salvas'))).to_be_visible()
    server.bad_song = False
    page.get_by_role('button', name=re.compile('Download remaining tracks|Baixar faixas faltantes')).click()
    expect(page.get_by_text(re.compile('3 of 3 tracks saved|3 de 3 faixas salvas'))).to_be_visible()
    assert server.music_fetches == [*SONG_IDS, SONG_IDS[1]]
    context.close()
    server.shutdown()
    server.server_close()
    context = open_browser()
    if airplane:
        context.set_offline(True)
    page = context.new_page()
    page.goto(base + '/#/music-lab', wait_until='domcontentloaded')
    expect(page.get_by_role('heading', name=re.compile('Music downloads|Downloads de música'))).to_be_visible(timeout=9000)
    menu = page.get_by_role('button', name=re.compile('Abrir Menu|Open Menu'))
    menu.click()
    page.get_by_role('link', name=re.compile('Galeria de Álbuns|Album Library')).click()
    page.get_by_role('button', name=re.compile('Fixture Photos')).click()
    for i, data in enumerate(PHOTO_BYTES):
        page.get_by_role('button', name=f'Original {i + 1}').click()
        dialog = page.get_by_role('dialog')
        photo = dialog.get_by_role('img', name=f'Original {i + 1}')
        expect(photo).to_be_visible()
        assert photo.evaluate('img => img.decode().then(() => img.naturalWidth)') == 120 + i
        actual = photo.evaluate('async img => Array.from(new Uint8Array(await (await fetch(img.src)).arrayBuffer()))')
        assert bytes(actual) == data
        dialog.get_by_role('button', name=re.compile('Fechar|Close')).click()
    assert page.evaluate("async () => !(await Promise.all((await caches.keys()).map(async name => (await (await caches.open(name)).keys()).some(req => new URL(req.url).pathname.startsWith('/api/'))))).some(Boolean)")
    menu.click()
    page.get_by_role('link', name=re.compile('^Música$|^Music$')).click()
    expect(page.get_by_role('heading', name=re.compile('Music downloads|Downloads de música'))).to_be_visible()
    page.get_by_role('button', name=re.compile('Fixture Music Album')).click()
    expect(page.get_by_text('Fixture Artist', exact=True)).to_be_visible()
    expect(page.locator('main ol button')).to_have_text([f'{i + 1}{name}' for i, name in enumerate(SONG_TITLES)])
    expect(page.locator('main img').first).to_be_visible()
    page.get_by_role('button', name=re.compile(SONG_TITLES[0])).click()
    page.wait_for_function('Array.from(document.querySelectorAll("audio")).some(a => !a.paused && a.src.startsWith("blob:"))')
    player = page.locator('.music-player')
    player.get_by_role('slider').first.fill('2.5')
    page.wait_for_function('Array.from(document.querySelectorAll("audio")).some(a => a.currentTime > 2)')
    player.get_by_role('button', name=re.compile('^Next|^Próxima')).click()
    expect(player.get_by_text(SONG_TITLES[1])).to_be_visible()
    assert server.music_fetches == [*SONG_IDS, SONG_IDS[1]]
    context.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('check', choices=['safe-area', 'timeline-safe-area', 'offline', 'server-down', 'access-denied', 'download-errors', 'playlist'])
    parser.add_argument('--channel', default='chrome')
    parser.add_argument('--profile-root', type=Path)
    args = parser.parse_args()
    dist = Path(__file__).resolve().parents[1] / 'frontend-mobile-preview' / 'dist'
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(FixtureHandler, directory=dist))
    server.bad_photo = False
    server.safety_status = 200
    server.shell_requests = []
    server.saved_releases = {}
    server.saved_playlists = {}
    server.music_fetches = []
    server.bad_song = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f'http://127.0.0.1:{server.server_port}'
    try:
        with TemporaryDirectory(prefix='imagex-offline-test-', dir=args.profile_root) as profile, sync_playwright() as p:
            device = {key: value for key, value in p.devices['iPhone 12 Pro'].items() if key != 'default_browser_type'}
            def open_browser():
                context = p.chromium.launch_persistent_context(profile, channel=args.channel, **device)
                context.route(re.compile(r'^https://(?:fonts\.|.*sentry)'), lambda route: route.abort())
                return context

            if args.check in ('offline', 'server-down'):
                check_offline(open_browser, server, base, airplane=args.check == 'offline')
                print(f'PASS {args.check} at {base}')
                return
            context = open_browser()
            page = context.new_page()
            page.goto(base + '/#/gallery')
            if args.check == 'safe-area':
                button_near_top(page, 'header button[aria-label]', 47)
                expect(page.locator('[aria-hidden="false"]').get_by_role('button', name=re.compile('Music|Música')).first).to_be_visible()
                page.close()
                page = context.new_page()
                page.goto(base + '/#/shorts')
                button_near_top(page, 'button[aria-label="Exit Shorts"], button[aria-label="Sair dos Shorts"]', 47)
                expect(page.locator('button[aria-label="Exit Shorts"], button[aria-label="Sair dos Shorts"]')).to_have_count(0)
                page.close()
                page = context.new_page()
                page.goto(base + '/#/music-lab')
                music_header = page.locator('.music-hub-mobile-header')
                expect(music_header).to_be_visible()
                cdp = context.new_cdp_session(page)
                cdp.send('Emulation.setSafeAreaInsetsOverride', {'insets': {'top': 0}})
                expect(music_header).to_have_css('padding-top', '0px')
                before = music_header.bounding_box()
                cdp.send('Emulation.setSafeAreaInsetsOverride', {'insets': {'top': 47}})
                expect(music_header).to_have_css('padding-top', '47px')
                after = music_header.bounding_box()
                assert abs(after['height'] - before['height'] - 47) < .5, (before, after)
                assert abs(after['y'] - before['y']) < .5, (before, after)
                page.close()
                page = context.new_page()
                page.set_viewport_size({'width': 667, 'height': 375})
                page.goto(base + '/#/gallery')
                button_near_top(page, 'header button[aria-label]', 0)
                expect(page.locator('[aria-hidden="false"]').get_by_role('button', name=re.compile('Music|Música')).first).to_be_visible()
            elif args.check == 'timeline-safe-area':
                check_timeline_safe_area(page, base)
            elif args.check == 'access-denied':
                wait_for_shell(page)
                for status in (401, 403):
                    server.safety_status = status
                    page.reload()
                    expect(page.get_by_text(re.compile('^Access is blocked|^O acesso está bloqueado'))).to_be_visible()
                    expect(page.get_by_text('Fixture Photos', exact=True)).to_have_count(0)
            elif args.check == 'download-errors':
                check_download_errors(page, server, base)
            elif args.check == 'playlist':
                other = p.chromium.launch(channel=args.channel)
                try:
                    check_shared_playlist(page, other.new_context(**device), server, base)
                finally:
                    other.close()
            print(f'PASS {args.check} at {base}')
            context.close()
    finally:
        print('Shell requests:', server.shell_requests[:30])
        server.shutdown()
        server.server_close()


if __name__ == '__main__':
    main()
