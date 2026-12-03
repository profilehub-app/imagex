/**
 * Unit tests for Phase 6 (U3): Zero-dependency .m3u / .m3u8 / .csv playlist parser.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PARSER_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'services', 'musicPlaylistParser.ts');
const src = fs.readFileSync(PARSER_PATH, 'utf8');

// Verify hard limits & exports in musicPlaylistParser.ts
assert.ok(src.includes('MAX_PLAYLIST_FILE_BYTES = 5 * 1024 * 1024'));
assert.ok(src.includes('MAX_PLAYLIST_ROWS = 2000'));
for (const sym of ['export function parseM3uPlaylist', 'export function parseCsvPlaylist', 'export function parsePlaylistText']) {
  assert.ok(src.includes(sym), `Missing export in musicPlaylistParser.ts: ${sym}`);
}

// Execute stripped pure logic via TypeScript compiler transpileModule (no external deps)
const ts = require(path.join(ROOT, 'frontend-mobile-preview', 'node_modules', 'typescript'));
const compiled = ts.transpileModule(src, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
});
const mod = { exports: {} };
new Function('exports', 'require', 'module', compiled.outputText)(mod.exports, require, mod);
const { parsePlaylistText, MAX_PLAYLIST_ROWS } = mod.exports;

// 1. M3U8 parsing with EXTINF duration & Artist - Title split
const m3uSample = [
  '#EXTM3U',
  '#EXTINF:245,Michael Jackson - Chicago',
  'C:\\Music\\02 - Chicago.flac',
  '#EXTINF:253,Michael Jackson - Chicago (Original Version)',
  'C:\\Music\\10 - Chicago (Original Version).flac',
].join('\n');
const m3uRes = parsePlaylistText('xscape.m3u8', m3uSample);
assert.strictEqual(m3uRes.format, 'm3u');
assert.strictEqual(m3uRes.rows.length, 2);
assert.strictEqual(m3uRes.rows[0].artist, 'Michael Jackson');
assert.strictEqual(m3uRes.rows[0].title, 'Chicago');
assert.strictEqual(m3uRes.rows[0].duration_ms, 245000);
assert.strictEqual(m3uRes.rows[1].title, 'Chicago (Original Version)');

// 2. CSV comma-delimited with RFC-4180 quotes
const csvComma = [
  'Track Name,Artist Name,Album Name,Duration (ms)',
  '"Love Never Felt So Good","Michael Jackson, Justin Timberlake","XSCAPE",246000',
  '"Chicago","Michael Jackson","XSCAPE",4:05',
].join('\n');
const csvRes = parsePlaylistText('export.csv', csvComma);
assert.strictEqual(csvRes.format, 'csv');
assert.strictEqual(csvRes.rows.length, 2);
assert.strictEqual(csvRes.rows[0].artist, 'Michael Jackson, Justin Timberlake');
assert.strictEqual(csvRes.rows[1].duration_ms, 245000);

// 3. CSV semicolon-delimited
const csvSemi = 'Title;Artist;Duration\nSlave to the Rhythm;Michael Jackson;255\n';
const semiRes = parsePlaylistText('pt_export.csv', csvSemi);
assert.strictEqual(semiRes.rows.length, 1);
assert.strictEqual(semiRes.rows[0].title, 'Slave to the Rhythm');
assert.strictEqual(semiRes.rows[0].duration_ms, 255000);

// 4. Hard 2,000-row cap sets truncated=true
const hugeLines = ['#EXTM3U'];
for (let i = 1; i <= MAX_PLAYLIST_ROWS + 25; i++) {
  hugeLines.push(`#EXTINF:180,Artist - Track ${i}`);
  hugeLines.push(`track_${i}.mp3`);
}
const capped = parsePlaylistText('huge.m3u', hugeLines.join('\n'));
assert.strictEqual(capped.rows.length, MAX_PLAYLIST_ROWS);
assert.strictEqual(capped.truncated, true);

console.log('PASS: test_music_playlist_parser_unit.cjs (M3U8, CSV comma/semicolon, RFC-4180 quotes & 2000-row cap verified)');
