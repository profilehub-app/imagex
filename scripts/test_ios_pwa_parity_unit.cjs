const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require(path.resolve(__dirname, '../frontend-mobile-preview/node_modules/typescript'));

function createLoader(mocks = {}) {
  const cache = new Map();
  const root = path.resolve(__dirname, '..');

  function resolveLocal(fromFile, specifier) {
    const base = path.resolve(path.dirname(fromFile), specifier);
    return [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]
      .find((p) => fs.existsSync(p) && fs.statSync(p).isFile()) || null;
  }

  function load(relOrAbs) {
    const fullPath = path.isAbsolute(relOrAbs) ? relOrAbs : path.resolve(root, relOrAbs);
    if (cache.has(fullPath)) return cache.get(fullPath).exports;
    const rawSrc = fs.readFileSync(fullPath, 'utf8');
    const src = rawSrc.replace(/import\.meta\.url/g, JSON.stringify(`file:///${fullPath.replace(/\\/g, '/')}`));
    const transpiled = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        strict: true,
      },
      fileName: fullPath,
    }).outputText;
    const mod = { exports: {} };
    cache.set(fullPath, mod);
    const localRequire = (specifier) => {
      if (Object.prototype.hasOwnProperty.call(mocks, specifier)) {
        return mocks[specifier];
      }
      if (specifier.startsWith('.')) {
        const target = resolveLocal(fullPath, specifier);
        if (target) return load(target);
      }
      try {
        return require(specifier);
      } catch (err) {
        if (err && err.code === 'MODULE_NOT_FOUND') {
          const frontendModules = path.resolve(root, 'frontend-mobile-preview/node_modules');
          const resolved = require.resolve(specifier, { paths: [path.dirname(fullPath), frontendModules] });
          return require(resolved);
        }
        throw err;
      }
    };
    const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', transpiled);
    fn(localRequire, mod, mod.exports, fullPath, path.dirname(fullPath));
    return mod.exports;
  }

  return load;
}

function setGlobal(name, value) {
  const desc = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
  });
  return () => {
    if (desc) Object.defineProperty(globalThis, name, desc);
    else delete globalThis[name];
  };
}

// 1. isIosWebKit + getEdgeBackGuardPx (Android, iPhone, touchscreen Mac Chrome, custom UA isolation)
{
  const load = createLoader();
  const audioGraph = load('frontend-mobile-preview/src/services/musicAudioGraph.ts');
  const motion = load('frontend-mobile-preview/src/services/motionGestures.ts');

  const restoreNav = setGlobal('navigator', {
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0.0.0 Safari/537.36',
    platform: 'MacIntel',
    maxTouchPoints: 5,
  });
  try {
    // Touchscreen Mac running Chrome must NOT be detected as iOS WebKit.
    assert.equal(audioGraph.isIosWebKit(), false);
    assert.equal(motion.getEdgeBackGuardPx(), 24);
    // Explicit custom UA must ignore global navigator.maxTouchPoints.
    assert.equal(audioGraph.isIosWebKit('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15'), false);
    assert.equal(audioGraph.isIosWebKit('Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) Safari/604.1'), true);
    assert.equal(audioGraph.isIosWebKit('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0'), false);
  } finally {
    restoreNav();
  }

  const restoreIosNav = setGlobal('navigator', {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1',
    platform: 'iPhone',
    maxTouchPoints: 5,
  });
  try {
    assert.equal(audioGraph.isIosWebKit(), true);
    assert.equal(motion.getEdgeBackGuardPx(), 28);
    assert.equal(motion.isEdgeBackZone(26, undefined, 390), true);
  } finally {
    restoreIosNav();
  }
}

// 2. isIosStandalonePwa + isIosInsecureHttp
{
  const load = createLoader();
  const apiBase = load('frontend-mobile-preview/src/services/apiBase.ts');
  const rWin = setGlobal('window', {
    isSecureContext: false,
    navigator: { standalone: true },
    matchMedia: () => ({ matches: false }),
  });
  const rNav = setGlobal('navigator', {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) Safari/604.1',
    platform: 'iPhone',
    maxTouchPoints: 5,
    standalone: true,
  });
  try {
    assert.equal(apiBase.isIosStandalonePwa(), true);
    assert.equal(apiBase.isIosInsecureHttp(), true);
    globalThis.window.ImageXAndroidBridge = { isAndroidApp: () => true };
    assert.equal(apiBase.isIosStandalonePwa(), false);
    assert.equal(apiBase.isIosInsecureHttp(), false);
  } finally {
    rNav();
    rWin();
  }
}

