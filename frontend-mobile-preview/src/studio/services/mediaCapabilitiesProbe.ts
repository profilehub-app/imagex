/**
 * Layer-2 Browser Media Capabilities Probe & Server Capabilities Merger (Section 44.2.2).
 *
 * Probes the client runtime (< 15 ms, cached per session):
 * - `navigator.mediaCapabilities?.decodingInfo()` with safe `HTMLVideoElement.canPlayType()` fallback
 *   for H.264, HEVC (8/10-bit), VP9 (8-bit + alpha), and AV1 (8/10-bit), plus HDR HLG/PQ.
 * - WebGL2 availability and `MAX_TEXTURE_SIZE` (releasing the temporary GL context immediately).
 * - `deviceClass`: `'desktop' | 'ios_safari_pwa' | 'android_pwa'`.
 * - Merges Layer-2 client capabilities with Layer-1 `GET /api/studio/capabilities` from the server.
 */

import {
  getStudioCapabilities,
  type PreviewProxyMode,
  type ServerStudioCapabilities,
} from './studioMediaApi';

export type DeviceClass = 'desktop' | 'ios_safari_pwa' | 'android_pwa';

export type BrowserPlatform =
  | 'windows_webview2'
  | 'windows_browser'
  | 'ios_safari'
  | 'android'
  | 'other';

export interface CodecDecodeSupport {
  supported: boolean;
  smooth: boolean;
  powerEfficient: boolean;
  method: 'mediaCapabilities' | 'canPlayType' | 'fallback';
}

export interface WebGL2Capabilities {
  supported: boolean;
  maxTextureSize: number;
  renderer?: string | null;
  vendor?: string | null;
}

export interface BrowserMediaCapabilities {
  deviceClass: DeviceClass;
  platform: BrowserPlatform;
  webgl2: WebGL2Capabilities;
  h264_8bit: CodecDecodeSupport;
  hevc_8bit: CodecDecodeSupport;
  hevc_10bit: CodecDecodeSupport;
  vp9_8bit: CodecDecodeSupport;
  vp9_alpha: CodecDecodeSupport;
  av1_8bit: CodecDecodeSupport;
  av1_10bit: CodecDecodeSupport;
  hdr_hlg: boolean;
  hdr_pq: boolean;
  probedAtIso: string;
}

export interface FormatEcosystemStatus {
  ready: boolean;
  mode: 'native' | 'proxy_auto' | 'ffmpeg_fallback';
  details: string[];
}

export interface MergedStudioCapabilities {
  browser: BrowserMediaCapabilities;
  server: ServerStudioCapabilities | null;
  serverOnline: boolean;
  serverError?: string | null;
  deviceClass: DeviceClass;
  recommendedPreviewTier: PreviewProxyMode;
  iphoneCompat: FormatEcosystemStatus;
  youtubeCompat: FormatEcosystemStatus;
  mergedAtIso: string;
}

export interface AssetPlaybackDecision {
  playbackMode: 'original_ok' | 'mandatory_proxy_h264' | 'mandatory_proxy_stacked_alpha';
  reasonCode:
    | 'compatible'
    | 'win11_missing_hevc_extension'
    | 'missing_av1_decoder'
    | 'incompatible_10bit_422'
    | 'prores_or_editing_codec'
    | 'container_unsupported_in_browser'
    | 'video_with_alpha_channel'
    | 'hdr_needs_sdr_preview_proxy';
  canOfferWindowsStoreHint: 'hevc' | 'av1' | null;
}

const CODEC_PROBES = {
  h264_8bit: {
    contentType: 'video/mp4; codecs="avc1.640028"',
    width: 1920,
    height: 1080,
    bitrate: 10_000_000,
    framerate: 30,
  },
  hevc_8bit: {
    contentType: 'video/mp4; codecs="hvc1.1.6.L120.B0"',
    width: 1920,
    height: 1080,
    bitrate: 12_000_000,
    framerate: 30,
  },
  hevc_10bit: {
    contentType: 'video/mp4; codecs="hvc1.2.4.L150.B0"',
    width: 3840,
    height: 2160,
    bitrate: 25_000_000,
    framerate: 30,
  },
  vp9_8bit: {
    contentType: 'video/webm; codecs="vp09.00.41.08"',
    width: 1920,
    height: 1080,
    bitrate: 10_000_000,
    framerate: 30,
  },
  av1_8bit: {
    contentType: 'video/mp4; codecs="av01.0.08M.08"',
    width: 1920,
    height: 1080,
    bitrate: 8_000_000,
    framerate: 30,
  },
  av1_10bit: {
    contentType: 'video/mp4; codecs="av01.0.08M.10"',
    width: 3840,
    height: 2160,
    bitrate: 18_000_000,
    framerate: 30,
  },
} as const;

