/**
 * Performance & Quality Profiles for IMAGEX Studio (Sprint 2 - Workstream 2).
 *
 * Implements:
 * - Desktop Full-Power (Zero Throttling) with game-style quality profiles:
 *   `'ultra' | 'high' | 'balanced' | 'performance' | 'custom'`
 * - Dedicated Mobile Adaptive Mode (`detectMobileAdaptiveMode()`) for iOS Safari PWA
 *   and Android PWA with protective ceilings (<= 96 MB VRAM, <= 3 active `<video>` elements),
 *   without ever throttling Desktop.
 * - HTTP LAN / Secure Context & PWA Storage Quota Guard (`RT-17`).
 */

export type StudioPerformanceProfile =
  | 'ultra'
  | 'high'
  | 'balanced'
  | 'performance'
  | 'custom';

export type PreviewResolutionScale = '1/1' | '1/2' | '1/4';
export type TargetFps = 60 | 30;
export type ProxyQualityPreset = '1080p' | '720p' | '540p';
export type DiskCacheCap = '10gb' | '25gb' | '50gb' | 'unlimited';

export interface StudioPerformanceSettings {
  profile: StudioPerformanceProfile;
  previewResolution: PreviewResolutionScale;
  targetFps: TargetFps;
  proxyQuality: ProxyQualityPreset;
  realtimeEffects: boolean;
  shadowsAndGlow: boolean;
  scopesEnabled: boolean;
  dynamicScrubDegradation: boolean;
  /** Local AI worker threads (2..16). */
  aiThreads: number;
  diskCacheCap: DiskCacheCap;
}

export type MobileAdaptivePlatform = 'desktop' | 'ios_safari_pwa' | 'android_pwa';

export interface MobileAdaptiveMode {
  isMobileAdaptive: boolean;
  platform: MobileAdaptivePlatform;
  /** Hard VRAM budget in bytes (96 MB on Mobile Adaptive; Infinity on Desktop Full-Power). */
  maxVramBytes: number;
  /** Max simultaneously active `<video>` elements (3 on Mobile Adaptive; Infinity on Desktop Full-Power). */
  maxActiveVideoElements: number;
  recommendedPreviewResolution: PreviewResolutionScale;
  recommendedProxyQuality: ProxyQualityPreset;
  forceSinglePassCompositing: boolean;
}

export interface SecureContextAndQuotaStatus {
  isSecureContext: boolean;
  isHttpLan: boolean;
  origin: string;
  missingSecureApis: string[];
  storageQuotaBytes: number | null;
  storageUsageBytes: number | null;
  storageUsagePercent: number | null;
  isQuotaCritical: boolean;
  isPersisted: boolean | null;
  checkedAtIso: string;
}

export const MOBILE_MAX_VRAM_BYTES = 96 * 1024 * 1024; // 96 MB
export const MOBILE_MAX_ACTIVE_VIDEOS = 3;
export const AI_THREADS_MIN = 2;
export const AI_THREADS_MAX = 16;

const STORAGE_KEY = 'imagex_studio_perf_profile_v1';

function detectDefaultAiThreads(): number {
  if (typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number') {
    const halfOrMore = Math.round(navigator.hardwareConcurrency * 0.75);
    return clampAiThreads(halfOrMore);
  }
  return 8;
}

export function clampAiThreads(value: number): number {
  if (!Number.isFinite(value)) return 4;
  return Math.max(AI_THREADS_MIN, Math.min(AI_THREADS_MAX, Math.round(value)));
}

export const PERFORMANCE_PROFILE_PRESETS: Record<
  Exclude<StudioPerformanceProfile, 'custom'>,
  Omit<StudioPerformanceSettings, 'profile'>
