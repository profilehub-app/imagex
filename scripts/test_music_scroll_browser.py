"""Production Music Hub scroll regression and private-LAN fixtures for iPhone QA."""

import argparse
from functools import partial
from http.server import ThreadingHTTPServer
from io import BytesIO
from ipaddress import ip_address
import json
from pathlib import Path
import re
from threading import Thread
from urllib.parse import urlsplit
import wave

from playwright.sync_api import expect, sync_playwright

from test_ios_offline_browser import ART, MUSIC_ALBUM, MUSIC_PLAYLIST, FixtureHandler


ROOT = Path(__file__).resolve().parents[1]
FIRST_TRACK = 'Fixture Track 0000'
COLLECTIONS = {'album': (18,), 'playlist': (80, 81, 124, 1000)}
PREVIEW_TRACKS = (
    'Depois da Chuva', 'Luz no Asfalto', 'Onda Lenta', 'Hotel Atlântico', 'O Último Trem',
    'Um Minuto de Silêncio', 'Outra Margem', 'Neblina', 'Horizonte Violeta',
    'Sem Pressa', 'Passagem Subterrânea', 'Maré Cheia', 'Rua Sem Nome', 'Garoa',
    'Farol Distante', 'Azul Noturno', 'Antes do Sol', 'Reflexo Final',
)


def collection_path(kind, count):
    return f'/#/music-lab?screen={kind}&p=youtube_music&id=scroll-{count}'


def fixture_song(index):
    first = MUSIC_ALBUM['tracks']['items'][0]['song']
    return {**first, 'ref': {**first['ref'], 'id': f'M{index:010}'},
            'title': f'Fixture Track {index:04}', 'duration_ms': 30000,
            'version_tag': 'Extended arrangement with a wrapped title' if index > 10 and index % 9 == 4 else None}


def fixture_collection(kind, count):
    if kind == 'albums':
        return {
            **MUSIC_ALBUM,
            'album': {**MUSIC_ALBUM['album'], 'title': f'Fixture Album {count}', 'track_count': count},
            'tracks': {'next_cursor': None, 'items': [
                {'track_number': i + 1, 'disc_number': 1, 'song': fixture_song(i)}
                for i in range(count)
            ]},
        }
    return {
        **MUSIC_PLAYLIST,
        'playlist': {**MUSIC_PLAYLIST['playlist'], 'title': f'Fixture Playlist {count}', 'track_count': count},
        'entries': {'next_cursor': None, 'items': [
            {'entry_id': f'entry-{i}', 'position': i + 1, 'song': fixture_song(i)}
            for i in range(count)
        ]},
    }


def audio_fixture():
    out = BytesIO()
    with wave.open(out, 'wb') as audio:
        audio.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
        audio.writeframes(bytes(30 * 8000 * 2))
    return out.getvalue()


AUDIO = audio_fixture()


