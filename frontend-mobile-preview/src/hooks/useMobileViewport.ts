/**
 * Mobile viewport, virtual keyboard (`visualViewport`), short landscape, and
 * `<meta name="theme-color">` synchronization hook (Plan 3 §3.3).
 */

import { useEffect, useState } from 'react';
import { registerMusicSafetyCleanup } from '../services/musicSafetySession';

const THEME_BASE_COLORS: Record<string, string> = {
  'dark-slate': '#0b0f19',
  'deep-oled': '#000000',
  'clean-light': '#f8fafc',
  'cyber-studio': '#080614',
  'hub-violet': '#0c0a13',
};

function setThemeColorMeta(hex: string): void {
  if (typeof document === 'undefined') return;
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.appendChild(meta);
  }
  meta.content = hex;
}

export interface MobileViewportState {
  keyboardOpen: boolean;
  keyboardOffsetPx: number;
  isShortLandscape: boolean;
  isCompactWidth: boolean;
}

export function useMobileViewport(opts: {
  theme: string;
  atmosphericHex?: string | null;
  safeModeLocked?: boolean;
}): MobileViewportState {
  const [state, setState] = useState<MobileViewportState>(() => ({
    keyboardOpen: false,
    keyboardOffsetPx: 0,
    isShortLandscape:
      typeof window !== 'undefined' ? window.innerWidth > window.innerHeight && window.innerHeight <= 480 : false,
    isCompactWidth: typeof window !== 'undefined' ? window.innerWidth < 640 : false,
  }));

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const root = document.documentElement;

    const update = () => {
      const vv = window.visualViewport;
      const layoutH = window.innerHeight;
      const vvH = vv ? vv.height : layoutH;
      const kbOffset = Math.max(0, Math.round(layoutH - vvH));
      const keyboardOpen = kbOffset > 120;
      const isShortLandscape = window.innerWidth > window.innerHeight && window.innerHeight <= 480;
      const isCompactWidth = window.innerWidth < 640;

      root.style.setProperty('--music-kb-offset', `${keyboardOpen ? kbOffset : 0}px`);
      if (keyboardOpen) {
        root.setAttribute('data-keyboard-open', 'true');
      } else {
        root.removeAttribute('data-keyboard-open');
      }

      setState({
        keyboardOpen,
        keyboardOffsetPx: keyboardOpen ? kbOffset : 0,
        isShortLandscape,
        isCompactWidth,
      });
    };

    update();
    window.addEventListener('resize', update);
    window.visualViewport?.addEventListener('resize', update);
    window.visualViewport?.addEventListener('scroll', update);

    return () => {
      window.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('scroll', update);
      root.style.removeProperty('--music-kb-offset');
      root.removeAttribute('data-keyboard-open');
    };
  }, []);

  // Sync <meta name="theme-color"> with active theme + optional atmospheric tint; revert immediately on Safe Mode
  useEffect(() => {
    const baseHex = THEME_BASE_COLORS[opts.theme] || '#0b0f19';
    if (opts.safeModeLocked || !opts.atmosphericHex) {
      setThemeColorMeta(baseHex);
    } else {
      setThemeColorMeta(opts.atmosphericHex);
    }
    const unregister = registerMusicSafetyCleanup(() => {
      setThemeColorMeta(baseHex);
    });
    return () => {
      unregister();
      setThemeColorMeta(baseHex);
    };
  }, [opts.theme, opts.atmosphericHex, opts.safeModeLocked]);

  return state;
}
