"""Production-bundle browser checks with a disposable origin and profile."""

import argparse
from functools import partial
from hashlib import sha256
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
import json
from pathlib import Path
import re
import threading
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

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
        elif path == '/api/music/metadata/releases':
            self.reply(200, {'releases': []})
        else:
            self.reply(200, [])

    def reply(self, status, body, content_type='application/json'):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def button_near_top(page, selector, inset):
    cdp = page.context.new_cdp_session(page)
    cdp.send('Emulation.setSafeAreaInsetsOverride', {'insets': {'top': 0, 'left': 0, 'right': 0}})
    button = page.locator(selector).first
    expect(button).to_be_visible()
    page.evaluate('async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); }')
    original = button.bounding_box()
    cdp.send('Emulation.setSafeAreaInsetsOverride', {'insets': {'top': inset, 'left': 21, 'right': 21}})
    page.wait_for_function(
        '([selector, y]) => Math.abs(document.querySelector(selector).getBoundingClientRect().y - y) < .5',
        arg=[selector, original['y'] + inset], timeout=1500,
    )
    adjusted = button.bounding_box()
    assert abs(adjusted['y'] - original['y'] - inset) < .5, (original, adjusted)
    assert adjusted['x'] >= 20.5, adjusted
    x, y = adjusted['x'] + adjusted['width'] / 2, adjusted['y'] + 3
    assert page.evaluate('([selector, x, y]) => Boolean(document.elementFromPoint(x, y)?.closest(selector))', [selector, x, y])
    page.touchscreen.tap(x, y)
    print(f'{selector}: top {original["y"]} -> {adjusted["y"]}')


def wait_for_shell(page):
    diagnostic = page.context.new_cdp_session(page)
    diagnostic.on('ServiceWorker.workerErrorReported', lambda event: print(event.get('errorMessage')))
    diagnostic.send('ServiceWorker.enable')
    try:
        page.wait_for_function('navigator.serviceWorker.controller !== null', timeout=8000)
    except PlaywrightTimeout:
        print(page.evaluate('async () => ({ready: document.readyState, regs: (await navigator.serviceWorker.getRegistrations()).map(r => r.installing?.state ?? r.active?.state), caches: await caches.keys(), registration: await navigator.serviceWorker.register("/sw.js").then(r => r.installing?.state || r.active?.state, e => e.message)})'))
        raise


def check_offline(context, server, base, *, airplane):
    page = context.new_page()
    page.goto(base + '/#/gallery')
    wait_for_shell(page)
    page.get_by_text('Fixture Photos', exact=True).first.click()
    save = page.get_by_role('button', name=re.compile('Download album for offline use|Baixar álbum para uso offline'))
    server.bad_photo = True
    save.click()
    expect(page.get_by_text(re.compile('Could not save the complete album|Não foi possível salvar o álbum completo'))).to_be_visible()
    server.bad_photo = False
    save.click()
    expect(page.get_by_text(re.compile('Album saved on this device|Álbum salvo neste aparelho'))).to_be_visible()
    page.goto(base + '/#/music-lab')
    page.wait_for_function("localStorage.getItem('imagex_offline_music_access_v1') === 'allowed'")
    page.close()
    if airplane:
        context.set_offline(True)
    server.shutdown()
    server.server_close()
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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('check', choices=['safe-area', 'offline', 'server-down', 'access-denied'])
    parser.add_argument('--channel', default='chrome')
    parser.add_argument('--profile-root', type=Path)
    args = parser.parse_args()
    dist = Path(__file__).resolve().parents[1] / 'frontend-mobile-preview' / 'dist'
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(FixtureHandler, directory=dist))
    server.bad_photo = False
    server.safety_status = 200
    server.shell_requests = []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f'http://127.0.0.1:{server.server_port}'
    try:
        with TemporaryDirectory(prefix='imagex-offline-test-', dir=args.profile_root) as profile, sync_playwright() as p:
            device = {key: value for key, value in p.devices['iPhone 12 Pro'].items() if key != 'default_browser_type'}
            context = p.chromium.launch_persistent_context(profile, channel=args.channel, **device)
            context.route(re.compile(r'^https://(?:fonts\.|.*sentry)'), lambda route: route.abort())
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
            elif args.check == 'access-denied':
                wait_for_shell(page)
                for status in (401, 403):
                    server.safety_status = status
                    page.reload()
                    expect(page.get_by_text(re.compile('^Access is blocked|^O acesso está bloqueado'))).to_be_visible()
                    expect(page.get_by_text('Fixture Photos', exact=True)).to_have_count(0)
            else:
                page.close()
                check_offline(context, server, base, airplane=args.check == 'offline')
            print(f'PASS {args.check} at {base}')
            context.close()
    finally:
        print('Shell requests:', server.shell_requests[:30])
        server.shutdown()
        server.server_close()


if __name__ == '__main__':
    main()