class ScrollFixtures(FixtureHandler):
    def do_GET(self):
        path = urlsplit(self.path).path
        collection = re.fullmatch(r'/api/music/catalog/v1/youtube_music/(albums|playlists)/scroll-(18|80|81|124|1000)', path)
        if collection:
            kind, count = collection[1], int(collection[2])
            data = fixture_collection(kind, count)
            entity = data['album' if kind == 'albums' else 'playlist']
            entity['ref'] = {**entity['ref'], 'id': f'scroll-{count}'}
            if getattr(self.server, 'cover_png', None):
                entity['art'] = {**ART, 'width': 1024, 'height': 1024}
            if getattr(self.server, 'showcase', False):
                entity['title'] = 'Depois da Chuva' if kind == 'albums' else 'Noite em Movimento'
                artist = {'name': 'Linha da Maré', 'artist': None}
                if kind == 'playlists':
                    data['description'] = None
                else:
                    entity['artists'] = [artist]
                for index, row in enumerate(data['tracks' if kind == 'albums' else 'entries']['items']):
                    song = row['song']
                    song['title'] = PREVIEW_TRACKS[index % len(PREVIEW_TRACKS)]
                    song['artists'] = [artist]
                    song['version_tag'] = None
            self.catalog_reply(data)
        elif path == ART['path'] and getattr(self.server, 'cover_png', None):
            self.reply(200, self.server.cover_png, 'image/png')
        elif path == '/api/content-safety/events':
            self.reply(200, b': fixture\n\n', 'text/event-stream')
        elif path == '/api/browser-runtime':
            self.reply(200, {'phase': 'ready'})
        elif re.fullmatch(r'/api/music/catalog/v1/youtube_music/songs/M\d{10}/actions', path):
            self.catalog_reply({'stream_path': f'/api/music/stream/{path.split("/")[-2]}'})
        elif re.fullmatch(r'/api/music/stream/M\d{10}', path):
            size = len(AUDIO)
            requested = re.fullmatch(r'bytes=(\d+)-(\d*)', self.headers.get('Range', ''))
            if requested:
                first = int(requested[1])
                last = min(size - 1, int(requested[2]) if requested[2] else size - 1)
                if first > last:
                    self.reply(416, b'', 'audio/wav', {'Content-Range': f'bytes */{size}'})
                else:
                    self.reply(206, AUDIO[first:last + 1], 'audio/wav',
                               {'Accept-Ranges': 'bytes', 'Content-Range': f'bytes {first}-{last}/{size}'})
            else:
                self.reply(200, AUDIO, 'audio/wav', {'Accept-Ranges': 'bytes'})
        else:
            super().do_GET()

    def catalog_reply(self, data):
        self.reply(200, {'schema_version': 1, 'data': data, 'partial': False, 'issues': [],
                         'freshness': 'fresh', 'fetched_at': '2026-12-04T00:00:00Z'})


def create_server(host, port, dist):
    if not (dist / 'index.html').is_file():
        raise SystemExit(f'Missing production build: {dist}')
    address = ip_address(host)
    if address.version != 4 or not (address.is_loopback or address.is_private) or address.is_unspecified:
        raise SystemExit('Bind the fixture server to loopback or an explicit private IPv4 address.')
    server = ThreadingHTTPServer((host, port), partial(ScrollFixtures, directory=dist))
    server.safety_status = 200
    server.shell_requests = []
    server.saved_releases = {}
    server.saved_playlists = {}
    server.music_fetches = []
    return server


def open_collection(page, base, kind, count):
    page.goto(base + collection_path(kind, count), wait_until='domcontentloaded')
    expect(page.get_by_role('heading', name=f'Fixture {kind.title()} {count}')).to_be_visible()
    expect(page.get_by_role('table').get_by_role('button', name=FIRST_TRACK, exact=True)).to_be_visible()
    assert page.title().startswith('IMAGEX')
    assert page.locator('vite-error-overlay').count() == 0


def compact_geometry(page):
    return page.evaluate("""async () => {
      const canvas = document.querySelector('.music-hub-canvas');
      const hero = canvas.querySelector('section');
      const toolbar = document.querySelector('[data-music-collection-navbar]');
      const mobile = toolbar?.getBoundingClientRect().height > 0;
      const compact = () => mobile
        ? toolbar.querySelector('[data-music-collection-title]') && toolbar
        : document.querySelector('[data-music-compact-header]') || hero.parentElement.querySelector(':scope > .sticky.top-0');
      const nextFrame = () => new Promise(requestAnimationFrame);
      const measure = () => {
        const rect = canvas.getBoundingClientRect();
        const top = rect.top + canvas.clientTop;
        const left = rect.left + canvas.clientLeft;
        const header = compact()?.getBoundingClientRect();
        return {
          scroll: canvas.scrollTop,
          heroTop: hero.getBoundingClientRect().top - top + canvas.scrollTop,
          headerTop: header ? header.top - top : null,
          headerLeft: header ? header.left - left : null,
          headerRight: header ? header.right - left - canvas.clientWidth : null,
        };
      };
      const boundary = mobile ? toolbar.getBoundingClientRect().bottom : canvas.getBoundingClientRect().top;
      const end = Math.ceil(hero.getBoundingClientRect().bottom - boundary + canvas.scrollTop);
      const moves = [0, end - 7, end - 2, end + 2, end + 7, end + 40, end - 5, end + 70, 0];
      const samples = [];
      for (const requested of moves) {
        canvas.scrollTop = requested;
        const frames = [];
        for (let i = 0; i < 8; ++i) {
          await nextFrame();
          frames.push(measure());
        }
        samples.push({requested, frames});
      }
      return {samples, end};
    }""")


