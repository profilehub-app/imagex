/**
 * Phase 7 (F3 / P1) Unit Test: IDB v3 Podcasts stores, RSS auto-detection,
 * MusicPodcast & MusicEpisode contracts, aggregated search & bilingual i18n.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// 1. Verify IDB v3 schema & §0.2 removeOfflineTrack invariant
const offlineDb = read('frontend-mobile-preview/src/services/musicOfflineDb.ts');
assert.match(offlineDb, /MUSIC_OFFLINE_DB_NAME\s*=\s*'imagex_music_offline_v1'/);
const vMatch = offlineDb.match(/MUSIC_OFFLINE_DB_VERSION\s*=\s*(\d+)/);
assert.ok(vMatch && Number(vMatch[1]) >= 3, 'IDB version must be >= 3');
for (const storeName of ['podcast_shows', 'podcast_episodes', 'podcast_subscriptions', 'podcast_progress']) {
  assert.ok(offlineDb.includes(`${storeName}: '${storeName}'`), `Missing v3 store ${storeName}`);
}
const removeIdx = offlineDb.indexOf('export async function removeOfflineTrack');
assert.ok(removeIdx > 0, 'removeOfflineTrack must exist');
for (const fn of [
  'putPodcastShow',
  'putPodcastEpisodes',
  'saveOfflinePodcastEpisode',
  'putPodcastSubscription',
  'putPodcastProgress',
]) {
  const fnIdx = offlineDb.indexOf(`export async function ${fn}`);
  assert.ok(fnIdx > 0 && fnIdx < removeIdx, `${fn} must be placed ABOVE removeOfflineTrack (§0.2)`);
}

// 2. Verify useMusicStore v3 podcast collections, >= 95% auto-played & Safe Mode RAM reset
const musicStore = read('frontend-mobile-preview/src/store/useMusicStore.ts');
for (const key of ['podcastShows', 'podcastEpisodes', 'podcastSubscriptions', 'podcastProgress']) {
  assert.ok(musicStore.includes(`${key}:`), `useMusicStore missing ${key}`);
}
assert.ok(musicStore.includes('0.95'), 'updatePodcastProgress must implement >= 95% auto-played threshold');
const resetIdx = musicStore.indexOf('resetSensitiveRamState:');
const resetBlock = musicStore.slice(resetIdx);
for (const key of ['podcastShows: {}', 'podcastEpisodes: {}', 'podcastSubscriptions: {}', 'podcastProgress: {}']) {
  assert.ok(resetBlock.includes(key), `resetSensitiveRamState must clear ${key}`);
}

// 3. Verify musicCatalogApi aggregated search + RSS detector + podcast endpoints
const catalogApi = read('frontend-mobile-preview/src/services/musicCatalogApi.ts');
for (const fn of [
  'searchCatalogAggregated',
  'isRssFeedUrl',
  'addPodcastFeed',
  'getCatalogPodcast',
  'getCatalogEpisode',
  'getCatalogEpisodeActions',
  'getEpisodeStreamUrl',
  'getEpisodeOfflineUrl',
  'fetchEpisodeOfflineBlob',
]) {
  assert.ok(catalogApi.includes(`export function ${fn}`) || catalogApi.includes(`export async function ${fn}`), `Missing ${fn}`);
}

// 4. Verify MusicPodcast & MusicEpisode screens & spoken transport features
const podcastScreen = read('frontend-mobile-preview/src/components/music/hub/screens/MusicPodcast.tsx');
assert.ok(podcastScreen.includes('togglePodcastSubscription'), 'MusicPodcast must support Follow');
assert.ok(podcastScreen.includes('togglePodcastNotify'), 'MusicPodcast must support Bell notifications');
assert.ok(podcastScreen.includes('markEpisodePlayed'), 'MusicPodcast must support mark played/unplayed');
assert.ok(podcastScreen.includes('commitOfflineEpisode'), 'MusicPodcast must support offline episode download');

const episodeScreen = read('frontend-mobile-preview/src/components/music/hub/screens/MusicEpisode.tsx');
assert.ok(episodeScreen.includes('handleSkip(-15)') && episodeScreen.includes('handleSkip(30)'), 'MusicEpisode must expose -15s / +30s controls');
assert.ok(episodeScreen.includes('0.75') && episodeScreen.includes('2.5') && episodeScreen.includes('0.05'), 'MusicEpisode must expose [0.75..2.5x] speed presets + 0.05x fine step');
assert.ok(episodeScreen.includes('handleJumpToChapter'), 'MusicEpisode must support clickable chapters');
assert.ok(episodeScreen.includes('updatePodcastProgress'), 'MusicEpisode must persist 15s checkpoints');

// 5. Verify UI integrations (Shell, Library, Rail, Search, SearchBar, Imports)
const shell = read('frontend-mobile-preview/src/components/music/hub/MusicHubShell.tsx');
assert.ok(shell.includes("case 'podcast':") && shell.includes("case 'episode':"), 'MusicHubShell must mount podcast & episode screens');

const library = read('frontend-mobile-preview/src/components/music/hub/screens/MusicLibrary.tsx');
assert.ok(library.includes('addByRss') && library.includes('yourEpisodes'), 'MusicLibrary must include + Add by RSS & Your Episodes');
assert.ok(library.includes("'in_progress'") && library.includes("'saved'"), 'MusicLibrary must include 3 episode sub-chips');

const rail = read('frontend-mobile-preview/src/components/music/hub/MusicLibraryRail.tsx');
assert.ok(rail.includes('yourEpisodes') && rail.includes('filterPodcasts'), 'MusicLibraryRail must expose Podcasts filter & Your Episodes');

const searchBar = read('frontend-mobile-preview/src/components/music/hub/MusicSearchBar.tsx');
assert.ok(searchBar.includes('isRssFeedUrl'), 'MusicSearchBar must auto-detect RSS URLs');

const searchScreen = read('frontend-mobile-preview/src/components/music/hub/screens/MusicSearch.tsx');
assert.ok(searchScreen.includes('searchCatalogAggregated'), 'MusicSearch must query aggregated search endpoint');
assert.ok(searchScreen.includes("screen: 'podcast'") && searchScreen.includes("screen: 'episode'"), 'MusicSearch must navigate to podcast & episode screens');

const importsScreen = read('frontend-mobile-preview/src/components/music/hub/screens/MusicImports.tsx');
assert.ok(importsScreen.includes('isRssFeedUrl') && importsScreen.includes('addPodcastFeed'), 'MusicImports must route pasted RSS links directly to addPodcastFeed');

// 6. Verify bilingual pt-BR / en-US podcast translations
const i18n = read('frontend-mobile-preview/src/i18n/musicHubTranslations.ts');
assert.ok(i18n.includes("addByRss: 'Adicionar por RSS'"), 'Missing pt-BR addByRss');
assert.ok(i18n.includes("addByRss: 'Add by RSS'"), 'Missing en-US addByRss');
assert.ok(i18n.includes("yourEpisodes: 'Seus episódios'"), 'Missing pt-BR yourEpisodes');
assert.ok(i18n.includes("yourEpisodes: 'Your episodes'"), 'Missing en-US yourEpisodes');

console.log('PASS: test_music_podcasts_unit.cjs (IDB v3, RSS auto-detect, Podcast/Episode screens & aggregated search verified)');
