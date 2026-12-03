/**
 * Phase 9 (U5) Unit Tests: Equalizer Curve, History Grouping, Profile/Recap/Preferences & Avatar Menu.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ts = require(path.resolve(__dirname, '../frontend-mobile-preview/node_modules/typescript'));

function readRepo(relPath) {
  return fs.readFileSync(path.resolve(__dirname, '..', relPath), 'utf8');
}

function loadFunctionFromTsx(relPath, mockRequires) {
  const src = readRepo(relPath);
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.React,
    },
  });
  const mod = { exports: {} };
  const customRequire = (id) => {
    if (mockRequires && Object.prototype.hasOwnProperty.call(mockRequires, id)) {
      return mockRequires[id];
    }
    return {};
  };
  const fn = new Function('exports', 'require', 'module', transpiled.outputText);
  fn(mod.exports, customRequire, mod);
  return mod.exports;
}

// 1. Equalizer 5-band SVG frequency curve computation (64 log points, 20Hz..20kHz)
const eqCurveMod = loadFunctionFromTsx(
  'frontend-mobile-preview/src/components/music/player/MusicEqualizerCurve.tsx',
  { react: { default: {}, useMemo: (f) => f(), useRef: () => ({ current: null }), useState: (v) => [v, () => {}] } },
);

assert.deepStrictEqual([...eqCurveMod.EQ_BAND_FREQS], [60, 230, 910, 3600, 14000]);

const flatCurve = eqCurveMod.computeEqFrequencyCurve([0, 0, 0, 0, 0]);
assert.strictEqual(flatCurve.length, 64, 'Curve must have 64 log-spaced samples');
assert(Math.abs(flatCurve[0].freq - 20) < 0.01, 'Curve must start at 20 Hz');
assert(Math.abs(flatCurve[63].freq - 20000) < 1, 'Curve must end at 20 kHz');
assert(flatCurve.every((p) => p.db === 0), 'Flat EQ must yield 0 dB across all samples');

const bassCurve = eqCurveMod.computeEqFrequencyCurve([6, 3, 0, 0, 0]);
assert(
  bassCurve[4].db > bassCurve[55].db + 3,
  `Bass preset should boost low frequencies (${bassCurve[4].db}) well above highs (${bassCurve[55].db})`,
);

// 2. History grouping (Today / Yesterday / This week / Earlier)
const historyMod = loadFunctionFromTsx(
  'frontend-mobile-preview/src/components/music/hub/screens/MusicHistory.tsx',
  { react: {} },
);
const nowMs = new Date(2026, 6, 15, 15, 0, 0).getTime(); // July 15, 2026 15:00
const grouped = historyMod.groupHistoryByRecency(
  [
    { entity_key: 'a', last_played_at: nowMs - 3600_000 }, // today
    { entity_key: 'b', last_played_at: nowMs - 26 * 3600_000 }, // yesterday
    { entity_key: 'c', last_played_at: nowMs - 4 * 86_400_000 }, // thisWeek
    { entity_key: 'd', last_played_at: nowMs - 20 * 86_400_000 }, // earlier
  ],
  nowMs,
);
assert.strictEqual(grouped.today.length, 1);
assert.strictEqual(grouped.today[0].entity_key, 'a');
assert.strictEqual(grouped.yesterday.length, 1);
assert.strictEqual(grouped.yesterday[0].entity_key, 'b');
assert.strictEqual(grouped.thisWeek.length, 1);
assert.strictEqual(grouped.thisWeek[0].entity_key, 'c');
assert.strictEqual(grouped.earlier.length, 1);
assert.strictEqual(grouped.earlier[0].entity_key, 'd');

// 3. Profile, Recap, Preferences & Avatar menu structural checks (Zero fabricated metrics)
const profileSrc = readRepo('frontend-mobile-preview/src/components/music/hub/screens/MusicListeningProfile.tsx');
assert(!/monthly_listeners|monthlyListeners|followersCount|fakeStreams/i.test(profileSrc), 'Zero fabricated metrics in Profile');
assert(profileSrc.includes('visibleOnlyToYou'), 'Profile shelves must be labeled "Visíveis apenas para você"');
assert(profileSrc.includes('togglePrivateSession'), 'Profile must include Private Session toggle');
assert(profileSrc.includes('clearHistoryAndEvents'), 'Profile must include Clear History action');

const recapSrc = readRepo('frontend-mobile-preview/src/components/music/hub/screens/MusicRecap.tsx');
assert(recapSrc.includes("canvas.toDataURL('image/png')"), 'Recap must export local PNG via canvas');

const prefsSrc = readRepo('frontend-mobile-preview/src/components/music/hub/screens/MusicPreferences.tsx');
assert(prefsSrc.includes('<MusicEqualizer inline'), 'Preferences must embed Equalizer inline');
assert(prefsSrc.includes('<MusicStorageBar'), 'Preferences must embed MusicStorageBar');
assert(prefsSrc.includes('<MusicNotificationSettings'), 'Preferences must embed MusicNotificationSettings');
assert(prefsSrc.includes('listLocalFoldersApi'), 'Preferences must connect to /api/music/local-folders');

const topBarSrc = readRepo('frontend-mobile-preview/src/components/music/hub/MusicTopBar.tsx');
assert(topBarSrc.includes('setOfflineModeManual'), 'TopBar Avatar menu must toggle Modo offline');
assert(topBarSrc.includes('togglePrivateSession'), 'TopBar Avatar menu must toggle Sessão privada');
assert(topBarSrc.includes('clearPrivateSession'), 'TopBar must provide 1-tap exit badge for Private session');

const mobileNavSrc = readRepo('frontend-mobile-preview/src/components/music/hub/MusicMobileNav.tsx');
assert(mobileNavSrc.includes('setOfflineModeManual'), 'Mobile Avatar menu must toggle Modo offline');
assert(mobileNavSrc.includes('togglePrivateSession'), 'Mobile Avatar menu must toggle Sessão privada');
assert(mobileNavSrc.includes('clearPrivateSession'), 'Mobile header must provide 1-tap exit badge for Private session');

const railSrc = readRepo('frontend-mobile-preview/src/components/music/hub/MusicLibraryRail.tsx');
assert(railSrc.includes('imagex:music-focus-rail'), 'LibraryRail must respond to Ctrl/Cmd+Shift+B');

// 4. Bilingual i18n parity check for Phase 9 namespaces
const i18nMod = loadFunctionFromTsx('frontend-mobile-preview/src/i18n/musicHubTranslations.ts', {});
const pt = i18nMod.musicHubTranslationsPtBR;
const en = i18nMod.musicHubTranslationsEnUS;
for (const ns of ['equalizer', 'storage', 'shortcuts', 'profile', 'history', 'recap', 'preferences', 'avatarMenu']) {
  assert(pt[ns], `pt-BR missing namespace: ${ns}`);
  assert(en[ns], `en-US missing namespace: ${ns}`);
  assert.deepStrictEqual(
    Object.keys(pt[ns]).sort(),
    Object.keys(en[ns]).sort(),
    `i18n key mismatch in namespace ${ns}`,
  );
}

console.log('PASS: test_music_profile_recap_unit.cjs (EQ curve, history, profile, recap, prefs & i18n parity)');