def verify_geometry(page, kind, count):
    result = compact_geometry(page)
    samples = result['samples']
    hero_top = samples[0]['frames'][0]['heroTop']
    max_shift = max(abs(frame['heroTop'] - hero_top) for item in samples for frame in item['frames'])
    last_frames = [item['frames'][-1] for item in samples]
    header_visible = [frame['headerTop'] is not None for frame in last_frames]
    max_scroll_shift = max(abs(item['requested'] - frame['scroll']) for item, frame in zip(samples, last_frames))
    visible_edges = sorted({(frame['headerTop'], frame['headerLeft'], frame['headerRight'])
                            for frame in last_frames if frame['headerTop'] is not None})
    print(json.dumps({'kind': kind, 'count': count, 'hero_shift': max_shift,
                      'scroll_shift': max_scroll_shift, 'header_edges': visible_edges,
                      'compact': header_visible}), flush=True)
    assert max_shift == 0, f'Compact header shifted normal layout by {max_shift}px'
    assert max_scroll_shift == 0, f'Compact header changed scroll position by {max_scroll_shift}px'
    assert header_visible == [False, False, False, True, True, True, False, True, False]
    for item in samples:
        states = [frame['headerTop'] is not None for frame in item['frames']]
        assert sum(a != b for a, b in zip(states, states[1:])) <= 1
    assert visible_edges == [(0, 0, 0)], visible_edges
    expect(page.locator('[data-music-compact-header] button')).to_have_count(0)
    toolbar = page.locator('[data-music-collection-navbar]:visible')
    if toolbar.count():
        expect(page.locator('.music-hub-mobile-header:visible, .music-hub-desktop-topbar:visible')).to_have_count(0)
        expect(toolbar.get_by_role('button')).to_have_count(1)
        expect(toolbar.locator('[data-music-collection-title]')).to_have_count(0)
        expect(toolbar).to_have_css('background-image', re.compile('gradient'))


def scroll_owners(page):
    return page.get_by_role('table').get_by_role('button', name=FIRST_TRACK, exact=True).evaluate("""button => {
      const owners = [];
      for (let el = button.parentElement; el && !el.classList.contains('music-hub-body'); el = el.parentElement) {
        if (getComputedStyle(el).overflowY === 'auto' && el.scrollHeight > el.clientHeight) {
          owners.push(el.classList.contains('music-hub-canvas') ? 'canvas' : 'nested list');
        }
      }
      return owners;
    }""")


def touch_drag(cdp, x, y, dx, dy, *, cancel=False):
    def point(step):
        return [{'x': x + dx * step / 8, 'y': y + dy * step / 8}]
    cdp.send('Input.dispatchTouchEvent', {'type': 'touchStart', 'touchPoints': point(0)})
    for step in range(1, 9):
        cdp.send('Input.dispatchTouchEvent', {'type': 'touchMove', 'touchPoints': point(step)})
    cdp.send('Input.dispatchTouchEvent', {'type': 'touchCancel' if cancel else 'touchEnd', 'touchPoints': []})


