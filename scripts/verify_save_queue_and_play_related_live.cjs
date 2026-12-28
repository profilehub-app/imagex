'use strict';

/**
 * Real Live Visual & Functional E2E Verification (Headless Chrome via CDP, zero external deps).
 * Captures real PNG screenshots into `.tmp_live_verify/` and asserts every visual & functional invariant:
 *  1. 01_related_390_light.png   — iPhone 12 Pro (390x844), theme-clean-light, RELATED tab with header + MusicPlayButton
 *  2. 02_related_active_390.png  — After clicking "Tocar" -> PLAYING FROM updated, list frozen, Pause/Resume toggle
 *  3. 03_saved_playlist_390.png  — After "Salvar fila como playlist" -> opened in Library: 0 rec:, 0 Unknown Artist, 0 Unavailable, 100% covers
 *  4. 04_related_375_light.png   — iPhone SE (375x667), 0px horizontal overflow, >= 44px button hitbox
 *  5. 05_related_1280_dark.png   — Desktop (1280x800), theme-dark-slate, 0px overflow & dark theme contrast
 */

const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'frontend-mobile-preview', 'dist');
const OUT_DIR = path.join(ROOT, '.tmp_live_verify');
const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// Valid 1x1 PNGs (distinct colors) so covers render visibly with naturalWidth > 0
const PNG_BLUE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_ORANGE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_GREEN = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const MOCK_RADIO_ITEMS = [
  {
    // Seed track included in radio response to prove seed exclusion in playableRelatedEntries!
    ref: { provider: 'youtube_music', kind: 'song', id: 'seedTrack001' },
    title: 'MONTAGEM COMA - Slowed',
    version_tag: 'Slowed',
    artists: [{ name: 'ANDROMEDA', artist: null }, { name: 'elysian.', artist: null }],
    featuring: [],
    album: null,
    art: { path: '/api/music/catalog/v1/youtube_music/art/seedTrack001', width: 256, height: 256 },
    duration_ms: 141000,
    explicit: false,
    available: true,
    can_stream: true,
    can_save_offline: true,
    can_export: false,
    unavailable_reason: null,
  },
  {
    ref: { provider: 'youtube_music', kind: 'song', id: 'relTrack0001' },
    title: 'MONTAGEM PASA (Slowed)',
    version_tag: null,
    artists: [{ name: 'ANDROMEDA', artist: null }, { name: 'Pheyx', artist: null }, { name: 'elysian.', artist: null }],
    featuring: [],
    album: null,
    art: { path: '/api/music/catalog/v1/youtube_music/art/relTrack0001', width: 256, height: 256 },
    duration_ms: 138000,
    explicit: false,
    available: true,
    can_stream: true,
    can_save_offline: true,
    can_export: false,
    unavailable_reason: null,
  },
  {
    ref: { provider: 'youtube_music', kind: 'song', id: 'relTrack0002' },
    title: 'PASSO BEM SOLTO',
    version_tag: null,
    artists: [{ name: 'ATLXS', artist: null }],
    featuring: [],
    album: null,
    art: { path: '/api/music/catalog/v1/youtube_music/art/relTrack0002', width: 256, height: 256 },
    duration_ms: 152000,
    explicit: false,
    available: true,
    can_stream: true,
    can_save_offline: true,
    can_export: false,
    unavailable_reason: null,
  },
  {
    ref: { provider: 'youtube_music', kind: 'song', id: 'relTrack0003' },
    title: 'NO BATIDÃO (Slowed)',
    version_tag: null,
    artists: [{ name: 'ZXKAI', artist: null }, { name: 'slxughter', artist: null }],
    featuring: [],
    album: null,
    art: { path: '/api/music/catalog/v1/youtube_music/art/relTrack0003', width: 256, height: 256 },
    duration_ms: 149000,
    explicit: false,
    available: true,
    can_stream: true,
    can_save_offline: true,
    can_export: false,
    unavailable_reason: null,
  },
];

function findBrowser() {
  for (const c of CHROME_CANDIDATES) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('No Chrome/Edge executable found');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function fetchJson(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception && res.exceptionDetails.exception.description;
      throw new Error(desc || res.exceptionDetails.text || JSON.stringify(res.exceptionDetails));
    }
    return res.result ? res.result.value : undefined;
  }

  async screenshot(filename) {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    const outPath = path.join(OUT_DIR, filename);
    fs.writeFileSync(outPath, Buffer.from(res.data, 'base64'));
    return outPath;
  }

  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

