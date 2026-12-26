/**
 * Unit tests for offline playlist playback isolation, ref-counted blob URL registry,
 * MediaError mapping, PersistentPlayerHost sourceKey isolation, and OPFS 16-byte MIME sniffing.
 *
 * Run with: node --test scripts/test_offline_playlist_player_unit.cjs
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const repoRoot = path.resolve(__dirname, '..');
const frontendRoot = path.join(repoRoot, 'frontend-mobile-preview');

function loadEsbuild() {
  const esbuildPath = path.join(frontendRoot, 'node_modules', 'esbuild', 'lib', 'main.js');
  return require(esbuildPath);
}

async function bundleAndImport(entryAbsPath, name, extraOptions = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `imagex-offline-${name}-`));
  const shimHlsPath = path.join(tmpDir, 'hls-shim.mjs');
  fs.writeFileSync(
    shimHlsPath,
    'export default class MockDefaultHls { static isSupported() { return false; } static Events = { MANIFEST_PARSED: "hlsManifestParsed", ERROR: "hlsError" }; }\n',
    'utf8',
  );
  const outfile = path.join(tmpDir, `${name}.mjs`);
  const esbuild = loadEsbuild();
  await esbuild.build({
    entryPoints: [entryAbsPath],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node18',
    alias: { 'hls.js': shimHlsPath },
    outfile,
    ...extraOptions,
  });
  return { mod: await import(pathToFileURL(outfile).href), tmpDir };
}

test('offlineBlobUrlRegistry keeps blob URL alive while any owner retains and revokes once last releases', async () => {
  const revoked = [];
  const origRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (u) => revoked.push(u);

  const { mod, tmpDir } = await bundleAndImport(
    path.join(frontendRoot, 'src', 'services', 'offlineBlobUrlRegistry.ts'),
    'registry',
  );
  try {
    mod.resetOfflineBlobUrlRegistryForTests();
    const url = 'blob:https://example.ts.net/offline-1';

    mod.retainOfflineBlobUrl(url, 'library-watch');
    mod.retainOfflineBlobUrl(url, 'library-watch'); // idempotent
    assert.equal(mod.getOfflineBlobUrlRefCount(url), 1);

    mod.retainOfflineBlobUrl(url, 'mini-player');
    assert.equal(mod.getOfflineBlobUrlRefCount(url), 2);

    // Library unmounts while mini-player still owns it
    mod.releaseOfflineBlobUrl(url, 'library-watch', { deferMs: 10 });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(revoked.length, 0);
    assert.equal(mod.isOfflineBlobUrlRetained(url), true);

    // Mini-player releases -> deferred revoke fires
    mod.releaseOfflineBlobUrl(url, 'mini-player', { deferMs: 25 });
    // Re-retaining before timeout cancels revocation
    mod.retainOfflineBlobUrl(url, 'persistent-host');
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(revoked.length, 0);

    // Final release actually revokes
    mod.releaseOfflineBlobUrl(url, 'persistent-host', { deferMs: 10 });
    await new Promise((r) => setTimeout(r, 35));
    assert.deepEqual(revoked, [url]);
    assert.equal(mod.isOfflineBlobUrlRetained(url), false);
  } finally {
    mod.resetOfflineBlobUrlRegistryForTests();
    URL.revokeObjectURL = origRevoke;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('playbackDiagnostics maps MediaError 1/2/3/4 cleanly for offline local playback and online playback', async () => {
  const { mod, tmpDir } = await bundleAndImport(
    path.join(frontendRoot, 'src', 'components', 'video-player', 'engine', 'playbackDiagnostics.ts'),
    'diag',
  );
  try {
    // MEDIA_ERR_ABORTED (1) is benign in both modes
    assert.equal(mod.fromMediaError({ code: 1 }, { isOfflineLocal: true }), null);
    assert.equal(mod.fromMediaError({ code: 1 }, { isOfflineLocal: false }), null);

    // Offline mapping never reports generic network_error
    assert.deepEqual(mod.fromMediaError({ code: 2 }, { isOfflineLocal: true }), {
      stage: 'playback',
      code: 'offline_blob_read_error',
    });
    assert.deepEqual(mod.fromMediaError({ code: 3 }, { isOfflineLocal: true }), {
      stage: 'playback',
      code: 'offline_decode_error',
    });
    assert.deepEqual(mod.fromMediaError({ code: 4 }, { isOfflineLocal: true }), {
      stage: 'playback',
      code: 'offline_format_unsupported',
    });

    // Online mapping unchanged
    assert.deepEqual(mod.fromMediaError({ code: 2 }), { stage: 'transport', code: 'network_error' });
    assert.deepEqual(mod.fromMediaError({ code: 3 }), { stage: 'playback', code: 'decode_error' });
    assert.deepEqual(mod.fromMediaError({ code: 4 }), { stage: 'playback', code: 'unsupported' });

    // Localized messages exist in both pt-BR and en-US
    for (const code of ['offline_blob_read_error', 'offline_decode_error', 'offline_format_unsupported']) {
      const pt = mod.playbackDiagnosticMessage({ stage: 'playback', code }, 'pt-BR');
      const en = mod.playbackDiagnosticMessage({ stage: 'playback', code }, 'en-US');
      assert.ok(pt.length > 15 && !pt.toLowerCase().includes('falha de rede'), `pt-BR ${code}: ${pt}`);
      assert.ok(en.length > 15 && !en.toLowerCase().includes('network error'), `en-US ${code}: ${en}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('streamAttachCoordinator never renews/fetches qualities for offline blob failures and ignores MEDIA_ERR_ABORTED', async () => {
  const { mod, tmpDir } = await bundleAndImport(
    path.join(frontendRoot, 'src', 'components', 'video-player', 'engine', 'streamAttachCoordinator.ts'),
    'coord',
  );
  try {
    const createMockVideo = () => {
      const listeners = new Map();
      let src = '';
      return {
        get src() { return src; },
        set src(v) { src = String(v ?? ''); },
        paused: true,
        ended: false,
        muted: false,
        volume: 1,
        playbackRate: 1,
        readyState: 0,
        duration: 120,
        currentTime: 0,
        error: null,
        canPlayType: () => '',
        getAttribute: (n) => (n === 'src' ? src || null : null),
        setAttribute() {},
        removeAttribute(n) { if (n === 'src') src = ''; },
        load() {},
        play() { return Promise.resolve(); },
        pause() {},
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
          const list = listeners.get(type) || [];
          listeners.set(type, list.filter((f) => f !== fn));
        },
      };
    };

    let renewCalls = 0;
    let fetchQualitiesCalls = 0;
    const diagnostics = [];
    const errors = [];
    const video = createMockVideo();

    const attach = await mod.runStreamAttachWithGeneration({
      video,
      generationRef: { current: 0 },
      mountedRef: { current: true },
      hlsRef: { current: null },
      loadedSrcRef: { current: '' },
      loadedMasterHlsRef: { current: undefined },
      pendingResumeTimeRef: { current: null },
      pendingMetadataCleanupRef: { current: null },
      startupTimeoutRef: { current: null },
      renewalAttemptedRef: { current: false },
      renewalInFlightRef: { current: false },
      failedUrlsRef: { current: new Set() },
      playbackIntentRef: { current: { isPlaying: true, isMuted: false } },
      streamUrl: 'blob:https://example.ts.net/offline-4k',
      masterHlsUrl: 'https://cdn.example.com/stale/master.m3u8',
      sourceUrl: 'https://example.com/watch/123',
      isOfflineLocal: true,
      forceFreshOnRetry: true,
      selectedQuality: 'auto',
      qualities: [{ height: 1080, label: '1080p', streamUrl: 'https://cdn.example.com/1080.mp4' }],
      isIosWebKit: true,
      fetchFreshQualities: async () => { fetchQualitiesCalls += 1; return null; },
      renewStream: async () => { renewCalls += 1; return null; },
      onPlaybackDiagnostic: (d) => diagnostics.push(d),
      onPlaybackError: (e) => { if (e) errors.push(e); },
      setTimeoutFn: () => 1,
      clearTimeoutFn: () => {},
    });

    assert.equal(video.src, 'blob:https://example.ts.net/offline-4k');
    assert.equal(fetchQualitiesCalls, 0);

    // MEDIA_ERR_ABORTED (1) is ignored
    await attach.handleFailure('blob:https://example.ts.net/offline-4k', { code: 1 });
    assert.equal(errors.length, 0);

    // MEDIA_ERR_DECODE (3) maps to offline_decode_error without network calls
    await attach.handleFailure('blob:https://example.ts.net/offline-4k', { code: 3 });
    assert.equal(renewCalls, 0);
    assert.equal(fetchQualitiesCalls, 0);
    assert.equal(diagnostics.at(-1)?.code, 'offline_decode_error');
    assert.equal(errors.at(-1), 'playback_failed');

    attach.cleanup();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('source invariants: PersistentPlayerHost, TimelineWatchView, TimelinePostCard, and videoOfflineDb header sniff', () => {
  const hostSrc = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'video-player', 'engine', 'PersistentPlayerHost.tsx'),
    'utf8',
  );
  assert.match(hostSrc, /offline-local::\$\{baseKey\}/);
  assert.match(hostSrc, /retainOfflineBlobUrl\(activeBlobUrl,\s*'persistent-host'\)/);
  assert.match(hostSrc, /prevIsLocal !== nextIsLocal/);

  const engineSrc = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'video-player', 'engine', 'useUniversalVideoEngine.ts'),
    'utf8',
  );
  assert.match(engineSrc, /`offline-local::\$\{baseSourceKey\}`/);
  assert.match(engineSrc, /if \(isOfflineLocalSource\(source\) \|\| isLocalBlobOrDataUrl\(source\?\.streamUrl\)\)/);
  assert.match(engineSrc, /onRehydrateOfflineBlob/);

  const watchSrc = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'profile-hub', 'timeline', 'TimelineWatchView.tsx'),
    'utf8',
  );
  assert.match(watchSrc, /isOfflineLocal:\s*isLocalOffline \? true : undefined/);
  assert.match(watchSrc, /referer:\s*isLocalOffline \? undefined/);
  assert.match(watchSrc, /masterHlsUrl:\s*isLocalOffline \? undefined/);

  const cardSrc = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'profile-hub', 'timeline', 'TimelinePostCard.tsx'),
    'utf8',
  );
  assert.match(cardSrc, /!isLocalOfflineMedia &&/);
  assert.match(cardSrc, /referer:\s*isOffline \? undefined : canonicalReferer/);

  const videoDbSrc = fs.readFileSync(
    path.join(frontendRoot, 'src', 'services', 'videoOfflineDb.ts'),
    'utf8',
  );
  assert.match(videoDbSrc, /file\.slice\(0,\s*headLen\)\.arrayBuffer\(\)/);
  assert.match(videoDbSrc, /video\/webm/);
  assert.match(videoDbSrc, /video\/quicktime/);
  assert.doesNotMatch(videoDbSrc, /await file\.arrayBuffer\(\)/);
});
