/**
 * Real verification test suite for:
 *  1) iOS Safari / Mobile MEDIA_ERR_DECODE (code 3) recovery & codec-aware candidate selection
 *  2) Frontend video startup latency (HLS.js fast-startup config & native double-load avoidance)
 *  3) Exhaustion / bounded 1x renewal & non-iOS / manual quality switch regressions
 *
 * Run with:
 *   node frontend-mobile-preview/src/components/video-player/engine/__tests__/videoDecodeAndStartup.test.mjs
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const engineDir = path.resolve(__dirname, '..');
const frontendRoot = path.resolve(engineDir, '../../../..');

async function bundleModule(entryAbsPath, outAbsPath) {
  const shimHlsPath = path.join(path.dirname(outAbsPath), 'hls-shim.mjs');
  if (!fs.existsSync(shimHlsPath)) {
    fs.writeFileSync(
      shimHlsPath,
      'export default class MockDefaultHls { static isSupported() { return false; } static Events = { MANIFEST_PARSED: "hlsManifestParsed", ERROR: "hlsError" }; }\n',
      'utf8'
    );
  }

  // Prefer local esbuild JS API (fast, works on Windows with spaces in paths, zero shell/npx issues)
  const localEsbuildJs = path.join(frontendRoot, 'node_modules', 'esbuild', 'lib', 'main.js');
  if (fs.existsSync(localEsbuildJs)) {
    const esbuildMod = await import(pathToFileURL(localEsbuildJs).href);
    const buildFn = esbuildMod.build || esbuildMod.default?.build;
    if (typeof buildFn === 'function') {
      await buildFn({
        entryPoints: [entryAbsPath],
        bundle: true,
        format: 'esm',
        platform: 'node',
        target: 'node18',
        alias: { 'hls.js': shimHlsPath },
        outfile: outAbsPath,
      });
      return;
    }
  }

  const rawArgs = [
    '-y',
    'esbuild',
    entryAbsPath,
    '--bundle',
    '--format=esm',
    '--platform=node',
    '--target=node18',
    `--alias:hls.js=${shimHlsPath}`,
    `--outfile=${outAbsPath}`,
  ];
  if (process.platform === 'win32') {
    const quoteArg = (a) => (a.includes(' ') ? `"${a}"` : a);
    execFileSync('npx', rawArgs.map(quoteArg), {
      cwd: frontendRoot,
      stdio: 'pipe',
      shell: true,
    });
  } else {
    execFileSync('npx', rawArgs, {
      cwd: frontendRoot,
      stdio: 'pipe',
    });
  }
}

function createMockVideo({ supportsNativeHls = false } = {}) {
  const listeners = new Map();
  let srcValue = '';
  const srcHistory = [];
  let loadCalls = 0;
  let playCalls = 0;
  let pauseCalls = 0;

  const video = {
    get src() {
      return srcValue;
    },
    set src(val) {
      srcValue = String(val ?? '');
      srcHistory.push(srcValue);
    },
    paused: true,
    ended: false,
    muted: true,
    defaultMuted: true,
    playsInline: true,
    preload: 'none',
    volume: 1,
    playbackRate: 1,
    defaultPlaybackRate: 1,
    readyState: 0,
    duration: 120,
    currentTime: 0,
    error: null,
    canPlayType(type) {
      if (supportsNativeHls && type === 'application/vnd.apple.mpegurl') return 'maybe';
      return '';
    },
    getAttribute(name) {
      return name === 'src' ? srcValue || null : null;
    },
    setAttribute() {},
    removeAttribute(name) {
      if (name === 'src') srcValue = '';
    },
    load() {
      loadCalls += 1;
    },
    play() {
      playCalls += 1;
      video.paused = false;
      return Promise.resolve();
    },
    pause() {
      pauseCalls += 1;
      video.paused = true;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type) {
      for (const fn of [...(listeners.get(type) || [])]) {
        fn();
      }
    },
    _stats: () => ({ srcHistory: [...srcHistory], loadCalls, playCalls, pauseCalls }),
  };

  return video;
}

function createBaseAttachRefs(overrides = {}) {
  return {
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
    playbackIntentRef: { current: { isPlaying: true, isMuted: true, playbackRate: 1, volume: 1 } },
    restorePausedActiveRef: { current: false },
    ignoringMediaEventsRef: { current: false },
    qualitiesFetchedRef: { current: true },
    ...overrides,
  };
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imagex-video-test-'));
  try {
    const coreOut = path.join(tmpDir, 'videoPlayerCore.mjs');
    const coordOut = path.join(tmpDir, 'streamAttachCoordinator.mjs');
    await bundleModule(path.join(engineDir, 'videoPlayerCore.ts'), coreOut);
    await bundleModule(path.join(engineDir, 'streamAttachCoordinator.ts'), coordOut);

    const core = await import(pathToFileURL(coreOut).href);
    const coord = await import(pathToFileURL(coordOut).href);

    const results = [];
    async function test(name, fn) {
      await fn();
      results.push(name);
      console.log(`PASS: ${name}`);
    }

    // 1. iOS Safari decode_error (code 3) on masterHlsUrl -> automatically falls back to progressive H.264 MP4
    await test('1) iOS Safari decode_error (code 3) on masterHlsUrl falls back to progressive H.264 MP4', async () => {
      const video = createMockVideo({ supportsNativeHls: true });
      const refs = createBaseAttachRefs();
      const diagnostics = [];
      const errors = [];
      let fatalCalled = false;

      const masterHls = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2Fmaster.m3u8';
      const av1Mp4 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2F1080p-av1.mp4';
      const hevcMp4 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2F720p-hevc.mp4';
      const h264Mp4 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2F720p-h264.mp4';
      const hlsVariant = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2F720p.m3u8';

      const qualities = [
        { height: 1080, label: '1080p HD', streamUrl: av1Mp4, vcodec: 'av01.0.08M.08', codec_rank: 0, ext: 'mp4' },
        { height: 720, label: '720p HD', streamUrl: hevcMp4, vcodec: 'hev1.1.6.L120.90', codec_rank: 1, ext: 'mp4' },
        { height: 720, label: '720p HLS', streamUrl: hlsVariant, ext: 'm3u8' },
        { height: 720, label: '720p HD', streamUrl: h264Mp4, vcodec: 'avc1.64001f', codec_rank: 3, ext: 'mp4' },
      ];

      const attachRes = await coord.runStreamAttachWithGeneration({
        video,
        ...refs,
        isIosWebKit: true,
        streamUrl: masterHls,
        masterHlsUrl: masterHls,
        qualities,
        selectedQuality: 'auto',
        onPlaybackDiagnostic: (d) => diagnostics.push(d),
        onPlaybackError: (e) => errors.push(e),
        onFatalFailure: () => {
          fatalCalled = true;
        },
      });

      assert.equal(attachRes.status, 'attached_native');
      assert.equal(video.src, masterHls);

      // Simulate iOS Safari firing MEDIA_ERR_DECODE (code 3) on the native HLS stream
      video.error = { code: 3 };
      await attachRes.handleFailure(masterHls, video.error);

      assert.equal(fatalCalled, false, 'Should recover instead of surfacing fatal failure');
      assert.equal(video.src, h264Mp4, 'Should fall back directly to progressive H.264 MP4');
      assert.ok(refs.failedUrlsRef.current.has(masterHls), 'Failed HLS URL must be marked in failedUrlsRef');
      assert.ok(
        !errors.includes('playback_failed'),
        `Should not report playback_failed after successful fallback (got: ${JSON.stringify(errors)})`
      );
      assert.equal(diagnostics.length, 0, 'Should not surface decode_error diagnostic on recovery');
      attachRes.cleanup();
    });

    // 2. iOS Safari decode_error on masterHlsUrl when qualities[] was empty -> renewal avoids fresh HLS and picks H.264 MP4
    await test('2) iOS Safari decode_error on HLS with empty qualities[] triggers 1x renewal and picks progressive H.264 over fresh HLS', async () => {
      const video = createMockVideo({ supportsNativeHls: true });
      const refs = createBaseAttachRefs();
      let renewCalls = 0;
      let fatalCalled = false;

      const oldHls = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xvideos.com%2Fhls_v1.m3u8';
      const newHls = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xvideos.com%2Fhls_v2.m3u8';
      const h264Mp4 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xvideos.com%2F720p_h264.mp4';

      const attachRes = await coord.runStreamAttachWithGeneration({
        video,
        ...refs,
        isIosWebKit: true,
        streamUrl: oldHls,
        masterHlsUrl: oldHls,
        qualities: [],
        selectedQuality: 'auto',
        renewStream: async () => {
          renewCalls += 1;
          return {
            streamUrl: newHls,
            masterHls: newHls,
            qualities: [
              { height: 720, label: '720p HD', streamUrl: h264Mp4, vcodec: 'avc1.64001f', ext: 'mp4' },
            ],
          };
        },
        onFatalFailure: () => {
          fatalCalled = true;
        },
      });

      assert.equal(video.src, oldHls);
      await attachRes.handleFailure(oldHls, { code: 3 });

      assert.equal(renewCalls, 1, 'Renewal should run once');
      assert.equal(fatalCalled, false, 'Should recover via renewed H.264 MP4');
      assert.equal(video.src, h264Mp4, 'Should skip renewed HLS and play progressive H.264 MP4');
      attachRes.cleanup();
    });

    // 3. decode_error on AV1/HEVC 1080p MP4 -> automatically selects H.264 candidate instead of failing
    await test('3) decode_error on AV1/HEVC 1080p MP4 automatically selects H.264 candidate', async () => {
      const av1_1080 = 'https://cdn.example.com/1080p-av1.mp4';
      const hevc_720 = 'https://cdn.example.com/720p-hevc.mp4';
      const h264_720 = 'https://cdn.example.com/720p-h264.mp4';
      const h264_480 = 'https://cdn.example.com/480p-h264.mp4';

      // Direct unit test of pickFallbackStreamCandidate on decode_error
      const fallback = core.pickFallbackStreamCandidate({
        activeStreamUrl: av1_1080,
        qualities: [
          { height: 1080, label: '1080p HD', streamUrl: av1_1080, vcodec: 'av01.0.08M.08' },
          { height: 720, label: '720p HD', streamUrl: hevc_720, vcodec: 'hev1.1.6.L120.90' },
          { height: 720, label: '720p HD', streamUrl: h264_720, vcodec: 'avc1.64001f' },
          { height: 480, label: '480p', streamUrl: h264_480, vcodec: 'avc1.4d401f' },
        ],
        selectedQuality: 'auto',
        failedUrls: new Set([av1_1080]),
        isIosWebKit: false,
        failureReason: 'decode_error',
      });
      assert.equal(fallback?.streamUrl, h264_720, 'Should pick 720p H.264 over 720p HEVC');

      // Full coordinator attach test (manual 1080p AV1 fails with code 3 -> falls back to H.264)
      const video = createMockVideo({ supportsNativeHls: true });
      const refs = createBaseAttachRefs();
      let fatalCalled = false;

      const attachRes = await coord.runStreamAttachWithGeneration({
        video,
        ...refs,
        isIosWebKit: true,
        streamUrl: av1_1080,
        qualities: [
          { height: 1080, label: '1080p HD', streamUrl: av1_1080, vcodec: 'av01.0.08M.08' },
          { height: 720, label: '720p HD', streamUrl: hevc_720, vcodec: 'hev1.1.6.L120.90' },
          { height: 480, label: '480p', streamUrl: h264_480, vcodec: 'avc1.4d401f' },
        ],
        selectedQuality: 1080,
        onFatalFailure: () => {
          fatalCalled = true;
        },
      });

      assert.equal(video.src, av1_1080);
      await attachRes.handleFailure(av1_1080, { code: 3 });

      assert.equal(fatalCalled, false);
      assert.equal(video.src, h264_480, 'Should skip 720p HEVC and pick 480p H.264 on decode_error');
      attachRes.cleanup();
    });

    // 4. Same-height codec deduplication preserves H.264 over AV1/HEVC and keeps optional vcodec/codec_rank
    await test('4) normalizeQualityCandidates keeps H.264 over AV1/HEVC at same height and preserves vcodec/codec_rank', async () => {
      const normalized = coord.normalizeQualityCandidates(
        [
          {
            height: 1080,
            label: '1080p HD',
            streamUrl: 'https://cdn.example.com/1080-av1.mp4',
            vcodec: 'av01.0.08M.08',
            codec_rank: 0,
            ext: 'mp4',
          },
          {
            height: 1080,
            label: '1080p HD',
            streamUrl: 'https://cdn.example.com/1080-h264.mp4',
            vcodec: 'avc1.640028',
            codec_rank: 3,
            ext: 'mp4',
          },
          {
            height: 720,
            label: '720p HD',
            streamUrl: 'https://cdn.example.com/720.mp4',
            ext: 'mp4',
          },
        ],
        'https://example.com/watch/1'
      );

      assert.equal(normalized.length, 2);
      const q1080 = normalized.find((q) => q.height === 1080);
      assert.ok(q1080);
      assert.ok(q1080.streamUrl.includes('1080-h264.mp4'), 'Must retain H.264 variant over AV1 at 1080p');
      assert.equal(q1080.vcodec, 'avc1.640028');
      assert.equal(q1080.codec_rank, 3);
    });

    // 5. Edge case: ALL candidates fail with decode_error (even after 1x renewal) -> clean stop, no infinite loop
    await test('5) All candidates failing with decode_error stops cleanly after bounded 1x renewal and surfaces decode_error', async () => {
      const video = createMockVideo({ supportsNativeHls: true });
      const refs = createBaseAttachRefs();
      const diagnostics = [];
      const fatalCodes = [];
      let renewCalls = 0;

      const hls1 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example.com%2Fbroken1.m3u8';
      const mp4_1 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example.com%2Fbroken1.mp4';
      const mp4_2 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example.com%2Fbroken2.mp4';

      let latestFailureHandler = null;

      const attachRes = await coord.runStreamAttachWithGeneration({
        video,
        ...refs,
        isIosWebKit: true,
        streamUrl: hls1,
        masterHlsUrl: hls1,
        qualities: [{ height: 720, label: '720p HD', streamUrl: mp4_1, vcodec: 'avc1.64001f' }],
        selectedQuality: 'auto',
        onFailureHandlerReady: (_gen, handler) => {
          latestFailureHandler = handler;
        },
        renewStream: async () => {
          renewCalls += 1;
          return {
            streamUrl: mp4_2,
            qualities: [{ height: 480, label: '480p', streamUrl: mp4_2, vcodec: 'avc1.4d401f' }],
          };
        },
        onPlaybackDiagnostic: (d) => diagnostics.push(d),
        onFatalFailure: (code) => fatalCodes.push(code),
      });

      // Fail 1: hls1 -> falls back to mp4_1
      await latestFailureHandler(hls1, { code: 3 });
      assert.equal(video.src, mp4_1);
      assert.equal(renewCalls, 0);

      // Fail 2: mp4_1 -> triggers 1x renewal -> attaches mp4_2
      await latestFailureHandler(mp4_1, { code: 3 });
      assert.equal(video.src, mp4_2);
      assert.equal(renewCalls, 1);

      // Fail 3: mp4_2 -> renewal already attempted -> stops cleanly & surfaces decode_error
      await latestFailureHandler(mp4_2, { code: 3 });
      assert.equal(renewCalls, 1, 'Renewal must never exceed 1 attempt');
      assert.deepEqual(fatalCodes, ['playback_failed']);
      assert.deepEqual(diagnostics[diagnostics.length - 1], {
        stage: 'playback',
        code: 'decode_error',
      });
      attachRes.cleanup();
    });

    // 6. Edge case: Normal non-iOS HLS.js playback (fast-startup config) + manual quality switching intact
    await test('6) Non-iOS HLS.js fast-startup config and in-place manual quality switching remain intact', async () => {
      const video = createMockVideo({ supportsNativeHls: false });
      const refs = createBaseAttachRefs();
      const createdHlsConfigs = [];
      let hlsInstance = null;

      class FakeHls {
        static isSupported() {
          return true;
        }
        static Events = {
          MANIFEST_PARSED: 'hlsManifestParsed',
          ERROR: 'hlsError',
          LEVEL_SWITCHED: 'hlsLevelSwitched',
          LEVEL_LOADED: 'hlsLevelLoaded',
        };
        constructor(config) {
          createdHlsConfigs.push(config);
          this.levels = [
            { height: 480, bitrate: 800_000 },
            { height: 720, bitrate: 2_000_000 },
            { height: 1080, bitrate: 4_500_000 },
          ];
          this.currentLevel = -1;
          this.handlers = new Map();
          this.loadedUrl = '';
          this.destroyed = false;
          hlsInstance = this;
        }
        loadSource(url) {
          this.loadedUrl = url;
        }
        attachMedia() {}
        on(evt, cb) {
          this.handlers.set(evt, cb);
        }
        startLoad() {}
        stopLoad() {}
        destroy() {
          this.destroyed = true;
        }
      }

      const masterHls = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example.com%2Fmaster.m3u8';
      const attachRes = await coord.runStreamAttachWithGeneration({
        video,
        ...refs,
        isIosWebKit: false,
        HlsClass: FakeHls,
        streamUrl: masterHls,
        masterHlsUrl: masterHls,
        qualities: [],
        selectedQuality: 'auto',
      });

      assert.equal(attachRes.status, 'attached_hls');
      assert.equal(createdHlsConfigs.length, 1);
      assert.equal(createdHlsConfigs[0].startFragPrefetch, true);
      assert.equal(createdHlsConfigs[0].capLevelToPlayerSize, true);
      assert.equal(createdHlsConfigs[0].maxBufferLength, 20);
      assert.equal(createdHlsConfigs[0].maxMaxBufferLength, 60);
      assert.equal(createdHlsConfigs[0].backBufferLength, 30);
      assert.equal(video.preload, 'auto');

      // Manual quality switch to 1080p reuses HLS transport in-place
      const switchRes = await coord.runStreamAttachWithGeneration({
        video,
        ...refs,
        isIosWebKit: false,
        HlsClass: FakeHls,
        streamUrl: masterHls,
        masterHlsUrl: masterHls,
        qualities: [],
        selectedQuality: 1080,
      });

      assert.equal(switchRes.status, 'reused_hls_level');
      assert.equal(hlsInstance.currentLevel, 2, 'Manual 1080p switch must select level index 2');
      assert.equal(hlsInstance.destroyed, false, 'HLS instance must be reused without teardown');
      switchRes.cleanup();
    });

    // 7. Startup latency: attachNativeTransport avoids double-load when assigning a new src
    await test('7) attachNativeTransport avoids redundant video.load() double-load on new src', async () => {
      const video = createMockVideo({ supportsNativeHls: true });
      const refs = createBaseAttachRefs();
      const mp4Url = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example.com%2Fvideo.mp4';

      const firstAttach = await coord.runStreamAttachWithGeneration({
        video,
        ...refs,
        isIosWebKit: true,
        streamUrl: mp4Url,
        qualities: [],
        selectedQuality: 'auto',
      });

      assert.equal(firstAttach.status, 'attached_native');
      assert.equal(video.preload, 'auto');
      assert.equal(video._stats().loadCalls, 0, 'New src assignment must NOT call redundant video.load()');
      assert.equal(video._stats().playCalls, 1, 'Should invoke video.play() immediately');

      // Explicit forceReload on the exact same URL SHOULD call video.load()
      const reloadAttach = await coord.runStreamAttachWithGeneration({
        video,
        ...refs,
        isIosWebKit: true,
        streamUrl: mp4Url,
        qualities: [],
        selectedQuality: 'auto',
        forceReload: true,
      });

      assert.equal(reloadAttach.status, 'attached_native');
      assert.equal(video._stats().loadCalls, 1, 'forceReload on unchanged src must call video.load() once');
      reloadAttach.cleanup();
    });

    console.log(`\nALL ${results.length} TESTS PASSED.`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
