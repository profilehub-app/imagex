/**
 * Regression tests for offline album download concurrency vs Music Hub reconnect URLs.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'frontend-mobile-preview', 'src');

function readSrc(rel) {
  return fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n');
}

function loadResilience() {
  const ts = require(path.join(ROOT, 'frontend-mobile-preview', 'node_modules', 'typescript'));
  const code = ts.transpileModule(readSrc('services/musicPlaybackResilience.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  new Function('exports', 'require', 'module', code)(mod.exports, (id) => {
    if (id === './musicCatalogApi') return {};
    return require(id);
  }, mod);
  return mod.exports;
}

test('appendCacheBustParam distinguishes soft refresh=1 from manual hard=1 and clears stale hard', () => {
  const { appendCacheBustParam } = loadResilience();

  const softAuto = appendCacheBustParam('/api/music/stream/lhg9bYNLvOg', 2, 1797797657822, true, false);
  assert.equal(softAuto, '/api/music/stream/lhg9bYNLvOg?_r=1797797657822_2&refresh=1');

  const defaultSoft = appendCacheBustParam('/api/music/stream/lhg9bYNLvOg', 2, 1797797657822, true);
  assert.equal(defaultSoft, '/api/music/stream/lhg9bYNLvOg?_r=1797797657822_2&refresh=1');

  const manualHard = appendCacheBustParam('/api/music/stream/lhg9bYNLvOg', 1, 1797797657999, true, true);
  assert.equal(manualHard, '/api/music/stream/lhg9bYNLvOg?_r=1797797657999_1&refresh=1&hard=1');

  const clearedHard = appendCacheBustParam(manualHard, 1, 1797797658000, false, false);
  assert.equal(clearedHard, '/api/music/stream/lhg9bYNLvOg?_r=1797797658000_1');
});

test('photoOfflineDb reserves HTTP/1.1 connection headroom for audio streaming and SSE', () => {
  const src = readSrc('services/photoOfflineDb.ts');
  const m = src.match(/const OFFLINE_DOWNLOAD_CONCURRENCY\s*=\s*(\d+);/);
  assert.ok(m, 'OFFLINE_DOWNLOAD_CONCURRENCY constant must be defined');
  const concurrency = Number(m[1]);
  assert.ok(concurrency >= 1 && concurrency <= 2, `Expected concurrency 1..2, got ${concurrency}`);
});

test('MusicAudioEngine only sends hard=1 on manual retries', () => {
  const src = readSrc('components/music/player/MusicAudioEngine.tsx');
  assert.ok(
    src.includes("appendCacheBustParam(freshPath, attempt, Date.now(), forceRefresh, reason === 'manual')"),
    'executeRemoteReconnectRef must pass reason === manual as hardRefresh flag',
  );
});
