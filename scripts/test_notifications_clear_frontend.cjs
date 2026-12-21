const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const front = path.join(root, 'frontend-mobile-preview');
const esbuild = require(path.join(front, 'node_modules', 'esbuild'));

function setupDomGlobals() {
  const lsMap = new Map();
  global.localStorage = {
    getItem: k => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => lsMap.set(k, String(v)),
    removeItem: k => lsMap.delete(k),
    clear: () => lsMap.clear(),
  };
  const ssMap = new Map();
  global.sessionStorage = {
    getItem: k => (ssMap.has(k) ? ssMap.get(k) : null),
    setItem: (k, v) => ssMap.set(k, String(v)),
    removeItem: k => ssMap.delete(k),
    clear: () => ssMap.clear(),
  };
  global.window = global;
  global.window.addEventListener = () => {};
  global.window.removeEventListener = () => {};
  global.window.dispatchEvent = () => {};
  global.window.location = {
    hostname: 'localhost',
    port: '5173',
    origin: 'http://localhost:5173',
    href: 'http://localhost:5173/',
    hash: '',
  };
  global.window.history = { replaceState: () => {}, pushState: () => {} };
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
    },
    title: '',
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelectorAll: () => [],
    getElementById: () => null,
    createElement: () => ({ style: {}, setAttribute: () => {} }),
  };
  global.AudioContext = undefined;
  global.webkitAudioContext = undefined;
  global.navigator = { mediaSession: null, userAgent: 'node-test' };
  global.BroadcastChannel = class MockBroadcastChannel {
    constructor(name) {
      this.name = name;
    }
    postMessage() {}
    close() {}
    addEventListener() {}
    removeEventListener() {}
  };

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
}

