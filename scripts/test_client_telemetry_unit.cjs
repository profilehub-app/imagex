const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ts = require(path.join(__dirname, '..', 'frontend-mobile-preview', 'node_modules', 'typescript'));

function transpileTs(filePath) {
  const source = fs.readFileSync(filePath, 'utf8');
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: filePath,
  }).outputText;
}

function loadClientTelemetry(mockEnv) {
  const listeners = new Map();
  const store = new Map(Object.entries(mockEnv.storage || {}));
  const fetches = [];

  const mockWindow = {
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    removeEventListener: (ev, fn) => {
      const list = listeners.get(ev) || [];
      listeners.set(ev, list.filter((item) => item !== fn));
    },
    setTimeout,
    clearTimeout,
    chrome: mockEnv.chromeWebView ? { webview: {} } : undefined,
    pywebview: mockEnv.desktopApp ? { api: {} } : undefined,
    __pywebview_ready__: Boolean(mockEnv.desktopApp),
  };

  const mockNavigator = {
    onLine: mockEnv.onLine !== false,
    userAgent: mockEnv.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  };

  const prevWindow = global.window;
  const prevNavigator = global.navigator;
  const prevFetch = global.fetch;

  global.window = mockWindow;
  global.navigator = mockNavigator;
  global.fetch = async (url, init) => {
    fetches.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    return mockEnv.fetchHandler
      ? mockEnv.fetchHandler(url, init)
      : { ok: true, json: async () => ({ accepted: true, enabled: true, configured: true }) };
  };

  const stubs = {
    './apiBase': {
      isAndroidEmbeddedApp: () => Boolean(mockEnv.androidApp),
      isIosStandalonePwa: () => Boolean(mockEnv.iosStandalonePwa),
      isServerConfigured: () => mockEnv.serverConfigured !== false,
      isStandalonePwa: () => Boolean(mockEnv.standalonePwa),
      resolveApiUrl: (p) => (mockEnv.androidApp && mockEnv.serverUrl ? `${mockEnv.serverUrl}${p}` : p),
    },
    './desktopService': {
      isDesktopApp: () => Boolean(mockWindow.pywebview || mockWindow.__pywebview_ready__),
    },
    './musicAudioGraph': {
      isIosWebKit: (uaOverride) => {
        if (mockEnv.iosWebKit !== undefined) return Boolean(mockEnv.iosWebKit);
        const ua = uaOverride !== undefined ? uaOverride : mockNavigator.userAgent;
        return !/Android/i.test(ua) && /iPad|iPhone|iPod/i.test(ua);
      },
    },
  };

  const filePath = path.join(
    __dirname,
    '..',
    'frontend-mobile-preview',
    'src',
    'services',
    'clientTelemetry.ts',
  );
  const compiled = transpileTs(filePath);
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', compiled);
  fn((id) => {
    if (stubs[id]) return stubs[id];
    throw new Error(`Unexpected import: ${id}`);
  }, mod, mod.exports);

  return {
    mod: mod.exports,
    fetches,
    store,
    mockWindow,
    emit(ev) {
      for (const listener of [...(listeners.get(ev) || [])]) listener();
    },
    restore() {
      global.window = prevWindow;
      global.navigator = prevNavigator;
      global.fetch = prevFetch;
    },
  };
}