let cachedBrowserProbe: BrowserMediaCapabilities | null = null;

export function detectDeviceClass(): { deviceClass: DeviceClass; platform: BrowserPlatform } {
  if (typeof navigator === 'undefined') {
    return { deviceClass: 'desktop', platform: 'other' };
  }

  const ua = navigator.userAgent || '';
  const maxTouchPoints = typeof navigator.maxTouchPoints === 'number' ? navigator.maxTouchPoints : 0;

  // iPhone / iPad (including iPadOS desktop-class UA with touch points)
  const isIos =
    /iPad|iPhone|iPod/i.test(ua) ||
    (/Macintosh/i.test(ua) && maxTouchPoints > 1);
  if (isIos) {
    return { deviceClass: 'ios_safari_pwa', platform: 'ios_safari' };
  }

  if (/Android/i.test(ua)) {
    return { deviceClass: 'android_pwa', platform: 'android' };
  }

  if (/Windows/i.test(ua)) {
    // PyWebView / Edge WebView2 exposes window.chrome.webview or Edg/ token
    const isWebView2 =
      typeof window !== 'undefined' &&
      Boolean((window as unknown as { chrome?: { webview?: unknown }; pywebview?: unknown }).chrome?.webview ||
        (window as unknown as { pywebview?: unknown }).pywebview);
    return {
      deviceClass: 'desktop',
      platform: isWebView2 ? 'windows_webview2' : 'windows_browser',
    };
  }

  return { deviceClass: 'desktop', platform: 'other' };
}

export function probeWebGL2Capabilities(): WebGL2Capabilities {
  if (typeof document === 'undefined') {
    return { supported: false, maxTextureSize: 0, renderer: null, vendor: null };
  }

  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', {
      powerPreference: 'high-performance',
      failIfMajorPerformanceCaveat: false,
    });
    if (!gl) {
      return { supported: false, maxTextureSize: 0, renderer: null, vendor: null };
    }

    const maxTextureSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 0;
    let renderer: string | null = null;
    let vendor: string | null = null;
    try {
      const debugExt = gl.getExtension('WEBGL_debug_renderer_info');
      if (debugExt) {
        renderer = String(gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) || '') || null;
        vendor = String(gl.getParameter(debugExt.UNMASKED_VENDOR_WEBGL) || '') || null;
      }
    } catch {
      // Blocked by privacy settings — non-fatal
    }

    // Explicitly release temporary WebGL context to avoid exhausting browser context limits
    try {
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    } catch {
      // Ignore
    }

    return {
      supported: true,
      maxTextureSize,
      renderer,
      vendor,
    };
  } catch {
    return { supported: false, maxTextureSize: 0, renderer: null, vendor: null };
  }
}

async function probeSingleVideoCodec(
  cfg: {
    contentType: string;
    width: number;
    height: number;
    bitrate: number;
    framerate: number;
    transferFunction?: 'srgb' | 'pq' | 'hlg';
  },
  probeEl: HTMLVideoElement | null,
): Promise<CodecDecodeSupport> {
  if (typeof navigator !== 'undefined' && navigator.mediaCapabilities?.decodingInfo) {
    try {
      const info = await navigator.mediaCapabilities.decodingInfo({
        type: 'file',
        video: cfg,
      });
      return {
        supported: Boolean(info.supported),
        smooth: Boolean(info.smooth),
        powerEfficient: Boolean(info.powerEfficient),
        method: 'mediaCapabilities',
      };
    } catch {
      // Fall through to canPlayType
    }
  }

  if (probeEl && typeof probeEl.canPlayType === 'function') {
    try {
      const canPlay = probeEl.canPlayType(cfg.contentType);
      return {
        supported: canPlay === 'probably' || canPlay === 'maybe',
        smooth: canPlay === 'probably',
        powerEfficient: false,
        method: 'canPlayType',
      };
    } catch {
      // Fall through to safe static fallback
    }
  }

  return {
    supported: cfg.contentType.includes('avc1'),
    smooth: false,
    powerEfficient: false,
    method: 'fallback',
  };
}

