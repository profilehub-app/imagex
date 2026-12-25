/**
 * Unit + behavioral execution tests for Stage S6 / A8:
 *  1. Offline PWA boot when backend API is unavailable (Music-Only Shell, Safe Mode intact)
 *  2. Local IndexedDB error UI & default MusicBrainz User-Agent
 *  3. Real execution of sw.js refreshShellFromNetwork & install:
 *     - /index.html 200 + referenced JS 404 MUST fail and preserve previous /index.html in cache
 *     - Broken install with JS 404 MUST reject waitUntil without caching /index.html
 *     - Valid /index.html 200 + all referenced assets 200 MUST swap atomically
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ts = require('../frontend-mobile-preview/node_modules/typescript');

const rootDir = path.resolve(__dirname, '..');
const appSrc = fs.readFileSync(path.join(rootDir, 'frontend-mobile-preview/src/App.tsx'), 'utf8').replace(/\r\n/g, '\n');
const storeSrc = fs.readFileSync(path.join(rootDir, 'frontend-mobile-preview/src/store/useMusicStore.ts'), 'utf8');
const viewSrc = fs.readFileSync(path.join(rootDir, 'frontend-mobile-preview/src/components/music/MusicLabView.tsx'), 'utf8');
const offlineViewSrc = fs.readFileSync(path.join(rootDir, 'frontend-mobile-preview/src/components/music/OfflineMusicView.tsx'), 'utf8');
const mosaicSrc = fs.readFileSync(path.join(rootDir, 'frontend-mobile-preview/src/components/music/hub/parts/MusicCoverMosaic.tsx'), 'utf8');
const coverCacheSrc = fs.readFileSync(path.join(rootDir, 'frontend-mobile-preview/src/services/musicCoverBlobCache.ts'), 'utf8');
const lanScriptSrc = fs.readFileSync(path.join(rootDir, 'scripts/start_music_lan_https.py'), 'utf8');
const swSrc = fs.readFileSync(path.join(rootDir, 'frontend-mobile-preview/public/sw.js'), 'utf8');

const policy = { exports: {} };
const policySrc = fs.readFileSync(path.join(rootDir, 'frontend-mobile-preview/src/services/offlineBootPolicy.ts'), 'utf8');
vm.runInNewContext(ts.transpileModule(policySrc, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, policy);
const { resolveBootSurface, getLocalRoute } = policy.exports;
assert.strictEqual(resolveBootSurface('checking', false, false), 'offline');
assert.strictEqual(resolveBootSurface('checking', true, true), 'checking-local');
assert.strictEqual(resolveBootSurface('checking', true, false), 'waiting');
assert.strictEqual(resolveBootSurface('ready', true, false), 'app');
assert.strictEqual(resolveBootSurface('unavailable', true, true), 'offline');
assert.strictEqual(resolveBootSurface('denied', false, true), 'denied');
assert.strictEqual(getLocalRoute('#/album-detail?id=abc'), 'gallery');
assert.strictEqual(getLocalRoute('#/music-lab?screen=library&tab=offline'), 'music-lab');
assert.strictEqual(getLocalRoute('#/settings'), 'home');

const fallbackIdx = appSrc.lastIndexOf('if (!safetyHydrated)');
assert(fallbackIdx !== -1, 'App.tsx must keep !safetyHydrated guard');
const normalShell = /^  return \(\r?\n    <div\b/m.exec(appSrc.slice(fallbackIdx));
assert(normalShell, 'App.tsx must keep a normal shell after the hydration guard');
const fallbackBlock = appSrc.slice(fallbackIdx, fallbackIdx + normalShell.index);
assert(fallbackBlock.includes('resolveBootSurface'));
assert(!fallbackBlock.includes('<OfflineLocalShell'), 'Legacy OfflineLocalShell must stay removed');
assert(fallbackBlock.includes("surface === 'denied'"), 'Safe Mode denied guard must remain intact');
assert(!fallbackBlock.includes('<Sidebar'));
assert(!fallbackBlock.includes('<GalleryView'));
assert(!fallbackBlock.includes('<VideosView'));
assert(!fallbackBlock.includes('<ProfileHubView'));

assert(storeSrc.includes('hydrationError: string | null'));
assert(viewSrc.includes('hydrationError'));
assert(viewSrc.includes('localOnly={offlineBanner || lanPairRequired}'));
assert(!viewSrc.includes('autoResolveReleaseCoverApi'), 'Entering the Hub must not start legacy cover repair');
assert.match(offlineViewSrc, /<MusicCoverMosaic\s+covers=\{blobKeys\.map\(\(key\) => toIdbCoverUri\(key\)/);
assert(mosaicSrc.includes('resolveCoverUri(uri)'));
assert(coverCacheSrc.includes('await getCoverBlob(key)'));
assert(lanScriptSrc.includes('IMAGEX_MUSICBRAINZ_USER_AGENT'));

// ---- Real Behavioral Execution of sw.js Atomic Refresh & Install ----

function makeMockResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    _body: body,
    clone() {
      return makeMockResponse(this._body, this.status);
    },
    async text() {
      return String(this._body);
    },
  };
}

function createSwHarness(fetchImpl) {
  const store = new Map();
  const cacheObj = {
    async match(key) {
      const k = typeof key === 'string' ? key : key.url;
      return store.get(k);
    },
    async put(key, val) {
      const k = typeof key === 'string' ? key : key.url;
      store.set(k, val);
    },
  };
  const listeners = {};
  let skipWaitingCalled = false;
  const sandbox = {
    self: {
      location: { origin: 'https://192.168.1.10:61084' },
      addEventListener: (name, fn) => {
        listeners[name] = fn;
      },
      skipWaiting: async () => {
        skipWaitingCalled = true;
      },
      clients: { claim: async () => undefined },
    },
    caches: {
      open: async () => cacheObj,
      keys: async () => ['imagex-app-shell-v2'],
      delete: async () => true,
    },
    Request: class FakeRequest {
      constructor(url, init) {
        this.url = url;
        this.init = init;
      }
    },
    Response: { error: () => makeMockResponse('', 500) },
    fetch: fetchImpl,
    URL,
    Promise,
    Set,
    Array,
    setTimeout,
    clearTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(swSrc, sandbox);
  return {
    sandbox,
    listeners,
    store,
    cacheObj,
    wasSkipWaitingCalled: () => skipWaitingCalled,
  };
}

async function runBehavioralSwTests() {
  const htmlV1 = '<!doctype html><script type="module" src="/assets/index-v1.js"></script>';
  const htmlV2 = '<!doctype html><script type="module" src="/assets/index-v2.js"></script><link rel="stylesheet" href="/assets/index-v2.css">';

  // Case 1: /index.html returns 200 (v2), but /assets/index-v2.js returns 404 -> MUST reject & keep v1!
  {
    const harness = createSwHarness(async (req) => {
      const url = typeof req === 'string' ? req : req.url;
      if (url === '/index.html') return makeMockResponse(htmlV2, 200);
      if (url === '/assets/index-v2.js') return makeMockResponse('Not Found', 404);
      if (url === '/assets/index-v2.css') return makeMockResponse('body{}', 200);
      return makeMockResponse('Not Found', 404);
    });
    // Seed working v1 in cache
    await harness.cacheObj.put('/index.html', makeMockResponse(htmlV1, 200));
    await harness.cacheObj.put('/assets/index-v1.js', makeMockResponse('console.log("v1")', 200));

    let failed = false;
    try {
      await harness.sandbox.refreshShellFromNetwork(harness.cacheObj);
    } catch (err) {
      failed = true;
      assert(String(err.message).includes('shell_asset_failed:/assets/index-v2.js:404'));
    }
    assert.strictEqual(failed, true, 'refreshShellFromNetwork MUST reject when referenced JS returns 404');
    const cachedHtml = await harness.cacheObj.match('/index.html');
    assert.strictEqual(await cachedHtml.text(), htmlV1, 'Previous working v1 /index.html MUST be preserved');
    assert.strictEqual(await harness.cacheObj.match('/assets/index-v2.js'), undefined, 'Broken 404 asset MUST NOT be cached');
  }

  // Case 2: During SW install, /index.html 200 + referenced JS 404 -> install MUST reject & NOT call skipWaiting or cache broken HTML!
  {
    const harness = createSwHarness(async (req) => {
      const url = typeof req === 'string' ? req : req.url;
      if (url === '/index.html') return makeMockResponse(htmlV2, 200);
      if (url === '/assets/index-v2.js') return makeMockResponse('Not Found', 404);
      if (url === '/assets/index-v2.css') return makeMockResponse('body{}', 200);
      return makeMockResponse('{}', 200);
    });
    let waitPromise = null;
    harness.listeners.install({
      waitUntil: (p) => {
        waitPromise = p;
      },
    });
    assert(waitPromise, 'install must call event.waitUntil');
    let installRejected = false;
    try {
      await waitPromise;
    } catch {
      installRejected = true;
    }
    assert.strictEqual(installRejected, true, 'SW install MUST reject when any referenced JS asset returns 404');
    assert.strictEqual(harness.wasSkipWaitingCalled(), false, 'Broken SW MUST NOT call skipWaiting()');
    assert.strictEqual(await harness.cacheObj.match('/index.html'), undefined, 'Broken /index.html MUST NOT be cached on failed install');
  }

  // Case 3: All referenced assets return 200 -> atomic swap succeeds!
  {
    const harness = createSwHarness(async (req) => {
      const url = typeof req === 'string' ? req : req.url;
      if (url === '/index.html') return makeMockResponse(htmlV2, 200);
      if (url === '/assets/index-v2.js') return makeMockResponse('console.log("v2")', 200);
      if (url === '/assets/index-v2.css') return makeMockResponse('body{color:white}', 200);
      return makeMockResponse('{}', 200);
    });
    await harness.cacheObj.put('/index.html', makeMockResponse(htmlV1, 200));
    await harness.sandbox.refreshShellFromNetwork(harness.cacheObj);
    assert.strictEqual(await (await harness.cacheObj.match('/index.html')).text(), htmlV2);
    assert.strictEqual(await (await harness.cacheObj.match('/assets/index-v2.js')).text(), 'console.log("v2")');
    assert.strictEqual(await (await harness.cacheObj.match('/assets/index-v2.css')).text(), 'body{color:white}');
  }

  console.log('PASS: test_music_offline_boot_unit.cjs (offline boot + real atomic sw.js 404/install execution verified)');
}

runBehavioralSwTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
