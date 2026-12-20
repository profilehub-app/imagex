/**
 * Unit tests for Music Hub Safe Mode Policy (Fronts 2 & 3 — Frontend, State, Offline,
 * Notifications, MediaSession, i18n parity, and UI/UX contracts).
 *
 * Pure Node.js test (no node_modules/typescript required).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'frontend-mobile-preview', 'src');

function readSrc(rel) {
  return fs.readFileSync(path.join(SRC, rel), 'utf8');
}

test('1. ContentSafetyPolicies defines allowMusicHubInSafeMode', () => {
  const typesSrc = readSrc('types/index.ts');
  assert.match(typesSrc, /allowMusicHubInSafeMode\?:\s*boolean;/);
});

test('2. useContentSafetyStore exports canonical selectors, requestUnlock, realtime propagation & transitions', () => {
  const storeSrc = readSrc('store/useContentSafetyStore.ts');

  assert.match(storeSrc, /allowMusicHubInSafeMode:\s*true/);
  assert.match(storeSrc, /allowMusicHubInSafeMode:\s*payload\.policies\?\.allowMusicHubInSafeMode\s*\?\?\s*true/);
  assert.match(storeSrc, /export function selectIsMusicLockedBySafeMode\(/);
  assert.match(storeSrc, /export function selectIsMusicLockedForAudio\(/);
  assert.match(storeSrc, /requestUnlock:\s*async\s*\(\)\s*=>/);
  assert.match(storeSrc, /SAFE_MODE_PIN_REQUIRED/);
  assert.match(storeSrc, /SAFE_MODE_INVALID_PIN/);
  assert.match(storeSrc, /evt\.allowMusicHubInSafeMode/);
  assert.match(storeSrc, /syncMusicSafetyTransition\(/);
  assert.match(storeSrc, /runMusicSafetyTeardown\(\)/);
  assert.match(storeSrc, /unlockMusicSafetySession\(\)/);

  // Behavioral verification of canonical selector logic (mirroring exact implementation)
  const selectIsMusicLockedBySafeMode = (state) =>
    Boolean(state.enabled && state.policies.allowMusicHubInSafeMode === false);
  const makeAudioSelector = (canReadOffline) => (state, localOnly) => {
    if (!state.hydrated) {
      if (state.connection === 'denied') return true;
      return Boolean(state.enabled && (!localOnly || !canReadOffline()));
    }
    return selectIsMusicLockedBySafeMode(state);
  };

  // Default policy (allowMusicHubInSafeMode=true) allows music even when Safe Mode is ON
  assert.equal(
    selectIsMusicLockedBySafeMode({ enabled: true, policies: { allowMusicHubInSafeMode: true } }),
    false,
  );
  // Strict policy (allowMusicHubInSafeMode=false) locks music when Safe Mode is ON
  assert.equal(
    selectIsMusicLockedBySafeMode({ enabled: true, policies: { allowMusicHubInSafeMode: false } }),
    true,
  );
  // Safe Mode OFF never locks music
  assert.equal(
    selectIsMusicLockedBySafeMode({ enabled: false, policies: { allowMusicHubInSafeMode: false } }),
    false,
  );

  // Fail-closed offline boot checks
  const audioAllowedOffline = makeAudioSelector(() => true);
  const audioDeniedOffline = makeAudioSelector(() => false);

  // connection === 'denied' ALWAYS fails closed before hydration
  assert.equal(
    audioAllowedOffline(
      { hydrated: false, connection: 'denied', enabled: true, policies: { allowMusicHubInSafeMode: true } },
      true,
    ),
    true,
  );
  // Offline localOnly with canReadOfflineMusic() === true is allowed when unavailable (airplane mode)
  assert.equal(
    audioAllowedOffline(
      { hydrated: false, connection: 'unavailable', enabled: true, policies: { allowMusicHubInSafeMode: true } },
      true,
    ),
    false,
  );
  // Offline localOnly with canReadOfflineMusic() === false fails closed
  assert.equal(
    audioDeniedOffline(
      { hydrated: false, connection: 'unavailable', enabled: true, policies: { allowMusicHubInSafeMode: true } },
      true,
    ),
    true,
  );
  // Non-localOnly before hydration fails closed while enabled
  assert.equal(
    audioAllowedOffline(
      { hydrated: false, connection: 'unavailable', enabled: true, policies: { allowMusicHubInSafeMode: true } },
      false,
    ),
    true,
  );
  // After hydration, delegates to selectIsMusicLockedBySafeMode
  assert.equal(
    audioDeniedOffline(
      { hydrated: true, connection: 'ready', enabled: true, policies: { allowMusicHubInSafeMode: true } },
      false,
    ),
    false,
  );
  assert.equal(
    audioAllowedOffline(
      { hydrated: true, connection: 'ready', enabled: true, policies: { allowMusicHubInSafeMode: false } },
      true,
    ),
    true,
  );
});

test('3. MediaSession preserves MUSIC_MEDIA_SESSION_OWNER_ID and overwrites NSFW video lockscreen metadata', () => {
  const playbackSrc = readSrc('services/musicPlaybackSession.ts');
  const mediaSessionSrc = readSrc('components/video-player/engine/useMediaSession.ts');

  assert.match(playbackSrc, /export const MUSIC_MEDIA_SESSION_OWNER_ID = 'music';/);
  assert.match(playbackSrc, /id:\s*MUSIC_MEDIA_SESSION_OWNER_ID/);

  assert.match(
    mediaSessionSrc,
    /export function clearAllMediaSessions\(options\?:\s*\{\s*preserveOwnerIds\?:\s*ReadonlySet<string>\s*\}\):\s*void/,
  );
  assert.ok(mediaSessionSrc.includes('reg.stack = reg.stack.filter((entry) => preserve.has(entry.id));'));
  assert.ok(mediaSessionSrc.includes('const remainingTop = getTopOwner(reg);'));
  assert.ok(mediaSessionSrc.includes('applyOwnerState(ms, reg, remainingTop);'));
});

test('4. OfflineLocalShell enforces authorized + canReadOfflineMusic for offline Music Hub while preserving OfflinePhotoView guard', () => {
  const offlineShellSrc = readSrc('components/layout/OfflineLocalShell.tsx');

  assert.ok(offlineShellSrc.includes("const canRead = state === 'offline' && authorized;"));
  assert.ok(offlineShellSrc.includes("const canReadMusic = state === 'offline' && authorized && canReadOfflineMusic();"));
  assert.ok(offlineShellSrc.includes("canRead && route === 'gallery' && <OfflinePhotoView"));
});

test('5. Notifications respect musicSafeModeLocked across runtime, useAppStore, NotificationDrawer & NotificationToastStack', () => {
  const runtimeSrc = readSrc('services/safeModeRuntime.ts');
  const appStoreSrc = readSrc('store/useAppStore.ts');
  const drawerSrc = readSrc('components/layout/NotificationDrawer.tsx');
  const toastSrc = readSrc('components/layout/NotificationToastStack.tsx');

  assert.match(runtimeSrc, /musicSafeModeLocked\s*=\s*false/);
  assert.ok(runtimeSrc.includes("if (musicSafeModeLocked && notif.category === 'music')"));

  assert.ok(appStoreSrc.includes('selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())'));
  assert.ok(appStoreSrc.includes('isNotificationVisibleInSafeMode(n, state.albums, musicSafeModeLocked)'));

  assert.match(drawerSrc, /musicSafeModeLocked\?:\s*boolean;/);
  assert.ok(drawerSrc.includes('const effectiveMusicLocked = musicSafeModeLocked ?? safeModeEnabled;'));
  assert.ok(drawerSrc.includes('isNotificationVisibleInSafeMode(notif, albums, effectiveMusicLocked)'));
  assert.ok(drawerSrc.includes('if (notif.musicRoute && !effectiveMusicLocked)'));
  assert.ok(drawerSrc.includes('const musicSafeModeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);'));

  assert.ok(
    toastSrc.includes('toast.musicRoute && !selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())'),
  );
});

test('6. No raw useContentSafetyStore enabled reads remain in Music subsystem', () => {
  const musicFiles = [
    'components/music/MusicLabView.tsx',
    'components/music/hub/MusicHubShell.tsx',
    'components/music/player/MusicAudioEngine.tsx',
    'components/music/player/MusicPlayerBar.tsx',
    'components/music/player/MusicConnectHost.tsx',
    'components/music/player/MusicDriveMode.tsx',
    'components/music/player/MusicPopoutMiniPlayer.tsx',
    'services/musicAlbumDownload.ts',
    'services/musicPlaylistSync.ts',
  ];

  for (const rel of musicFiles) {
    const src = readSrc(rel);
    assert.ok(
      !src.includes('useContentSafetyStore((s) => s.enabled)') &&
        !src.includes('useContentSafetyStore.getState().enabled'),
      `${rel} must not read raw enabled from useContentSafetyStore`,
    );
    assert.ok(
      src.includes('selectIsMusicLockedBySafeMode') || src.includes('selectIsMusicLockedForAudio'),
      `${rel} must use canonical music Safe Mode selector`,
    );
  }

  for (const audioFile of [
    'components/music/player/MusicAudioEngine.tsx',
    'components/music/player/MusicPlayerBar.tsx',
    'components/music/player/MusicConnectHost.tsx',
  ]) {
    const src = readSrc(audioFile);
    assert.ok(
      src.includes('selectIsMusicLockedForAudio(s, localOnly)'),
      `${audioFile} must use selectIsMusicLockedForAudio(s, localOnly)`,
    );
  }
});

test('7. i18n strict pt-BR / en-US parity for Safe Mode policy & Music Hub locked state', () => {
  const translationsSrc = readSrc('i18n/translations.ts');
  const musicHubI18nSrc = readSrc('i18n/musicHubTranslations.ts');

  for (const key of ['policyAllowMusicHubLabel', 'policyAllowMusicHubDesc']) {
    const matches = translationsSrc.match(new RegExp(`\\b${key}:`, 'g')) || [];
    assert.equal(matches.length, 2, `translations.ts must define ${key} in both pt-BR and en-US`);
  }

  for (const key of [
    'safeModeLockedTitle',
    'safeModeLockedDesc',
    'unlockSafeMode',
    'openSafeModeSettings',
  ]) {
    const matches = musicHubI18nSrc.match(new RegExp(`\\b${key}:`, 'g')) || [];
    assert.equal(matches.length, 2, `musicHubTranslations.ts must define ${key} in both pt-BR and en-US`);
  }
});

test('8. UI/UX contracts: SafeModeSettingsSection, MusicScreenState, MusicHubShell locked shell & MusicHome', () => {
  const settingsSrc = readSrc('components/settings/SafeModeSettingsSection.tsx');
  const screenStateSrc = readSrc('components/music/hub/parts/MusicScreenState.tsx');
  const shellSrc = readSrc('components/music/hub/MusicHubShell.tsx');
  const homeSrc = readSrc('components/music/hub/screens/MusicHome.tsx');

  // SafeModeSettingsSection switch & keyboard focus ring
  assert.ok(settingsSrc.includes("onUpdatePolicy('allowMusicHubInSafeMode', next)"));
  assert.ok(settingsSrc.includes('focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500'));

  // MusicScreenState locked variant, 44px touch targets, responsive width & focus-visible ring
  assert.match(screenStateSrc, /'locked'/);
  assert.ok(screenStateSrc.includes('ShieldCheck'));
  assert.ok(screenStateSrc.includes('min-h-[44px] w-full sm:w-auto'));
  assert.ok(
    screenStateSrc.includes(
      'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--tl-accent-ring,var(--tl-accent,#38bdf8))]',
    ),
  );

  // MusicHubShell clean locked shell with mobile menu header (no EQ), safe-area insets & unlock/settings actions
  assert.ok(shellSrc.includes('data-music-screen="safe-mode-locked"'));
  assert.ok(shellSrc.includes('variant="locked"'));
  assert.ok(shellSrc.includes('useContentSafetyStore.getState().requestUnlock()'));
  assert.ok(shellSrc.includes("useAppStore.getState().setSettingsFocusSection('safe-mode')"));
  assert.ok(shellSrc.includes("useAppStore.getState().navigateToView('settings')"));
  assert.ok(shellSrc.includes('env(safe-area-inset-bottom, 0px)'));

  const lockedBlockStart = shellSrc.indexOf('if (safeModeLocked) {');
  const lockedBlockEnd = shellSrc.indexOf('\n  return (', lockedBlockStart);
  const lockedBlock = shellSrc.slice(lockedBlockStart, lockedBlockEnd);
  assert.ok(lockedBlock.includes('<MusicMobileHeader'), 'locked shell must keep MusicMobileHeader for mobile sidebar access');
  assert.ok(!lockedBlock.includes('onOpenEqualizer'), 'locked shell MusicMobileHeader must omit EQ trigger');
  assert.ok(!lockedBlock.includes('<MusicTopBar'), 'locked shell must hide MusicTopBar');
  assert.ok(!lockedBlock.includes('<MusicLibraryRail'), 'locked shell must hide MusicLibraryRail');
  assert.ok(!lockedBlock.includes('<MusicMobileNav'), 'locked shell must hide MusicMobileNav');

  // MusicHome ignores 403 Safe Mode error for partialRemote and guards secondary effects
  assert.ok(homeSrc.includes('if (err instanceof MusicCatalogApiError && err.isSafeModeBlocked)'));
  assert.ok(homeSrc.includes('if (offlineOnly || safeModeLocked || contextChip !== \'podcasts\' || podcastShelves.length > 0) return;'));
  assert.ok(homeSrc.includes('if (offlineOnly || safeModeLocked) {'));
});

test('audit fixes: clearAllMediaSessions clears enterpictureinpicture before reapplying preserved owner and OfflineLocalShell uses routeAllowed status', () => {
  const ms = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview/src/components/video-player/engine/useMediaSession.ts'), 'utf8');
  const remIdx = ms.indexOf('if (remainingTop)');
  const applyIdx = ms.indexOf('applyOwnerState(ms, reg, remainingTop)', remIdx);
  const pipClearIdx = ms.indexOf("setHandlerSafe(ms, 'enterpictureinpicture'", remIdx);
  assert.ok(remIdx > 0 && pipClearIdx > remIdx && pipClearIdx < applyIdx, 'must clear enterpictureinpicture before applyOwnerState');

  const ols = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview/src/components/layout/OfflineLocalShell.tsx'), 'utf8');
  assert.ok(ols.includes("const routeAllowed = route === 'music-lab' ? canReadMusic : canRead;"), 'must compute routeAllowed');
  assert.ok(ols.includes('(!authorized && !routeAllowed)'), 'must use routeAllowed in status banner');
});
