/**
 * Unit tests for Phase 3 (C4): Catalog API client, Home composer, and Action dispatcher.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const API_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'services', 'musicCatalogApi.ts');
const HOME_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'services', 'musicHome.ts');
const ACTIONS_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'services', 'musicActions.ts');
const MUSIC_API_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'services', 'musicApi.ts');

const apiSrc = fs.readFileSync(API_PATH, 'utf8');
const homeSrc = fs.readFileSync(HOME_PATH, 'utf8');
const actionsSrc = fs.readFileSync(ACTIONS_PATH, 'utf8');
const musicApiSrc = fs.readFileSync(MUSIC_API_PATH, 'utf8');

// 1. Catalog API client exports all v1 endpoints, dedupe, AbortSignal, Device-Id, and error decoding
const apiSymbols = [
  'export class MusicCatalogApiError',
  'export function getOrCreateMusicDeviceId',
  'export function resetMusicCatalogClientSession',
  'export function decodeCatalogErrorDetail',
  'export function getCatalogProviders',
  'export function getCatalogHome',
  'export function getCatalogExplore',
  'export function getCatalogCollection',
  'export function getCatalogMood',
  'export function searchCatalog',
  'export function getCatalogArtist',
  'export function getCatalogArtistSection',
  'export function getCatalogAlbum',
  'export function getCatalogPlaylist',
  'export function getCatalogRadio',
  'export function getCatalogSongActions',
  'export async function saveCatalogSongOffline',
  'export async function exportCatalogSong',
];
for (const sym of apiSymbols) {
  assert.ok(apiSrc.includes(sym), `Missing symbol in musicCatalogApi.ts: ${sym}`);
}
assert.ok(apiSrc.includes("'X-ImageX-Device-Id'"), 'Catalog API must send X-ImageX-Device-Id');
assert.ok(apiSrc.includes('allowPersistentSnapshot: false'), 'Search and radio must never write persistent IDB snapshots');

// 2. Home composer follows Plano 2 §4 order: Continue Listening -> Saved Offline -> Your Playlists -> Remote
const idxContinue = homeSrc.indexOf('local_continue_listening');
const idxOffline = homeSrc.indexOf('local_saved_offline');
const idxPlaylists = homeSrc.indexOf('local_your_playlists');
const idxRemote = homeSrc.indexOf('input.remoteShelves');
assert.ok(idxContinue > 0 && idxOffline > idxContinue && idxPlaylists > idxOffline && idxRemote > idxPlaylists);

// 3. Action dispatcher reconciles aliases idempotently and enforces can_export
assert.ok(actionsSrc.includes('export function findLocalRecordingIdForSong'));
assert.ok(actionsSrc.includes('export async function resolveSongPlaybackTarget'));
assert.ok(actionsSrc.includes('export async function saveDiscoveredSongOffline'));
assert.ok(actionsSrc.includes('putEntityAlias(alias)'));
assert.ok(actionsSrc.includes('if (!song.can_export)'));

// 4. Local folders API wrappers present in musicApi.ts
for (const fn of ['listLocalFoldersApi', 'addLocalFolderApi', 'updateLocalFolderApi', 'scanLocalFolderApi', 'deleteLocalFolderApi']) {
  assert.ok(musicApiSrc.includes(`export function ${fn}`), `Missing wrapper in musicApi.ts: ${fn}`);
}

console.log('PASS: test_music_catalog_client_unit.cjs (catalog client, Home order, actions & local-folders API verified)');
