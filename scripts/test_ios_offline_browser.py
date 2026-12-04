"""Production-bundle browser checks with a disposable origin and profile."""

import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import threading
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


class FixtureHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        path = urlsplit(self.path).path
        if not path.startswith('/api/'):
            return super().do_GET()
        if path == '/api/content-safety/status':
            body = {'enabled': False, 'revision': 1}
        else:
            body = []
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('check', choices=['safe-area', 'offline'])
    parser.add_argument('--channel', default='chrome')
    args = parser.parse_args()
    dist = Path(__file__).resolve().parents[1] / 'frontend-mobile-preview' / 'dist'
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(FixtureHandler, directory=dist))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f'http://127.0.0.1:{server.server_port}'
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(channel=args.channel)
            context = browser.new_context(**p.devices['iPhone 12 Pro'])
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
            else:
                page.wait_for_function('navigator.serviceWorker.controller !== null')
                context.set_offline(True)
                page.close()
                page = context.new_page()
                page.goto(base + '/#/gallery', wait_until='domcontentloaded')
                menu = page.get_by_role('button', name=re.compile('Abrir Menu|Open Menu'))
                expect(menu).to_be_visible(timeout=8000)
                menu.click()
            print(f'PASS {args.check} at {base}')
    finally:
        server.shutdown()
        server.server_close()


if __name__ == '__main__':
    main()