// 3. haptics.ts: iOS 18 switch stopPropagation, skip navigator.vibrate, iPadOS 17.5 skipped, Android bridge wins
{
  let vibrateCalls = 0;
  let labelClicks = 0;
  let bodyClicks = 0;
  const elementsById = new Map();
  const labelsByFor = new Map();

  function makeEl(tag) {
    const listeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      htmlFor: '',
      type: '',
      tabIndex: 0,
      isConnected: true,
      style: { cssText: '' },
      setAttribute() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      remove() {
        this.isConnected = false;
      },
      click() {
        let stopped = false;
        const ev = { stopPropagation() { stopped = true; } };
        for (const fn of listeners.get('click') || []) fn(ev);
        if (!stopped) bodyClicks += 1;
        if (tag === 'label') labelClicks += 1;
      },
    };
    return el;
  }

  const fakeDoc = {
    body: {
      appendChild(el) {
        if (el.id) elementsById.set(el.id, el);
        if (el.htmlFor) labelsByFor.set(el.htmlFor, el);
      },
    },
    getElementById(id) { return elementsById.get(id) || null; },
    querySelector(sel) {
      const m = sel.match(/label\[for="([^"]+)"\]/);
      return m ? labelsByFor.get(m[1]) || null : null;
    },
    createElement: makeEl,
  };

  class FakeHTMLInputElement {}
  FakeHTMLInputElement.prototype.switch = false;

  const rWin = setGlobal('window', {});
  const rDoc = setGlobal('document', fakeDoc);
  const rInp = setGlobal('HTMLInputElement', FakeHTMLInputElement);
  const rNav = setGlobal('navigator', {
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/17.5 Safari/605.1.15',
    platform: 'MacIntel',
    maxTouchPoints: 5,
    vibrate: () => { vibrateCalls += 1; return true; },
  });

  try {
    const load = createLoader({
      '../store/useAppStore': {
        useAppStore: { getState: () => ({ settings: { hapticsEnabled: true } }) },
      },
    });
    const haptics = load('frontend-mobile-preview/src/services/haptics.ts');
    // iPadOS 17.5 desktop-mode UA must NOT fire switch OR navigator.vibrate.
    haptics.triggerHaptic('tick');
    assert.equal(labelClicks, 0);
    assert.equal(vibrateCalls, 0);

    // iPadOS 18.2 desktop-mode UA fires switch with stopPropagation (zero body bubble) & skips vibrate.
    globalThis.navigator.userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.2 Safari/605.1.15';
    haptics.triggerHaptic('confirm');
    assert.equal(labelClicks, 1);
    assert.equal(bodyClicks, 0);
    assert.equal(vibrateCalls, 0);
  } finally {
    rNav();
    rInp();
    rDoc();
    rWin();
  }
}

// 4. offlineBootPolicy + selectIsMusicLockedForAudio
{
  const storeMap = new Map();
  const rLs = setGlobal('localStorage', {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
    removeItem: (k) => storeMap.delete(k),
  });
  const rWin = setGlobal('window', { dispatchEvent() {} });
  try {
    const load = createLoader({
      'zustand': {
        create: (init) => {
          let state;
          const set = (partial) => {
            const patch = typeof partial === 'function' ? partial(state) : partial;
            state = { ...state, ...patch };
          };
          const get = () => state;
          state = init(set, get);
          const hook = (sel) => (typeof sel === 'function' ? sel(state) : state);
          hook.getState = get;
          hook.setState = set;
          return hook;
        },
      },
      '../services/realApi': { backendApi: {}, ContentSafetyApiError: class extends Error {} },
      '../services/timelineCatalogCache': { setSafeModeCatalogLocked() {} },
      '../services/musicSafetySession': { runMusicSafetyTeardown() {}, unlockMusicSafetySession() {} },
      '../services/safeModeTeardown': { runSafeModeRehydrate() {}, runSafeModeTeardown: async () => {} },
      './useAppStore': { useAppStore: { getState: () => ({ settings: { language: 'pt-BR' } }) } },
      '../i18n/translations': { translations: { 'pt-BR': {} } },
    });
    const policy = load('frontend-mobile-preview/src/services/offlineBootPolicy.ts');
    const safety = load('frontend-mobile-preview/src/store/useContentSafetyStore.ts');

    assert.equal(policy.isOfflineAuthorizationExplicitlyDenied(), false);
    assert.equal(policy.isOfflineSafeModeLocked(), false);
    policy.rememberOfflineSafeModeLocked();
    assert.equal(policy.isOfflineSafeModeLocked(), true);
    assert.equal(policy.isOfflineAuthorizationExplicitlyDenied(), false);
    assert.equal(policy.readOfflineAuthorization(), false);
    policy.rememberOfflineAuthorization(false);
    assert.equal(policy.isOfflineAuthorizationExplicitlyDenied(), true);
    assert.equal(policy.isOfflineSafeModeLocked(), false);

    // Even if music access flag is stale 'allowed', Safe Mode enabled + !offlineAuthorized MUST lock music.
    storeMap.set('imagex_offline_music_access_v1', 'allowed');
    assert.equal(
      safety.selectIsMusicLockedForAudio(
        {
          hydrated: false,
          connection: 'unavailable',
          enabled: true,
          offlineAuthorized: false,
          policies: { allowMusicHubInSafeMode: true },
        },
        true,
      ),
      true,
    );
  } finally {
    rWin();
    rLs();
  }
}

