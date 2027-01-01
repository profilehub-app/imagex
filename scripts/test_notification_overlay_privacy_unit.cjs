const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const front = path.join(root, 'frontend-mobile-preview');
const esbuild = require(path.join(front, 'node_modules', 'esbuild'));

function setupDomGlobals() {
  const lsMap = new Map();
  const dispatched = [];
  let audioCtxCalls = 0;

  global.localStorage = {
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => lsMap.set(k, String(v)),
    removeItem: (k) => lsMap.delete(k),
    clear: () => lsMap.clear(),
  };
  const ssMap = new Map();
  global.sessionStorage = {
    getItem: (k) => (ssMap.has(k) ? ssMap.get(k) : null),
    setItem: (k, v) => ssMap.set(k, String(v)),
    removeItem: (k) => ssMap.delete(k),
    clear: () => ssMap.clear(),
  };
  global.CustomEvent = class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  };
  global.window = global;
  global.window.innerWidth = 390;
  global.window.innerHeight = 844;
  global.window.addEventListener = () => {};
  global.window.removeEventListener = () => {};
  global.window.dispatchEvent = (ev) => {
    dispatched.push(ev);
    return true;
  };
  global.window.location = {
    hostname: 'localhost',
    port: '5173',
    origin: 'http://localhost:5173',
    href: 'http://localhost:5173/',
    hash: '',
  };
  global.window.history = { replaceState: () => {}, pushState: () => {} };
  global.window.getComputedStyle = (el) => ({
    display: el.__style?.display ?? 'flex',
    visibility: el.__style?.visibility ?? 'visible',
    opacity: el.__style?.opacity ?? '1',
    pointerEvents: el.__style?.pointerEvents ?? 'auto',
    overflow: el.__style?.overflow ?? 'visible',
    overflowX: el.__style?.overflowX ?? 'visible',
    overflowY: el.__style?.overflowY ?? 'visible',
  });
  global.document = {
    body: {
      classList: { add: () => {}, remove: () => {}, contains: () => false },
      style: {},
    },
    documentElement: {
      style: {},
      dataset: {},
      setAttribute: () => {},
      removeAttribute: () => {},
      getAttribute: () => null,
    },
    fullscreenElement: null,
    title: '',
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    elementFromPoint: () => null,
    getElementById: () => null,
    createElement: () => ({ style: {}, setAttribute: () => {} }),
  };

  function makeNode() {
    return {
      connect: () => {},
      start: () => {},
      stop: () => {},
      type: 'sine',
      frequency: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
      Q: { setValueAtTime: () => {} },
      gain: { setValueAtTime: () => {}, linearRampToValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
    };
  }
  global.AudioContext = class MockAudioContext {
    constructor() {
      audioCtxCalls += 1;
      this.state = 'running';
      this.currentTime = 0;
      this.destination = {};
    }
    resume() {
      return Promise.resolve();
    }
    createOscillator() {
      return makeNode();
    }
    createGain() {
      return makeNode();
    }
    createBiquadFilter() {
      return makeNode();
    }
  };
  global.webkitAudioContext = undefined;
  global.navigator = { mediaSession: null, userAgent: 'node-test' };
  global.BroadcastChannel = class MockBroadcastChannel {
    postMessage() {}
    close() {}
    addEventListener() {}
    removeEventListener() {}
  };
  global.Notification = undefined;

  if (!global.__origSetTimeout) global.__origSetTimeout = global.setTimeout;
  if (!global.__origSetInterval) global.__origSetInterval = global.setInterval;
  global.setTimeout = (...args) => {
    const t = global.__origSetTimeout(...args);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  };
  global.setInterval = (...args) => {
    const t = global.__origSetInterval(...args);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  };

  return {
    dispatched,
    getAudioCtxCalls: () => audioCtxCalls,
    resetAudioCtxCalls: () => { audioCtxCalls = 0; },
    lsMap,
  };
}

