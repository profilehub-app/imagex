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
    const diagOut = path.join(tmpDir, 'playbackDiagnostics.mjs');
    await bundleModule(path.join(engineDir, 'videoPlayerCore.ts'), coreOut);
    await bundleModule(path.join(engineDir, 'streamAttachCoordinator.ts'), coordOut);
    await bundleModule(path.join(engineDir, 'playbackDiagnostics.ts'), diagOut);

    const core = await import(pathToFileURL(coreOut).href);
    const coord = await import(pathToFileURL(coordOut).href);
    const diag = await import(pathToFileURL(diagOut).href);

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
      assert.equal(createdHlsConfigs[0].maxBufferLength, 45);
      assert.equal(createdHlsConfigs[0].maxMaxBufferLength, 60);
      assert.equal(createdHlsConfigs[0].backBufferLength, Infinity);
      assert.notEqual(createdHlsConfigs[0].backBufferLength, 30);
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

    // 8. Multi-range buffered extraction & union across seeks (80%-100% -> seek to 0%-10% keeps BOTH)
    await test('8) Multi-range buffered extraction & union preserves [0, 10] and [80, 100] across seeks', async () => {
      coord.clearSessionBufferedRanges();
      const videoUrl = 'https://cdn.example.com/long-video-seek.m3u8';

      const makeTimeRanges = (pairs) => ({
        length: pairs.length,
        start: (i) => pairs[i][0],
        end: (i) => pairs[i][1],
      });

      const video = createMockVideo();
      video.duration = 1000;
      video.src = videoUrl;

      let state = {
        isPlaying: true,
        isMuted: true,
        volume: 1,
        playbackRate: 1,
        currentTime: 850,
        duration: 1000,
        bufferedPercent: 0,
        bufferedRanges: [],
        isBuffering: false,
        isVideoReady: true,
        decodedHeight: 720,
        decodedAspectRatio: 16 / 9,
        playbackError: null,
      };
      const stateMirrorRef = { current: state };
      const loadedSrcRef = { current: videoUrl };
      const sessionBufferKeyRef = { current: videoUrl };
      let rangeStateUpdates = 0;

      const patchState = (patch) => {
        if ('bufferedRanges' in patch) rangeStateUpdates += 1;
        state = { ...state, ...patch };
        stateMirrorRef.current = state;
      };
      const updateState = (updater) => {
        const prevRanges = state.bufferedRanges;
        state = updater(state);
        if (state.bufferedRanges !== prevRanges) rangeStateUpdates += 1;
        stateMirrorRef.current = state;
      };

      const cleanup = coord.bindVideoElementEvents({
        video,
        stateMirrorRef,
        loadedSrcRef,
        sessionBufferKeyRef,
        ignoringMediaEventsRef: { current: false },
        playbackIntentRef: { current: { isPlaying: true, isMuted: true, playbackRate: 1, volume: 1 } },
        restorePausedActiveRef: { current: false },
        activeFailureHandlerRef: { current: async () => {} },
        mountedRef: { current: true },
        patchState,
        updateState,
      });

      // Step A: User buffers 80%..100% (800s..1000s) near the end of the video
      video.currentTime = 850;
      video.buffered = makeTimeRanges([[800, 1000]]);
      video.dispatch('progress');
      assert.deepEqual(state.bufferedRanges, [{ start: 80, end: 100 }]);
      assert.equal(rangeStateUpdates, 1);

      // Step B: Repeating progress with sub-0.5% jitter does NOT trigger redundant state updates
      video.buffered = makeTimeRanges([[800.4, 999.8]]);
      video.dispatch('progress');
      assert.equal(rangeStateUpdates, 1, 'Quantized 0.5% ranges must suppress noisy re-renders');

      // Step C: User seeks back to start (0s) and browser only reports 0%..10% (0s..100s) in video.buffered
      video.currentTime = 15;
      video.buffered = makeTimeRanges([[0, 100]]);
      video.dispatch('timeupdate');

      assert.deepEqual(
        state.bufferedRanges,
        [
          { start: 0, end: 10 },
          { start: 80, end: 100 },
        ],
        'Seeking from 80%-100% back to 0%-10% must preserve BOTH [0, 10] and [80, 100]'
      );

      // Step D: Overlapping / adjacent intervals within 0.5% tolerance merge cleanly
      const merged = coord.mergeBufferedPercentRanges([
        { start: 0, end: 10 },
        { start: 10.4, end: 25 },
        { start: 80, end: 100 },
      ]);
      assert.deepEqual(merged, [
        { start: 0, end: 25 },
        { start: 80, end: 100 },
      ]);

      cleanup();
      coord.clearSessionBufferedRanges();
    });

    // 9. Session buffer memory persists across navigating to another video URL and back, and clears cleanly
    await test('9) Session buffer memory persists across navigation to another video URL and wipes on clearSessionBufferedRanges()', async () => {
      coord.clearSessionBufferedRanges();

      const videoA = 'https://cdn.example.com/video-a.mp4';
      const videoB = 'https://cdn.example.com/video-b.mp4';

      const makeVideoWithRanges = (duration, pairs) => ({
        duration,
        buffered: {
          length: pairs.length,
          start: (i) => pairs[i][0],
          end: (i) => pairs[i][1],
        },
      });

      // Buffer segments on Video A
      const rangesA = coord.computeSessionBufferedRanges(
        makeVideoWithRanges(600, [
          [0, 60],
          [480, 600],
        ]),
        600,
        videoA
      );
      assert.deepEqual(rangesA, [
        { start: 0, end: 10 },
        { start: 80, end: 100 },
      ]);

      // Navigate away to Related Video B and buffer a different segment
      const rangesB = coord.computeSessionBufferedRanges(
        makeVideoWithRanges(300, [[60, 150]]),
        300,
        videoB
      );
      assert.deepEqual(rangesB, [{ start: 20, end: 50 }]);

      // Press Back to return to Video A -> cached ranges are immediately available from RAM
      const restoredA = coord.getSessionBufferedRanges(videoA);
      assert.deepEqual(restoredA, [
        { start: 0, end: 10 },
        { start: 80, end: 100 },
      ]);
      assert.deepEqual(coord.getSessionBufferedRanges(videoB), [{ start: 20, end: 50 }]);

      // Back navigation with transient retry/cache-buster query tokens must still hit Video A
      const videoAWithRetry = `${videoA}?_t=170000001&retry=2&cb=99`;
      assert.deepEqual(coord.getSessionBufferedRanges(videoAWithRetry), [
        { start: 0, end: 10 },
        { start: 80, end: 100 },
      ]);
      // Distinct identity query params (viewkey / v) MUST remain distinct keys
      const viewkeyA = 'https://portal.example/view_video.php?viewkey=abc111&_t=1';
      const viewkeyB = 'https://portal.example/view_video.php?viewkey=xyz999&_t=1';
      coord.recordSessionBufferedRanges(viewkeyA, [{ start: 10, end: 30 }]);
      assert.deepEqual(
        coord.getSessionBufferedRanges('https://portal.example/view_video.php?viewkey=abc111&_t=2'),
        [{ start: 10, end: 30 }]
      );
      assert.deepEqual(coord.getSessionBufferedRanges(viewkeyB), []);

      // Safe Mode lock / clearSessionBufferedRanges() wipes all entries cleanly
      coord.clearSessionBufferedRanges();
      assert.deepEqual(coord.getSessionBufferedRanges(videoA), []);
      assert.deepEqual(coord.getSessionBufferedRanges(videoB), []);
    });

    // 10. HLS.js config explicitly uses non-evicting backBufferLength: Infinity (never 30)
    await test('10) HLS.js config uses non-evicting backBufferLength: Infinity and maxBufferLength: 45', async () => {
      const video = createMockVideo({ supportsNativeHls: false });
      const refs = createBaseAttachRefs();
      let capturedConfig = null;

      class InspectHls {
        static isSupported() {
          return true;
        }
        static Events = {
          MANIFEST_PARSED: 'hlsManifestParsed',
          ERROR: 'hlsError',
        };
        constructor(config) {
          capturedConfig = config;
          this.levels = [];
          this.currentLevel = -1;
        }
        loadSource() {}
        attachMedia() {}
        on() {}
        destroy() {}
      }

      const attachRes = await coord.runStreamAttachWithGeneration({
        video,
        ...refs,
        isIosWebKit: false,
        HlsClass: InspectHls,
        streamUrl: '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example.com%2Fstream.m3u8',
        masterHlsUrl: '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example.com%2Fstream.m3u8',
        qualities: [],
        selectedQuality: 'auto',
      });

      assert.ok(capturedConfig, 'Hls constructor should receive config');
      assert.equal(capturedConfig.backBufferLength, Infinity, 'backBufferLength must be Infinity to stop evicting buffered video');
      assert.notEqual(capturedConfig.backBufferLength, 30, 'backBufferLength must never be 30');
      assert.equal(capturedConfig.maxBufferLength, 45);
      assert.equal(capturedConfig.startFragPrefetch, true);
      assert.equal(capturedConfig.capLevelToPlayerSize, true);
      assert.equal(capturedConfig.manifestLoadingTimeOut, 10_000);
      assert.equal(capturedConfig.levelLoadingTimeOut, 10_000);
      assert.equal(capturedConfig.fragLoadingTimeOut, 15_000);
      attachRes.cleanup();
    });

    // 11. iOS Safari opaque playback error (video.error = null / { code: 0 } -> unknown) on native HLS recovers to progressive H.264 MP4
    await test('11) iOS Safari opaque playback error (null / code 0) on native HLS falls back to progressive H.264 MP4 locally and after 1x renewal', async () => {
      // Part A: Local fallback with qualities[] present (including AV1, HEVC, HLS variant, and H.264 MP4)
      {
        const video = createMockVideo({ supportsNativeHls: true });
        const refs = createBaseAttachRefs();
        const diagnostics = [];
        const errors = [];
        let fatalCalled = false;

        const masterHls = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2Fopaque_master.m3u8';
        const altHls = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2Fopaque_alt.m3u8';
        const av1Mp4 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2F1080p-av1.mp4';
        const hevcMp4 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2F720p-hevc.mp4';
        const h264Mp4 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2F720p-h264.mp4';

        const qualities = [
          { height: 1080, label: '1080p HD', streamUrl: av1Mp4, vcodec: 'av01.0.08M.08', codec_rank: 0, ext: 'mp4' },
          { height: 720, label: '720p HD', streamUrl: hevcMp4, vcodec: 'hev1.1.6.L120.90', codec_rank: 1, ext: 'mp4' },
          { height: 720, label: '720p HLS', streamUrl: altHls, ext: 'm3u8' },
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

        // Simulate iOS AVFoundation opaque playback error with video.error = null
        video.error = null;
        await attachRes.handleFailure(masterHls, video.error);

        assert.equal(fatalCalled, false, 'Should recover locally instead of surfacing opaque playback error');
        assert.equal(video.src, h264Mp4, 'Should fall back directly to progressive H.264 MP4');
        assert.ok(refs.failedUrlsRef.current.has(masterHls), 'Failed native HLS URL must be marked failed');
        assert.ok(
          !errors.includes('playback_failed') && errors.every((e) => e === null),
          `Should not emit playback_failed on recovery (got: ${JSON.stringify(errors)})`
        );
        assert.equal(diagnostics.length, 0, 'Should not surface unknown diagnostic on recovery');
        attachRes.cleanup();
      }

      // Part B: 1x renewal when qualities[] was initially empty and video.error = { code: 0 }
      {
        const video = createMockVideo({ supportsNativeHls: true });
        const refs = createBaseAttachRefs();
        let renewCalls = 0;
        let fatalCalled = false;

        const oldHls = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2Fopaque_v1.m3u8';
        const newHls = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2Fopaque_v2.m3u8';
        const h264Mp4 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2F720p_h264_renewed.mp4';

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

        // Simulate opaque iOS error with { code: 0 } (fromMediaError -> null -> unknown)
        video.error = { code: 0 };
        await attachRes.handleFailure(oldHls, video.error);

        assert.equal(renewCalls, 1, 'Renewal should run once');
        assert.equal(fatalCalled, false, 'Should recover via renewed progressive H.264 MP4');
        assert.equal(video.src, h264Mp4, 'Should prefer renewed progressive H.264 MP4 over fresh HLS manifest');
        attachRes.cleanup();
      }

      // Part C: Direct unit check on pickFallbackStreamCandidate for iOS HLS opaque/hls_error vs network_error
      {
        const failedHls = 'https://cdn.example.com/failed.m3u8';
        const altMasterHls = 'https://cdn.example.com/alt_master.m3u8';
        const av1Mp4 = 'https://cdn.example.com/1080p-av1.mp4';
        const h264Mp4 = 'https://cdn.example.com/720p-h264.mp4';
        const qualities = [
          { height: 1080, label: '1080p HD', streamUrl: av1Mp4, vcodec: 'av01.0.08M.08' },
          { height: 720, label: '720p HD', streamUrl: h264Mp4, vcodec: 'avc1.64001f' },
        ];

        for (const reason of [undefined, 'unknown', 'hls_error']) {
          const picked = core.pickFallbackStreamCandidate({
            activeStreamUrl: failedHls,
            qualities,
            masterHlsUrl: altMasterHls,
            selectedQuality: 'auto',
            failedUrls: new Set([failedHls]),
            isIosWebKit: true,
            failureReason: reason,
          });
          assert.equal(
            picked?.streamUrl,
            h264Mp4,
            `iOS HLS failure (${String(reason)}) must pick H.264 MP4 over alt master HLS and AV1`
          );
        }

        // Regression guard: network_error on iOS auto still allows untried altMasterHls
        const networkPicked = core.pickFallbackStreamCandidate({
          activeStreamUrl: failedHls,
          qualities,
          masterHlsUrl: altMasterHls,
          selectedQuality: 'auto',
          failedUrls: new Set([failedHls]),
          isIosWebKit: true,
          failureReason: 'network_error',
        });
        assert.equal(
          networkPicked?.streamUrl,
          altMasterHls,
          'Non-codec network_error on iOS auto must retain existing masterHls preference'
        );

        // Regression guard: desktop non-iOS unknown error retains existing masterHls preference
        const desktopPicked = core.pickFallbackStreamCandidate({
          activeStreamUrl: failedHls,
          qualities,
          masterHlsUrl: altMasterHls,
          selectedQuality: 'auto',
          failedUrls: new Set([failedHls]),
          isIosWebKit: false,
          failureReason: 'unknown',
        });
        assert.equal(
          desktopPicked?.streamUrl,
          altMasterHls,
          'Desktop non-iOS behavior must remain unchanged'
        );
      }
    });

    // 12. Exhaustion: ALL candidates fail with opaque unknown (null) on iOS Safari -> bounded 1x renewal, no infinite loop
    await test('12) All candidates failing with opaque unknown error on iOS Safari stops cleanly after bounded 1x renewal', async () => {
      const video = createMockVideo({ supportsNativeHls: true });
      const refs = createBaseAttachRefs();
      const fatalCodes = [];
      let renewCalls = 0;

      const hls1 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2Fdead_opaque1.m3u8';
      const mp4_1 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2Fdead_opaque1.mp4';
      const mp4_2 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2Fdead_opaque2.mp4';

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
        onFatalFailure: (code) => fatalCodes.push(code),
      });

      await latestFailureHandler(hls1, null);
      assert.equal(video.src, mp4_1);
      assert.equal(renewCalls, 0);

      await latestFailureHandler(mp4_1, null);
      assert.equal(video.src, mp4_2);
      assert.equal(renewCalls, 1);

      await latestFailureHandler(mp4_2, null);
      assert.equal(renewCalls, 1, 'Renewal must never exceed 1 attempt on opaque errors');
      assert.deepEqual(fatalCodes, ['playback_failed']);
      attachRes.cleanup();
    });

    // 13. iOS Retry after decode_error preserves hlsDecodeFailed, fetches fresh with force=true, switches to progressive H.264 MP4, and sets nocache=1
    await test('13) iOS Retry after decode_error forces fresh qualities, avoids failing HLS for progressive H.264 MP4, and appends nocache=1', async () => {
      const video = createMockVideo({ supportsNativeHls: true });
      const refs = createBaseAttachRefs();
      const forceCalls = [];

      const cachedHls = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2Fmaster_old.m3u8';
      const freshHls = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2Fmaster_fresh.m3u8';
      const freshAv1 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2F1080p_av1.mp4';
      const freshH264 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2F720p_h264.mp4';

      const attachRes = await coord.runStreamAttachWithGeneration({
        video,
        ...refs,
        isIosWebKit: true,
        streamUrl: cachedHls,
        masterHlsUrl: cachedHls,
        qualities: [],
        selectedQuality: 'auto',
        forceReload: true,
        forceFreshOnRetry: true,
        preferProgressiveOnRetry: true,
        fetchFreshQualities: async (force) => {
          forceCalls.push(force);
          return {
            masterHls: freshHls,
            qualities: [
              { height: 1080, label: '1080p', streamUrl: freshAv1, vcodec: 'av01.0.08M.08', codec_rank: 0, ext: 'mp4' },
              { height: 720, label: '720p', streamUrl: freshH264, vcodec: 'avc1.64001f', codec_rank: 3, ext: 'mp4' },
            ],
          };
        },
      });

      assert.deepEqual(forceCalls, [true], 'Retry after iOS decode_error must call fetchFreshQualities(true)');
      assert.equal(attachRes.status, 'attached_native');
      assert.equal(
        video.src,
        `${freshH264}&nocache=1`,
        'iOS retry after HLS decode_error must pick progressive H.264 MP4 with nocache=1 instead of replaying HLS'
      );
      attachRes.cleanup();

      // Also verify fallback when no progressive MP4 exists: falls back to fresh uncached HLS with nocache=1
      const video2 = createMockVideo({ supportsNativeHls: true });
      const refs2 = createBaseAttachRefs();
      const attachRes2 = await coord.runStreamAttachWithGeneration({
        video: video2,
        ...refs2,
        isIosWebKit: true,
        streamUrl: cachedHls,
        masterHlsUrl: cachedHls,
        qualities: [],
        selectedQuality: 'auto',
        forceReload: true,
        forceFreshOnRetry: true,
        preferProgressiveOnRetry: true,
        fetchFreshQualities: async () => ({
          masterHls: freshHls,
          qualities: [],
        }),
      });
      assert.equal(attachRes2.status, 'attached_native');
      assert.equal(
        video2.src,
        `${freshHls}&nocache=1`,
        'When no progressive MP4 exists on retry, must fall back to fresh uncached HLS with nocache=1'
      );
      attachRes2.cleanup();

      // Also verify desktop / non-progressive manual retry (forceFreshOnRetry without preferProgressiveOnRetry) appends nocache=1
      const video3 = createMockVideo({ supportsNativeHls: false });
      const refs3 = createBaseAttachRefs();
      const desktopFreshMp4 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhamster.com%2F1080p_desktop.mp4';
      const attachRes3 = await coord.runStreamAttachWithGeneration({
        video: video3,
        ...refs3,
        isIosWebKit: false,
        streamUrl: cachedHls,
        qualities: [],
        selectedQuality: 'auto',
        forceReload: true,
        forceFreshOnRetry: true,
        preferProgressiveOnRetry: false,
        fetchFreshQualities: async () => ({
          qualities: [{ height: 1080, label: '1080p', streamUrl: desktopFreshMp4, vcodec: 'avc1.64001f', ext: 'mp4' }],
        }),
      });
      assert.equal(attachRes3.status, 'attached_native');
      assert.equal(
        video3.src,
        `${desktopFreshMp4}&nocache=1`,
        'Manual retry with forceFreshOnRetry on desktop must append nocache=1 to bypass proxy session cache'
      );
      attachRes3.cleanup();
    });

    // 14. Initial watch resolution uses force=false (cache hit), while renewal/retry uses force=true
    await test('14) Initial watch resolution uses force=false while renewal/retry uses force=true', async () => {
      const video = createMockVideo({ supportsNativeHls: true });
      const refs = createBaseAttachRefs({ qualitiesFetchedRef: { current: false } });
      const forceCalls = [];

      const watchPageUrl = 'https://www.eporner.com/video-abc123/sample-title/';
      const firstHls = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.eporner.com%2Fmaster_v1.m3u8';
      const renewedMp4 = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.eporner.com%2F720p_v2.mp4';

      let latestFailureHandler = null;
      const attachRes = await coord.runStreamAttachWithGeneration({
        video,
        ...refs,
        isIosWebKit: true,
        streamUrl: watchPageUrl,
        sourceUrl: watchPageUrl,
        qualities: [],
        selectedQuality: 'auto',
        onFailureHandlerReady: (_gen, handler) => {
          latestFailureHandler = handler;
        },
        fetchFreshQualities: async (force) => {
          forceCalls.push(force);
          refs.qualitiesFetchedRef.current = true;
          if (forceCalls.length === 1) {
            return { masterHls: firstHls, qualities: [] };
          }
          return {
            qualities: [{ height: 720, label: '720p', streamUrl: renewedMp4, vcodec: 'avc1.64001f', ext: 'mp4' }],
          };
        },
      });

      assert.deepEqual(forceCalls, [false], 'Initial watch resolution must use force=false to hit backend cache');
      assert.equal(video.src, firstHls);

      // Simulate playback error -> renewal must use force=true
      await latestFailureHandler(firstHls, { code: 3 });
      assert.deepEqual(forceCalls, [false, true], 'Renewal after error must use force=true');
      assert.equal(video.src, renewedMp4);
      attachRes.cleanup();
    });

    // 15. onRenewStream string return normalization works cleanly
    await test('15) normalizeRenewStreamResult and renewStream string return normalize cleanly', async () => {
      assert.deepEqual(
        coord.normalizeRenewStreamResult('/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example.com%2F720p.mp4'),
        { streamUrl: '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example.com%2F720p.mp4' }
      );
      assert.equal(coord.normalizeRenewStreamResult('   '), null);
      assert.equal(coord.normalizeRenewStreamResult(null), null);

      const video = createMockVideo({ supportsNativeHls: true });
      const refs = createBaseAttachRefs();
      const deadUrl = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example.com%2Fdead.mp4';
      const freshUrl = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example.com%2Ffresh.mp4';

      const attachRes = await coord.runStreamAttachWithGeneration({
        video,
        ...refs,
        isIosWebKit: true,
        streamUrl: deadUrl,
        qualities: [],
        selectedQuality: 'auto',
        // Legacy callback returning a raw string instead of StreamRenewalResolution object
        renewStream: async () => freshUrl,
      });

      await attachRes.handleFailure(deadUrl, { code: 2 });
      assert.equal(video.src, freshUrl, 'String return from renewStream must attach cleanly without throwing or dropping URL');
      attachRes.cleanup();
    });

    // 16. source_unavailable diagnostic is preserved and never degraded to unknown
    await test('16) source_unavailable diagnostic is preserved across resolution and failure without degrading to unknown', async () => {
      const video = createMockVideo({ supportsNativeHls: true });
      const refs = createBaseAttachRefs({ qualitiesFetchedRef: { current: false } });
      const diagnostics = [];
      const errors = [];

      const watchUrl = 'https://www.eporner.com/video-deleted999/removed/';
      const attachRes = await coord.runStreamAttachWithGeneration({
        video,
        ...refs,
        isIosWebKit: true,
        streamUrl: watchUrl,
        sourceUrl: watchUrl,
        qualities: [],
        selectedQuality: 'auto',
        fetchFreshQualities: async () => ({
          qualities: [],
          diagnostic: { stage: 'resolution', code: 'source_unavailable', httpStatus: 410 },
        }),
        onPlaybackDiagnostic: (d) => diagnostics.push(d),
        onPlaybackError: (e) => errors.push(e),
      });

      assert.equal(attachRes.status, 'failed');
      assert.equal(diagnostics.length, 1);
      assert.equal(diagnostics[0]?.code, 'source_unavailable');
      assert.equal(
        diag.playbackDiagnosticMessage(diagnostics[0], 'en-US'),
        'This video was removed or is no longer available at the source.'
      );
      assert.notEqual(
        diag.playbackDiagnosticMessage(diagnostics[0], 'en-US'),
        'Could not find the stream. The cause is unavailable.'
      );

      // Also verify renewStream returning source_unavailable after a media error preserves source_unavailable
      const video2 = createMockVideo({ supportsNativeHls: true });
      const refs2 = createBaseAttachRefs();
      const diagnostics2 = [];
      const deadProxy = '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example.com%2Fremoved.mp4';
      const attachRes2 = await coord.runStreamAttachWithGeneration({
        video: video2,
        ...refs2,
        isIosWebKit: true,
        streamUrl: deadProxy,
        qualities: [],
        selectedQuality: 'auto',
        renewStream: async () => ({
          diagnostic: { stage: 'resolution', code: 'source_unavailable', httpStatus: 410 },
        }),
        onPlaybackDiagnostic: (d) => diagnostics2.push(d),
      });

      await attachRes2.handleFailure(deadProxy, { code: 4 });
      assert.equal(diagnostics2.at(-1)?.code, 'source_unavailable', 'source_unavailable from renewal must override generic unsupported/unknown');
      attachRes2.cleanup();
    });

    // 17. fromHlsError classifies X-Imagex-Diagnostic: source_unavailable cleanly without misclassifying bare HTTP 410
    await test('17) fromHlsError requires X-Imagex-Diagnostic: source_unavailable and does not misclassify bare HTTP 410', async () => {
      const dVerified410 = diag.fromHlsError({
        type: 'networkError',
        response: { code: 410, headers: { 'X-Imagex-Diagnostic': 'source_unavailable' } },
      });
      assert.equal(dVerified410?.code, 'source_unavailable');
      assert.equal(dVerified410?.httpStatus, 410);

      const dBare410 = diag.fromHlsError({
        type: 'networkError',
        response: { code: 410 },
      });
      assert.notEqual(
        dBare410?.code,
        'source_unavailable',
        'Bare upstream CDN HTTP 410 without X-Imagex-Diagnostic header must trigger normal renewal instead of deleted_on_source'
      );
      assert.equal(dBare410?.code, 'network_error');
      assert.equal(dBare410?.httpStatus, 410);
    });

    // 18. Direct offline blob: URLs attach natively even when sourceUrl matches streamUrl
    await test('18) direct blob: offline video attaches natively without stream_unavailable', async () => {
      const video = createMockVideo();
      const refs = createBaseAttachRefs();
      const diagnostics = [];
      const errors = [];
      const blobUrl = 'blob:https://app.local/offline-video-1';
      let fetchQualitiesCalls = 0;

      const attachRes = await coord.runStreamAttachWithGeneration({
        video,
        ...refs,
        isIosWebKit: true,
        streamUrl: blobUrl,
        sourceUrl: blobUrl,
        qualities: [],
        selectedQuality: 'auto',
        fetchFreshQualities: async () => {
          fetchQualitiesCalls += 1;
          return null;
        },
        onPlaybackDiagnostic: (d) => diagnostics.push(d),
        onPlaybackError: (e) => errors.push(e),
      });

      assert.equal(attachRes.status, 'attached_native');
      assert.equal(video.src, blobUrl);
      assert.equal(fetchQualitiesCalls, 0);
      assert.equal(diagnostics.length, 0);
      assert.deepEqual(errors.filter(Boolean), []);
      attachRes.cleanup();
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