def verify_virtual_list(page, context, kind, count, engine_name):
    canvas = page.locator('.music-hub-canvas')
    owners = scroll_owners(page)
    assert owners == ['canvas'], f'{kind} {count}: {owners}'
    first = page.get_by_role('button', name=FIRST_TRACK, exact=True)
    first.evaluate('button => button.focus({preventScroll: true})')
    if engine_name == 'chromium' and kind == 'playlist':
        canvas.evaluate('el => { el.scrollTop = 420; }')
        box = canvas.bounding_box()
        before = canvas.evaluate('el => el.scrollTop')
        cdp = context.new_cdp_session(page)
        touch_drag(cdp, box['x'] + 150, box['y'] + box['height'] * .65, 12, -165)
        page.wait_for_function('before => document.querySelector(".music-hub-canvas").scrollTop > before',
                               arg=before, timeout=5000)
        cdp.detach()
    canvas.evaluate('el => { el.scrollTop = el.scrollHeight; }')
    last = page.get_by_role('button', name=re.compile(fr'^Fixture Track {count - 1:04}(?: \(.*\))?$'))
    expect(last).to_be_in_viewport()
    player = page.locator('.music-player[role=region]')
    verify_footer_gap(page, last, '.music-player[role=region]' if player.is_visible() else '.music-hub-mobile-nav')
    visible_track_controls = page.get_by_role('button', name=re.compile(r'^Fixture Track \d{4}(?: \(.*\))?$'))
    if count <= 80:
        expect(visible_track_controls).to_have_count(count)
    else:
        assert visible_track_controls.count() < 38
        expect(first).to_be_focused()
    canvas.evaluate('el => { el.scrollTop = 420; }')
    expect(first).to_be_in_viewport()
    first.blur()
    assert page.evaluate("""() => {
      const canvas = document.querySelector('.music-hub-canvas');
      return canvas.scrollWidth === canvas.clientWidth &&
        [...canvas.querySelectorAll('img')].every(img => !img.complete || img.naturalWidth > 0);
    }""")


def verify_footer_gap(page, last_track, dock_selector):
    measure = """(button, selector) => {
      const row = button.closest('[role=row]').getBoundingClientRect();
      const canvas = button.closest('.music-hub-canvas').getBoundingClientRect();
      const dock = document.querySelector(selector).getBoundingClientRect();
      return {viewportGap: dock.top - canvas.bottom, lastRowGap: dock.top - row.bottom};
    }"""
    page.wait_for_function("""() => {
      const canvas = document.querySelector('.music-hub-canvas');
      return canvas.scrollHeight - canvas.clientHeight - canvas.scrollTop <= 1;
    }""")
    gaps = last_track.evaluate(measure, dock_selector)
    print(json.dumps({'footer': dock_selector, **gaps}), flush=True)
    assert abs(gaps['viewportGap']) <= 1, gaps
    assert 7 <= gaps['lastRowGap'] <= 9, gaps


def verify_footer_is_visible(page):
    result = page.evaluate("""() => {
      const app = document.querySelector('[data-music-app], #root > div').getBoundingClientRect();
      const v = window.visualViewport;
      const right = Math.min(app.right, v.offsetLeft + v.width);
      const bottom = Math.min(app.bottom, v.offsetTop + v.height);
      const nav = document.querySelector('.music-hub-mobile-nav');
      const player = document.querySelector('.music-player[role="region"]');
      const tabs = [...nav.querySelectorAll('button')];
      const rects = [nav, ...tabs, ...(player ? [player] : [])].map(el => el.getBoundingClientRect());
      const tabBottom = Math.max(...tabs.map(button => button.getBoundingClientRect().bottom));
      return {
        clipped: rects.filter(rect => rect.right > right + 1 || rect.bottom > bottom + 1 || rect.left < app.left - 1).length,
        tabClearance: bottom - tabBottom,
      };
    }""")
    print(json.dumps({'visible_footer': result}), flush=True)
    assert result['clipped'] == 0, result
    assert result['tabClearance'] >= 8, result


