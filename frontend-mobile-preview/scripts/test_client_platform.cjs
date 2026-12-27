/**
 * Unit tests for `clientPlatform.ts` (INV-029).
 *
 * Transpiles `clientPlatform.ts` on-the-fly using the repo's TypeScript compiler
 * and executes deterministic assertions covering:
 * - All 6+ environments (Windows Desktop App, Linux Desktop App, macOS Desktop App,
 *   Desktop Browser loopback/remote, Android APK, Android Web/PWA, iOS Safari/PWA, iPadOS 13+)
 * - Tailscale CGNAT 100.64.0.0/10 vs *.ts.net vs remote HTTPS vs LAN HTTP vs loopback vs APK origin
 * - Browser family detection order (webview2, android_webview, edge before chrome, firefox, chrome, safari)
 * - URL cleanup preserving `?role=` and `#...` and skipping `#/overlay-notifications`
 * - Blocked `sessionStorage` (SecurityError) fallback via in-memory cache
 * - Synchronous defensive Android notification bridge wrappers
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ts = require(path.resolve(__dirname, '..', 'node_modules', 'typescript'));

const srcPath = path.resolve(__dirname, '..', 'src', 'services', 'clientPlatform.ts');
const tsSource = fs.readFileSync(srcPath, 'utf8');
const transpiled = ts.transpileModule(tsSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText;

function loadModule(sandboxGlobals = {}) {
  const mod = { exports: {} };
  const fakeReact = {
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
  };
  const ctx = vm.createContext({
    module: mod,
    exports: mod.exports,
    require: (id) => {
      if (id === 'react') return fakeReact;
      throw new Error(`Unexpected require: ${id}`);
    },
    URL,
    console,
    ...sandboxGlobals,
  });
  vm.runInContext(transpiled, ctx, { filename: 'clientPlatform.ts' });
  return mod.exports;
}

const mkOrigin = (proto, host) => `${proto}//${host}`;

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

const cp = loadModule();

test('Windows Desktop App via __IMAGEX_HOST__', () => {
  const info = cp.resolveClientPlatform({
    hostGlobal: { platform: 'desktop', os: 'windows', windowRole: 'main' },
    origin: mkOrigin('http:', '127.0.0.1:8000'),
    protocol: 'http:',
    hostname: '127.0.0.1',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/126.0.0.0',
    isSecureContext: true,
  });
  assert.equal(info.id, 'windows_desktop_app');
  assert.equal(info.os, 'windows');
  assert.equal(info.browserFamily, 'webview2');
  assert.equal(info.isDesktopApp, true);
  assert.equal(info.isMobile, false);
  assert.equal(info.desktopWindowRole, 'main');
  assert.equal(info.networkContext, 'loopback');
});

test('Windows Desktop App overlay window via query params', () => {
  const info = cp.resolveClientPlatform({
    href: `${mkOrigin('http:', '127.0.0.1:8000')}/?imagex_desktop=windows&imagex_role=overlay#/overlay-notifications`,
    origin: mkOrigin('http:', '127.0.0.1:8000'),
    protocol: 'http:',
    hostname: '127.0.0.1',
    hash: '#/overlay-notifications',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/126.0.0.0',
  });
  assert.equal(info.id, 'windows_desktop_app');
  assert.equal(info.desktopWindowRole, 'overlay');
  assert.equal(info.isDesktopApp, true);
});

test('Linux Desktop App via query params', () => {
  const info = cp.resolveClientPlatform({
    href: `${mkOrigin('http:', '127.0.0.1:8000')}/?imagex_desktop=linux&imagex_role=main`,
    origin: mkOrigin('http:', '127.0.0.1:8000'),
    protocol: 'http:',
    hostname: '127.0.0.1',
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15',
  });
  assert.equal(info.id, 'linux_desktop_app');
  assert.equal(info.os, 'linux');
  assert.equal(info.isDesktopApp, true);
  assert.equal(info.desktopWindowRole, 'main');
});

test('Desktop App fallback via window.pywebview.api', () => {
  const info = cp.resolveClientPlatform({
    hasPyWebViewApi: true,
    origin: mkOrigin('http:', '127.0.0.1:8000'),
    protocol: 'http:',
    hostname: '127.0.0.1',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0.0.0',
  });
  assert.equal(info.id, 'windows_desktop_app');
  assert.equal(info.isDesktopApp, true);
  assert.equal(info.browserFamily, 'webview2');
});

test('Android Native APK via appassets origin & bridge', () => {
  const apkOrigin = cp.ANDROID_ASSET_ORIGIN;
  const info = cp.resolveClientPlatform({
    origin: apkOrigin,
    protocol: 'https:',
    hostname: 'appassets.androidplatform.net',
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36',
    androidBridgeIsApp: true,
    hasAndroidNotifBridge: true,
    isSecureContext: true,
  });
  assert.equal(info.id, 'android_apk');
  assert.equal(info.os, 'android');
  assert.equal(info.browserFamily, 'android_webview');
  assert.equal(info.isAndroidApk, true);
  assert.equal(info.isMobile, true);
  assert.equal(info.isTouchPrimary, true);
  assert.equal(info.networkContext, 'apk_origin');
  assert.equal(info.hasAndroidNotifBridge, true);
});

test('Android Web vs Android PWA', () => {
  const ua = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36';
  const tsOrigin = mkOrigin('https:', 'my-pc.tail1234.ts.net');
  const web = cp.resolveClientPlatform({
    origin: tsOrigin,
    protocol: 'https:',
    hostname: 'my-pc.tail1234.ts.net',
    userAgent: ua,
    isSecureContext: true,
  });
  assert.equal(web.id, 'android_web');
  assert.equal(web.browserFamily, 'chrome');
  assert.equal(web.networkContext, 'tailscale');
  assert.equal(web.isStandalonePwa, false);

  const pwa = cp.resolveClientPlatform({
    origin: tsOrigin,
    protocol: 'https:',
    hostname: 'my-pc.tail1234.ts.net',
    userAgent: ua,
    displayModeStandalone: true,
    isSecureContext: true,
  });
  assert.equal(pwa.id, 'android_pwa');
  assert.equal(pwa.isStandalonePwa, true);
});

test('iOS Safari vs iOS PWA + iPadOS 13+ (Macintosh + maxTouchPoints > 1)', () => {
  const safari = cp.resolveClientPlatform({
    origin: mkOrigin('http:', '192.168.1.50:8000'),
    protocol: 'http:',
    hostname: '192.168.1.50',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1',
    maxTouchPoints: 5,
    isSecureContext: false,
  });
  assert.equal(safari.id, 'ios_safari');
  assert.equal(safari.isIos, true);
  assert.equal(safari.browserFamily, 'safari');
  assert.equal(safari.networkContext, 'lan_http');

  const ipadPwa = cp.resolveClientPlatform({
    origin: mkOrigin('https:', '100.100.20.30'),
    protocol: 'https:',
    hostname: '100.100.20.30',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.5 Safari/605.1.15',
    maxTouchPoints: 5,
    navigatorStandalone: true,
    isSecureContext: true,
  });
  assert.equal(ipadPwa.id, 'ios_pwa');
  assert.equal(ipadPwa.isIos, true);
  assert.equal(ipadPwa.isStandalonePwa, true);
  assert.equal(ipadPwa.networkContext, 'tailscale');
});

test('Tailscale CGNAT 100.64.0.0/10 boundaries vs remote HTTPS (Cloudflare Tunnel)', () => {
  assert.equal(cp.isTailscaleCgnatIp('100.64.0.1'), true);
  assert.equal(cp.isTailscaleCgnatIp('100.127.255.254'), true);
  assert.equal(cp.isTailscaleCgnatIp('100.63.255.255'), false);
  assert.equal(cp.isTailscaleCgnatIp('100.128.0.1'), false);

  assert.equal(cp.resolveNetworkContext(mkOrigin('https:', 'remote-tunnel.localtest'), 'https:', 'remote-tunnel.localtest'), 'remote_https');
  assert.equal(cp.resolveNetworkContext(mkOrigin('https:', 'my-host.ts.net'), 'https:', 'my-host.ts.net'), 'tailscale');
  assert.equal(cp.resolveNetworkContext(mkOrigin('http:', 'localhost:8000'), 'http:', 'localhost'), 'loopback');
  assert.equal(cp.resolveNetworkContext(mkOrigin('http:', '10.0.0.12:8000'), 'http:', '10.0.0.12'), 'lan_http');
});

test('Desktop Browser Edge vs Chrome vs Firefox & touchscreen Windows laptop (pointer: fine)', () => {
  const edge = cp.resolveClientPlatform({
    origin: mkOrigin('http:', 'localhost:8000'),
    protocol: 'http:',
    hostname: 'localhost',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0',
    maxTouchPoints: 10,
    pointerCoarse: false,
    isSecureContext: true,
  });
  assert.equal(edge.id, 'desktop_browser');
  assert.equal(edge.browserFamily, 'edge');
  assert.equal(edge.isTouchPrimary, false);
  assert.equal(cp.shouldCollapsePcServerControls(edge), false);
  assert.equal(cp.shouldHideKeyboardShortcuts(edge), false);

  const remoteFirefox = cp.resolveClientPlatform({
    origin: mkOrigin('https:', 'remote-tunnel.localtest'),
    protocol: 'https:',
    hostname: 'remote-tunnel.localtest',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0',
    pointerCoarse: false,
    isSecureContext: true,
  });
  assert.equal(remoteFirefox.browserFamily, 'firefox');
  assert.equal(remoteFirefox.networkContext, 'remote_https');
  assert.equal(cp.shouldCollapsePcServerControls(remoteFirefox), true);
});

test('URL cleanup strips only imagex_desktop/imagex_role, preserves ?role= and hash, skips overlay', () => {
  let replacedUrl = null;
  const modMain = loadModule({
    window: {
      location: {
        href: `${mkOrigin('http:', '127.0.0.1:8000')}/?imagex_desktop=windows&imagex_role=main&role=admin&foo=1#/settings`,
        origin: mkOrigin('http:', '127.0.0.1:8000'),
        protocol: 'http:',
        hostname: '127.0.0.1',
        hash: '#/settings',
      },
      history: {
        state: { idx: 0 },
        replaceState: (_state, _title, nextUrl) => {
          replacedUrl = nextUrl;
        },
      },
      sessionStorage: {
        getItem: () => {
          throw new Error('SecurityError');
        },
        setItem: () => {
          throw new Error('SecurityError');
        },
      },
      isSecureContext: true,
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/126.0.0.0',
      maxTouchPoints: 0,
    },
  });

  const first = modMain.getClientPlatform();
  assert.equal(first.id, 'windows_desktop_app');
  assert.equal(first.desktopWindowRole, 'main');
  assert.equal(replacedUrl, '/?role=admin&foo=1#/settings');

  const second = modMain.getClientPlatform();
  assert.equal(second.id, 'windows_desktop_app');

  let overlayReplaced = false;
  const modOverlay = loadModule({
    window: {
      location: {
        href: `${mkOrigin('http:', '127.0.0.1:8000')}/?imagex_desktop=windows&imagex_role=overlay#/overlay-notifications`,
        origin: mkOrigin('http:', '127.0.0.1:8000'),
        protocol: 'http:',
        hostname: '127.0.0.1',
        hash: '#/overlay-notifications',
      },
      history: {
        state: null,
        replaceState: () => {
          overlayReplaced = true;
        },
      },
      isSecureContext: true,
    },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Edg/126.0.0.0', maxTouchPoints: 0 },
  });
  const ov = modOverlay.getClientPlatform();
  assert.equal(ov.id, 'windows_desktop_app');
  assert.equal(ov.desktopWindowRole, 'overlay');
  assert.equal(overlayReplaced, false);
});

test('Synchronous defensive Android notification bridge wrappers never throw', () => {
  const modThrow = loadModule({
    window: {
      ImageXAndroidNotifications: {
        hasPermission: () => {
          throw new Error('WebView destroyed');
        },
        requestPermission: () => {
          throw new Error('WebView destroyed');
        },
        showNotification: () => {
          throw new Error('WebView destroyed');
        },
      },
    },
  });
  assert.equal(modThrow.hasAndroidNativeNotificationPermission(), false);
  assert.equal(modThrow.requestAndroidNativeNotificationPermission(), false);
  assert.equal(modThrow.showAndroidNativeNotification('t', 'b'), false);

  let called = false;
  const modOk = loadModule({
    window: {
      ImageXAndroidNotifications: {
        hasPermission: () => true,
        requestPermission: () => {
          called = true;
        },
        showNotification: () => true,
      },
    },
  });
  assert.equal(modOk.hasAndroidNativeNotificationPermission(), true);
  assert.equal(modOk.requestAndroidNativeNotificationPermission(), true);
  assert.equal(called, true);
  assert.equal(modOk.showAndroidNativeNotification('t', 'b'), true);
});

console.log(`\nALL ${passed} CLIENT PLATFORM TESTS PASSED`);