export async function probeBrowserMediaCapabilities(
  forceRefresh = false,
): Promise<BrowserMediaCapabilities> {
  if (cachedBrowserProbe && !forceRefresh) {
    return cachedBrowserProbe;
  }

  const { deviceClass, platform } = detectDeviceClass();
  const webgl2 = probeWebGL2Capabilities();
  const probeEl = typeof document !== 'undefined' ? document.createElement('video') : null;

  const [
    h264_8bit,
    hevc_8bit,
    hevc_10bit,
    vp9_8bit,
    av1_8bit,
    av1_10bit,
    hdrHlgProbe,
    hdrPqProbe,
  ] = await Promise.all([
    probeSingleVideoCodec(CODEC_PROBES.h264_8bit, probeEl),
    probeSingleVideoCodec(CODEC_PROBES.hevc_8bit, probeEl),
    probeSingleVideoCodec(CODEC_PROBES.hevc_10bit, probeEl),
    probeSingleVideoCodec(CODEC_PROBES.vp9_8bit, probeEl),
    probeSingleVideoCodec(CODEC_PROBES.av1_8bit, probeEl),
    probeSingleVideoCodec(CODEC_PROBES.av1_10bit, probeEl),
    probeSingleVideoCodec({ ...CODEC_PROBES.hevc_10bit, transferFunction: 'hlg' }, probeEl),
    probeSingleVideoCodec({ ...CODEC_PROBES.hevc_10bit, transferFunction: 'pq' }, probeEl),
  ]);

  // iOS Safari does not decode WebM VP9+Alpha in WebGL2 (RT-02)
  const vp9_alpha: CodecDecodeSupport =
    deviceClass === 'ios_safari_pwa'
      ? { supported: false, smooth: false, powerEfficient: false, method: vp9_8bit.method }
      : { ...vp9_8bit };

  const result: BrowserMediaCapabilities = {
    deviceClass,
    platform,
    webgl2,
    h264_8bit,
    hevc_8bit,
    hevc_10bit,
    vp9_8bit,
    vp9_alpha,
    av1_8bit,
    av1_10bit,
    hdr_hlg: hdrHlgProbe.supported,
    hdr_pq: hdrPqProbe.supported,
    probedAtIso: new Date().toISOString(),
  };

  cachedBrowserProbe = result;
  return result;
}

export function evaluateAssetPlaybackCompat(
  asset: {
    codec: string;
    container: string;
    pixFmt?: string;
    bitDepth?: number;
    chromaSubsampling?: string;
    hasAlpha?: boolean;
    colorTransfer?: string;
  },
  caps: BrowserMediaCapabilities,
): AssetPlaybackDecision {
  const codec = (asset.codec || '').toLowerCase();
  const container = (asset.container || '').toLowerCase();
  const bitDepth = asset.bitDepth ?? 8;
  const chroma = (asset.chromaSubsampling || '').toLowerCase();

  // 1. Alpha-channel video always uses Stacked Alpha Proxy (Desktop + iOS Safari, RT-02)
  if (asset.hasAlpha) {
    return {
      playbackMode: 'mandatory_proxy_stacked_alpha',
      reasonCode: 'video_with_alpha_channel',
      canOfferWindowsStoreHint: null,
    };
  }

  // 2. 10-bit 4:2:2 / 4:4:4 or ProRes/DNxHR never decode natively in browsers (RT-01)
  if (
    chroma === '4:2:2' ||
    chroma === '4:4:4' ||
    (asset.pixFmt || '').toLowerCase().includes('422p10') ||
    codec.includes('prores') ||
    codec.includes('dnxh')
  ) {
    return {
      playbackMode: 'mandatory_proxy_h264',
      reasonCode: codec.includes('prores') || codec.includes('dnxh')
        ? 'prores_or_editing_codec'
        : 'incompatible_10bit_422',
      canOfferWindowsStoreHint: null,
    };
  }

  // 3. Containers that <video> cannot open natively (.mkv, .mxf, .flv, .ts)
  if (['mkv', 'matroska', 'mxf', 'flv', 'mpegts', 'ts'].includes(container)) {
    return {
      playbackMode: 'mandatory_proxy_h264',
      reasonCode: 'container_unsupported_in_browser',
      canOfferWindowsStoreHint: null,
    };
  }

  // 4. HEVC 8/10-bit (iPhone / Android)
  if (codec === 'hevc' || codec === 'h265' || codec.startsWith('hvc1') || codec.startsWith('hev1')) {
    const ok = bitDepth >= 10 ? caps.hevc_10bit.supported : caps.hevc_8bit.supported;
    if (!ok) {
      const isWin = caps.platform === 'windows_webview2' || caps.platform === 'windows_browser';
      return {
        playbackMode: 'mandatory_proxy_h264',
        reasonCode: 'win11_missing_hevc_extension',
        canOfferWindowsStoreHint: isWin ? 'hevc' : null,
      };
    }
  }

  // 5. AV1 8/10-bit (YouTube / Android)
  if (codec === 'av1' || codec.startsWith('av01')) {
    const ok = bitDepth >= 10 ? caps.av1_10bit.supported : caps.av1_8bit.supported;
    if (!ok) {
      const isWin = caps.platform === 'windows_webview2' || caps.platform === 'windows_browser';
      return {
        playbackMode: 'mandatory_proxy_h264',
        reasonCode: 'missing_av1_decoder',
        canOfferWindowsStoreHint: isWin ? 'av1' : null,
      };
    }
  }

  // 6. VP9 / VP8 (especially on iOS Safari)
  if ((codec === 'vp9' || codec === 'vp8' || codec.startsWith('vp09')) && !caps.vp9_8bit.supported) {
    return {
      playbackMode: 'mandatory_proxy_h264',
      reasonCode: 'container_unsupported_in_browser',
      canOfferWindowsStoreHint: null,
    };
  }

  return {
    playbackMode: 'original_ok',
    reasonCode: 'compatible',
    canOfferWindowsStoreHint: null,
  };
}