def verify_reduced_visual_viewport(page):
    page.evaluate("""() => {
      const viewport = window.visualViewport;
      const height = viewport.height;
      Object.defineProperty(viewport, 'height', { configurable: true, value: height - 56 });
      viewport.dispatchEvent(new Event('resize'));
    }""")
    try:
        page.wait_for_function("""() => {
          const viewport = window.visualViewport;
          const nav = document.querySelector('.music-hub-mobile-nav').getBoundingClientRect();
          const dock = document.querySelector('.music-player[role="region"]').getBoundingClientRect();
          return Math.abs(viewport.offsetTop + viewport.height - nav.bottom) <= 1
            && Math.abs(dock.bottom - nav.top) <= 1;
        }""", timeout=4000)
        verify_footer_is_visible(page)
    finally:
        page.evaluate("""() => {
          const viewport = window.visualViewport;
          delete viewport.height;
          viewport.dispatchEvent(new Event('resize'));
        }""")


def verify_audio(page, engine_name):
    page.get_by_role('button', name=FIRST_TRACK, exact=True).click()
    page.wait_for_function("""() => [...document.querySelectorAll('audio')]
      .some(el => !el.paused && el.currentTime > 0.15)""")
    mark = page.evaluate("""() => {
      window.fixturePlaying = [...document.querySelectorAll('audio')].find(el => !el.paused);
      window.fixtureMediaEvents = [];
      for (const name of ['loadstart', 'emptied', 'seeking', 'pause']) {
        window.fixturePlaying.addEventListener(name, event => window.fixtureMediaEvents.push(event.type));
      }
      return {time: window.fixturePlaying.currentTime, src: window.fixturePlaying.currentSrc};
    }""")
    verify_geometry(page, 'album playing', 18)
    state = page.evaluate("""() => {
      const playing = [...document.querySelectorAll('audio')].find(el => !el.paused);
      return {same: playing === window.fixturePlaying, time: playing?.currentTime,
        src: playing?.currentSrc, events: window.fixtureMediaEvents};
    }""")
    assert state['same'] and state['time'] > mark['time'] and state['src'] == mark['src'] and not state['events'], (
        engine_name, mark, state,
    )
    page.locator('.music-hub-canvas').evaluate('el => { el.scrollTop = el.scrollHeight; }')
    verify_footer_gap(page, page.get_by_role('button', name='Fixture Track 0017', exact=True),
                      '.music-player[role=region]')


def verify_compact_hit_area(page, engine_name):
    page.locator('.music-hub-canvas').evaluate('canvas => { canvas.scrollTop = 530; }')
    header = page.locator('[data-music-collection-navbar]:visible, [data-music-compact-header]:visible')
    back = header.get_by_role('button', name=re.compile('^Back$|^Voltar$'))
    pause = header.get_by_role('button', name=re.compile('^Pause$|^Pausar$'))
    expect(pause).to_be_visible()
    assert back.bounding_box()['height'] == pause.bounding_box()['height']
    title = header.locator('[data-music-collection-title]')
    if title.count():
        assert title.evaluate("""el => {
          const title = el.getBoundingClientRect();
          const bar = el.closest('[data-music-collection-navbar]').getBoundingClientRect();
          return Math.abs((title.left + title.right) / 2 - (bar.left + bar.right) / 2) <= 1;
        }""")
    box = pause.bounding_box()
    x, y = box['x'] + box['width'] / 2, box['y'] + 3
    tap = page.touchscreen.tap if engine_name == 'chromium' else page.mouse.click
    tap(x, y)
    expect(header.get_by_role('button', name=re.compile('^Play now$|^Tocar agora$'))).to_be_visible()
    tap(x, y)
    expect(pause).to_be_visible()


def verify_title_swipe(page, context):
    title = page.locator('[data-music-collection-title]:visible')
    expect(title).to_be_visible()
    box = title.bounding_box()
    initial = page.locator('.music-hub-canvas').evaluate('canvas => canvas.scrollTop')
    cdp = context.new_cdp_session(page)
    touch_drag(cdp, box['x'] + box['width'] / 2, box['y'] + box['height'] / 2, 0, 109)
    page.wait_for_function('before => document.querySelector(".music-hub-canvas").scrollTop < before',
                           arg=initial, timeout=5000)
    cdp.detach()