> = {
  ultra: {
    previewResolution: '1/1',
    targetFps: 60,
    proxyQuality: '1080p',
    realtimeEffects: true,
    shadowsAndGlow: true,
    scopesEnabled: true,
    dynamicScrubDegradation: false,
    aiThreads: 12,
    diskCacheCap: 'unlimited',
  },
  high: {
    previewResolution: '1/1',
    targetFps: 60,
    proxyQuality: '1080p',
    realtimeEffects: true,
    shadowsAndGlow: true,
    scopesEnabled: false,
    dynamicScrubDegradation: true,
    aiThreads: 8,
    diskCacheCap: '50gb',
  },
  balanced: {
    previewResolution: '1/2',
    targetFps: 60,
    proxyQuality: '720p',
    realtimeEffects: true,
    shadowsAndGlow: false,
    scopesEnabled: false,
    dynamicScrubDegradation: true,
    aiThreads: 6,
    diskCacheCap: '25gb',
  },
  performance: {
    previewResolution: '1/4',
    targetFps: 30,
    proxyQuality: '540p',
    realtimeEffects: false,
    shadowsAndGlow: false,
    scopesEnabled: false,
    dynamicScrubDegradation: true,
    aiThreads: 4,
    diskCacheCap: '10gb',
  },
};

export function createSettingsForProfile(
  profile: Exclude<StudioPerformanceProfile, 'custom'>,
  overrides?: Partial<StudioPerformanceSettings>
): StudioPerformanceSettings {
  const preset = PERFORMANCE_PROFILE_PRESETS[profile];
  return {
    profile,
    ...preset,
    aiThreads: clampAiThreads(
      overrides?.aiThreads ?? (profile === 'ultra' ? Math.max(preset.aiThreads, detectDefaultAiThreads()) : preset.aiThreads)
    ),
    ...overrides,
  };
}

export function detectMatchingPreset(
  settings: Omit<StudioPerformanceSettings, 'profile'>
): StudioPerformanceProfile {
  const keys: Array<Exclude<StudioPerformanceProfile, 'custom'>> = [
    'ultra',
    'high',
    'balanced',
    'performance',
  ];
  for (const key of keys) {
    const p = PERFORMANCE_PROFILE_PRESETS[key];
    if (
      settings.previewResolution === p.previewResolution &&
      settings.targetFps === p.targetFps &&
      settings.proxyQuality === p.proxyQuality &&
      settings.realtimeEffects === p.realtimeEffects &&
      settings.shadowsAndGlow === p.shadowsAndGlow &&
      settings.scopesEnabled === p.scopesEnabled &&
      settings.dynamicScrubDegradation === p.dynamicScrubDegradation &&
      settings.diskCacheCap === p.diskCacheCap
    ) {
      return key;
    }
  }
  return 'custom';
}

export function previewResolutionToFactor(scale: PreviewResolutionScale): number {
  switch (scale) {
    case '1/1':
      return 1;
    case '1/2':
      return 0.5;
    case '1/4':
      return 0.25;
  }
}

export function diskCacheCapToBytes(cap: DiskCacheCap): number | null {
  const GB = 1024 * 1024 * 1024;
  switch (cap) {
    case '10gb':
      return 10 * GB;
    case '25gb':
      return 25 * GB;
    case '50gb':
      return 50 * GB;
    case 'unlimited':
      return null;
  }
}

/**
 * Detects whether the client should run in Mobile Adaptive Mode (iOS Safari PWA or Android PWA)
 * vs Desktop Full-Power (Zero Throttling).
 *
 * Desktop browsers and Electron/WebView2 ALWAYS return `isMobileAdaptive: false`
 * with `maxVramBytes: Infinity` and `maxActiveVideoElements: Infinity`.
 */