async function run() {
  // 1) Platform detection across all 7 platforms against the REAL TypeScript module
  const baseEnv = loadClientTelemetry({});
  try {
    const { detectClientPlatform } = baseEnv.mod;
    assert.strictEqual(detectClientPlatform({ desktopApp: true }), 'windows_desktop');
    assert.strictEqual(detectClientPlatform({ androidApp: true }), 'android_apk');
    assert.strictEqual(
      detectClientPlatform({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)', standalonePwa: true }),
      'android_pwa',
    );
    assert.strictEqual(
      detectClientPlatform({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)', standalonePwa: false }),
      'android_web',
    );
    assert.strictEqual(
      detectClientPlatform({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2)', iosWebKit: true, standalonePwa: true }),
      'ios_pwa',
    );
    assert.strictEqual(
      detectClientPlatform({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2)', iosWebKit: true, standalonePwa: false }),
      'ios_web',
    );
    assert.strictEqual(
      detectClientPlatform({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }),
      'web_desktop',
    );
  } finally {
    baseEnv.restore();
  }

  // 2) Late pywebviewready injection must NOT misclassify Windows Desktop as web_desktop
  const desktopRaceEnv = loadClientTelemetry({ chromeWebView: true, desktopApp: false });
  try {
    const pingPromise = desktopRaceEnv.mod.pingClientTelemetryOncePerDay({ pywebviewWaitMs: 1000 });
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(desktopRaceEnv.fetches.length, 0, 'Should wait for pywebviewready before sending web_desktop');
    desktopRaceEnv.mockWindow.pywebview = { api: {} };
    desktopRaceEnv.mockWindow.__pywebview_ready__ = true;
    desktopRaceEnv.emit('pywebviewready');
    const ok = await pingPromise;
    assert.strictEqual(ok, true);
    assert.strictEqual(desktopRaceEnv.fetches.length, 1);
    assert.strictEqual(desktopRaceEnv.fetches[0].body.client_platform, 'windows_desktop');
    assert.strictEqual(desktopRaceEnv.fetches[0].body.is_standalone, true);
    assert(
      [...desktopRaceEnv.store.values()].some((v) => String(v).endsWith('|windows_desktop')),
      'Daily marker should be stored for windows_desktop',
    );
  } finally {
    desktopRaceEnv.restore();
  }

  // 3) Server returning accepted:false (disabled) must NOT poison daily marker; re-enable sends ping
  let serverEnabled = false;
  const optOutEnv = loadClientTelemetry({
    desktopApp: true,
    fetchHandler: async () => ({
      ok: true,
      json: async () => ({ accepted: serverEnabled, enabled: serverEnabled, configured: true }),
    }),
  });
  try {
    const first = await optOutEnv.mod.pingClientTelemetryOncePerDay({ pywebviewWaitMs: 0 });
    assert.strictEqual(first, false);
    assert.strictEqual(optOutEnv.store.get('imagex_anon_client_ping_date'), undefined);
    // Session skip prevents spamming while disabled
    const second = await optOutEnv.mod.pingClientTelemetryOncePerDay({ pywebviewWaitMs: 0 });
    assert.strictEqual(second, false);
    assert.strictEqual(optOutEnv.fetches.length, 1);
    // Re-enabling clears session skip and emits immediately
    serverEnabled = true;
    optOutEnv.mod.notifyTelemetryConfigChanged(true);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(optOutEnv.fetches.length, 2);
    assert(String(optOutEnv.store.get('imagex_anon_client_ping_date')).endsWith('|windows_desktop'));
  } finally {
    optOutEnv.restore();
  }

  // 4) Non-JSON 200 response (e.g. captive portal HTML) must NOT poison daily marker
  const htmlEnv = loadClientTelemetry({
    desktopApp: true,
    fetchHandler: async () => ({
      ok: true,
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
    }),
  });
  try {
    const res = await htmlEnv.mod.pingClientTelemetryOncePerDay({ pywebviewWaitMs: 0 });
    assert.strictEqual(res, false);
    assert.strictEqual(htmlEnv.store.get('imagex_anon_client_ping_date'), undefined);
  } finally {
    htmlEnv.restore();
  }

  // 5) Android APK unconfigured skips; configured routes to PC URL and carries used_offline
  const androidEnv = loadClientTelemetry({
    androidApp: true,
    serverConfigured: false,
    serverUrl: 'http://192.168.1.50:8100',
  });
  try {
    assert.strictEqual(await androidEnv.mod.pingClientTelemetryOncePerDay({ pywebviewWaitMs: 0 }), false);
    assert.strictEqual(androidEnv.fetches.length, 0);
  } finally {
    androidEnv.restore();
  }

  const androidOkEnv = loadClientTelemetry({
    androidApp: true,
    serverConfigured: true,
    serverUrl: 'http://192.168.1.50:8100',
  });
  try {
    androidOkEnv.mod.recordOfflineUsageToday();
    assert.strictEqual(await androidOkEnv.mod.pingClientTelemetryOncePerDay({ pywebviewWaitMs: 0 }), true);
    assert.strictEqual(androidOkEnv.fetches[0].url, 'http://192.168.1.50:8100/api/telemetry/client-ping');
    assert.strictEqual(androidOkEnv.fetches[0].body.client_platform, 'android_apk');
    assert.strictEqual(androidOkEnv.fetches[0].body.used_offline, true);
    assert.strictEqual(androidOkEnv.fetches[0].body.is_standalone, true);
    assert(/^[A-Za-z0-9_-]{8,64}$/.test(androidOkEnv.fetches[0].body.client_id));
  } finally {
    androidOkEnv.restore();
  }

  console.log('ALL_CLIENT_TELEMETRY_UNIT_CHECKS_PASSED');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