def verify_sort_sheet(page, context):
    trigger = page.get_by_role('button', name=re.compile('Custom order|Ordem personalizada'))
    trigger.click()
    sheet = page.locator('dialog.music-sheet-dialog[open]')
    expect(sheet).to_be_visible()
    handle = sheet.locator('[role=presentation]').bounding_box()
    height = sheet.locator('.music-sheet-panel').bounding_box()['height']
    cdp = context.new_cdp_session(page)
    x, y = handle['x'] + handle['width'] / 2, handle['y'] + handle['height'] / 2
    touch_drag(cdp, x, y, 6, height * .45, cancel=True)
    expect(sheet).to_be_visible()
    expect(sheet.locator('.music-sheet-panel')).not_to_have_attribute('data-dragging', 'true')
    touch_drag(cdp, x, y, 6, height * .45)
    expect(sheet).to_have_count(0)
    expect(trigger).to_be_focused()
    cdp.detach()


def verify_jump_to_current_track(page):
    track_name = 'Fixture Track 0005'
    page.get_by_role('button', name=track_name, exact=True).click()
    player = page.locator('.music-player[role=region]')
    expect(player.get_by_text(track_name, exact=True).first).to_be_visible()
    canvas = page.locator('.music-hub-canvas')
    canvas.evaluate("""(el, name) => {
      const row = el.querySelector(`button[aria-label="${name}"]`).closest('[role=row]');
      const player = document.querySelector('.music-player[role=region]');
      el.scrollTop += row.getBoundingClientRect().top - player.getBoundingClientRect().top - 5;
    }""", track_name)
    jump = page.get_by_role('button', name=re.compile('Jump to current track|Ir para a faixa atual'))
    expect(jump).to_be_visible()
    jump.click()
    page.wait_for_function("""name => {
      const button = document.querySelector(`.music-hub-canvas button[aria-label="${name}"]`);
      const rect = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    }""", arg=track_name)


def verify_mini_player_swipes(page, context):
    mini = page.locator('.music-player[role=region]')
    dialog = page.locator('.music-player[role=dialog]')
    expect(mini.get_by_text(FIRST_TRACK, exact=True).first).to_be_visible()
    cdp = context.new_cdp_session(page)
    box = mini.bounding_box()
    y = box['y'] + 27
    touch_drag(cdp, 12, y, 124, 0)
    expect(mini.get_by_text(FIRST_TRACK, exact=True).first).to_be_visible()
    touch_drag(cdp, 135, y, 30, -30)
    expect(dialog).to_have_count(0)
    touch_drag(cdp, 175, y, -104, 5, cancel=True)
    expect(mini.get_by_text(FIRST_TRACK, exact=True).first).to_be_visible()
    touch_drag(cdp, 175, y, -70, 8)
    expect(mini.get_by_text('Fixture Track 0001', exact=True).first).to_be_visible()
    touch_drag(cdp, 110, y, 85, 3)
    expect(mini.get_by_text(FIRST_TRACK, exact=True).first).to_be_visible()
    touch_drag(cdp, 135, y, 12, -67)
    expect(dialog).to_be_visible()
    dialog.get_by_role('button', name=re.compile('^Close$|^Fechar$')).first.click()
    expect(dialog).to_have_count(0)
    cdp.detach()