export function mergeBrowserAndServerCapabilities(
  browser: BrowserMediaCapabilities,
  server: ServerStudioCapabilities | null,
  serverError?: string | null,
): MergedStudioCapabilities {
  const recommendedPreviewTier: PreviewProxyMode =
    browser.deviceClass === 'ios_safari_pwa'
      ? '540p'
      : browser.deviceClass === 'android_pwa'
        ? '720p'
        : 'original';

  const heicNative = Boolean(server?.imageDecoders?.pillowHeif);
  const heicFallback = Boolean(server?.imageDecoders?.ffmpegHeicFallback ?? server);
  const iphoneDetails: string[] = [];
  if (heicNative) iphoneDetails.push('HEIC/HEIF (pillow-heif)');
  else if (heicFallback) iphoneDetails.push('HEIC/HEIF (FFmpeg)');
  iphoneDetails.push(browser.hevc_8bit.supported ? 'HEVC Native' : 'HEVC Proxy H.264');
  if (server?.filters?.zscaleTonemap) iphoneDetails.push('HDR HLG/PQ Tonemap');
  iphoneDetails.push('VFR→CFR');

  const iphoneCompat: FormatEcosystemStatus = {
    ready: Boolean(heicNative || heicFallback || browser.hevc_8bit.supported),
    mode: browser.hevc_8bit.supported && heicNative ? 'native' : 'proxy_auto',
    details: iphoneDetails,
  };

  const youtubeDetails: string[] = [];
  youtubeDetails.push(browser.vp9_8bit.supported ? 'VP9 Native' : 'VP9 Proxy H.264');
  youtubeDetails.push(browser.av1_8bit.supported ? 'AV1 Native' : 'AV1 Proxy H.264');
  youtubeDetails.push('MKV/Opus Proxy');

  const youtubeCompat: FormatEcosystemStatus = {
    ready: true,
    mode: browser.vp9_8bit.supported && browser.av1_8bit.supported ? 'native' : 'proxy_auto',
    details: youtubeDetails,
  };

  return {
    browser,
    server,
    serverOnline: Boolean(server),
    serverError: serverError ?? null,
    deviceClass: browser.deviceClass,
    recommendedPreviewTier,
    iphoneCompat,
    youtubeCompat,
    mergedAtIso: new Date().toISOString(),
  };
}

export async function fetchAndMergeStudioCapabilities(
  options: { forceBrowserRefresh?: boolean; signal?: AbortSignal } = {},
): Promise<MergedStudioCapabilities> {
  const browserPromise = probeBrowserMediaCapabilities(Boolean(options.forceBrowserRefresh));
  let server: ServerStudioCapabilities | null = null;
  let serverError: string | null = null;

  try {
    server = await getStudioCapabilities(options.signal);
  } catch (err) {
    serverError = err instanceof Error ? err.message : 'Unable to reach Studio capabilities endpoint';
  }

  const browser = await browserPromise;
  return mergeBrowserAndServerCapabilities(browser, server, serverError);
}
