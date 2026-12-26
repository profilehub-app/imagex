/**
 * Unit tests for Stage S5: Music Lab UI isolation and 100% pt-BR / en-US translation key parity.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const musicDir = path.join(rootDir, 'frontend-mobile-preview', 'src', 'components', 'music');
const translationsPath = path.join(rootDir, 'frontend-mobile-preview', 'src', 'i18n', 'translations.ts');

// 1. Verify all 6 Stage S5 UI components exist and stay strictly isolated from video/timeline modules
const expectedFiles = [
  'MusicTelemetryBadge.tsx',
  'MusicAudioEngine.tsx',
  'MusicMetadataFixModal.tsx',
  'MusicLibraryPanels.tsx',
  'MusicOfflineQueueDrawer.tsx',
  'MusicLabView.tsx',
];

const forbiddenImports = [
  'usePersistentPlayerStore',
  'useMiniPlayerStore',
  'AllPlaylistsPanel',
  'PlaylistsSection',
  'AddToPlaylistModal',
  'ProfileTimelineView',
  'VideosView',
  'GalleryView',
  'ShortsView',
];

for (const file of expectedFiles) {
  const full = path.join(musicDir, file);
  assert(fs.existsSync(full), `Missing Stage S5 component: ${file}`);
  const src = fs.readFileSync(full, 'utf8');
  for (const forbidden of forbiddenImports) {
    const importRegex = new RegExp(`import[\\s\\S]*?${forbidden}`);
    assert(!importRegex.test(src), `${file} must NOT import ${forbidden}`);
  }
}

// 2. Verify 100% pt-BR / en-US key parity in translations.ts musicLab dictionary
const trSrc = fs.readFileSync(translationsPath, 'utf8');
const ptMatch = trSrc.match(/rawTranslations\['pt-BR'\]\.musicLab\s*=\s*\{([\s\S]*?)\};/);
const enMatch = trSrc.match(/rawTranslations\['en-US'\]\.musicLab\s*=\s*\{([\s\S]*?)\};/);
assert(ptMatch && enMatch, 'Both pt-BR and en-US musicLab translation blocks must exist');

const extractKeys = (block) =>
  [...block.matchAll(/^\s*([a-zA-Z0-9_]+)\s*:/gm)].map((m) => m[1]).sort();

const ptKeys = extractKeys(ptMatch[1]);
const enKeys = extractKeys(enMatch[1]);
assert(ptKeys.length >= 60, `Expected >= 60 musicLab translation keys, found ${ptKeys.length}`);
assert.deepStrictEqual(ptKeys, enKeys, 'pt-BR and en-US musicLab translation keys must match 100%');

// Verify sidebar.musicLab exists in both languages
const sidebarMatches = trSrc.match(/musicLab:\s*"Music Lab"/g) || [];
assert.strictEqual(sidebarMatches.length, 2, 'sidebar.musicLab must exist in both pt-BR and en-US');

// 3. Verify PT-BR / EN-US key parity for remote playlist pagination & partial-save keys in musicHubTranslations.ts
const musicHubTrPath = path.join(rootDir, 'frontend-mobile-preview', 'src', 'i18n', 'musicHubTranslations.ts');
const musicHubTrSrc = fs.readFileSync(musicHubTrPath, 'utf8');
const requiredRemotePlaylistKeys = [
  'tracksLoadedOfTotal',
  'tracksLoadedCount',
  'playlistFilteredNotice',
  'playlistWindowLimitNotice',
  'playlistPartialNotice',
  'preparingPlaybackQueue',
  'loadMoreFailed',
  'playlistReload',
  'saveIncompleteTitle',
  'saveIncompleteWindowBody',
  'saveIncompleteRetryableBody',
  'saveIncompleteCount',
  'saveIncompleteCountOfTotal',
  'savePartialAnyway',
];
for (const key of requiredRemotePlaylistKeys) {
  const matches = musicHubTrSrc.match(new RegExp(`^\\s*${key}:\\s*'`, 'gm')) || [];
  assert.strictEqual(
    matches.length,
    2,
    `musicHubTranslations.ts must define '${key}' in both pt-BR and en-US (found ${matches.length})`,
  );
}

// 4. Verify YouTubeSessionSettingsCard reads translations[lang].settings and every referenced ytSession* key exists in both languages
const ytCardPath = path.join(rootDir, 'frontend-mobile-preview', 'src', 'components', 'settings', 'YouTubeSessionSettingsCard.tsx');
const ytCardSrc = fs.readFileSync(ytCardPath, 'utf8');
assert(
  /const\s+t\s*=\s*translations\[lang\]\.settings\b/.test(ytCardSrc),
  'YouTubeSessionSettingsCard.tsx must read translations[lang].settings (not top-level translations[lang])',
);
const usedYtKeys = [...new Set([...ytCardSrc.matchAll(/\bt\.(ytSession[A-Za-z0-9_]+)\b/g)].map((m) => m[1]))];
assert(usedYtKeys.length >= 25, `Expected >= 25 ytSession* keys in YouTubeSessionSettingsCard.tsx, found ${usedYtKeys.length}`);
for (const key of usedYtKeys) {
  const matches = trSrc.match(new RegExp(`^\\s*${key}:\\s*"`, 'gm')) || [];
  assert.strictEqual(
    matches.length,
    2,
    `translations.ts must define '${key}' in both pt-BR and en-US settings (found ${matches.length})`,
  );
}

// 5. Verify YouTubeSessionSettingsCard lives in MusicPreferences (Music Hub), NOT global app SettingsView
const settingsViewSrc = fs.readFileSync(
  path.join(rootDir, 'frontend-mobile-preview', 'src', 'components', 'views', 'SettingsView.tsx'),
  'utf8',
);
assert(
  !/YouTubeSessionSettingsCard/.test(settingsViewSrc),
  'SettingsView.tsx must NOT import or render YouTubeSessionSettingsCard (belongs in Music Hub Preferences)',
);
const musicPrefsSrc = fs.readFileSync(
  path.join(rootDir, 'frontend-mobile-preview', 'src', 'components', 'music', 'hub', 'screens', 'MusicPreferences.tsx'),
  'utf8',
);
assert(
  /<YouTubeSessionSettingsCard\s*\/>/.test(musicPrefsSrc),
  'MusicPreferences.tsx must render <YouTubeSessionSettingsCard />',
);
const navYtMatches = musicHubTrSrc.match(/^\s*navYouTubeSession:\s*'/gm) || [];
assert.strictEqual(
  navYtMatches.length,
  2,
  `musicHubTranslations.ts must define 'navYouTubeSession' in both pt-BR and en-US (found ${navYtMatches.length})`,
);

console.log(`PASS: test_music_ui_i18n_unit.cjs (${expectedFiles.length} isolated components, ${ptKeys.length} bilingual keys + ${requiredRemotePlaylistKeys.length} remote playlist keys + ${usedYtKeys.length} ytSession keys + MusicPreferences ownership verified)`);