export function detectMobileAdaptiveMode(): MobileAdaptiveMode {
  if (typeof navigator === 'undefined') {
    return {
      isMobileAdaptive: false,
      platform: 'desktop',
      maxVramBytes: Number.POSITIVE_INFINITY,
      maxActiveVideoElements: Number.POSITIVE_INFINITY,
      recommendedPreviewResolution: '1/1',
      recommendedProxyQuality: '1080p',
      forceSinglePassCompositing: false,
    };
  }

  const ua = navigator.userAgent || '';
  const maxTouchPoints = navigator.maxTouchPoints ?? 0;

  const isIPhoneOrIPod = /iPhone|iPod/i.test(ua);
  const isIPad =
    /iPad/i.test(ua) || (navigator.platform === 'MacIntel' && maxTouchPoints > 1);
  const isIos = isIPhoneOrIPod || isIPad;
  const isAndroid = /Android/i.test(ua);

  if (isIos) {
    return {
      isMobileAdaptive: true,
      platform: 'ios_safari_pwa',
      maxVramBytes: MOBILE_MAX_VRAM_BYTES,
      maxActiveVideoElements: MOBILE_MAX_ACTIVE_VIDEOS,
      recommendedPreviewResolution: '1/2',
      recommendedProxyQuality: '720p',
      forceSinglePassCompositing: true,
    };
  }

  if (isAndroid) {
    return {
      isMobileAdaptive: true,
      platform: 'android_pwa',
      maxVramBytes: MOBILE_MAX_VRAM_BYTES,
      maxActiveVideoElements: MOBILE_MAX_ACTIVE_VIDEOS,
      recommendedPreviewResolution: '1/2',
      recommendedProxyQuality: '720p',
      forceSinglePassCompositing: true,
    };
  }

  // Desktop Full-Power (Zero Throttling)
  return {
    isMobileAdaptive: false,
    platform: 'desktop',
    maxVramBytes: Number.POSITIVE_INFINITY,
    maxActiveVideoElements: Number.POSITIVE_INFINITY,
    recommendedPreviewResolution: '1/1',
    recommendedProxyQuality: '1080p',
    forceSinglePassCompositing: false,
  };
}

export function getRecommendedSettings(
  mobileAdaptive: MobileAdaptiveMode = detectMobileAdaptiveMode()
): StudioPerformanceSettings {
  if (mobileAdaptive.isMobileAdaptive) {
    return createSettingsForProfile('balanced', {
      aiThreads: 4,
      diskCacheCap: '10gb',
    });
  }
  return createSettingsForProfile('ultra');
}

/**
 * Returns the runtime-effective settings. On Desktop Full-Power this is a pass-through
 * (zero capping). On Mobile Adaptive devices, ensures safe caps for AI threads & scrub degradation.
 */
export function getEffectivePerformanceSettings(
  settings: StudioPerformanceSettings,
  mobileAdaptive: MobileAdaptiveMode = detectMobileAdaptiveMode()
): StudioPerformanceSettings {
  if (!mobileAdaptive.isMobileAdaptive) {
    return {
      ...settings,
      aiThreads: clampAiThreads(settings.aiThreads),
    };
  }
  return {
    ...settings,
    aiThreads: Math.min(clampAiThreads(settings.aiThreads), 4),
    dynamicScrubDegradation: true,
  };
}

export function loadPerformanceSettings(
  mobileAdaptive: MobileAdaptiveMode = detectMobileAdaptiveMode()
): StudioPerformanceSettings {
  const fallback = getRecommendedSettings(mobileAdaptive);
  if (typeof window === 'undefined' || !window.localStorage) {
    return fallback;
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<StudioPerformanceSettings>;
    const validProfiles: StudioPerformanceProfile[] = [
      'ultra',
      'high',
      'balanced',
      'performance',
      'custom',
    ];
    const validRes: PreviewResolutionScale[] = ['1/1', '1/2', '1/4'];
    const validFps: TargetFps[] = [60, 30];
    const validProxy: ProxyQualityPreset[] = ['1080p', '720p', '540p'];
    const validCache: DiskCacheCap[] = ['10gb', '25gb', '50gb', 'unlimited'];

    const merged: StudioPerformanceSettings = {
      profile: validProfiles.includes(parsed.profile as StudioPerformanceProfile)
        ? (parsed.profile as StudioPerformanceProfile)
        : fallback.profile,
      previewResolution: validRes.includes(parsed.previewResolution as PreviewResolutionScale)
        ? (parsed.previewResolution as PreviewResolutionScale)
        : fallback.previewResolution,
      targetFps: validFps.includes(parsed.targetFps as TargetFps)
        ? (parsed.targetFps as TargetFps)
        : fallback.targetFps,
      proxyQuality: validProxy.includes(parsed.proxyQuality as ProxyQualityPreset)
        ? (parsed.proxyQuality as ProxyQualityPreset)
        : fallback.proxyQuality,
      realtimeEffects:
        typeof parsed.realtimeEffects === 'boolean'
          ? parsed.realtimeEffects
          : fallback.realtimeEffects,
      shadowsAndGlow:
        typeof parsed.shadowsAndGlow === 'boolean'
          ? parsed.shadowsAndGlow
          : fallback.shadowsAndGlow,
      scopesEnabled:
        typeof parsed.scopesEnabled === 'boolean' ? parsed.scopesEnabled : fallback.scopesEnabled,
      dynamicScrubDegradation:
        typeof parsed.dynamicScrubDegradation === 'boolean'
          ? parsed.dynamicScrubDegradation
          : fallback.dynamicScrubDegradation,
      aiThreads:
        typeof parsed.aiThreads === 'number'
          ? clampAiThreads(parsed.aiThreads)
          : fallback.aiThreads,
      diskCacheCap: validCache.includes(parsed.diskCacheCap as DiskCacheCap)
        ? (parsed.diskCacheCap as DiskCacheCap)
        : fallback.diskCacheCap,
    };
    return merged;
  } catch {
    return fallback;
  }
}