// 5. videoOfflineDb.ts: worker.onerror after open MUST NOT deadlock inFlightSaves
(async () => {
  let deleted = [];
  let terminated = 0;
  let abortedMessages = 0;

  class MockCrashWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      this.onmessageerror = null;
    }
    postMessage(msg) {
      if (msg.type === 'open') {
        setTimeout(() => this.onmessage?.({ data: { type: 'opened', id: msg.id } }), 5);
      } else if (msg.type === 'chunk') {
        setTimeout(() => this.onerror?.({ message: 'worker_crashed_mid_stream' }), 5);
      } else if (msg.type === 'abort') {
        abortedMessages += 1;
      }
    }
    terminate() {
      terminated += 1;
    }
  }

  class MockFileSystemFileHandle {}
  const fakeDir = {
    async removeEntry(name) { deleted.push(name); },
  };
  const rWin = setGlobal('window', {
    dispatchEvent() {},
    setTimeout,
    clearTimeout,
  });
  const rFs = setGlobal('FileSystemFileHandle', MockFileSystemFileHandle);
  const rWk = setGlobal('Worker', MockCrashWorker);
  const rNav = setGlobal('navigator', {
    storage: {
      persist: async () => true,
      estimate: async () => ({ quota: 1e9, usage: 0 }),
      getDirectory: async () => ({ getDirectoryHandle: async () => fakeDir }),
    },
  });
  const rIdb = setGlobal('indexedDB', {
    open() {
      const req = {
        result: {
          transaction() {
            return {
              objectStore() {
                return {
                  get() {
                    const g = {};
                    setTimeout(() => g.onsuccess?.(), 0);
                    return g;
                  },
                };
              },
            };
          },
          close() {},
        },
      };
      setTimeout(() => req.onsuccess?.(), 0);
      return req;
    },
  });
  const rFetch = setGlobal('fetch', async () => ({
    ok: true,
    headers: { get: () => 'video/mp4' },
    bodyUsed: false,
    body: {
      locked: false,
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: new Uint8Array([1, 2, 3, 4]) };
          },
          releaseLock() {},
        };
      },
    },
  }));

  try {
    const load = createLoader({
      './apiBase': { resolveApiUrl: (p) => p, isAndroidEmbeddedApp: () => false },
    });
    const db = load('frontend-mobile-preview/src/services/videoOfflineDb.ts');
    await assert.rejects(
      () => db.saveVideoOffline({ id: 'v-crash', title: 'Test', filename: 'a.mp4', streamUrl: '/api/videos/v-crash/stream' }),
      /worker_crashed_mid_stream/,
    );
    assert.equal(abortedMessages, 0, 'Must NOT send abort to a crashed worker');
    assert.equal(terminated, 1, 'Must terminate worker cleanly');
    assert.equal(deleted.length, 1, 'Must delete partial OPFS file after terminate');
    console.log('test_ios_pwa_parity_unit: ALL PASSED');
  } finally {
    rFetch();
    rIdb();
    rNav();
    rWk();
    rFs();
    rWin();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