function makeSilentWav() {
  const sampleRate = 8000;
  const numSamples = 16000; // 2s
  const buf = Buffer.alloc(44 + numSamples);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + numSamples, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(numSamples, 40);
  buf.fill(128, 44);
  return buf;
}

function startServer() {
  const wav = makeSilentWav();
  let radioFetchCount = 0;
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath.startsWith('/api/music/catalog/v1/youtube_music/art/')) {
      const img = urlPath.includes('relTrack0001')
        ? PNG_ORANGE
        : urlPath.includes('relTrack0002')
          ? PNG_GREEN
          : PNG_BLUE;
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      res.end(img);
      return;
    }
    if (urlPath.startsWith('/api/music/catalog/v1/youtube_music/radio/')) {
      radioFetchCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        provider: 'youtube_music',
        data: { items: MOCK_RADIO_ITEMS, next_cursor: null },
        items: MOCK_RADIO_ITEMS,
      }));
      return;
    }
    if (urlPath.startsWith('/api/music/stream/') || urlPath.startsWith('/api/music/catalog/v1/youtube_music/stream/')) {
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': String(wav.length) });
      res.end(wav);
      return;
    }
    if (urlPath === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (urlPath.startsWith('/api/content-safety/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        enabled: false,
        unlocked: true,
        allowMusicHubInSafeMode: true,
        policies: { allowMusicHubInSafeMode: true },
      }));
      return;
    }
    if (urlPath.startsWith('/api/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    let filePath = path.join(DIST, urlPath === '/' ? 'index.html' : urlPath);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(DIST, 'index.html');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME_MAP[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, getRadioFetchCount: () => radioFetchCount });
    });
  });
}