def verify_landscape(context, base):
    page = context.new_page()
    try:
        page.set_viewport_size({'width': 844, 'height': 390})
        open_collection(page, base, 'playlist', 124)
        assert scroll_owners(page) == ['canvas']
        dimensions = page.locator('.music-hub-viewport').evaluate("""viewport => {
          const canvas = viewport.querySelector('.music-hub-canvas');
          return {available: viewport.clientHeight, rendered: canvas.clientHeight};
        }""")
        assert dimensions['rendered'] == dimensions['available'] and dimensions['rendered'] >= 160, dimensions
        verify_geometry(page, 'playlist landscape', 124)
        page.get_by_role('table').get_by_role('button', name=FIRST_TRACK, exact=True).click()
        player = page.locator('.music-player[role=region]')
        expect(player).to_be_visible()
        library = page.locator('.music-hub-mobile-nav').get_by_role('button', name='Library', exact=True)
        page.wait_for_function("""() => {
          const rail = document.querySelector('.music-hub-mobile-nav').getBoundingClientRect();
          const dock = document.querySelector('.music-player[role="region"]').getBoundingClientRect();
          return rail.bottom <= dock.top + 1;
        }""")
        assert library.evaluate("""button => {
          const rect = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        }""")
    finally:
        page.close()


def verify_standalone_layout(context, base, engine_name, artifacts):
    page = context.new_page()
    cdp = None
    try:
        page.set_viewport_size({'width': 320, 'height': 640})
        if engine_name == 'chromium':
            cdp = context.new_cdp_session(page)
            cdp.send('Emulation.setSafeAreaInsetsOverride', {
                'insets': {'top': 47, 'right': 0, 'bottom': 34, 'left': 0},
            })
        # Playwright cannot launch the iOS Home Screen container. Exercise the app
        # with its standalone detection signals and a viewport without browser UI.
        page.add_init_script("""(() => {
          Object.defineProperty(navigator, 'standalone', { value: true });
          const matchMedia = window.matchMedia.bind(window);
          window.matchMedia = query => {
            const result = matchMedia(query);
            if (query === '(display-mode: standalone)') {
              Object.defineProperty(result, 'matches', { value: true });
            }
            return result;
          };
          localStorage.setItem('imagex_settings',
            JSON.stringify({language: 'pt-BR', disableAllAnimations: true}));
        })();""")
        open_collection(page, base, 'album', 18)
        toolbar = page.locator('[data-music-collection-navbar]')
        back = toolbar.get_by_role('button', name='Voltar', exact=True)
        expect(back).to_be_visible()
        verify_footer_is_visible(page)
        if cdp:
            assert back.bounding_box()['y'] - toolbar.bounding_box()['y'] >= 47

        page.get_by_role('table').get_by_role('button', name=FIRST_TRACK, exact=True).click()
        player = page.locator('.music-player[role=region]')
        expect(player).to_be_visible()
        verify_geometry(page, 'album standalone emulation', 18)
        page.locator('.music-hub-canvas').evaluate('el => { el.scrollTop = el.scrollHeight; }')
        last = page.get_by_role('button', name='Fixture Track 0017', exact=True)
        expect(last).to_be_in_viewport()
        verify_footer_gap(page, last, '.music-player[role=region]')
        verify_footer_is_visible(page)
        assert page.locator('.music-hub-mobile-nav').evaluate("""nav => {
          const style = getComputedStyle(nav);
          return (parseFloat(style.getPropertyValue('--music-visual-footer-inset')) || 0) === 0;
        }""")
        if cdp:
            assert page.locator('.music-hub-mobile-nav').evaluate('nav => parseFloat(getComputedStyle(nav).paddingBottom)') >= 34
        if artifacts:
            page.screenshot(path=artifacts / engine_name / 'standalone-playing-last-row.png')
    finally:
        if cdp:
            cdp.detach()
        page.close()


