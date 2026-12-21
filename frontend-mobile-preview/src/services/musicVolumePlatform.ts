import { isAndroidEmbeddedApp, isIosStandalonePwa, isStandalonePwa } from './apiBase';
import { isDesktopApp } from './desktopService';
import { isIosWebKit } from './musicAudioGraph';

export type MusicVolumePlatformKind =
  | 'windows_desktop'
  | 'windows_web'
  | 'desktop_web'
  | 'android'
  | 'ios_pwa'
  | 'ios_web';

export interface MusicVolumeCapabilities {
  platform: MusicVolumePlatformKind;
  /** True when the 0-100% slider can adjust playback gain (native volume, GainNode, or remote Connect). */
  supportsSlider: boolean;
  /** True when mute/unmute is supported (`<audio>.muted`, GainNode, or remote Connect). */
  supportsMute: boolean;
  /** True when iOS WebKit locks HTMLMediaElement.volume to read-only 1.0 (hardware buttons control volume). */
  hardwareVolumeOnly: boolean;
  /** True on touch-first mobile surfaces (Android / iOS) to enlarge hit targets and scope touch-action. */
  touchMode: boolean;
  /** True when tactile haptics should fire on mute/detents (Android / iOS 18+). */
  useHaptics: boolean;
  /** True inside the Windows PyWebView in-game overlay (native OS title tooltips forbidden). */
  isOverlaySurface: boolean;
}

export interface ResolveMusicVolumeOptions {
  isRemote?: boolean;
  dspActive?: boolean;
  isOverlaySurface?: boolean;
  // Pure overrides for unit testing
  userAgent?: string;
  desktopApp?: boolean;
  androidApp?: boolean;
  iosWebKit?: boolean;
  iosStandalonePwa?: boolean;
}

/**
 * Resolves per-platform volume capabilities across:
 * - Windows Desktop (.exe / PyWebView + Overlay)
 * - Windows / Desktop Web browsers
 * - Android (APK WebView & Android Chrome/PWA)
 * - iOS Standalone PWA / iOS Safari (where HTMLAudioElement.volume is read-only unless Web Audio DSP or remote Connect is active)
 */
export function resolveMusicVolumeCapabilities(
  opts?: ResolveMusicVolumeOptions,
): MusicVolumeCapabilities {
  const isOverlaySurface = Boolean(opts?.isOverlaySurface);
  const desktopApp = opts?.desktopApp ?? isDesktopApp();
  const androidApp = opts?.androidApp ?? isAndroidEmbeddedApp();
  const ua =
    opts?.userAgent ??
    (typeof navigator !== 'undefined' ? navigator.userAgent || '' : '');
  const ios = opts?.iosWebKit ?? isIosWebKit(opts?.userAgent);
  const iosPwa =
    opts?.iosStandalonePwa ??
    (opts?.userAgent !== undefined
      ? Boolean(ios && !androidApp && isStandalonePwa())
      : isIosStandalonePwa());
  const isAndroidUa = /Android/i.test(ua);

  let platform: MusicVolumePlatformKind;
  if (isOverlaySurface || desktopApp) {
    platform = 'windows_desktop';
  } else if (androidApp || isAndroidUa) {
    platform = 'android';
  } else if (ios) {
    platform = iosPwa ? 'ios_pwa' : 'ios_web';
  } else if (/Windows/i.test(ua)) {
    platform = 'windows_web';
  } else {
    platform = 'desktop_web';
  }

  const touchMode =
    platform === 'android' || platform === 'ios_pwa' || platform === 'ios_web';
  const isIosPlatform = platform === 'ios_pwa' || platform === 'ios_web';
  const hardwareVolumeOnly = Boolean(
    isIosPlatform && !opts?.isRemote && !opts?.dspActive,
  );

  return {
    platform,
    supportsSlider: !hardwareVolumeOnly,
    supportsMute: true,
    hardwareVolumeOnly,
    touchMode,
    useHaptics: touchMode,
    isOverlaySurface,
  };
}