export function savePerformanceSettings(settings: StudioPerformanceSettings): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        ...settings,
        aiThreads: clampAiThreads(settings.aiThreads),
      })
    );
  } catch {
    // Ignore quota errors on localStorage
  }
}

function isLanHostname(hostname: string): boolean {
  if (!hostname) return false;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  if (hostname.endsWith('.local') || hostname.endsWith('.lan')) return true;
  return false;
}

/**
 * HTTP LAN / Secure Context & PWA Storage Quota Guard (`RT-17`).
 * Detects `window.isSecureContext`, identifies HTTP LAN access where secure-only browser
 * APIs are unavailable, and inspects PWA storage quota via `navigator.storage.estimate()`.
 */
export async function inspectSecureContextAndQuota(): Promise<SecureContextAndQuotaStatus> {
  const isSecureContext =
    typeof window !== 'undefined' ? Boolean(window.isSecureContext) : true;
  const protocol = typeof window !== 'undefined' ? window.location.protocol : 'https:';
  const hostname = typeof window !== 'undefined' ? window.location.hostname : 'localhost';
  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  const isLocalhost =
    hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  const isHttpLan =
    !isSecureContext && protocol === 'http:' && (!isLocalhost || isLanHostname(hostname));

  const missingSecureApis: string[] = [];
  if (!isSecureContext) {
    if (typeof SharedArrayBuffer === 'undefined') missingSecureApis.push('SharedArrayBuffer');
    if (typeof window !== 'undefined' && !('caches' in window)) missingSecureApis.push('CacheStorage');
    if (typeof navigator !== 'undefined' && !navigator.storage?.getDirectory) {
      missingSecureApis.push('OPFS');
    }
    if (typeof AudioWorkletNode === 'undefined') missingSecureApis.push('AudioWorklet');
  }

  let storageQuotaBytes: number | null = null;
  let storageUsageBytes: number | null = null;
  let storageUsagePercent: number | null = null;
  let isQuotaCritical = false;
  let isPersisted: boolean | null = null;

  if (typeof navigator !== 'undefined' && navigator.storage) {
    try {
      if (typeof navigator.storage.estimate === 'function') {
        const estimate = await navigator.storage.estimate();
        if (typeof estimate.quota === 'number' && estimate.quota > 0) {
          storageQuotaBytes = estimate.quota;
          storageUsageBytes = typeof estimate.usage === 'number' ? estimate.usage : 0;
          storageUsagePercent = Math.min(
            100,
            Math.round((storageUsageBytes / storageQuotaBytes) * 1000) / 10
          );
          isQuotaCritical = storageUsagePercent >= 85;
        }
      }
    } catch {
      // Storage estimate may fail in restricted contexts
    }

    try {
      if (typeof navigator.storage.persisted === 'function') {
        isPersisted = await navigator.storage.persisted();
      }
    } catch {
      isPersisted = null;
    }
  }

  return {
    isSecureContext,
    isHttpLan,
    origin,
    missingSecureApis,
    storageQuotaBytes,
    storageUsageBytes,
    storageUsagePercent,
    isQuotaCritical,
    isPersisted,
    checkedAtIso: new Date().toISOString(),
  };
}
