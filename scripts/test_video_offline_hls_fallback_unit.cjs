/**
 * Runtime + unit tests for unified offline video HLS/volatile-CDN fallback,
 * error detail parsing, and precise error classification in videoOfflineDb.ts (INV-019).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('../frontend-mobile-preview/node_modules/typescript');

const sourcePath = path.resolve(
  __dirname,
  '../frontend-mobile-preview/src/services/videoOfflineDb.ts',
);
const sourceCode = fs.readFileSync(sourcePath, 'utf8');

const startMarker = 'const HLS_OR_MUX_URL_MARKERS = [';
const endMarker = 'async function runVideoTaskLoop(';
const startIdx = sourceCode.indexOf(startMarker);
const endIdx = sourceCode.indexOf(endMarker);
assert.ok(startIdx > 0 && endIdx > startIdx, 'Helper + resolver block must exist in videoOfflineDb.ts');

const sliceTs = sourceCode.slice(startIdx, endIdx);
const transpiled = ts.transpileModule(sliceTs, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
  },
}).outputText;

const fetchCalls = [];
let mockFetchImpl = async () => {
  throw new Error('mockFetchImpl not configured');
};

const sandbox = {
  exports: {},
  module: { exports: {} },
  URL,
  URLSearchParams,
  DOMException,
  AbortController,
  Headers,
  Response,
  setTimeout,
  clearTimeout,
  resolveApiUrl: (u) => u,
  videoRequestCredentials: () => 'same-origin',
  fetch: async (url, init) => {
    fetchCalls.push({ url, init });
    return mockFetchImpl(url, init);
  },
};
vm.runInNewContext(transpiled, sandbox);
const helpers = sandbox.exports;

const BASE_HLS = 'https://cdn.example.com/hls/master.m3u8';
const BASE_MP4 = 'https://cdn.example.com/media/video.mp4';
const BASE_PAGE = 'https://example.com/watch/123';

async function main() {
  // 1. unwrapProxyVideoStreamUrl unwraps BOTH /api/proxy-video-stream AND /api/profile-hub/timeline/offline-mp4
  {
    const wrappedProxy =
      '/api/proxy-video-stream?url=' +
      encodeURIComponent(BASE_HLS) +
      '&referer=' +
      encodeURIComponent(BASE_PAGE);
    const out1 = helpers.unwrapProxyVideoStreamUrl(wrappedProxy);
    assert.equal(out1.wasProxied, true);
    assert.equal(out1.wasOfflineMp4, false);
    assert.equal(out1.url, BASE_HLS);
    assert.equal(out1.referer, BASE_PAGE);

    const wrappedOffline =
      '/api/profile-hub/timeline/offline-mp4?url=' +
      encodeURIComponent(BASE_HLS) +
      '&referer=' +
      encodeURIComponent(BASE_PAGE);
    const out2 = helpers.unwrapProxyVideoStreamUrl(wrappedOffline);
    assert.equal(out2.wasProxied, true);
    assert.equal(out2.wasOfflineMp4, true);
    assert.equal(out2.url, BASE_HLS);
  }

  // 2. isHlsOrMuxedStreamUrl
  assert.equal(helpers.isHlsOrMuxedStreamUrl(BASE_HLS), true);
  assert.equal(helpers.isHlsOrMuxedStreamUrl(BASE_MP4 + '?_mux_audio=audio'), true);
  assert.equal(helpers.isHlsOrMuxedStreamUrl(BASE_MP4 + '?media=hls4'), true);
  assert.equal(helpers.isHlsOrMuxedStreamUrl(BASE_MP4), false);

  // 3. isVolatileCdnStreamUrl — true positives AND zero false positives
  assert.equal(helpers.isVolatileCdnStreamUrl(BASE_MP4 + '?hdnea=st=1~exp=2~hmac=xyz'), true);
  assert.equal(helpers.isVolatileCdnStreamUrl(BASE_MP4 + '?e=1798244644&h=abc'), true);
  assert.equal(helpers.isVolatileCdnStreamUrl(BASE_MP4 + '?md5=abc&t=1798244644'), true);
  assert.equal(helpers.isVolatileCdnStreamUrl(BASE_MP4.replace('/media/', '/e=1798244644/')), true);
  // False-positive guards raised by Backend Auditor
  assert.equal(helpers.isVolatileCdnStreamUrl(BASE_MP4), false);
  assert.equal(helpers.isVolatileCdnStreamUrl(BASE_MP4 + '?rehash=0'), false);
  assert.equal(helpers.isVolatileCdnStreamUrl(BASE_MP4 + '?regex_exp=1&export=true'), false);
  assert.equal(helpers.isVolatileCdnStreamUrl(BASE_MP4 + '?next_token=page1'), false);
  assert.equal(helpers.isVolatileCdnStreamUrl(BASE_MP4 + '?e=5&h=720'), false);

  // 4. isInvalidOfflineMediaContentType
  assert.equal(helpers.isInvalidOfflineMediaContentType('application/vnd.apple.mpegurl'), true);
  assert.equal(helpers.isInvalidOfflineMediaContentType('text/html; charset=utf-8'), true);
  assert.equal(helpers.isInvalidOfflineMediaContentType('video/mp4'), false);

  // 5. Runtime mock-fetch: resolveOfflineFallbackSource -> POST /resolve-offline-video -> /offline-mp4
  {
    fetchCalls.length = 0;
    const expectedProxy = '/api/profile-hub/timeline/offline-mp4?url=' + encodeURIComponent(BASE_HLS);
    mockFetchImpl = async () =>
      new Response(JSON.stringify({ proxy_url: expectedProxy, is_hls: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    const controller = new AbortController();
    const video = {
      id: 'vid-1',
      title: 'Test Video',
      filename: 'vid-1.mp4',
      folder: 'Brazzers',
      streamUrl: '/api/proxy-video-stream?url=' + encodeURIComponent(BASE_HLS),
      sourceUrl: BASE_PAGE,
    };
    const nextUrl = await helpers.resolveOfflineFallbackSource(video, video.streamUrl, controller.signal);
    assert.equal(nextUrl, expectedProxy);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/api/profile-hub/timeline/resolve-offline-video');
    // Video object MUST NOT be mutated
    assert.ok(video.streamUrl.startsWith('/api/proxy-video-stream'));
  }

  // 6. Runtime mock-fetch: expired /offline-mp4 retries cleanly from pageUrl with stream_url: null
  {
    fetchCalls.length = 0;
    const oldOfflineMp4 = '/api/profile-hub/timeline/offline-mp4?url=' + encodeURIComponent(BASE_HLS + '?e=1000000001&h=old');
    const freshOfflineMp4 = '/api/profile-hub/timeline/offline-mp4?url=' + encodeURIComponent(BASE_HLS + '?e=1999999999&h=new');
    mockFetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.video_url, BASE_PAGE);
      assert.equal(body.stream_url, null, 'Expired offline-mp4 must NOT re-send expired inner stream_url');
      return new Response(JSON.stringify({ proxy_url: freshOfflineMp4, is_hls: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const controller = new AbortController();
    const video = { id: 'vid-2', title: 'Expired Retry', filename: 'v.mp4', folder: 'F', sourceUrl: BASE_PAGE };
    const renewed = await helpers.resolveOfflineFallbackSource(video, oldOfflineMp4, controller.signal, oldOfflineMp4);
    assert.equal(renewed, freshOfflineMp4);
  }

  // 7. Runtime mock-fetch: direct /offline-mp4 fallback if /resolve-offline-video returns 500 on HLS URL
  {
    fetchCalls.length = 0;
    mockFetchImpl = async () => new Response('error', { status: 500 });
    const controller = new AbortController();
    const video = { id: 'vid-3', title: 'Direct HLS', filename: 'v.mp4', folder: 'F', sourceUrl: BASE_PAGE };
    const fallback = await helpers.resolveOfflineFallbackSource(
      video,
      '/api/proxy-video-stream?url=' + encodeURIComponent(BASE_HLS),
      controller.signal,
    );
    assert.ok(fallback && fallback.startsWith('/api/profile-hub/timeline/offline-mp4?'));
  }

  // 8. readResponseErrorDetail extracts JSON detail for precise errors
  {
    const rSafe = new Response(JSON.stringify({ detail: 'Safe Mode blocked this URL' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
    const dSafe = await helpers.readResponseErrorDetail(rSafe);
    assert.equal(dSafe, 'Safe Mode blocked this URL');
    assert.match(
      helpers.formatOfflineVideoError(new Error(`video_download_http_403:${dSafe}`), false),
      /Modo Seguro/i,
    );

    const rFfmpeg = new Response(JSON.stringify({ detail: 'ffmpeg binary not found' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    });
    const dFfmpeg = await helpers.readResponseErrorDetail(rFfmpeg);
    assert.match(
      helpers.formatOfflineVideoError(new Error(`video_download_http_502:${dFfmpeg}`), false),
      /FFmpeg/i,
    );
  }

  // 9. formatOfflineVideoError precision across all error categories (PT-BR & EN-US)
  assert.match(
    helpers.formatOfflineVideoError(new DOMException('full', 'QuotaExceededError'), false),
    /Espaço insuficiente/i,
  );
  assert.match(
    helpers.formatOfflineVideoError(new Error('video_download_http_410'), false),
    /não está mais disponível/i,
  );
  assert.match(
    helpers.formatOfflineVideoError(new Error('video_download_http_470'), false),
    /Link temporário expirado/i,
  );
  assert.match(
    helpers.formatOfflineVideoError(new Error('offline_volatile_url_expired'), false),
    /sem URL da página original/i,
  );
  assert.match(
    helpers.formatOfflineVideoError(new Error('video_download_http_504'), false),
    /Tempo esgotado/i,
  );
  assert.match(
    helpers.formatOfflineVideoError(
      new Error('video_download_invalid_content_type:application/vnd.apple.mpegurl'),
      false,
    ),
    /HLS.*MP4 offline/i,
  );
  assert.match(
    helpers.formatOfflineVideoError(
      new Error('video_download_invalid_content_type:application/vnd.apple.mpegurl'),
      true,
    ),
    /HLS.*offline MP4/i,
  );
  assert.match(
    helpers.formatOfflineVideoError(new Error('video_download_http_502:ffmpeg_truncated_output: got 32.0s of expected 600.0s'), false),
    /incompleto \(0:32 de 10:00\)/i,
  );
  assert.match(
    helpers.formatOfflineVideoError(new Error('video_download_http_502:ffmpeg_truncated_output: got 32.0s of expected 600.0s'), true),
    /incomplete \(0:32 of 10:00\)/i,
  );
  assert.match(
    helpers.formatOfflineVideoError(new TypeError('Failed to fetch'), false),
    /conexão com o servidor ImageX/i,
  );

  // 10. mapOfflineRemuxProgress maps server remux 0..100 -> 0..80 and transfer 0..100 -> 80..100
  assert.equal(helpers.mapOfflineRemuxProgress(50, 0, true), 40);
  assert.equal(helpers.mapOfflineRemuxProgress(100, 0, true), 80);
  assert.equal(helpers.mapOfflineRemuxProgress(100, 50, true), 90);
  assert.equal(helpers.mapOfflineRemuxProgress(100, 100, true), 100);
  assert.equal(helpers.mapOfflineRemuxProgress(0, 65, false), 65);

  // 11. Contract check: videoOfflineDb.ts keeps video.streamUrl immutable, uses ArrayBuffer IDB (INV-006),
  //     2-phase /prepare, cross-origin guard, and persists effectiveStreamUrl + quality
  assert.ok(
    !sourceCode.includes('video.streamUrl = ') &&
      sourceCode.includes('task.effectiveStreamUrl = ') &&
      sourceCode.includes('fallbackAttemptedThisRun') &&
      sourceCode.includes('readResponseErrorDetail(response)') &&
      sourceCode.includes('/api/profile-hub/timeline/offline-mp4/prepare') &&
      sourceCode.includes('/api/profile-hub/timeline/offline-mp4/progress') &&
      sourceCode.includes('thumbnailBlob.arrayBuffer()') &&
      sourceCode.includes('videoBlob.arrayBuffer()') &&
      sourceCode.includes('blobFromStoredEntry(') &&
      sourceCode.includes('isSafeOfflineFetchUrl(resolvedSource)') &&
      sourceCode.includes('effectiveStreamUrl: task.effectiveStreamUrl') &&
      sourceCode.includes('quality: task.quality'),
    'videoOfflineDb.ts must enforce INV-006 ArrayBuffer IDB, 2-phase prepare, cross-origin guard, and resume metadata',
  );

  // 12. Quality param mapping (1080p default, 2K/4K supported) & cross-origin fetch guard
  assert.deepEqual(Object.assign({}, helpers.offlineQualityToRequestParams(undefined)), { quality_mode: 'cap', preferred_height: 1080 });
  assert.deepEqual(Object.assign({}, helpers.offlineQualityToRequestParams('auto')), { quality_mode: 'cap', preferred_height: 1080 });
  assert.deepEqual(Object.assign({}, helpers.offlineQualityToRequestParams('best')), { quality_mode: 'best', preferred_height: null });
  assert.deepEqual(Object.assign({}, helpers.offlineQualityToRequestParams('2160')), { quality_mode: 'cap', preferred_height: 2160 });
  assert.deepEqual(Object.assign({}, helpers.offlineQualityToRequestParams('1440')), { quality_mode: 'cap', preferred_height: 1440 });
  assert.deepEqual(Object.assign({}, helpers.offlineQualityToRequestParams('720')), { quality_mode: 'cap', preferred_height: 720 });
  assert.equal(helpers.isSafeOfflineFetchUrl('/api/proxy-video-stream?url=x'), true);
  assert.equal(helpers.isSafeOfflineFetchUrl('blob:http://localhost/abc'), true);
  assert.equal(helpers.isSafeOfflineFetchUrl('https://www.eporner.com/video-xyz/clip/'), false);

  // 13. resolveOfflineFallbackSource forwards preferred_height/quality_mode and throws on 410/403
  {
    fetchCalls.length = 0;
    mockFetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.preferred_height, 720);
      assert.equal(body.quality_mode, 'cap');
      return new Response(JSON.stringify({ detail: 'source_unavailable' }), {
        status: 410,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const video = { id: 'del-1', title: 'Deleted', filename: 'd.mp4', folder: 'F', sourceUrl: BASE_PAGE };
    await assert.rejects(
      () => helpers.resolveOfflineFallbackSource(video, BASE_PAGE, new AbortController().signal, undefined, '720'),
      /resolve_offline_http_410:source_unavailable/,
    );
  }

  // 14. formatOfflineVideoError covers 410 source_unavailable and iOS IDB transaction abort
  assert.match(
    helpers.formatOfflineVideoError(new Error('resolve_offline_http_410:source_unavailable'), false),
    /não está mais disponível/i,
  );
  assert.match(
    helpers.formatOfflineVideoError(new Error('video_transaction_aborted'), false),
    /armazenamento offline/i,
  );

  // 15. 2-phase prepare -> progress poll -> GET /offline-mp4 (zero 60s header timeout)
  {
    fetchCalls.length = 0;
    let pollStep = 0;
    mockFetchImpl = async (url) => {
      if (url.includes('/offline-mp4/prepare')) {
        return new Response(JSON.stringify({ status: 'running', percent: 1 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/offline-mp4/progress')) {
        pollStep += 1;
        return new Response(
          JSON.stringify({ status: pollStep >= 1 ? 'ready' : 'running', percent: 100 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('mp4-bytes', { status: 200, headers: { 'Content-Type': 'video/mp4' } });
    };
    const fakeTask = { lastPercent: 0, onProgress: () => {} };
    const prevPush = sandbox.pushVideoTaskActivity;
    sandbox.pushVideoTaskActivity = () => {};
    try {
      const targetUrl =
        '/api/profile-hub/timeline/offline-mp4?url=' +
        encodeURIComponent(BASE_HLS) +
        '&referer=' +
        encodeURIComponent(BASE_PAGE) +
        '&preferred_height=720&quality_mode=cap';
      const out = await sandbox.fetchWithOfflineRemuxProgress(
        targetUrl,
        { signal: new AbortController().signal },
        fakeTask,
        false,
      );
      assert.equal(out.response.status, 200);
      assert.equal(out.sawServerRemux, true);
      assert.ok(fetchCalls.some((c) => c.url.includes('/offline-mp4/prepare')));
      assert.ok(fetchCalls.some((c) => c.url.includes('/offline-mp4/progress')));
    } finally {
      sandbox.pushVideoTaskActivity = prevPush;
    }
  }

  console.log('PASS: test_video_offline_hls_fallback_unit.cjs (15 runtime & contract checks)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
