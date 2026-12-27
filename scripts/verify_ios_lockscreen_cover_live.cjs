/**
 * Live Browser E2E Verification (Real Headless Chrome via CDP, zero external deps).
 * Simulates the EXACT user scenario:
 *   - Wi-Fi ON (navigator.onLine === true)
 *   - ImageX backend server OFFLINE (/api/* and /ws/* sockets destroyed immediately)
 *   - Legacy offline track in real IndexedDB (NO audio_source, release_id: null, cover_blob_key: null,
 *     with cover stored under track-cover:<recording_id> and real WAV audio in audio_blobs)
 */
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'frontend-mobile-preview', 'dist');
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

function findBrowser() {
  for (const c of CHROME_CANDIDATES) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('No Chrome/Edge executable found');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(port, urlPath) {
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

  close() {
    try { this.ws.close(); } catch {}
  }
}

async function main() {
  const browserBin = findBrowser();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imagex-live-e2e-'));

  // Phase 1: server ONLINE briefly so the fresh Chrome profile authorizes offline boot & initializes IDB v5.
  // Phase 2: flip serverOffline = true to destroy ALL /api/* sockets (Wi-Fi ON + ImageX Server OFFLINE).
  let serverOffline = false;
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath.startsWith('/api/') || urlPath.startsWith('/ws/')) {
      if (serverOffline) {
        req.socket.destroy();
        return;
      }
      if (urlPath === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (urlPath.startsWith('/api/content-safety/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ enabled: false, unlocked: true, allowMusicHubInSafeMode: true, policies: { allowMusicHubInSafeMode: true } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    const safePath = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    let filePath = path.join(DIST, safePath);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(DIST, 'index.html');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_MAP[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const appPort = server.address().port;
  const cdpPort = 9333 + Math.floor(Math.random() * 500);

  const chrome = spawn(
    browserBin,
    [
      '--headless=new',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--autoplay-policy=no-user-gesture-required',
      '--window-size=390,844',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  let cdp = null;
  try {
    let targets = null;
    for (let i = 0; i < 40; i += 1) {
      try {
        targets = await fetchJson(cdpPort, '/json/list');
        if (Array.isArray(targets) && targets.some((t) => t.type === 'page' && t.webSocketDebuggerUrl)) {
          break;
        }
      } catch {
        // waiting for Chrome CDP
      }
      await sleep(200);
    }
    const pageTarget = targets && targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!pageTarget) throw new Error('Chrome CDP target did not start');

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 3,
      mobile: true,
    });

    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        window.__MEDIA_META_LOG__ = [];
        window.__PAGE_ERRORS__ = [];
        window.addEventListener('error', (e) => window.__PAGE_ERRORS__.push(e.message || String(e)));
        window.addEventListener('unhandledrejection', (e) => window.__PAGE_ERRORS__.push(String(e.reason || e)));
        (function() {
          const ms = navigator.mediaSession;
          if (!ms) return;
          let current = null;
          Object.defineProperty(ms, 'metadata', {
            configurable: true,
            get() { return current; },
            set(val) {
              current = val;
              if (val) {
                window.__MEDIA_META_LOG__.push({
                  title: val.title || '',
                  artist: val.artist || '',
                  album: val.album || '',
                  artwork: Array.from(val.artwork || []).map((a) => ({
                    src: a.src || '',
                    type: a.type || '',
                    sizes: a.sizes || '',
                    hasSizes: Boolean(a.sizes && String(a.sizes).length > 0),
                  })),
                });
              } else {
                window.__MEDIA_META_LOG__.push(null);
              }
            },
          });
        })();
      `,
    });

    const appUrl = ['http:', '', '127.0.0.1:' + appPort, '#/music-lab?screen=library&tab=offline'].join('/');
    await cdp.send('Page.navigate', { url: appUrl });

    // Wait for the real app to finish offline boot and initialize imagex_music_offline_v1 (version 5)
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
    if (!dbReady) {
      throw new Error('App did not initialize imagex_music_offline_v1 (v5) within 9s');
    }

    const seeded = await cdp.eval(`
      (async () => {
        const dbName = 'imagex_music_offline_v1';

        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 64;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#8d30e8';
        ctx.fillRect(0, 0, 64, 64);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(16, 16, 32, 32);
        const jpegBlob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.9));
        const jpegBuf = await jpegBlob.arrayBuffer();

        const sampleRate = 8000;
        const numSamples = 4000;
        const wavBuf = new ArrayBuffer(44 + numSamples);
        const v = new DataView(wavBuf);
        const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
        writeStr(0, 'RIFF'); v.setUint32(4, 36 + numSamples, true); writeStr(8, 'WAVE');
        writeStr(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
        v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
        writeStr(36, 'data'); v.setUint32(40, numSamples, true);
        new Uint8Array(wavBuf, 44).fill(128);

        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open(dbName, 5);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });

        const tx = db.transaction(['recordings', 'offline_index', 'audio_blobs', 'cover_blobs'], 'readwrite');
        tx.objectStore('recordings').put({
          recording_id: 'rec-legacy-ios-test',
          track_id: null,
          title: 'Legacy Offline Track',
          version_tag: null,
          recording_type: 'unknown',
          track_artists: ['Legacy Artist'],
          featuring_artists: [],
          duration_ms: 500,
          recording_year: null,
          isrc: null,
          source_ref: null,
          cover_url: '/api/music/metadata/covers/' + 'a'.repeat(64) + '.jpg',
          manual_override_fields: [],
        });
        tx.objectStore('audio_blobs').put({
          blob_key: 'blob:legacy-wav-1',
          data: wavBuf,
          mime_type: 'audio/wav',
          byte_size: wavBuf.byteLength,
          sha256: 'legacy-sha',
        });
        tx.objectStore('cover_blobs').put({
          cover_key: 'track-cover:rec-legacy-ios-test',
          data: jpegBuf,
          mime_type: 'image/jpeg',
          width: 64,
          height: 64,
        });
        tx.objectStore('offline_index').put({
          recording_id: 'rec-legacy-ios-test',
          release_id: null,
          quality_profile: 'high',
          blob_key: 'blob:legacy-wav-1',
          cover_blob_key: null,
          telemetry: {
            quality_profile: 'high',
            processing_mode: 'stream_copy',
            fallback_reason: null,
            source: { codec: 'pcm', container: 'wav', bitrate_kbps: 64, bitrate_mode: 'cbr', sample_rate_hz: 8000, channels: 1, size_bytes: wavBuf.byteLength, is_lossless: true },
            saved_file: null,
          },
          saved_at: Date.now(),
          byte_size: wavBuf.byteLength,
          integrity_sha256: 'legacy-sha',
        });

        await new Promise((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
        return { dbName, navigatorOnLine: navigator.onLine };
      })()
    `);
    console.log('SEEDED:', JSON.stringify(seeded));

    // Now turn the ImageX server COMPLETELY OFFLINE while Chrome keeps Wi-Fi ON (navigator.onLine === true)
    serverOffline = true;
    console.log('SERVER_STATE: OFFLINE (all /api/* sockets destroyed, navigator.onLine stays true)');

    await cdp.send('Page.reload', { ignoreCache: true });
    await sleep(3000);

    const playAttempt = await cdp.eval(`
      (async () => {
        const clickTrackRow = () => {
          const nodes = Array.from(document.querySelectorAll('button, span, p, div, h3, h4')).filter((el) => {
            const txt = (el.textContent || '').trim();
            if (txt !== 'Legacy Offline Track') return false;
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          });
          for (const node of nodes) {
            const btn = node.closest('button') || node.closest('[role="button"]') || node;
            btn.click();
            return { clicked: true, tag: btn.tagName, cls: (btn.className || '').toString().slice(0, 60) };
          }
          return null;
        };
        const direct = clickTrackRow();
        if (direct) return { ...direct, step: 'direct' };
        const clickTab = (needle) => {
          const btns = Array.from(document.querySelectorAll('button, a'));
          for (const b of btns) {
            if ((b.textContent || '').trim().toLowerCase() === needle.toLowerCase()) {
              const r = b.getBoundingClientRect();
              if (r.width > 0 && r.height > 0) { b.click(); return true; }
            }
          }
          return false;
        };
        for (const tab of ['Offline', 'Biblioteca', 'Library', 'Baixadas', 'Downloads']) {
          if (clickTab(tab)) {
            await new Promise((r) => setTimeout(r, 800));
            const hit = clickTrackRow();
            if (hit) return { ...hit, step: tab };
          }
        }
        return { clicked: false, bodySample: (document.body.innerText || '').slice(0, 500) };
      })()
    `);
    console.log('PLAY_ATTEMPT:', JSON.stringify(playAttempt));
    await sleep(1800);

    const report = await cdp.eval(`
      (() => {
        const audios = Array.from(document.querySelectorAll('audio')).map((a) => ({
          src: (a.getAttribute('src') || '').slice(0, 48),
          paused: a.paused,
          readyState: a.readyState,
        }));
        const liveMeta = navigator.mediaSession && navigator.mediaSession.metadata;
        return {
          navigatorOnLine: navigator.onLine,
          audios,
          liveMeta: liveMeta ? { title: liveMeta.title, artist: liveMeta.artist, artworkCount: (liveMeta.artwork || []).length } : null,
          pageErrors: window.__PAGE_ERRORS__ || [],
          brokenImgs: Array.from(document.querySelectorAll('img')).filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.src),
          metaLog: window.__MEDIA_META_LOG__ || [],
        };
      })()
    `);
    console.log('AUDIOS:', JSON.stringify(report.audios));
    console.log('LIVE_META:', JSON.stringify(report.liveMeta));

    console.log('NAVIGATOR_ONLINE:', report.navigatorOnLine);
    console.log('PAGE_ERRORS:', JSON.stringify(report.pageErrors));
    console.log('BROKEN_IMGS:', JSON.stringify(report.brokenImgs));
    console.log('MEDIA_META_LOG_COUNT:', report.metaLog.length);
    for (let i = 0; i < report.metaLog.length; i += 1) {
      const m = report.metaLog[i];
      if (!m) continue;
      const summary = (m.artwork || []).map((a) => ({
        prefix: a.src.slice(0, 36),
        len: a.src.length,
        type: a.type,
        hasSizes: a.hasSizes,
      }));
      console.log(`  META[${i}]: title=${JSON.stringify(m.title)} artist=${JSON.stringify(m.artist)} artwork=${JSON.stringify(summary)}`);
    }

    if (!playAttempt.clicked) {
      throw new Error('Could not find/click seeded Legacy Offline Track in UI');
    }
    if (report.pageErrors.length > 0) {
      throw new Error('Uncaught page errors: ' + JSON.stringify(report.pageErrors));
    }
    if (report.brokenImgs.length > 0) {
      throw new Error('Broken images found: ' + JSON.stringify(report.brokenImgs));
    }

    const withArt = report.metaLog.filter(
      (m) => m && m.title === 'Legacy Offline Track' && Array.isArray(m.artwork) && m.artwork.length > 0,
    );
    if (withArt.length === 0) {
      throw new Error('MediaMetadata never received artwork for Legacy Offline Track!');
    }
    const art0 = withArt[withArt.length - 1].artwork[0];
    if (!art0.src.startsWith('data:image/jpeg;base64,')) {
      throw new Error('Expected data:image/jpeg;base64,... artwork, got: ' + art0.src.slice(0, 80));
    }
    if (art0.hasSizes) {
      throw new Error('Expected sizes omitted on data: URL, got: ' + JSON.stringify(art0));
    }
    for (const m of report.metaLog) {
      if (!m) continue;
      for (const a of m.artwork || []) {
        if (a.src.startsWith('/api/music/')) {
          throw new Error('Forbidden raw /api/music/ URL reached MediaMetadata: ' + a.src);
        }
      }
    }

    console.log('\nLIVE_CHROME_E2E_VERDICT: PASS (Wi-Fi ON + Server OFFLINE + Legacy Offline Track -> MediaMetadata received data:image/jpeg artwork without sizes, 0 page errors, 0 broken images!)');
  } finally {
    if (cdp) cdp.close();
    try { chrome.kill(); } catch {}
    server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error('LIVE_CHROME_E2E_VERDICT: FAIL ->', err && err.stack ? err.stack : err);
  process.exit(1);
});
