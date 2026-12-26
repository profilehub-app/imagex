/**
 * Unit tests for photoOfflineDb resilience:
 * - Retry-After parsing (numeric seconds & HTTP-date, clamped 500..30000ms)
 * - HTML error pages ignored by readErrorDetail so proxy 502 stays distinguishable
 * - Pacing, shared backpressure, audio-turn ordering, and photo-0 pause invariant
 * - Bilingual diagnostic messages (pt-BR & en-US)
 *
 * Run with: node --test scripts/test_photo_offline_resilience_unit.cjs
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const repoRoot = path.resolve(__dirname, '..');
const frontendRoot = path.join(repoRoot, 'frontend-mobile-preview');

function loadEsbuild() {
  return require(path.join(frontendRoot, 'node_modules', 'esbuild', 'lib', 'main.js'));
}

async function bundlePhotoOfflineDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imagex-photo-resilience-'));
  const outfile = path.join(tmpDir, 'photoOfflineDb.mjs');
  const esbuild = loadEsbuild();
  await esbuild.build({
    entryPoints: [path.join(frontendRoot, 'src', 'services', 'photoOfflineDb.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node18',
    outfile,
  });
  return { mod: await import(pathToFileURL(outfile).href), tmpDir };
}

test('parseRetryAfterMs handles numeric seconds, HTTP-date, clamping, and invalid input', async () => {
  const { mod, tmpDir } = await bundlePhotoOfflineDb();
  try {
    const now = Date.parse('2026-12-26T12:00:00Z');
    assert.equal(mod.parseRetryAfterMs('3', now), 3000);
    assert.equal(mod.parseRetryAfterMs('0', now), 500); // min clamp
    assert.equal(mod.parseRetryAfterMs('120', now), 30_000); // max clamp
    assert.equal(mod.parseRetryAfterMs('Sat, 26 Dec 2026 12:00:07 GMT', now), 7000);
    assert.equal(mod.parseRetryAfterMs('Sat, 26 Dec 2026 11:59:50 GMT', now), 500); // past -> min clamp
    assert.equal(mod.parseRetryAfterMs('not-a-date', now), null);
    assert.equal(mod.parseRetryAfterMs('', now), null);
    assert.equal(mod.parseRetryAfterMs(null, now), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('photoOfflineDb source enforces backoff, HTML detail guard, pacing before audio gate, photo-0 pause, and bilingual copy', () => {
  const src = fs.readFileSync(
    path.join(frontendRoot, 'src', 'services', 'photoOfflineDb.ts'),
    'utf8',
  );

  // Extended backoff delays (no multiplicative short spam)
  assert.match(src, /OFFLINE_FETCH_RETRY_DELAYS_MS\s*=\s*\[1000,\s*2500,\s*5000,\s*9000\]/);
  // Tailscale HTML 502 markup ignored
  assert.match(src, /\^<!doctype\\b\|\^<html\\b/);
  // Pacing and cooldown appear BEFORE waitForOfflinePhotoTurn inside runPhotoTaskLoop
  const loopSrc = src.slice(src.indexOf('async function runPhotoTaskLoop'));
  const pacingIdx = loopSrc.indexOf('LARGE_ALBUM_PACING_THRESHOLD');
  const cooldownIdx = loopSrc.indexOf('task.hostCooldownUntil - Date.now()');
  const turnIdx = loopSrc.indexOf('await waitForOfflinePhotoTurn(');
  assert.ok(pacingIdx > 0 && cooldownIdx > 0 && turnIdx > 0);
  assert.ok(cooldownIdx < turnIdx, 'hostCooldownUntil check must run before waitForOfflinePhotoTurn');
  // Photo-0 transient failure keeps manifest and pauses (no images.some(Boolean) gate)
  assert.match(
    src,
    /if\s*\(\(!isPermanentFailure\s*&&\s*task\.manifest\)\s*\|\|\s*\(isSafeModePause\s*&&\s*task\.saved\s*>\s*0\)\)\s*\{\s*task\.status\s*=\s*'paused';/,
  );
  assert.doesNotMatch(src, /task\.images\.some\(Boolean\)/);
  // Bilingual copy for 429 / 503-504 / 502 proxy drop
  assert.match(src, /HTTP 429/);
  assert.match(src, /proxy\/Tailscale/);
  assert.match(src, /mantidas/);
  assert.match(src, /kept/);

  // C1 regression guard: sibling AbortError must NOT wipe manifest/images when firstError exists
  assert.match(src, /firstError\s*!==\s*null\s*&&\s*\(err as \{ name\?: string \}\)\?\.name\s*===\s*'AbortError'/);
});

async function withMockedBrowserEnv(fn) {
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;
  const origImage = globalThis.Image;
  const origCreateObj = URL.createObjectURL;
  const origRevokeObj = URL.revokeObjectURL;

  const fastSetTimeout = (cb, _ms, ...args) => setTimeout(cb, 0, ...args);
  globalThis.window = {
    setTimeout: fastSetTimeout,
    clearTimeout,
    dispatchEvent() {},
    addEventListener() {},
    removeEventListener() {},
    location: { origin: 'http://127.0.0.1:8000', href: 'http://127.0.0.1:8000/' },
  };
  globalThis.Image = class MockImage {
    constructor() {
      this.naturalWidth = 10;
      this.naturalHeight = 10;
      this.src = '';
    }
    decode() {
      return Promise.resolve();
    }
  };
  URL.createObjectURL = () => 'blob:mock/photo';
  URL.revokeObjectURL = () => {};

  try {
    await fn();
  } finally {
    globalThis.window = origWindow;
    globalThis.fetch = origFetch;
    globalThis.Image = origImage;
    URL.createObjectURL = origCreateObj;
    URL.revokeObjectURL = origRevokeObj;
  }
}

async function waitForTaskDone(mod, id, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const snap = mod.getOfflinePhotoSaveTask(id);
    if (snap && (snap.status === 'paused' || snap.status === 'failed' || snap.status === 'cancelled' || snap.status === 'completed')) {
      return snap;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for photo task ${id}`);
}

test('runtime 2-worker transient 429 pauses preserving downloaded photo (C1/L5)', async () => {
  const { mod, tmpDir } = await bundlePhotoOfflineDb();
  try {
    await withMockedBrowserEnv(async () => {
      const p0 = 'a'.repeat(64);
      const p1 = 'b'.repeat(64);
      const p2 = 'c'.repeat(64);
      const rev = '1'.repeat(64);
      const bytes = new Uint8Array([
        137, 80, 78, 71, 13, 10, 26, 10,
        0, 0, 0, 13, 73, 72, 68, 82,
        0, 0, 0, 1, 0, 0, 0, 1,
      ]);

      globalThis.fetch = async (url, init) => {
        const s = String(url);
        if (s.endsWith('/offline')) {
          return new Response(
            JSON.stringify({
              id: 'alb-c1',
              title: 'C1 Test Album',
              revision: rev,
              coverIndex: 0,
              isNsfw: false,
              photos: [
                { id: p0, title: '0' },
                { id: p1, title: '1' },
                { id: p2, title: '2' },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (s.includes(p0)) {
          return new Response(bytes, { status: 200, headers: { 'Content-Type': 'image/png' } });
        }
        if (s.includes(p1)) {
          return new Response(
            JSON.stringify({ detail: 'offline_photo_origin_rate_limited' }),
            { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } },
          );
        }
        // Keep worker 1 suspended until sibling abort fires (real C1 race condition)
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Offline save aborted', 'AbortError'));
          }, { once: true });
        });
      };

      mod.startOfflinePhotoSave('alb-c1', { title: 'C1 Test Album', photoCount: 3 });
      const snap = await waitForTaskDone(mod, 'alb-c1');
      assert.equal(snap.status, 'paused');
      assert.equal(snap.saved, 1);
      assert.equal(snap.errorStatus, 429);
      assert.match(snap.errorMessage || '', /HTTP 429/);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runtime plain-text non-HTML 502 Bad Gateway maps to proxy/Tailscale message (L7)', async () => {
  const { mod, tmpDir } = await bundlePhotoOfflineDb();
  try {
    await withMockedBrowserEnv(async () => {
      const p0 = 'd'.repeat(64);
      const rev = '2'.repeat(64);

      globalThis.fetch = async (url) => {
        const s = String(url);
        if (s.endsWith('/offline')) {
          return new Response(
            JSON.stringify({
              id: 'alb-l7',
              title: 'L7 Test Album',
              revision: rev,
              coverIndex: 0,
              isNsfw: false,
              photos: [{ id: p0, title: '0' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('502 Bad Gateway', {
          status: 502,
          headers: { 'Content-Type': 'text/plain' },
        });
      };

      mod.startOfflinePhotoSave('alb-l7', { title: 'L7 Test Album', photoCount: 1 });
      const snap = await waitForTaskDone(mod, 'alb-l7');
      assert.equal(snap.status, 'paused');
      assert.equal(snap.saved, 0);
      assert.equal(snap.errorStatus, 502);
      assert.match(snap.errorMessage || '', /proxy\/Tailscale/);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