function loadBundle() {
  setupDomGlobals();
  const bundle = esbuild.buildSync({
    stdin: {
      resolveDir: front,
      loader: 'tsx',
      contents: `
        import React from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        export { React, renderToStaticMarkup };
        export { NotificationDrawerPanel } from './src/components/layout/NotificationDrawer';
        export { OverlayNotificationsShell } from './src/components/layout/OverlayNotificationsShell';
        export { NotificationMusicCard } from './src/components/music/player/NotificationMusicCard';
        export { NotificationMusicVolumeRow } from './src/components/music/player/NotificationMusicVolumeRow';
        export { resolveMusicVolumeCapabilities } from './src/services/musicVolumePlatform';
        export { useAppStore } from './src/store/useAppStore';
        export { useMusicPlayerStore } from './src/store/useMusicPlayerStore';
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
  const mod = new Module('notifications-clear-bundle');
  mod.paths = Module._nodeModulePaths(front);
  mod._compile(bundle.outputFiles[0].text, 'notifications-clear-bundle.cjs');
  return mod.exports;
}

const okJson = payload => ({ ok: true, status: 200, clone() { return this; }, json: async () => payload });

test('Single dismiss handles local and server items, clears toasts, blocks stale in-flight syncs, and retries failed DELETE', async () => {
  const fx = loadBundle();
  fx.useContentSafetyStore.setState({ hydrated: true, enabled: false, revision: 1 });
  fx.setSafeModeLockedRuntime(false);

  const requests = [];
  let failDeleteOnce = true;
  let releaseStaleFeed;
  const staleFeedPromise = new Promise(resolve => { releaseStaleFeed = resolve; });
  let feedCall = 0;

  global.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    requests.push(`${method} ${u}`);
    if (u.includes('/api/notifications/config')) return okJson({ language: 'pt-BR' });
    if (u.endsWith('/api/notifications/feed') && method === 'GET') {
      feedCall += 1;
      if (feedCall === 1) {
        return staleFeedPromise;
      }
      return okJson({
        notifications: [
          { id: 'srv-1', title: 'Server Alert', message: 'Body', timestamp: '10:00', type: 'info', isRead: false, serverManaged: true },
        ],
      });
    }
    if (u.includes('/api/notifications/feed/srv-1') && method === 'DELETE') {
      if (failDeleteOnce) {
        failDeleteOnce = false;
        throw new Error('offline');
      }
      return okJson({ ok: true, removed: true });
    }
    return okJson({ ok: true });
  };

  const localItem = { id: 'local-1', title: 'Local Done', message: 'Saved', timestamp: '09:59', type: 'success', isRead: false };
  const serverItem = { id: 'srv-1', title: 'Server Alert', message: 'Body', timestamp: '10:00', type: 'info', isRead: false, serverManaged: true };

  fx.useAppStore.setState({
    notifications: [serverItem, localItem],
    activeToasts: [serverItem, localItem],
  });

  // 1. Dismiss local notification: removes from list & activeToasts, never hits server DELETE
  await fx.useAppStore.getState().dismissServerNotification('local-1');
  assert.deepEqual(fx.useAppStore.getState().notifications.map(n => n.id), ['srv-1']);
  assert.deepEqual(fx.useAppStore.getState().activeToasts.map(n => n.id), ['srv-1']);
  assert.equal(requests.some(r => r.includes('DELETE') && r.includes('local-1')), false);

  // 2. Start an in-flight sync, then dismiss srv-1 while DELETE fails offline
  const inFlightSync = fx.useAppStore.getState().syncServerNotifications();
  await fx.useAppStore.getState().dismissServerNotification('srv-1');
  assert.deepEqual(fx.useAppStore.getState().notifications, []);
  assert.deepEqual(fx.useAppStore.getState().activeToasts, []);

  // Resolve stale in-flight feed — srv-1 MUST NOT resurrect
  releaseStaleFeed(okJson({ notifications: [serverItem] }));
  await inFlightSync;
  assert.deepEqual(fx.useAppStore.getState().notifications, []);

  // Next sync sees srv-1 still on server -> keeps it suppressed AND retries DELETE
  await fx.useAppStore.getState().syncServerNotifications();
  await new Promise(resolve => global.__origSetTimeout(resolve, 20));
  assert.deepEqual(fx.useAppStore.getState().notifications, []);
  assert.equal(requests.filter(r => r === 'DELETE /api/notifications/feed/srv-1').length, 2);
});

test('clearAllNotifications respects Safe Mode and persists deletion', async () => {
  const fx = loadBundle();
  const requests = [];
  global.fetch = async (url, init = {}) => {
    requests.push(`${init.method || 'GET'} ${url}`);
    return okJson({ ok: true, removed: 1 });
  };

  const sfwItem = { id: 'sfw-1', title: 'SFW', message: 'ok', timestamp: '10:00', type: 'info', isRead: false, serverManaged: true, isNsfw: false };
  const nsfwItem = { id: 'nsfw-1', title: 'NSFW', message: 'secret', timestamp: '10:01', type: 'info', isRead: false, serverManaged: true, isNsfw: true };
  const localItem = { id: 'loc-1', title: 'Local', message: 'done', timestamp: '10:02', type: 'success', isRead: false };

  // Safe Mode locked: clears SFW + local, preserves NSFW in memory
  fx.useContentSafetyStore.setState({ hydrated: true, enabled: true, revision: 2 });
  fx.setSafeModeLockedRuntime(true);
  fx.useAppStore.setState({
    notifications: [sfwItem, nsfwItem, localItem],
    activeToasts: [sfwItem, localItem],
  });
  await fx.useAppStore.getState().clearAllNotifications();
  assert.deepEqual(fx.useAppStore.getState().notifications.map(n => n.id), ['nsfw-1']);
  assert.deepEqual(fx.useAppStore.getState().activeToasts, []);
  assert.equal(requests.includes('DELETE /api/notifications/feed'), true);

  // Safe Mode unlocked: clears everything
  fx.useContentSafetyStore.setState({ hydrated: true, enabled: false, revision: 3 });
  fx.setSafeModeLockedRuntime(false);
  fx.useAppStore.setState({
    notifications: [sfwItem, nsfwItem],
    activeToasts: [nsfwItem],
  });
  await fx.useAppStore.getState().clearAllNotifications();
  assert.deepEqual(fx.useAppStore.getState().notifications, []);
  assert.deepEqual(fx.useAppStore.getState().activeToasts, []);
});

test('NotificationDrawerPanel and OverlayNotificationsShell expose Clear All and dismiss for local & server items', () => {
  const fx = loadBundle();
  assert.equal(fx.translations['pt-BR'].notifications.clearAll, 'Limpar tudo');
  assert.equal(fx.translations['en-US'].notifications.clearAll, 'Clear all');

  const localItem = { id: 'loc-1', title: 'Local Saved', message: 'ok', timestamp: '10:00', type: 'success', isRead: false };
  const serverItem = { id: 'srv-1', title: 'Server Note', message: 'hi', timestamp: '10:01', type: 'info', isRead: true, serverManaged: true };

  const drawerHtml = fx.renderToStaticMarkup(
    fx.React.createElement(fx.NotificationDrawerPanel, {
      open: true,
      safeModeEnabled: false,
      notifications: [localItem, serverItem],
      albums: [],
      settings: fx.useAppStore.getState().settings,
      onClose: () => {},
      onMarkAllRead: () => {},
      onClearAll: () => {},
      onNavigate: () => {},
      onDismissNotification: () => {},
    }),
  );
  assert.match(drawerHtml, /data-testid="notification-drawer-clear-all"/);
  assert.match(drawerHtml, /data-testid="dismiss-notification-loc-1"/);
  assert.match(drawerHtml, /data-testid="dismiss-notification-srv-1"/);

  const emptyDrawerHtml = fx.renderToStaticMarkup(
    fx.React.createElement(fx.NotificationDrawerPanel, {
      open: true,
      safeModeEnabled: false,
      notifications: [],
      albums: [],
      settings: fx.useAppStore.getState().settings,
      onClose: () => {},
      onMarkAllRead: () => {},
      onClearAll: () => {},
      onNavigate: () => {},
      onDismissNotification: () => {},
    }),
  );
  assert.match(emptyDrawerHtml, /<button[^>]*disabled=""[^>]*data-testid="notification-drawer-clear-all"/);

  const overlayHtml = fx.renderToStaticMarkup(fx.React.createElement(fx.OverlayNotificationsShell));
  assert.match(overlayHtml, /<button[^>]*disabled=""[^>]*data-overlay-clear-all="true"/);

  const overlaySrc = fs.readFileSync(
    path.join(front, 'src', 'components', 'layout', 'OverlayNotificationsShell.tsx'),
    'utf-8',
  );
  assert.match(overlaySrc, /data-overlay-clear-all="true"/);
  assert.match(overlaySrc, /data-overlay-dismiss-notification=\{notif\.id\}/);
  assert.doesNotMatch(overlaySrc, /notif\.serverManaged\s*&&\s*\(/);
});

test('NotificationMusicVolumeRow, NotificationMusicCard, and OverlayNotificationsShell expose bilingual volume slider and mute toggle', () => {
  const fx = loadBundle();

  const ptHtml = fx.renderToStaticMarkup(
    fx.React.createElement(fx.NotificationMusicVolumeRow, {
      volume: 0.68,
      muted: false,
      isEn: false,
      onSetVolume: () => {},
      onToggleMute: () => {},
    }),
  );
  assert.match(ptHtml, /data-notif-volume-row="true"/);
  assert.match(ptHtml, /data-notif-volume-mute="true"/);
  assert.match(ptHtml, /aria-label="Silenciar"/);
  assert.match(ptHtml, /type="range"/);
  assert.match(ptHtml, /aria-valuetext="68%"/);
  assert.match(ptHtml, />68%<\/span>/);

  const enMutedHtml = fx.renderToStaticMarkup(
    fx.React.createElement(fx.NotificationMusicVolumeRow, {
      volume: 0.68,
      muted: true,
      isEn: true,
      onSetVolume: () => {},
      onToggleMute: () => {},
    }),
  );
  assert.match(enMutedHtml, /aria-label="Unmute"/);
  assert.match(enMutedHtml, /aria-valuetext="0%"/);
  assert.match(enMutedHtml, />0%<\/span>/);

  const ptMutedHtml = fx.renderToStaticMarkup(
    fx.React.createElement(fx.NotificationMusicVolumeRow, {
      volume: 0.42,
      muted: true,
      isEn: false,
      onSetVolume: () => {},
      onToggleMute: () => {},
    }),
  );
  assert.match(ptMutedHtml, /aria-label="Ativar som"/);
  assert.match(ptMutedHtml, /aria-valuetext="0%"/);

  const cardSrc = fs.readFileSync(
    path.join(front, 'src', 'components', 'music', 'player', 'NotificationMusicCard.tsx'),
    'utf-8',
  );
  const overlaySrc = fs.readFileSync(
    path.join(front, 'src', 'components', 'layout', 'OverlayNotificationsShell.tsx'),
    'utf-8',
  );
  const hostSrc = fs.readFileSync(
    path.join(front, 'src', 'components', 'layout', 'OverlaySyncHost.tsx'),
    'utf-8',
  );
  const bridgeSrc = fs.readFileSync(
    path.join(front, 'src', 'services', 'overlaySyncBridge.ts'),
    'utf-8',
  );
  assert.match(cardSrc, /NotificationMusicVolumeRow/);
  assert.match(cardSrc, /musicTransport\.setVolume/);
  assert.match(cardSrc, /musicTransport\.toggleMute/);
  assert.match(overlaySrc, /NotificationMusicVolumeRow/);
  assert.match(overlaySrc, /type:\s*'set-volume'/);
  assert.match(overlaySrc, /type:\s*'toggle-mute'/);
  assert.doesNotMatch(overlaySrc, /title=\{/);
  assert.match(hostSrc, /case\s*'set-volume':/);
  assert.match(hostSrc, /case\s*'toggle-mute':/);
  assert.match(hostSrc, /musicTransport\.setVolume/);
  assert.match(hostSrc, /musicTransport\.toggleMute/);
  assert.match(bridgeSrc, /volume:\s*number/);
  assert.match(bridgeSrc, /muted:\s*boolean/);
});

test('Volume capabilities and UI differentiate Windows Desktop, Windows/Desktop Web, Android, and iOS PWA', () => {
  const fx = loadBundle();

  // 1. Windows Desktop (.exe / Overlay)
  const winDesktop = fx.resolveMusicVolumeCapabilities({
    isOverlaySurface: true,
    desktopApp: true,
    androidApp: false,
    iosWebKit: false,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  });
  assert.equal(winDesktop.platform, 'windows_desktop');
  assert.equal(winDesktop.supportsSlider, true);
  assert.equal(winDesktop.hardwareVolumeOnly, false);
  assert.equal(winDesktop.touchMode, false);
  assert.equal(winDesktop.useHaptics, false);

  const winDesktopHtml = fx.renderToStaticMarkup(
    fx.React.createElement(fx.NotificationMusicVolumeRow, {
      volume: 0.72,
      muted: false,
      isEn: false,
      capabilities: winDesktop,
      onSetVolume: () => {},
      onToggleMute: () => {},
    }),
  );
  assert.match(winDesktopHtml, /data-notif-volume-platform="windows_desktop"/);
  assert.match(winDesktopHtml, /data-notif-volume-mode="desktop-slider"/);
  assert.match(winDesktopHtml, /type="range"/);
  assert.match(winDesktopHtml, /aria-label="Volume"/);

  // 2. Windows Web browser (non-PyWebView)
  const winWeb = fx.resolveMusicVolumeCapabilities({
    isOverlaySurface: false,
    desktopApp: false,
    androidApp: false,
    iosWebKit: false,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/134.0.0.0',
  });
  assert.equal(winWeb.platform, 'windows_web');
  assert.equal(winWeb.supportsSlider, true);
  assert.equal(winWeb.touchMode, false);

  // 3. Android (APK or Android Web) -> touch slider + haptics + App volume label
  const androidCaps = fx.resolveMusicVolumeCapabilities({
    desktopApp: false,
    androidApp: true,
    iosWebKit: false,
    userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)',
  });
  assert.equal(androidCaps.platform, 'android');
  assert.equal(androidCaps.supportsSlider, true);
  assert.equal(androidCaps.touchMode, true);
  assert.equal(androidCaps.useHaptics, true);

  const androidHtml = fx.renderToStaticMarkup(
    fx.React.createElement(fx.NotificationMusicVolumeRow, {
      volume: 0.55,
      muted: false,
      isEn: false,
      capabilities: androidCaps,
      onSetVolume: () => {},
      onToggleMute: () => {},
    }),
  );
  assert.match(androidHtml, /data-notif-volume-platform="android"/);
  assert.match(androidHtml, /data-notif-volume-mode="touch-slider"/);
  assert.match(androidHtml, /notif-vol-slider[^"]*is-touch/);
  assert.match(androidHtml, /aria-label="Volume do app"/);
  assert.match(androidHtml, /w-9 h-9/);

  // 4. iOS PWA local playback (no Web Audio DSP) -> hardware volume buttons + working Mute toggle
  const iosPwaLocal = fx.resolveMusicVolumeCapabilities({
    desktopApp: false,
    androidApp: false,
    iosWebKit: true,
    iosStandalonePwa: true,
    isRemote: false,
    dspActive: false,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) Safari/604.1',
  });
  assert.equal(iosPwaLocal.platform, 'ios_pwa');
  assert.equal(iosPwaLocal.supportsSlider, false);
  assert.equal(iosPwaLocal.hardwareVolumeOnly, true);
  assert.equal(iosPwaLocal.touchMode, true);
  assert.equal(iosPwaLocal.useHaptics, true);

  const iosPwaPtHtml = fx.renderToStaticMarkup(
    fx.React.createElement(fx.NotificationMusicVolumeRow, {
      volume: 0.9,
      muted: false,
      isEn: false,
      capabilities: iosPwaLocal,
      onSetVolume: () => {},
      onToggleMute: () => {},
    }),
  );
  assert.match(iosPwaPtHtml, /data-notif-volume-platform="ios_pwa"/);
  assert.match(iosPwaPtHtml, /data-notif-volume-mode="ios-hardware-only"/);
  assert.doesNotMatch(iosPwaPtHtml, /type="range"/);
  assert.match(iosPwaPtHtml, /Use os botões físicos \(iOS PWA\)/);
  assert.match(iosPwaPtHtml, /aria-label="Silenciar"/);

  const iosPwaEnMutedHtml = fx.renderToStaticMarkup(
    fx.React.createElement(fx.NotificationMusicVolumeRow, {
      volume: 0.9,
      muted: true,
      isEn: true,
      capabilities: iosPwaLocal,
      onSetVolume: () => {},
      onToggleMute: () => {},
    }),
  );
  assert.match(iosPwaEnMutedHtml, /Muted — tap to unmute/);
  assert.match(iosPwaEnMutedHtml, /aria-label="Unmute"/);

  // 5. iOS PWA controlling remote Desktop PC -> slider re-enabled for remote device
  const iosPwaRemote = fx.resolveMusicVolumeCapabilities({
    desktopApp: false,
    androidApp: false,
    iosWebKit: true,
    iosStandalonePwa: true,
    isRemote: true,
    dspActive: false,
  });
  assert.equal(iosPwaRemote.platform, 'ios_pwa');
  assert.equal(iosPwaRemote.supportsSlider, true);
  assert.equal(iosPwaRemote.hardwareVolumeOnly, false);

  // 6. MusicAudioEngine explicitly sets .muted on native <audio> elements for iOS Safari/PWA
  const engineSrc = fs.readFileSync(
    path.join(front, 'src', 'components', 'music', 'player', 'MusicAudioEngine.tsx'),
    'utf-8',
  );
  assert.match(engineSrc, /activeEl\.muted\s*=\s*shouldMute/);
  assert.match(engineSrc, /standbyEl\.muted\s*=\s*shouldMute/);
});
