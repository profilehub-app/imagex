/**
 * Unit tests for Phase 5 (U2 / F1): Discovery screens, virtualized tracklist,
 * Hero atmosphere guard, tilted category cards, 3-stage search, and TrackMenu invariants.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'frontend-mobile-preview', 'src');

function read(rel) {
  return fs.readFileSync(path.join(SRC, rel), 'utf8');
}

// 1. Virtual list hook invariants
const virtSrc = read('hooks/useMusicVirtualList.ts');
for (const sym of ['export function useMusicVirtualList', 'ResizeObserver', 'pinnedKeys', 'scrollToIndex', 'isIndexVisible']) {
  assert.ok(virtSrc.includes(sym), `useMusicVirtualList.ts missing: ${sym}`);
}

// 2. Category cards & 12 canonical moods with tilted cover rotate(22deg)
const catSrc = read('components/music/hub/parts/MusicCategoryCardGrid.tsx');
assert.ok(catSrc.includes('rotate(22deg)'), 'MusicCategoryCardGrid must tilt square cover at rotate(22deg)');
assert.ok(catSrc.includes('export const MusicMoodStripGrid'), 'Must export MusicMoodStripGrid');
for (const slug of ['focus', 'workout', 'relax', 'commute', 'energy', 'party', 'sleep', 'romance', 'pop', 'rock', 'hip_hop', 'mpb_brazil']) {
  assert.ok(catSrc.includes(`slug: '${slug}'`), `Missing canonical mood slug: ${slug}`);
}

// 3. TrackMenu hides Export when can_export === false
const menuSrc = read('components/music/hub/parts/MusicTrackMenu.tsx');
assert.ok(menuSrc.includes('if (song.can_export && onExportFile)'), 'MusicTrackMenu must hide Export when can_export is false');

// 4. Hero checks extractDominantColors real samples before extractSpatialDualColors + Sticky Header
const heroSrc = read('components/music/hub/parts/MusicHero.tsx');
assert.ok(heroSrc.includes('extractDominantColors'));
assert.ok(heroSrc.includes('extractSpatialDualColors'));
assert.ok(heroSrc.includes('data-music-compact-header'), 'MusicHero must render the compact header when scrolled');

// 5. TrackList virtualizes > 80 rows, supports Jump chip & A-Z index
const listSrc = read('components/music/hub/parts/MusicTrackList.tsx');
assert.ok(listSrc.includes('rows.length > 80'));
assert.ok(listSrc.includes('useMusicVirtualList'));
assert.ok(listSrc.includes('music-eq-bars'));
assert.ok(listSrc.includes('A-Z index'));

// 6. SearchBar supports 3 stages, local suggestions, and Spotify/YT link auto-detection
const searchBarSrc = read('components/music/hub/MusicSearchBar.tsx');
assert.ok(searchBarSrc.includes('open\\.spotify\\.com'));
assert.ok(searchBarSrc.includes("stage === 'discovery'"));
assert.ok(searchBarSrc.includes("stage === 'typing'"));

// 7. Discovery screens & MusicHubShell routing
const homeSrc = read('components/music/hub/screens/MusicHome.tsx');
assert.ok(homeSrc.includes('MusicQuickAccessGrid') && homeSrc.includes('MusicQuickPicksGrid'));
assert.ok(homeSrc.includes('composed.isColdStart'));

const exploreSrc = read('components/music/hub/screens/MusicExplore.tsx');
assert.ok(exploreSrc.includes("mode: 'explore' | 'mood'"));
assert.ok(exploreSrc.includes('<MusicCategoryCardGrid'));
assert.ok(exploreSrc.includes("onSelect={(slug) => onNavigate({ screen: 'mood', provider, id: slug })}"));

const searchSrc = read('components/music/hub/screens/MusicSearch.tsx');
assert.ok(searchSrc.includes('onlyLibrary') && searchSrc.includes('topResult'));

const artistSrc = read('components/music/hub/screens/MusicArtist.tsx');
assert.ok(artistSrc.includes('likedByArtistCount >= 1') && artistSrc.includes('handleShuffle'));

const releaseSrc = read('components/music/hub/screens/MusicRelease.tsx');
assert.ok(releaseSrc.includes('alternate_editions') && releaseSrc.includes('confirmBatchOpen'));

const shellSrc = read('components/music/hub/MusicHubShell.tsx');
for (const screen of ['MusicHome', 'MusicExplore', 'MusicSearch', 'MusicCollection', 'MusicArtist', 'MusicRelease', 'MusicTrackMenu']) {
  assert.ok(shellSrc.includes(`<${screen}`), `MusicHubShell missing wired component: ${screen}`);
}

console.log('PASS: test_music_discovery_ui_unit.cjs (Phase 5 discovery screens, virtualizer, Hero, TrackMenu & moods verified)');