def run_browser(playwright, engine_name, base, args):
    engine = getattr(playwright, engine_name)
    options = {key: value for key, value in playwright.devices['iPhone 12 Pro'].items() if key != 'default_browser_type'}
    options.update(reduced_motion='reduce', service_workers='block')
    if args.artifacts:
        options['record_video_dir'] = args.artifacts / engine_name / 'video'
    with engine.launch() as browser:
        with browser.new_context(**options) as context:
            context.route(re.compile(r'^https://'), lambda route: route.abort())
            for kind, counts in COLLECTIONS.items():
                for count in counts:
                    if args.count is not None and count != args.count:
                        continue
                    page = context.new_page()
                    errors = []
                    page.on('pageerror', lambda error: errors.append(str(error)))
                    try:
                        open_collection(page, base, kind, count)
                        if args.check in ('all', 'geometry') and count in (18, 124):
                            verify_geometry(page, kind, count)
                        if args.check in ('all', 'scroll'):
                            verify_virtual_list(page, context, kind, count, engine_name)
                        if args.check == 'all' and count == 18:
                            verify_audio(page, engine_name)
                            verify_footer_is_visible(page)
                            verify_reduced_visual_viewport(page)
                            if args.artifacts:
                                page.screenshot(path=args.artifacts / engine_name / 'album-playing-last-row.png')
                            verify_compact_hit_area(page, engine_name)
                            if args.artifacts:
                                page.screenshot(path=args.artifacts / engine_name / 'album-single-header.png')
                            if engine_name == 'chromium':
                                verify_title_swipe(page, context)
                                verify_mini_player_swipes(page, context)
                        if args.check in ('all', 'gestures') and count == 124:
                            if engine_name == 'chromium':
                                verify_sort_sheet(page, context)
                            verify_jump_to_current_track(page)
                            page.locator('.music-hub-canvas').evaluate('el => { el.scrollTop = el.scrollHeight; }')
                            last = page.get_by_role('button', name='Fixture Track 0123', exact=True)
                            expect(last).to_be_in_viewport()
                            verify_footer_gap(page, last, '.music-player[role=region]')
                            if args.artifacts:
                                page.screenshot(path=args.artifacts / engine_name / 'playlist-playing-last-row.png')
                        assert not errors, errors
                    finally:
                        if args.artifacts:
                            page.screenshot(path=args.artifacts / engine_name / f'{kind}-{count}.png')
                        page.close()
        if args.check == 'all' and args.count is None:
            with browser.new_context(**options) as viewport_context:
                viewport_context.route(re.compile(r'^https://'), lambda route: route.abort())
                if engine_name == 'chromium':
                    verify_landscape(viewport_context, base)
                verify_standalone_layout(viewport_context, base, engine_name, args.artifacts)
    print(f'PASS {engine_name} {args.check}', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dist', type=Path, default=ROOT / 'frontend-mobile-preview' / 'dist')
    parser.add_argument('--artifacts', type=Path)
    parser.add_argument('--engine', choices=('chromium', 'webkit', 'both'), default='both')
    parser.add_argument('--check', choices=('all', 'geometry', 'scroll', 'gestures'), default='all')
    parser.add_argument('--count', type=int, help='Run the fixtures with this collection size only.')
    parser.add_argument('--serve', action='store_true', help='Serve only the synthetic fixtures for a physical iPhone.')
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=0)
    parser.add_argument('--cover-image', type=Path, help='Optional PNG artwork for visual review.')
    parser.add_argument('--showcase', action='store_true', help='Use fictional album and track names in server mode.')
    args = parser.parse_args()
    if args.showcase and not args.serve:
        parser.error('--showcase is available only in server mode')
    with create_server(args.host, args.port, args.dist) as server:
        server.cover_png = args.cover_image.read_bytes() if args.cover_image else None
        server.showcase = args.showcase
        base = f'http://{args.host}:{server.server_port}'
        if args.serve:
            for kind, count in (('album', 18), ('playlist', 124)):
                print(base + collection_path(kind, count), flush=True)
            server.serve_forever()
            return
        Thread(target=server.serve_forever, daemon=True).start()
        engines = ('chromium', 'webkit') if args.engine == 'both' else (args.engine,)
        try:
            with sync_playwright() as playwright:
                for engine_name in engines:
                    run_browser(playwright, engine_name, base, args)
        finally:
            server.shutdown()


if __name__ == '__main__':
    main()
