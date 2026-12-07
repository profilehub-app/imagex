const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const front = path.resolve(__dirname, '../frontend-mobile-preview');
const esbuild = require(path.join(front, 'node_modules/esbuild'));

function setupDomGlobals() {
  const storage = new Map();
  global.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
    clear: () => storage.clear(),
  };
  global.window = global;
  global.window.addEventListener = () => {};
  global.window.removeEventListener = () => {};
  global.window.matchMedia = () => ({ matches: false });
  global.document = {
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    createElement: () => ({ style: {}, setAttribute() {}, remove() {}, appendChild() {} }),
  };
}

function loadBundle(stdinContents, name) {
  const res = esbuild.buildSync({
    stdin: { contents: stdinContents, resolveDir: front, loader: 'ts' },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
  });
  const mod = new Module(name, module);
  mod.filename = path.join(front, name);
  mod.paths = Module._nodeModulePaths(front);
  mod._compile(res.outputFiles[0].text, mod.filename);
  return mod.exports;
}

function main() {
  setupDomGlobals();

  let passed = 0;

  // 1. Touch gesture unit tests
  {
    const {
      evaluatePullToRefresh,
      evaluateHorizontalDestinationSwipe,
      evaluateSheetSwipeDismiss,
      isHorizontalScrollableAncestor,
    } = loadBundle(
      `export * from './src/components/profile-hub/timeline/timelineTouchGestures';`,
      'virtual-gestures.ts',
    );

    // Pull-to-refresh blocked when scrollTop > 1
    assert.deepEqual(
      evaluatePullToRefresh({ scrollTop: 20, deltaY: 90, deltaX: 0 }),
      { active: false, pullPx: 0, progress: 0, armed: false },
    );
    // Pull-to-refresh not armed below 72px, armed at >=72px
    const midPull = evaluatePullToRefresh({ scrollTop: 0, deltaY: 40, deltaX: 4 });
    assert.equal(midPull.active, true);
    assert.equal(midPull.armed, false);
    const armedPull = evaluatePullToRefresh({ scrollTop: 0, deltaY: 76, deltaX: 5 });
    assert.equal(armedPull.active, true);
    assert.equal(armedPull.armed, true);

    // Edge-back when startX <= 24 and deltaX > 48
    assert.deepEqual(
      evaluateHorizontalDestinationSwipe({
        startX: 16,
        deltaX: 84,
        deltaY: 10,
        durationMs: 210,
        destinations: ['for_you', 'following', 'explore'],
        currentIndex: 1,
      }),
      { kind: 'edge_back' },
    );

    // Swipe left advances destination; right goes back; clamps at bounds
    assert.deepEqual(
      evaluateHorizontalDestinationSwipe({
        startX: 280,
        deltaX: -90,
        deltaY: 12,
        durationMs: 220,
        destinations: ['for_you', 'following', 'explore'],
        currentIndex: 0,
      }),
      { kind: 'switch_destination', nextDestination: 'following', direction: 'next' },
    );
    assert.deepEqual(
      evaluateHorizontalDestinationSwipe({
        startX: 280,
        deltaX: 90,
        deltaY: 12,
        durationMs: 220,
        destinations: ['for_you', 'following', 'explore'],
        currentIndex: 0,
      }),
      { kind: 'none' },
    );

    // Bottom sheet swipe-down dismiss rules
    assert.equal(
      evaluateSheetSwipeDismiss({ deltaY: 40, velocityPxPerMs: 0.1, sheetHeightPx: 400 }).shouldDismiss,
      false,
    );
    assert.equal(
      evaluateSheetSwipeDismiss({ deltaY: 45, velocityPxPerMs: 0.65, sheetHeightPx: 400 }).shouldDismiss,
      true,
    );
    assert.equal(
      evaluateSheetSwipeDismiss({ deltaY: 120, velocityPxPerMs: 0.1, sheetHeightPx: 400 }).shouldDismiss,
      true,
    );

    // Scrollable horizontal ancestor guard
    const boundary = {
      getAttribute: () => null,
      clientWidth: 390,
      scrollWidth: 390,
      parentElement: null,
    };
    const carousel = {
      getAttribute: (name) => (name === 'data-swipe-ignore' ? 'true' : null),
      clientWidth: 300,
      scrollWidth: 900,
      parentElement: boundary,
    };
    const child = {
      getAttribute: () => null,
      clientWidth: 200,
      scrollWidth: 200,
      parentElement: carousel,
      closest: () => child,
    };
    assert.equal(isHorizontalScrollableAncestor(child, boundary), true);
    assert.equal(isHorizontalScrollableAncestor(boundary, boundary), false);

    passed++;
    console.log('[OK] Test 1: Touch gesture rules (pull 72px, edge <=24px, destination bounds, carousel guard, sheet dismiss)');
  }

  // 2. Selective Web Audio sound auto-mute & motion preference tests
  {
    let heartCalls = 0;
    const mod = loadBundle(
      `
      export * from './src/components/profile-hub/timeline/timelineLivingMotion';
      export { useAppStore } from './src/store/useAppStore';
      export { useMusicPlayerStore } from './src/store/useMusicPlayerStore';
      export { soundEffects } from './src/services/soundEffects';
      `,
      'virtual-motion.ts',
    );
    const origHeart = mod.soundEffects.heartLike;
    mod.soundEffects.heartLike = (...args) => {
      heartCalls++;
      return origHeart.apply(mod.soundEffects, args);
    };

    // Disabled sound -> never plays
    mod.useAppStore.setState({
      settings: { ...mod.useAppStore.getState().settings, soundEnabled: false, disableAllAnimations: true },
    });
    assert.equal(mod.isTimelineMotionDisabled(), true);
    mod.playTimelineUiSound('heart', true);
    assert.equal(heartCalls, 0);

    // Sound enabled + Music playing -> auto-muted
    mod.useAppStore.setState({
      settings: { ...mod.useAppStore.getState().settings, soundEnabled: true, disableAllAnimations: false },
    });
    mod.useMusicPlayerStore.setState({ status: 'playing' });
    mod.playTimelineUiSound('heart', true);
    assert.equal(heartCalls, 0, 'must mute UI chime while Music Player plays');

    // Music paused + unmuted <video> playing in DOM -> auto-muted
    mod.useMusicPlayerStore.setState({ status: 'paused' });
    global.document.querySelectorAll = () => [{ paused: false, ended: false, muted: false, readyState: 2 }];
    mod.playTimelineUiSound('heart', true);
    assert.equal(heartCalls, 0, 'must mute UI chime while an unmuted <video> plays');

    // All media paused -> plays official heart chime
    global.document.querySelectorAll = () => [];
    mod.playTimelineUiSound('heart', true);
    assert.equal(heartCalls, 1, 'should play official Harpa Doce chime when enabled and silent');

    passed++;
    console.log('[OK] Test 2: Híbrida Viva motion flags & media-aware selective Web Audio auto-mute');
  }

  // 3. CSS & i18n contracts
  {
    const css = fs.readFileSync(
      path.join(front, 'src/components/profile-hub/timeline/timeline-theme.css'),
      'utf8',
    );
    for (const token of [
      '.tl-tier1',
      '.tl-btn-3d',
      '.tl-btn-shell',
      'rotateX(22deg)',
      '.tl-btn-icon-upright',
      '.tl-morph-box',
      '.tl-halo-ring',
      '.tl-blush-love',
      '[data-disable-animations="true"]',
      '@media (prefers-reduced-motion: reduce)',
    ]) {
      assert.ok(css.includes(token), `timeline-theme.css must define ${token}`);
    }

    const i18nMod = loadBundle(
      `export { translations } from './src/i18n/translations';`,
      'virtual-i18n.ts',
    );
    const ptKeys = Object.keys(i18nMod.translations['pt-BR'].profileTimeline).sort();
    const enKeys = Object.keys(i18nMod.translations['en-US'].profileTimeline).sort();
    assert.deepEqual(ptKeys, enKeys, 'pt-BR and en-US profileTimeline keys must have 100% parity');
    assert.ok(ptKeys.includes('pullToRefresh') && ptKeys.includes('releaseToRefresh'));

    passed++;
    console.log('[OK] Test 3: CSS Híbrida Viva tokens & bilingual pullToRefresh i18n parity');
  }

  console.log(`\nALL TIMELINE MOTION & GESTURE TESTS PASSED (${passed}/3)`);
}

main();
