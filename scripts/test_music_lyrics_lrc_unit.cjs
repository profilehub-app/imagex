/**
 * Phase 11 (U7) Unit Tests: LRC Parser, Sync Binary Search, Snippet Search, IDB v4 & Stage/m4b/Presave.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ts = require(path.resolve(__dirname, '../frontend-mobile-preview/node_modules/typescript'));

function readRepo(relPath) {
  return fs.readFileSync(path.resolve(__dirname, '..', relPath), 'utf8');
}

function loadTs(relPath) {
  const src = readRepo(relPath);
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.React,
    },
  });
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', transpiled.outputText);
  fn(mod.exports, () => ({}), mod);
  return mod.exports;
}

const lyricsMod = loadTs('frontend-mobile-preview/src/services/musicLyricsService.ts');
const presaveMod = loadTs('frontend-mobile-preview/src/components/music/hub/screens/MusicPresave.tsx');

// 1. LRC Parsing (multi-timestamp + offset + plain fallback)
const lrc = `
[ar:IMAGEX]
[offset:250]
[00:01.00]First verse line
[00:04.50][00:12.00]Repeated chorus
`;
const parsed = lyricsMod.parseLrcText(lrc);
assert.strictEqual(parsed.synced, true);
assert.strictEqual(parsed.format, 'lrc');
assert.strictEqual(parsed.lines.length, 3);
assert.deepStrictEqual(parsed.lines[0], { start_ms: 750, text: 'First verse line' });
assert.deepStrictEqual(parsed.lines[1], { start_ms: 4250, text: 'Repeated chorus' });
assert.deepStrictEqual(parsed.lines[2], { start_ms: 11750, text: 'Repeated chorus' });

// 2. O(log N) binary search active line lookup
assert.strictEqual(lyricsMod.findActiveLyricIndex(parsed.lines, 500), -1);
assert.strictEqual(lyricsMod.findActiveLyricIndex(parsed.lines, 750), 0);
assert.strictEqual(lyricsMod.findActiveLyricIndex(parsed.lines, 4249), 0);
assert.strictEqual(lyricsMod.findActiveLyricIndex(parsed.lines, 4250), 1);
assert.strictEqual(lyricsMod.findActiveLyricIndex(parsed.lines, 15000), 2);

const plain = lyricsMod.parseLrcText('Line A\nLine B');
assert.strictEqual(plain.synced, false);
assert.strictEqual(lyricsMod.findActiveLyricIndex(plain.lines, 2000), -1);

// 3. Lyrics snippet search for MusicSearch (`Letra: "…"`)
assert.strictEqual(
  lyricsMod.findLyricsMatchSnippet(parsed.plain_text, 'chorus'),
  'Repeated chorus',
);
assert.strictEqual(lyricsMod.findLyricsMatchSnippet(parsed.plain_text, 'ab'), null);

// 4. Presave countdown math
const now = Date.parse('2026-08-01T00:00:00Z');
assert.strictEqual(presaveMod.formatReleaseCountdown('2026-08-04', now), '3d 0h');
assert.strictEqual(presaveMod.formatReleaseCountdown('2026-07-30', now), '0d');

// 5. IDB v4 schema & §0.2 critical guard (ALL v4 helpers MUST sit ABOVE removeOfflineTrack)
const dbSrc = readRepo('frontend-mobile-preview/src/services/musicOfflineDb.ts');
const dbVerMatch = dbSrc.match(/MUSIC_OFFLINE_DB_VERSION\s*=\s*(\d+)/);
assert(dbVerMatch && Number(dbVerMatch[1]) >= 4, 'IDB version must be >= 4');
const removeIdx = dbSrc.indexOf('export async function removeOfflineTrack');
assert(removeIdx > 0, 'removeOfflineTrack must exist');
for (const sym of [
  'putLyricsCache',
  'putAudiobook',
  'putAudiobookBookmark',
  'putPresavedRelease',
]) {
  const pos = dbSrc.indexOf(`export async function ${sym}`);
  assert(pos > 0 && pos < removeIdx, `${sym} MUST be declared ABOVE removeOfflineTrack (§0.2 guard)`);
}

// 6. Lyrics view, Immersive Stage, .m4b imports & Search snippet contracts
const lyricsViewSrc = readRepo('frontend-mobile-preview/src/components/music/player/MusicLyricsView.tsx');
assert(lyricsViewSrc.includes('fixed inset-0 z-50'), 'Immersive stage must cover full viewport via fixed inset-0');
assert(lyricsViewSrc.includes('getMusicAnalyserNode'), 'Immersive stage must wire optional AnalyserNode spectrum');
assert(lyricsViewSrc.includes('resyncPill'), 'Lyrics view must show Sincronizar pill on manual scroll');

const importsSrc = readRepo('frontend-mobile-preview/src/components/music/hub/screens/MusicImports.tsx');
assert(importsSrc.includes(".endsWith('.m4b')") && importsSrc.includes('fetchTrackChaptersApi'), 'Imports must handle .m4b chapter extraction');

const searchSrc = readRepo('frontend-mobile-preview/src/components/music/hub/screens/MusicSearch.tsx');
assert(searchSrc.includes('lyricsSnippetBySongId') && searchSrc.includes('searchMatchPrefix'), 'Search must display Letra: "..." subline');

const homeSrc = readRepo('frontend-mobile-preview/src/components/music/hub/screens/MusicHome.tsx');
assert(homeSrc.includes('Object.keys(presavedReleases).length > 0'), 'Home pre-save shelf must be strictly conditional');

console.log('PASS: test_music_lyrics_lrc_unit.cjs (LRC, binary search, IDB v4 guard, Immersive Stage & m4b verified)');
