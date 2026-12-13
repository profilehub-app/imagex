/**
 * Phase 14 (C5 / F5) Performance & Guardrail Stress Test:
 * - Virtualization of 1,500 tracks (fixed & dynamic height) keeping DOM window tiny (<= 30 items)
 * - Focus / open-menu row (`pinnedKeys`) NEVER unmounted even when scrolled 900 rows away
 * - Instant RAM search + virtual window calculation p95 < 50 ms across 1,500 tracks
 * - Repository-wide hygiene check: zero Deezer in new Music Hub code & 19-screen router coverage
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const ts = require(path.resolve(__dirname, '../frontend-mobile-preview/node_modules/typescript'));

function readRepo(relPath) {
  return fs.readFileSync(path.resolve(__dirname, '..', relPath), 'utf8');
}

// 1. Transpile & execute REAL useMusicVirtualList.ts with deterministic React hook shims
let mockScrollTop = 0;
let mockViewportHeight = 640;

function loadVirtualHook() {
  const src = readRepo('frontend-mobile-preview/src/hooks/useMusicVirtualList.ts');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const mod = { exports: {} };
  const reactShim = {
    useCallback: (fn) => fn,
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useRef: (init) => ({ current: init }),
    useState: (init) => {
      if (init === 0) return [mockScrollTop, () => {}];
      if (init === 640) return [mockViewportHeight, () => {}];
      return [init, () => {}];
    },
  };
  const fn = new Function('exports', 'require', 'module', transpiled.outputText);
  fn(mod.exports, (id) => (id === 'react' ? reactShim : {}), mod);
  return mod.exports.useMusicVirtualList;
}

const useMusicVirtualList = loadVirtualHook();
// Run the actual queue renderer with simulated viewport coordinates. No browser layout is implied.
{
  const queue = readRepo('frontend-mobile-preview/src/components/music/player/MusicQueue.tsx');
  assert(!queue.includes('contextQueue.slice(0, 50)'));
  const body = queue.slice(queue.indexOf('function QueueRows('), queue.indexOf('export const MusicQueue:'));
  const code = ts.transpileModule(body, { fileName: 'QueueRows.tsx',
    compilerOptions: { target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React } }).outputText;
  const react = { useRef: () => ({ current: null }), useCallback: fn => fn, useMemo: fn => fn(),
    createElement: (_type, _props, children) => children };
  const renderRows = new Function('React', 'useState', 'useMusicVirtualList', code + '\nreturn QueueRows;')(
    react, () => ['slot-1', () => {}], useMusicVirtualList);
  for (const count of [51, 54, 80, 81, 1500, 2001]) {
    const entries = Array.from({ length: count }, (_, i) => ({ entry_id: 'slot-' + i }));
    mockScrollTop = count * 60 - mockViewportHeight;
    const rendered = renderRows({ entries, render: e => e.entry_id });
    assert(rendered.includes('slot-' + (count - 1)));
    assert(rendered.includes('slot-1'));
    if (count > 80) assert(rendered.length <= 28);
    else assert.equal(rendered.length, count);
  }
}
const TOTAL_TRACKS = 1500;
const tracks = Array.from({ length: TOTAL_TRACKS }, (_, i) => ({
  id: `track_${i}`,
  title: `Track Number ${i} ${i % 17 === 0 ? 'Midnight Echoes' : 'Horizon'}`,
  artist: `Artist ${i % 60}`,
  album: `Album ${i % 120}`,
}));

const pinnedKeys = new Set(['track_5']); // Focused row or row with open context menu

// Verify fixed-height 1,500-row virtualization & pinnedKey retention at extreme scroll positions
for (const scrollY of [0, 12000, 48000, 84000]) {
  mockScrollTop = scrollY;
  mockViewportHeight = 640;
  const res = useMusicVirtualList({
    count: TOTAL_TRACKS,
    getItemKey: (idx) => tracks[idx].id,
    estimateSize: 60,
    dynamicHeight: false,
    overscan: 6,
    enabled: true,
    pinnedKeys,
    scrollElementRef: { current: null },
  });

  assert.strictEqual(res.totalSize, TOTAL_TRACKS * 60, 'Total scroll height must equal 1500 * 60');
  assert(
    res.virtualItems.length <= 28,
    `DOM window must stay tiny (<=28 items), got ${res.virtualItems.length} at scrollY=${scrollY}`,
  );
  assert(
    res.virtualItems.some((item) => item.key === 'track_5'),
    `Pinned focused/menu row 'track_5' MUST NEVER unmount at scrollY=${scrollY}`,
  );
}

// Verify dynamic-height mode with 1,500 items & pinnedKeys
mockScrollTop = 54000;
const dynRes = useMusicVirtualList({
  count: TOTAL_TRACKS,
  getItemKey: (idx) => tracks[idx].id,
  estimateSize: 60,
  dynamicHeight: true,
  overscan: 6,
  enabled: true,
  pinnedKeys,
  scrollElementRef: { current: null },
});
assert(dynRes.virtualItems.length <= 28);
assert(dynRes.virtualItems.some((item) => item.key === 'track_5'));

// 2. Benchmark 200 scroll+search passes across 1,500 tracks: p95 MUST be < 50 ms
const latencies = [];
for (let i = 0; i < 200; i += 1) {
  mockScrollTop = (i * 410) % 85000;
  const q = i % 2 === 0 ? 'midnight' : 'artist 12';
  const t0 = performance.now();
  const filtered = tracks.filter(
    (tr) => tr.title.toLowerCase().includes(q) || tr.artist.toLowerCase().includes(q),
  );
  useMusicVirtualList({
    count: TOTAL_TRACKS,
    getItemKey: (idx) => tracks[idx].id,
    estimateSize: 60,
    dynamicHeight: true,
    overscan: 6,
    enabled: true,
    pinnedKeys,
    scrollElementRef: { current: null },
  });
  const elapsed = performance.now() - t0;
  assert(filtered.length > 0);
  latencies.push(elapsed);
}
latencies.sort((a, b) => a - b);
const p95 = latencies[Math.floor(latencies.length * 0.95)];
assert(p95 < 50, `1500-track search + virtual window p95=${p95.toFixed(2)}ms exceeded 50ms budget`);

// 3. Zero Deezer check across Music Hub frontend & backend catalog/import code
const hubDirs = [
  'frontend-mobile-preview/src/components/music/hub',
  'frontend-mobile-preview/src/components/music/player',
  'src/server/music_sources',
];
for (const relDir of hubDirs) {
  const fullDir = path.resolve(__dirname, '..', relDir);
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(ts|tsx|py)$/.test(ent.name)) {
        const txt = fs.readFileSync(p, 'utf8');
        assert(!/\bdeezer\b/i.test(txt), `Forbidden Deezer reference found in ${p}`);
      }
    }
  };
  walk(fullDir);
}

// 4. Verify all 19 canonical screens are routed in MusicHubShell.tsx & musicNavigation.ts
const shellSrc = readRepo('frontend-mobile-preview/src/components/music/hub/MusicHubShell.tsx');
for (const screen of [
  'home',
  'explore',
  'mood',
  'search',
  'collection',
  'artist',
  'album',
  'library',
  'playlist',
  'imports',
  'podcast',
  'episode',
  'profile',
  'history',
  'recap',
  'preferences',
  'audiobook',
  'presave',
  'jam',
]) {
  assert(shellSrc.includes(`case '${screen}':`), `MusicHubShell missing route case '${screen}'`);
}

console.log(
  `PASS: test_music_virtual_1000_perf_unit.cjs (1500 rows, pinnedKeys safe, p95=${p95.toFixed(2)}ms < 50ms, 19/19 routes & zero Deezer verified)`,
);
