/**
 * Unit tests for Phase 1 (C1): Music Catalog v1 TypeScript mirror & shared JSON fixture contract.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const FIXTURE_PATH = path.join(ROOT, 'tests', 'fixtures', 'music_catalog_v1', 'all_variants.json');
const TS_TYPES_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'types', 'musicCatalog.ts');

const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
const tsSource = fs.readFileSync(TS_TYPES_PATH, 'utf8');

// 1. Verify TypeScript contract exports all required types and type guards
const requiredSymbols = [
  'export type Filter =',
  'export type Kind =',
  'export type ArtistSection =',
  'export type Op =',
  'export interface Ref<',
  'export interface Art {',
  'export interface Credit {',
  'export interface Card<',
  'export interface Song extends',
  'export interface Album extends',
  'export type Artist =',
  'export interface Playlist extends',
  'export type Mood =',
  'export interface Podcast extends',
  'export interface Episode extends',
  'export interface PodcastDetail {',
  'export interface Page<T>',
  'export interface Shelf {',
  'export interface ArtistDetail {',
  'export interface AlbumRow extends ManifestFields {',
  'export interface Entry extends ManifestFields {',
  'export interface AlbumDetail {',
  'export interface PlaylistDetail {',
  'export interface Descriptor {',
  'export interface MediaAccess {',
  'export interface Issue {',
  'export interface Result<T>',
  'export function refKey(',
  'export function isSong(',
  'export function isAlbum(',
  'export function isArtist(',
  'export function isPlaylist(',
  'export function isMood(',
  'export function isPodcast(',
  'export function isEpisode(',
  'unavailable_reason?: string | null;',
];

for (const sym of requiredSymbols) {
  assert.ok(tsSource.includes(sym), `Missing symbol in musicCatalog.ts: ${sym}`);
}

// 2. Mirror runtime guards and validate shared fixture payloads
function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function assertResultEnvelope(res, label) {
  assert.strictEqual(res.schema_version, 1, `${label}: schema_version must be 1`);
  assert.strictEqual(typeof res.partial, 'boolean', `${label}: partial must be boolean`);
  assert.ok(Array.isArray(res.issues), `${label}: issues must be array`);
  assert.strictEqual(typeof res.fetched_at, 'string', `${label}: fetched_at must be string`);
  assert.ok(res.freshness === 'fresh' || res.freshness === 'stale', `${label}: invalid freshness`);
  assert.ok(hasOwn(res, 'data'), `${label}: missing data`);
}

function assertRef(ref, expectedKind) {
  assert.strictEqual(typeof ref.provider, 'string');
  assert.strictEqual(typeof ref.id, 'string');
  assert.strictEqual(ref.kind, expectedKind);
}

// Validate all top-level envelopes in all_variants.json
for (const key of [
  'providers',
  'feed',
  'search',
  'artist_detail',
  'album_detail',
  'playlist_detail',
  'podcast_detail',
  'radio',
  'media_access',
]) {
  assert.ok(hasOwn(fixture, key), `Fixture missing section: ${key}`);
  assertResultEnvelope(fixture[key], key);
}

// Validate Feed contains all 7 discriminated kinds and preserves null keys
const feedItems = fixture.feed.data.items[0].items;
const kinds = feedItems.map((i) => i.ref.kind);
assert.deepStrictEqual(kinds, ['song', 'song', 'album', 'artist', 'playlist', 'mood', 'podcast', 'episode']);

const unavailableSong = feedItems[1];
assertRef(unavailableSong.ref, 'song');
assert.strictEqual(unavailableSong.available, false);
assert.strictEqual(unavailableSong.can_stream, false);
assert.strictEqual(unavailableSong.can_save_offline, false);
assert.strictEqual(unavailableSong.can_export, false);
for (const nullableKey of ['art', 'album', 'duration_ms', 'explicit']) {
  assert.ok(hasOwn(unavailableSong, nullableKey), `Song must keep null key ${nullableKey}`);
  assert.strictEqual(unavailableSong[nullableKey], null);
}

// Validate Search homonymous IDs across distinct providers
const [sA, sB] = fixture.search.data.items;
assert.strictEqual(sA.ref.id, sB.ref.id);
assert.notStrictEqual(sA.ref.provider, sB.ref.provider);

// Validate AlbumDetail XSCAPE Deluxe reference
const albumDetail = fixture.album_detail.data;
assert.strictEqual(albumDetail.album.edition_label, 'Deluxe');
assert.strictEqual(albumDetail.alternate_editions.length, 1);
assert.deepStrictEqual(
  albumDetail.tracks.items.map((r) => r.track_number),
  [2, 10, 17],
);
assert.strictEqual(albumDetail.tracks.items[1].song.version_tag, 'Original Version');
assert.strictEqual(albumDetail.tracks.items[2].song.featuring[0].name, 'Justin Timberlake');

// Validate PlaylistDetail duplicate occurrences preserve distinct entry_id & position
const plEntries = fixture.playlist_detail.data.entries.items;
assert.strictEqual(plEntries[0].song.ref.id, plEntries[1].song.ref.id);
assert.notStrictEqual(plEntries[0].entry_id, plEntries[1].entry_id);
assert.deepStrictEqual(
  plEntries.map((e) => e.position),
  [1, 3],
);

// Validate PodcastDetail chapters & nullable fields
const ep = fixture.podcast_detail.data.episodes.items[0];
assertRef(ep.ref, 'episode');
assertRef(ep.podcast, 'podcast');
assert.strictEqual(ep.chapters.length, 2);
assert.strictEqual(ep.explicit, null);

// Validate MediaAccess paths
const access = fixture.media_access.data;
assert.ok(access.stream_path.startsWith('/api/music/'));
assert.ok(access.open_at_source.startsWith('https://'));
assert.strictEqual(access.export_path, null);

console.log('test_music_catalog_types_unit.cjs: OK');
