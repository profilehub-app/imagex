/**
 * Phase 8 (F4 / U4) Unit Test: 3-Layer Player Queue, iOS Lockscreen Spoken Rule,
 * Focus Exclusivity, Document PiP, Drive Mode, ContextPanel & Rail Auto-Compaction.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('../frontend-mobile-preview/node_modules/typescript');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// 1. Transpile & execute buildMusicMediaSessionOptions from musicPlaybackSession.ts
const sessionSrc = read('frontend-mobile-preview/src/services/musicPlaybackSession.ts');
const sessionNoHookImport = sessionSrc
  .replace(/import\s*\{[\s\S]*?\}\s*from\s*['"][^'"]*useMediaSession['"];?/g, 'function useMediaSession() {}')
  .replace(/import\s+type\s+[\s\S]*?;/g, '');
const sessionJs = ts.transpileModule(sessionNoHookImport, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const sessionMod = { exports: {} };
new Function('exports', 'module', sessionJs)(sessionMod.exports, sessionMod);

const { buildMusicMediaSessionOptions } = sessionMod.exports;

// iOS Lockscreen rule: song -> registers prev/next, omits seekbackward/seekforward
const songOpts = buildMusicMediaSessionOptions({
  entry: {
    entry_id: 'e1',
    kind: 'song',
    ref: null,
    recording_id: 'rec1',
    release_id: null,
    title: 'Chicago',
    version_tag: 'Original Version',
    artist_display: 'Michael Jackson',
    album_title: 'XSCAPE',
    art: null,
    duration_ms: 245000,
    explicit: false,
  },
  active: true,
  isPlaying: true,
  artworkSrc: 'data:image/jpeg;base64,abc',
  onPlay: () => {},
  onPause: () => {},
  onSeekTo: () => {},
  onPreviousTrack: () => {},
  onNextTrack: () => {},
  onSeekOffset: () => {},
});
assert.equal(songOpts.id, 'music');
assert.equal(songOpts.metadata.title, 'Chicago (Original Version)');
assert.equal(typeof songOpts.onPreviousTrack, 'function');
assert.equal(typeof songOpts.onNextTrack, 'function');
assert.equal(songOpts.onSeekBackward, undefined);
assert.equal(songOpts.onSeekForward, undefined);

// iOS Lockscreen rule: episode -> registers -15s/+30s seekbackward/seekforward & STRICTLY omits prev/next!
let seekedDelta = 0;
const epOpts = buildMusicMediaSessionOptions({
  entry: {
    entry_id: 'e2',
    kind: 'episode',
    ref: null,
    recording_id: null,
    release_id: null,
    title: 'Mastering Loudness',
    version_tag: null,
    artist_display: 'Audio Deep Dive',
    album_title: null,
    art: null,
    duration_ms: 1800000,
    explicit: false,
  },
  active: true,
  isPlaying: true,
  artworkSrc: null,
  onPlay: () => {},
  onPause: () => {},
  onSeekTo: () => {},
  onPreviousTrack: () => {},
  onNextTrack: () => {},
  onSeekOffset: (d) => {
    seekedDelta = d;
  },
});
assert.equal(epOpts.onPreviousTrack, undefined, 'Spoken episode MUST omit previoustrack for iOS Lockscreen');
assert.equal(epOpts.onNextTrack, undefined, 'Spoken episode MUST omit nexttrack for iOS Lockscreen');
assert.equal(typeof epOpts.onSeekBackward, 'function');
assert.equal(typeof epOpts.onSeekForward, 'function');
epOpts.onSeekBackward(15);
assert.equal(seekedDelta, -15);
epOpts.onSeekForward(30);
assert.equal(seekedDelta, 30);

// 2. Verify 3-layer player store contracts & always-paused session rehydration
const playerStore = read('frontend-mobile-preview/src/store/useMusicPlayerStore.ts');
for (const token of [
  'userQueue:',
  'contextQueue:',
  'contextBaseOrder:',
  'autoplayQueue:',
  'contextSource:',
  'rehydrateLastSession:',
  "status: 'paused'",
  'playNextInQueue:',
  'addToUserQueue:',
  'clearUserQueue:',
  'restoreUserQueue:',
  'resetForSafeMode:',
]) {
  assert.ok(playerStore.includes(token), `useMusicPlayerStore missing ${token}`);
}

// 3. Verify Player UI components & mandatory UX details
const bar = read('frontend-mobile-preview/src/components/music/player/MusicPlayerBar.tsx');
assert.match(bar, /<MusicLikeButton\b[\s\S]*?className="w-11 h-11 !hidden min-\[360px\]:!inline-flex"/, 'Mobile mini-player must show [♡ 44px] at >=360px');
assert.ok(bar.includes('touch.clientX < 24'), 'Mobile mini-player must protect iOS Swipe Back (< 24px)');
assert.ok(bar.includes('stalledSince'), 'PlayerBar must show non-blocking stall banner');

const transport = read('frontend-mobile-preview/src/components/music/player/MusicTransport.tsx');
assert.ok(transport.includes('showRemaining') && transport.includes('-${formatMusicClock(remaining)}'), 'Scrubber right time must toggle total/remaining');
assert.match(transport, /hoverSec !== null && safeDur > 0[\s\S]*?absolute -top-6 z-20/, 'Scrubber hover time tooltip must stack above transport buttons');

const nowPlaying = read('frontend-mobile-preview/src/components/music/player/MusicNowPlaying.tsx');
assert.ok(nowPlaying.includes('cycleSpokenSpeed') && nowPlaying.includes('scale(0.94)'), 'NowPlaying must support spoken speed slot and cover scale 1.0<->0.94');

const popout = read('frontend-mobile-preview/src/components/music/player/MusicPopoutMiniPlayer.tsx');
assert.ok(popout.includes('document.styleSheets') && popout.includes('MutationObserver'), 'Popout PiP must copy stylesheets & observe theme mutations');
assert.ok(popout.includes('registerMusicSafetyCleanup'), 'Popout PiP must close on Safe Mode teardown');

const drive = read('frontend-mobile-preview/src/components/music/player/MusicDriveMode.tsx');
assert.deepEqual(
  [...drive.matchAll(/w-\[(56|60|72)px\] h-\[\1px\]/g)].map((match) => Number(match[1])),
  [56, 60, 72, 60, 56],
  'Drive Mode must preserve the five touch targets and its prominent Play button',
);
assert.match(transport, /largePlayButton \? 'w-16 h-16' : isSpoken \? 'music-transport-btn w-11 h-11'/);
assert.equal(transport.match(/onSkipOffset\((?:-15|30)\)[\s\S]*?className="music-transport-btn w-11 h-11/g)?.length, 2);
assert.ok(drive.includes('wakeLock'), 'Drive Mode must support optional Wake Lock');

const contextPanel = read('frontend-mobile-preview/src/components/music/hub/parts/MusicContextPanel.tsx');
assert.ok(contextPanel.includes('aboutArtistCard') && contextPanel.includes('creditsCard') && contextPanel.includes('upNextCard'));
assert.ok(!/monthlyListeners|ouvintesMensais/i.test(contextPanel), 'ContextPanel must NEVER fabricate monthly listeners');

const shell = read('frontend-mobile-preview/src/components/music/hub/MusicHubShell.tsx');
assert.ok(shell.includes('w >= 1080 && w < 1260') && shell.includes('autoCompactRail = contextOpen && isRailAutoCompactBand'), 'MusicHubShell must auto-compact Rail in 1080-1259px when ContextPanel opens');
assert.ok(shell.includes('<MusicContextPanel'), 'MusicHubShell must render MusicContextPanel');

const app = read('frontend-mobile-preview/src/App.tsx');
assert.ok(app.includes('<MusicPlayerBar />') && app.includes('<MusicNowPlaying />') && app.includes('<MusicDriveMode />'));

console.log('PASS: test_music_player_queue_unit.cjs (3-layer queue, iOS spoken lockscreen, PiP, DriveMode & Rail auto-compact verified)');