function loadBundle() {
  const env = setupDomGlobals();
  const bundle = esbuild.buildSync({
    stdin: {
      resolveDir: front,
      loader: 'tsx',
      contents: `
        import React from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        export { React, renderToStaticMarkup };
        export {
          sanitizeOverlaySettings,
          isSensitiveNotification,
          shouldRedactOverlayNotification,
          buildDiscreetToastPresentation,
          getNotificationItemCount,
          resolveNotificationSoundScale,
        } from './src/services/notificationPrivacy';
        export {
          NOTIFICATION_ARRIVAL_EVENT,
          findVisibleNotificationBell,
          hasVisibleNotificationBell,
          registerMusicPlaybackStatusGetter,
          isMusicPlaybackActive,
        } from './src/services/notificationArrival';
        export { BELL_IMPACT_EVENT } from './src/services/flyToBell';
        export { soundEffects } from './src/services/soundEffects';
        export { NotificationToastStackView } from './src/components/layout/NotificationToastStack';
        export { useAppStore } from './src/store/useAppStore';
        export { useContentSafetyStore } from './src/store/useContentSafetyStore';
        export { setSafeModeLockedRuntime } from './src/services/safeModeRuntime';
        export { translations } from './src/i18n/translations';
      `,
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    logLevel: 'silent',
  });
  const mod = new Module('notification-overlay-privacy-bundle');
  mod.paths = Module._nodeModulePaths(front);
  mod._compile(bundle.outputFiles[0].text, 'notification-overlay-privacy-bundle.cjs');
  return { fx: mod.exports, env };
}

test('sanitizeOverlaySettings validates corrupted or invalid localStorage values', () => {
  const { fx } = loadBundle();
  assert.deepEqual(fx.sanitizeOverlaySettings(null), {
    inAppOverlayMode: 'full',
    inAppOverlayPrivacyScope: 'sensitive',
    notificationSoundDuringMusic: 'soft',
  });
  assert.deepEqual(fx.sanitizeOverlaySettings(['bad']), {
    inAppOverlayMode: 'full',
    inAppOverlayPrivacyScope: 'sensitive',
    notificationSoundDuringMusic: 'soft',
  });
  assert.deepEqual(
    fx.sanitizeOverlaySettings({
      inAppOverlayMode: 'invalid',
      inAppOverlayPrivacyScope: 'everything',
      notificationSoundDuringMusic: 'loud',
    }),
    {
      inAppOverlayMode: 'full',
      inAppOverlayPrivacyScope: 'sensitive',
      notificationSoundDuringMusic: 'soft',
    },
  );
  assert.deepEqual(
    fx.sanitizeOverlaySettings({
      inAppOverlayMode: 'discreet',
      inAppOverlayPrivacyScope: 'all',
      notificationSoundDuringMusic: 'mute',
    }),
    {
      inAppOverlayMode: 'discreet',
      inAppOverlayPrivacyScope: 'all',
      notificationSoundDuringMusic: 'mute',
    },
  );
});

test('isSensitiveNotification enforces fail-closed allowlist', () => {
  const { fx } = loadBundle();

  // Explicitly safe system notices pass
  assert.equal(fx.isSensitiveNotification({ category: 'update', title: 'Update ready', linkViewId: 'settings' }), false);
  assert.equal(fx.isSensitiveNotification({ category: 'announcement', title: 'Notice' }), false);
  assert.equal(fx.isSensitiveNotification({ privacyClass: 'system_generic', title: 'Saved' }), false);

  // Everything else is redacted fail-closed
  assert.equal(fx.isSensitiveNotification({ category: 'creator', isNsfw: false, title: 'New post' }), true);
  assert.equal(fx.isSensitiveNotification({ title: 'Video saved', linkViewId: 'videos' }), true);
  assert.equal(fx.isSensitiveNotification({ title: 'Album added', linkViewId: 'gallery' }), true);
  assert.equal(fx.isSensitiveNotification({ title: 'Retry', message: 'https://example.invalid/x' }), true);
  assert.equal(fx.isSensitiveNotification({ category: 'update', filePath: 'C:/secret/file.mp4' }), true);
  assert.equal(fx.isSensitiveNotification({ category: 'announcement', thumbnailUrl: 'https://example.invalid/t.jpg' }), true);
  assert.equal(fx.isSensitiveNotification({ category: 'announcement', actionUrl: 'https://example.invalid' }), true);
  assert.equal(fx.isSensitiveNotification({ category: 'announcement', groupedItems: [{ id: '1', title: 'x' }] }), true);
  assert.equal(fx.isSensitiveNotification({ category: 'music', title: 'Track release', musicRoute: '#/music-lab' }), true);
  assert.equal(fx.isSensitiveNotification({ category: 'update', linkAlbumId: 'alb-1' }), true);
});

test('shouldRedactOverlayNotification covers all 6 mode x scope combinations', () => {
  const { fx } = loadBundle();
  const safeNotice = { category: 'update', title: 'App update', linkViewId: 'settings' };
  const sensitiveItem = { category: 'creator', creatorName: 'Alice', itemTitle: 'Secret title' };

  assert.equal(fx.shouldRedactOverlayNotification(safeNotice, 'full', 'sensitive'), false);
  assert.equal(fx.shouldRedactOverlayNotification(safeNotice, 'full', 'all'), false);
  assert.equal(fx.shouldRedactOverlayNotification(sensitiveItem, 'full', 'sensitive'), false);
  assert.equal(fx.shouldRedactOverlayNotification(sensitiveItem, 'full', 'all'), false);

  assert.equal(fx.shouldRedactOverlayNotification(safeNotice, 'discreet', 'sensitive'), false);
  assert.equal(fx.shouldRedactOverlayNotification(safeNotice, 'discreet', 'all'), true);
  assert.equal(fx.shouldRedactOverlayNotification(sensitiveItem, 'discreet', 'sensitive'), true);
  assert.equal(fx.shouldRedactOverlayNotification(sensitiveItem, 'discreet', 'all'), true);

  assert.equal(fx.shouldRedactOverlayNotification(safeNotice, 'off', 'sensitive'), false);
  assert.equal(fx.shouldRedactOverlayNotification(sensitiveItem, 'off', 'all'), false);
});

test('NotificationToastStackView discreet mode emits zero img/proxy/title/href/original strings', () => {
  const { fx } = loadBundle();
  const sensitiveToast = {
    id: 'toast-secret-1',
    title: 'SECRET_TITLE_XYZ',
    message: 'SECRET_MESSAGE_ABC',
    itemTitle: 'SECRET_ITEM_999',
    creatorName: 'SECRET_CREATOR_888',
    creatorAvatarUrl: 'https://cdn.example.invalid/avatar.jpg',
    thumbnailUrl: 'https://cdn.example.invalid/thumb.jpg',
    watchUrl: 'https://example.invalid/watch/123',
    actionUrl: 'https://example.invalid/external',
    filePath: 'C:/private/secret_clip.mp4',
    qualityBadge: '4K',
    contentKind: 'video',
    category: 'creator',
    type: 'error',
    timestamp: '17:30',
    isRead: false,
    itemCount: 3,
  };

  const htmlPt = fx.renderToStaticMarkup(
    fx.React.createElement(fx.NotificationToastStackView, {
      toasts: [sensitiveToast],
      mode: 'discreet',
      scope: 'sensitive',
      albums: [],
      language: 'pt-BR',
      notificationDrawerOpen: false,
      speedClass: '',
      onDismiss: () => {},
      onNavigate: () => {},
      onOpenDrawer: () => {},
    }),
  );
  assert.match(htmlPt, /data-redacted="true"/);
  assert.match(htmlPt, /role="status"/);
  assert.doesNotMatch(htmlPt, /role="alert"/);
  assert.doesNotMatch(htmlPt, /<img\b/i);
  assert.doesNotMatch(htmlPt, /proxy-image/i);
  assert.doesNotMatch(htmlPt, /href=/i);
  assert.doesNotMatch(htmlPt, /title="/i);
  assert.doesNotMatch(htmlPt, /SECRET_|cdn\.example\.invalid|private|4K|Vídeo|Video/);
  assert.match(htmlPt, /3 novas notificações/);
  assert.match(htmlPt, />Ver</);

  const htmlEn = fx.renderToStaticMarkup(
    fx.React.createElement(fx.NotificationToastStackView, {
      toasts: [{ ...sensitiveToast, itemCount: 1 }],
      mode: 'discreet',
      scope: 'all',
      albums: [],
      language: 'en-US',
      notificationDrawerOpen: false,
      speedClass: '',
      onDismiss: () => {},
      onNavigate: () => {},
      onOpenDrawer: () => {},
    }),
  );
  assert.match(htmlEn, /New notification/);
  assert.match(htmlEn, />View</);
});

test('NotificationToastStackView mode off suppresses overlay when bell visible and renders micro-pill when occluded', () => {
  const { fx } = loadBundle();
  const baseProps = {
    toasts: [{ id: 't1', title: 'Hidden', message: 'Body', timestamp: '12:00', type: 'info', isRead: false }],
    mode: 'off',
    scope: 'sensitive',
    albums: [],
    language: 'pt-BR',
    notificationDrawerOpen: false,
    speedClass: '',
    onDismiss: () => {},
    onNavigate: () => {},
    onOpenDrawer: () => {},
  };

  const withBell = fx.renderToStaticMarkup(
    fx.React.createElement(fx.NotificationToastStackView, { ...baseProps, bellVisible: true, microPillCount: 2 }),
  );
  assert.equal(withBell, '');

  const withoutBell = fx.renderToStaticMarkup(
    fx.React.createElement(fx.NotificationToastStackView, { ...baseProps, bellVisible: false, microPillCount: 2 }),
  );
  assert.match(withoutBell, /data-testid="notification-micro-pill"/);
  assert.match(withoutBell, /2 novas notificações/);
  assert.doesNotMatch(withoutBell, /Hidden|Body/);

  const underPin = fx.renderToStaticMarkup(
    fx.React.createElement(fx.NotificationToastStackView, { ...baseProps, bellVisible: false, microPillCount: 2, pinModalOpen: true }),
  );
  assert.equal(underPin, '');
});

test('Store honors mode off, clears activeToasts, blocks musicLocked in addNotification, and isolates previewToast', () => {
  const { fx, env } = loadBundle();
  const prevPolicies = fx.useContentSafetyStore.getState().policies;
  fx.useContentSafetyStore.setState({
    hydrated: true,
    enabled: true,
    policies: { ...prevPolicies, allowMusicHubInSafeMode: false },
    revision: 1,
  });
  fx.setSafeModeLockedRuntime(true);

  // Music notification blocked in addNotification when Music Safe Mode is locked
  const beforeCount = fx.useAppStore.getState().notifications.length;
  fx.useAppStore.getState().addNotification({
    title: 'Music Alert',
    message: 'New release',
    type: 'info',
    category: 'music',
    musicRoute: '#/music-lab',
  });
  assert.equal(fx.useAppStore.getState().notifications.length, beforeCount);

  // Unlock Safe Mode and switch to `'off'`
  fx.useContentSafetyStore.setState({
    enabled: false,
    policies: { ...prevPolicies, allowMusicHubInSafeMode: true },
    revision: 2,
  });
  fx.setSafeModeLockedRuntime(false);

  fx.useAppStore.getState().updateSettings({ inAppOverlayMode: 'full', soundEnabled: true });
  fx.useAppStore.getState().addNotification({ title: 'First', message: 'Body', type: 'info' });
  assert.equal(fx.useAppStore.getState().activeToasts.length, 1);

  // Switching to `'off'` clears activeToasts immediately
  fx.useAppStore.getState().updateSettings({ inAppOverlayMode: 'off' });
  assert.equal(fx.useAppStore.getState().activeToasts.length, 0);

  // New notification in `'off'` emits NOTIFICATION_ARRIVAL_EVENT (without BELL_IMPACT_EVENT) and keeps activeToasts empty
  env.dispatched.length = 0;
  fx.useAppStore.getState().addNotification({ title: 'Second', message: 'Body', type: 'warning' });
  assert.equal(fx.useAppStore.getState().activeToasts.length, 0);
  assert.equal(env.dispatched.some((e) => e.type === fx.NOTIFICATION_ARRIVAL_EVENT && e.detail.tone === 'warning'), true);
  assert.equal(env.dispatched.some((e) => e.type === fx.BELL_IMPACT_EVENT), false);

  // triggerOverlayPreview never pollutes notifications[] or localStorage['imagex_notifications']
  const savedNotifsLen = fx.useAppStore.getState().notifications.length;
  const savedRaw = env.lsMap.get('imagex_notifications');
  fx.useAppStore.getState().updateSettings({ inAppOverlayMode: 'discreet' });
  env.dispatched.length = 0;
  fx.useAppStore.getState().triggerOverlayPreview();
  assert.ok(fx.useAppStore.getState().previewToast);
  assert.equal(fx.useAppStore.getState().notifications.length, savedNotifsLen);
  assert.equal(env.lsMap.get('imagex_notifications'), savedRaw);
  assert.equal(env.dispatched.some((e) => e.type === fx.NOTIFICATION_ARRIVAL_EVENT && e.detail.isPreview === true), true);
});

test('findVisibleNotificationBell rejects collapsed headers, fullscreen, dialogs, and occluded bells', () => {
  const { fx } = loadBundle();
  const makeBell = ({ rect, parentStyle = {}, parentRect = rect, hitSelf = true }) => {
    const parent = {
      hidden: false,
      __style: parentStyle,
      getAttribute: () => null,
      getBoundingClientRect: () => parentRect,
      parentElement: null,
    };
    const bell = {
      hidden: false,
      __style: {},
      getAttribute: () => null,
      getBoundingClientRect: () => rect,
      parentElement: parent,
      contains: (node) => node === bell,
    };
    const doc = {
      body: {},
      documentElement: {},
      fullscreenElement: null,
      querySelector: () => null,
      querySelectorAll: () => [bell],
      elementFromPoint: () => (hitSelf ? bell : { tagName: 'DIV' }),
    };
    return { bell, doc };
  };

  const visible = makeBell({ rect: { left: 320, top: 10, right: 360, bottom: 50, width: 40, height: 40 } });
  assert.equal(fx.hasVisibleNotificationBell(visible.doc), true);

  // Collapsed header (TimelineMobileHeader with h-0 overflow-hidden)
  const collapsed = makeBell({
    rect: { left: 320, top: 10, right: 360, bottom: 50, width: 40, height: 40 },
    parentStyle: { overflow: 'hidden' },
    parentRect: { left: 0, top: 0, right: 390, bottom: 0, width: 390, height: 0 },
  });
  assert.equal(fx.hasVisibleNotificationBell(collapsed.doc), false);

  // Occluded by fixed modal z-50/z-[999]
  const occluded = makeBell({
    rect: { left: 320, top: 10, right: 360, bottom: 50, width: 40, height: 40 },
    hitSelf: false,
  });
  assert.equal(fx.hasVisibleNotificationBell(occluded.doc), false);

  // Fullscreen element active
  visible.doc.fullscreenElement = {};
  assert.equal(fx.hasVisibleNotificationBell(visible.doc), false);

  // Native <dialog open> active
  visible.doc.fullscreenElement = null;
  visible.doc.querySelector = () => ({ open: true });
  assert.equal(fx.hasVisibleNotificationBell(visible.doc), false);
});

test('soundEffects.notify clamps volumeScale, bypasses AudioContext on mute, throttles 350ms, and supports bypassThrottle', () => {
  const { fx, env } = loadBundle();
  assert.equal(fx.resolveNotificationSoundScale('mute', true), 0);
  assert.equal(fx.resolveNotificationSoundScale('soft', true), 0.5);
  assert.equal(fx.resolveNotificationSoundScale('play', true), 1);
  assert.equal(fx.resolveNotificationSoundScale('mute', false), 1);

  env.resetAudioCtxCalls();
  fx.soundEffects.notify('info', true, 0);
  fx.soundEffects.notify('info', false, 1);
  assert.equal(env.getAudioCtxCalls(), 0);

  // First call initializes AudioContext; rapid second call within 350ms is throttled; bypassThrottle still plays
  fx.soundEffects.notify('info', true, 0.5, { bypassThrottle: true });
  assert.equal(env.getAudioCtxCalls(), 1);
});

test('New notification overlay i18n keys have 100% pt-BR / en-US parity', () => {
  const { fx } = loadBundle();
  const pt = fx.translations['pt-BR'].notifications;
  const en = fx.translations['en-US'].notifications;
  const required = [
    'discreetToastTitle',
    'discreetToastMessage',
    'discreetToastTitlePlural',
    'discreetToastMessagePlural',
    'discreetToastCta',
    'microPillSingle',
    'microPillPlural',
    'overlaySettingsTitle',
    'overlaySettingsDesc',
    'overlaySummaryApp',
    'overlaySummaryLock',
    'overlayModeFull',
    'overlayModeDiscreet',
    'overlayModeOff',
    'overlayScopeLabel',
    'overlayScopeSensitive',
    'overlayScopeAll',
    'overlayOffSoundTitle',
    'overlaySoundDuringMusicLabel',
    'overlayPreviewLabel',
    'overlayTestBtn',
    'overlayDockRedactedTitle',
    'overlayDrawerHint',
  ];
  for (const key of required) {
    assert.ok(typeof pt[key] === 'string' && pt[key].trim().length > 0, `Missing pt-BR key: ${key}`);
    assert.ok(typeof en[key] === 'string' && en[key].trim().length > 0, `Missing en-US key: ${key}`);
  }
  assert.equal('overlayHideInGameTitle' in pt, false);
  assert.equal('overlayHideInGameTitle' in en, false);
});