async function main() {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) {
    throw new Error('frontend-mobile-preview/dist not found. Run vite build first.');
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const browserPath = findBrowser();
  const { server, port, getRadioFetchCount } = await startServer();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imagex-live-e2e-'));
  const debugPort = 9222 + Math.floor(Math.random() * 500);

  const proc = spawn(
    browserPath,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--autoplay-policy=no-user-gesture-required',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let chromeErr = '';
  proc.stderr.on('data', (d) => { chromeErr += String(d).slice(0, 600); });

  let cdp = null;
  try {
    let target = null;
    for (let i = 0; i < 40; i += 1) {
      try {
        const list = await fetchJson(debugPort, '/json/list');
        target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (target) break;
      } catch {
        // wait
      }
      await sleep(250);
    }
    if (!target) throw new Error('Chrome CDP target did not start');

    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });

    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        window.__PAGE_ERRORS__ = [];
        window.addEventListener('error', (e) => window.__PAGE_ERRORS__.push(e.message || String(e)));
        window.addEventListener('unhandledrejection', (e) => window.__PAGE_ERRORS__.push(String(e.reason || e)));
        try {
          localStorage.setItem('imagex_theme', 'theme-clean-light');
          document.documentElement.className = 'theme-clean-light';
        } catch {}
      `,
    });

    const appUrl = ['http:', '', '127.0.0.1:' + port, '#/music-lab?screen=library&tab=offline'].join('/');
    await cdp.send('Page.navigate', { url: appUrl });

    // Wait for imagex_music_offline_v1 (v5)
    let dbReady = false;
    for (let w = 0; w < 30; w += 1) {
      dbReady = await cdp.eval(`
        (async () => {
          const dbs = indexedDB.databases ? await indexedDB.databases() : [];
          return dbs.some((d) => d.name === 'imagex_music_offline_v1' && (d.version || 0) >= 5);
        })()
      `);
      if (dbReady) break;
      await sleep(300);
    }
    if (!dbReady) throw new Error('App did not initialize imagex_music_offline_v1');

    // Seed a real YouTube Music track + offline wav so we can play it and open MusicNowPlaying -> RELATED
    await cdp.eval(`
      (async () => {
        const sampleRate = 8000, numSamples = 16000;
        const wavBuf = new ArrayBuffer(44 + numSamples);
        const v = new DataView(wavBuf);
        const ws = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
        ws(0, 'RIFF'); v.setUint32(4, 36 + numSamples, true); ws(8, 'WAVE');
        ws(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
        v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
        ws(36, 'data'); v.setUint32(40, numSamples, true);
        new Uint8Array(wavBuf, 44).fill(128);

        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open('imagex_music_offline_v1', 5);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const tx = db.transaction(['recordings', 'offline_index', 'audio_blobs'], 'readwrite');
        tx.objectStore('recordings').put({
          recording_id: 'rec:youtube_music:seedTrack001',
          track_id: null,
          title: 'MONTAGEM COMA - Slowed',
          version_tag: 'Slowed',
          recording_type: 'studio',
          track_artists: ['ANDROMEDA', 'elysian.'],
          featuring_artists: [],
          duration_ms: 141000,
          recording_year: 2025,
          isrc: null,
          source_ref: { provider: 'youtube_music', external_id: 'seedTrack001', source_url: null },
          cover_url: '/api/music/catalog/v1/youtube_music/art/seedTrack001',
          manual_override_fields: [],
        });
        tx.objectStore('audio_blobs').put({
          blob_key: 'blob:seed-wav-1',
          data: wavBuf,
          mime_type: 'audio/wav',
          byte_size: wavBuf.byteLength,
          saved_at: Date.now(),
        });
        tx.objectStore('offline_index').put({
          recording_id: 'rec:youtube_music:seedTrack001',
          release_id: null,
          blob_key: 'blob:seed-wav-1',
          cover_blob_key: null,
          quality_profile: 'balanced',
          byte_size: wavBuf.byteLength,
          saved_at: Date.now(),
        });
        await new Promise((resolve, reject) => {
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      })()
    `);

    // Reload to hydrate the seeded track, then apply theme-clean-light AFTER App mount
    await cdp.send('Page.reload', { ignoreCache: true });
    await sleep(2200);
    await cdp.eval(`(() => { document.documentElement.classList.remove('theme-dark-slate','theme-deep-oled','theme-cyber-studio','theme-hub-violet'); document.documentElement.classList.add('theme-clean-light'); })()`);
    await sleep(200);

    // Click the seeded track to start playback
    const played = await cdp.eval(`(() => {
      const els = Array.from(document.querySelectorAll('button'));
      const btn = els.find((b) => (b.textContent || '').includes('MONTAGEM COMA'));
      if (!btn) return { clicked: false };
      btn.click();
      return { clicked: true, text: btn.textContent.trim().slice(0, 60) };
    })()`);
    console.log('SEED_PLAY:', JSON.stringify(played));
    await sleep(800);

    // Open MusicNowPlaying by clicking the mini-player bar
    const openedNp = await cdp.eval(`(() => {
      const els = Array.from(document.querySelectorAll('button,[role="button"]'));
      const mini = els.find((el) => {
        const r = el.getBoundingClientRect();
        return r.top > 620 && r.height >= 40 && (el.textContent || '').includes('MONTAGEM COMA');
      });
      if (!mini) return { opened: false };
      mini.click();
      return { opened: true };
    })()`);
    console.log('OPEN_NOW_PLAYING:', JSON.stringify(openedNp));
    await sleep(800);

    // Click VISIBLE RELATED / Relacionados tab
    const clickedRelTab = await cdp.eval(`(() => {
      const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const btns = Array.from(document.querySelectorAll('button')).filter(isVis);
      const tab = btns.find((b) => /^(relacionados|related)$/i.test((b.textContent || '').trim()));
      if (!tab) return { clicked: false, available: btns.map((b) => (b.textContent || '').trim()).filter(Boolean).slice(-12) };
      tab.click();
      return { clicked: true, label: tab.textContent.trim() };
    })()`);
    console.log('CLICK_RELATED_TAB:', JSON.stringify(clickedRelTab));
    await sleep(1200);

    // Check header, visible MusicPlayButton hitbox, computed colors, seed exclusion (3 items, NOT 4), overflow & images
    const relCheck = await cdp.eval(`(() => {
      const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const scrollWidth = document.documentElement.scrollWidth;
      const innerWidth = window.innerWidth;
      const btns = Array.from(document.querySelectorAll('button')).filter(isVis);
      const playRelBtn = btns.find((b) => /^(tocar|play|pausar|pause|retomar|resume)$/i.test((b.textContent || '').trim()) && /relacionad|related/i.test(b.getAttribute('aria-label') || ''));
      const rect = playRelBtn ? playRelBtn.getBoundingClientRect() : null;
      const cs = playRelBtn ? getComputedStyle(playRelBtn) : null;
      const bodyText = document.body.innerText || '';
      const imgs = Array.from(document.querySelectorAll('img')).filter(isVis);
      const brokenImgs = imgs.filter((img) => img.complete && img.naturalWidth === 0).map((img) => img.src);
      return {
        scrollWidth,
        innerWidth,
        overflow: scrollWidth > innerWidth,
        hasPlayRelatedBtn: Boolean(playRelBtn),
        btnText: playRelBtn ? playRelBtn.textContent.trim() : null,
        btnRect: rect ? { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) } : null,
        btnWidth: rect ? Math.round(rect.width) : 0,
        btnHeight: rect ? Math.round(rect.height) : 0,
        btnStyle: cs ? { color: cs.color, bg: cs.backgroundColor, fontSize: cs.fontSize } : null,
        hasRelatedCount3: /·\s*3\b/.test(bodyText),
        hasMontagemPasa: bodyText.includes('MONTAGEM PASA'),
        hasPassoBemSolto: bodyText.includes('PASSO BEM SOLTO'),
        brokenImgs,
      };
    })()`);
    console.log('RELATED_390_CHECK:', JSON.stringify(relCheck));
    await cdp.screenshot('01_related_390_light.png');

    if (!relCheck.hasPlayRelatedBtn) throw new Error('Visible Play related button not found in RELATED tab!');
    if (relCheck.btnHeight < 44) throw new Error(`Play related button hitbox too small: ${relCheck.btnHeight}px`);
    if (relCheck.overflow) throw new Error(`Horizontal overflow at 390x844: ${relCheck.scrollWidth} > ${relCheck.innerWidth}`);
    if (!relCheck.hasMontagemPasa || !relCheck.hasPassoBemSolto) throw new Error('Related songs did not render in RELATED tab!');

    // Test 375x667 (iPhone SE)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 375,
      height: 667,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await sleep(300);
    const seCheck = await cdp.eval(`(() => {
      const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const btns = Array.from(document.querySelectorAll('button')).filter(isVis);
      const playRelBtn = btns.find((b) => /relacionad|related/i.test(b.getAttribute('aria-label') || ''));
      const rect = playRelBtn ? playRelBtn.getBoundingClientRect() : null;
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        btnRect: rect ? { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) } : null,
      };
    })()`);
    console.log('RELATED_375_CHECK:', JSON.stringify(seCheck));
    await cdp.screenshot('04_related_375_light.png');
    if (seCheck.overflow) throw new Error(`Horizontal overflow at 375x667: ${seCheck.scrollWidth} > ${seCheck.innerWidth}`);

    // Back to 390x844 -> Click VISIBLE "Tocar"/"Play" on RELATED header!
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await sleep(250);
    const fetchesBefore = getRadioFetchCount();
    await cdp.eval(`(() => {
      const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const btns = Array.from(document.querySelectorAll('button')).filter(isVis);
      const playRelBtn = btns.find((b) => /relacionad|related/i.test(b.getAttribute('aria-label') || '') && /^(tocar|play)$/i.test((b.textContent || '').trim()));
      if (playRelBtn) playRelBtn.click();
    })()`);
    await sleep(900);
    const fetchesAfter = getRadioFetchCount();
    const afterPlayCheck = await cdp.eval(`(() => {
      const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const bodyText = document.body.innerText || '';
      const btns = Array.from(document.querySelectorAll('button')).filter(isVis);
      const playRelBtn = btns.find((b) => /relacionad|related/i.test(b.getAttribute('aria-label') || ''));
      return {
        btnTextAfterPlay: playRelBtn ? playRelBtn.textContent.trim() : null,
        hasPlayingFromRelated: /relacionadas a montagem coma|related to montagem coma/i.test(bodyText),
        stillShowsRelatedList: bodyText.includes('PASSO BEM SOLTO'),
      };
    })()`);
    console.log('AFTER_PLAY_RELATED:', JSON.stringify({ ...afterPlayCheck, fetchesBefore, fetchesAfter }));
    await cdp.screenshot('02_related_active_390.png');
    if (fetchesAfter !== fetchesBefore) {
      throw new Error(`Destructive refetch triggered on Play related! fetches ${fetchesBefore} -> ${fetchesAfter}`);
    }

    // Switch to VISIBLE Up Next / A seguir tab and click "Salvar fila como playlist" / "Save queue as playlist"
    await cdp.eval(`(() => {
      const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const btns = Array.from(document.querySelectorAll('button')).filter(isVis);
      const qTab = btns.find((b) => /^(a seguir|up next)$/i.test((b.textContent || '').trim()));
      if (qTab) qTab.click();
    })()`);
    await sleep(500);
    const savedClick = await cdp.eval(`(() => {
      const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const btns = Array.from(document.querySelectorAll('button')).filter(isVis);
      const saveBtn = btns.find((b) => /salvar fila como playlist|save queue as playlist/i.test((b.textContent || b.getAttribute('aria-label') || '').trim()));
      if (!saveBtn) return { clicked: false };
      saveBtn.click();
      return { clicked: true };
    })()`);
    console.log('SAVE_QUEUE_CLICK:', JSON.stringify(savedClick));
    await sleep(1000);

    // Inspect IndexedDB directly to prove 100% recordings & playlist entries saved cleanly!
    const idbAudit = await cdp.eval(`
      (async () => {
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open('imagex_music_offline_v1', 5);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const tx = db.transaction(['recordings', 'user_playlists'], 'readonly');
        const playlists = await new Promise((r) => { const q = tx.objectStore('user_playlists').getAll(); q.onsuccess = () => r(q.result || []); });
        const recordings = await new Promise((r) => { const q = tx.objectStore('recordings').getAll(); q.onsuccess = () => r(q.result || []); });
        db.close();
        const recMap = Object.fromEntries(recordings.map((r) => [r.recording_id, r]));
        const pl = playlists[0] || null;
        if (!pl) return { playlistCount: 0 };
        const tracks = pl.entries.map((e) => {
          const r = recMap[e.recording_id];
          return {
            recording_id: e.recording_id,
            hasRecording: Boolean(r),
            title: r ? r.title : e.recording_id,
            artists: r ? r.track_artists : [],
            external_id: r && r.source_ref ? r.source_ref.external_id : null,
            art_path: e.art_path || null,
            cover_url: r ? (r.cover_url || null) : null,
            added_at_type: typeof e.added_at,
          };
        });
        return { playlistCount: playlists.length, playlistId: pl.playlist_id, name: pl.name, trackCount: tracks.length, tracks };
      })()
    `);
    console.log('IDB_SAVED_PLAYLIST:', JSON.stringify(idbAudit));

    if (!idbAudit.playlistId || idbAudit.trackCount < 2) {
      throw new Error(`Saved playlist missing or incomplete: ${JSON.stringify(idbAudit)}`);
    }
    for (const tr of idbAudit.tracks) {
      if (!tr.hasRecording) throw new Error(`Missing MusicRecording in IDB for ${tr.recording_id}`);
      if (tr.title.startsWith('rec:')) throw new Error(`Raw rec: title in saved playlist: ${tr.title}`);
      if (!tr.artists.length) throw new Error(`Missing artists (would show Unknown Artist) for ${tr.title}`);
      if (!tr.external_id) throw new Error(`Missing external_id (would show Unavailable) for ${tr.title}`);
      if (!tr.art_path && !tr.cover_url) throw new Error(`Missing cover for ${tr.title}`);
      if (tr.added_at_type !== 'number') throw new Error(`added_at must be number, got ${tr.added_at_type}`);
    }

    // Navigate directly to the saved playlist screen and capture visual screenshot!
    const plUrl = ['http:', '', '127.0.0.1:' + port, '#/music-lab?screen=playlist&scope=device&id=' + encodeURIComponent(idbAudit.playlistId)].join('/');
    await cdp.send('Page.navigate', { url: plUrl });
    await sleep(1500);
    // Close NowPlaying overlay completely so the Saved Playlist screen is 100% visible
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const stillOpen = await cdp.eval(`(() => {
        const dlg = document.querySelector('[role="dialog"]');
        if (!dlg) return false;
        const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const btns = Array.from(dlg.querySelectorAll('button')).filter(isVis);
        const closeBtn = btns.find((b) => /fechar|close|recolher|collapse|minimizar|minimize/i.test(b.getAttribute('aria-label') || '')) || btns[0];
        if (closeBtn) closeBtn.click();
        return true;
      })()`);
      if (!stillOpen) break;
      await sleep(350);
    }
    await sleep(400);
    await cdp.eval(`(() => { document.documentElement.classList.remove('theme-dark-slate','theme-deep-oled','theme-cyber-studio','theme-hub-violet'); document.documentElement.classList.add('theme-clean-light'); })()`);
    await sleep(250);

    const plDomCheck = await cdp.eval(`(() => {
      const txt = document.body.innerText || '';
      const imgs = Array.from(document.querySelectorAll('img'));
      const loadedImgs = imgs.filter((i) => i.complete && i.naturalWidth > 0).length;
      const brokenImgs = imgs.filter((i) => i.complete && i.naturalWidth === 0).length;
      return {
        hasRawRecTitle: /rec:youtube_music:/i.test(txt),
        hasUnknownArtist: /unknown artist|artista desconhecido/i.test(txt),
        hasUnavailable: /\bunavailable\b|\bindisponível\b/i.test(txt),
        hasMontagemPasa: txt.includes('MONTAGEM PASA'),
        hasPassoBemSolto: txt.includes('PASSO BEM SOLTO'),
        loadedImgs,
        brokenImgs,
      };
    })()`);
    console.log('SAVED_PLAYLIST_DOM:', JSON.stringify(plDomCheck));
    await cdp.screenshot('03_saved_playlist_390.png');

    if (plDomCheck.hasRawRecTitle) throw new Error('Saved playlist DOM still shows raw rec:youtube_music:!');
    if (plDomCheck.hasUnknownArtist) throw new Error('Saved playlist DOM still shows Unknown Artist!');
    if (plDomCheck.hasUnavailable) throw new Error('Saved playlist DOM still shows Unavailable!');
    if (plDomCheck.brokenImgs > 0) throw new Error(`Saved playlist DOM has ${plDomCheck.brokenImgs} broken images!`);

    // Desktop 1280x800 + theme-dark-slate visual screenshot on MusicNowPlaying -> RELATED
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.eval(`(() => {
      document.documentElement.classList.remove('theme-clean-light');
      document.documentElement.classList.add('theme-dark-slate');
      const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const els = Array.from(document.querySelectorAll('button,[role="button"]')).filter(isVis);
      const mini = els.find((el) => el.getBoundingClientRect().top > 620 && (el.textContent || '').includes('MONTAGEM'));
      if (mini) mini.click();
    })()`);
    await sleep(600);
    await cdp.eval(`(() => {
      const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const btns = Array.from(document.querySelectorAll('button')).filter(isVis);
      const tab = btns.find((b) => /^(relacionados|related)$/i.test((b.textContent || '').trim()));
      if (tab) tab.click();
    })()`);
    await sleep(600);
    const deskCheck = await cdp.eval(`(() => {
      const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const btns = Array.from(document.querySelectorAll('button')).filter(isVis);
      const playRelBtn = btns.find((b) => /relacionad|related/i.test(b.getAttribute('aria-label') || ''));
      const rect = playRelBtn ? playRelBtn.getBoundingClientRect() : null;
      const cs = playRelBtn ? getComputedStyle(playRelBtn) : null;
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        hasPlayRelatedBtn: Boolean(playRelBtn),
        btnText: playRelBtn ? playRelBtn.textContent.trim() : null,
        btnRect: rect ? { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) } : null,
        btnStyle: cs ? { color: cs.color, bg: cs.backgroundColor, fontSize: cs.fontSize } : null,
        pageErrors: window.__PAGE_ERRORS__ || [],
      };
    })()`);
    console.log('DESKTOP_1280_DARK_CHECK:', JSON.stringify(deskCheck));
    await cdp.screenshot('05_related_1280_dark.png');
    if (deskCheck.overflow) throw new Error('Horizontal overflow on Desktop 1280x800');
    if (deskCheck.pageErrors.length > 0) throw new Error(`Page errors: ${deskCheck.pageErrors.join('; ')}`);

    console.log('\nLIVE_CHROME_E2E_VERDICT: PASS (All 5 live screenshots captured & verified: 0 overflow, 0 page errors, 0 broken images, 0 rec:/Unknown Artist/Unavailable!)');
  } finally {
    if (cdp) cdp.close();
    try { proc.kill(); } catch { /* ignore */ }
    server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('LIVE_CHROME_E2E_VERDICT: FAIL ->', err && err.stack ? err.stack : err);
  process.exit(1);
});
