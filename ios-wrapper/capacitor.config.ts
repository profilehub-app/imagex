import type { CapacitorConfig } from '@capacitor/cli';

/**
 * Capacitor configuration for the native iOS IMAGEX wrapper.
 *
 * Points `webDir` directly at `../frontend-mobile-preview/dist` so the native
 * iOS app renders the exact same IMAGEX UI (no separate offline fallback shell).
 */
const config: CapacitorConfig = {
  appId: 'com.imagex.app',
  appName: 'IMAGEX',
  webDir: '../frontend-mobile-preview/dist',
  ios: {
    contentInset: 'automatic',
    allowsLinkPreview: false,
    preferredContentMode: 'mobile',
    backgroundColor: '#0b0f19',
    scrollEnabled: true,
  },
  // Local server HTTPS / LAN override placeholder (comment out for bundled offline dist).
  // Uncomment only during device development against your desktop IMAGEX backend:
  // server: {
  //   url: 'https://your-mac-or-lan-host.local:5173',
  //   cleartext: false,
  //   allowNavigation: ['your-mac-or-lan-host.local', '*.local'],
  // },
  plugins: {
    LocalNotifications: {
      smallIcon: 'ic_stat_imagex',
      iconColor: '#3b82f6',
      sound: 'default',
    },
    // Native Swift plugin registered by BackgroundDownloadPlugin.swift
    // (JS name: `ImageXBackgroundDownload`).
    ImageXBackgroundDownload: {
      backgroundSessionIdentifier: 'com.imagex.app.background-downloads',
    },
  },
};

export default config;
