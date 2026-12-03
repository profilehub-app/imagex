/**
 * Adaptive Mobile-First -> 3-Panel Desktop Music Hub Shell (Phase 4 / U1).
 *
 * - Single React tree scaling from 320px mobile PWA to 1440px+ 3-panel desktop.
 * - Publishes `--music-nav-height` and `--music-bottom-offset` on `document.documentElement`
 *   so `MiniTaskDock` and `NotificationToastStack` never collide.
 * - Handles hash routing (`#/music-lab?screen=...`), Back/Forward scroll restoration,
 *   LAN Pairing sheet (`401 lan_token_required`), and Safe Mode teardown hooks.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Compass, Home, Library, Link2, Lock, Music, Settings } from 'lucide-react';
import '../music-hub.css';
import { useAppStore } from '../../../store/useAppStore';
import { useContentSafetyStore } from '../../../store/useContentSafetyStore';
import { useMusicStore } from '../../../store/useMusicStore';
import { translations } from '../../../i18n/translations';
import type { MusicRouteState } from '../../../types/musicHub';
import {
  getSavedMusicScrollPosition,
  navigateMusicRoute,
  parseMusicHash,
  sanitizeColdMusicRoute,
  saveMusicScrollPosition,
} from '../../../services/musicNavigation';
import { pairLanDevice } from '../../../services/musicApi';
import { useMobileViewport } from '../../../hooks/useMobileViewport';
import { MusicTopBar } from './MusicTopBar';
import { MusicLibraryRail } from './MusicLibraryRail';
import { MusicMobileHeader, MusicMobileNav } from './MusicMobileNav';
import { MusicBottomSheet } from './parts/MusicBottomSheet';
import { MusicScreenState } from './parts/MusicScreenState';

export interface MusicHubShellProps {
  onOpenMobileMenu?: () => void;
  legacyContent?: React.ReactNode;
  lanPairingRequired?: boolean;
  onLanPaired?: () => void;
  onDismissLanPairing?: () => void;
}

export const MusicHubShell: React.FC<MusicHubShellProps> = ({
  onOpenMobileMenu,
  legacyContent,
  lanPairingRequired = false,
  onLanPaired,
  onDismissLanPairing,
}) => {
  const language = useAppStore((s) => s.settings.language);
  const theme = useAppStore((s) => s.settings.theme);
  const safeModeLocked = useContentSafetyStore((s) => s.enabled);
  const currentRecordingId = useMusicStore((s) => s.currentRecordingId);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;

  const isOfflineShell = !onOpenMobileMenu;
  const canvasRef = useRef<HTMLDivElement | null>(null);

  const [route, setRoute] = useState<MusicRouteState>(() => {
    if (typeof window === 'undefined') return { screen: 'home' };
    const parsed = parseMusicHash(window.location.hash);
    const sanitized = sanitizeColdMusicRoute(parsed.route, {
      hasActiveTrack: Boolean(useMusicStore.getState().currentRecordingId),
    });
    if (parsed.sanitized || sanitized.changed) {
      navigateMusicRoute(sanitized.route, { replace: true });
    }
    return sanitized.route;
  });

  const [searchQuery, setSearchQuery] = useState<string>(route.q || '');
  const [lanToken, setLanToken] = useState('');
  const [lanPairErr, setLanPairErr] = useState<string | null>(null);
  const [lanPairingBusy, setLanPairingBusy] = useState(false);

  const viewport = useMobileViewport({
    theme,
    atmosphericHex: null,
    safeModeLocked,
  });

  // Publish --music-nav-height & --music-bottom-offset on document.documentElement (§10.2)
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    const hasMobileNav = viewport.isCompactWidth && !viewport.isShortLandscape && !viewport.keyboardOpen;
    const navHeight = hasMobileNav ? 'calc(56px + env(safe-area-inset-bottom, 0px))' : '0px';
    root.style.setProperty('--music-nav-height', navHeight);
    root.style.setProperty(
      '--music-bottom-offset',
      'calc(var(--music-nav-height, 0px) + var(--music-dock-height, 0px))',
    );
    return () => {
      root.style.setProperty('--music-nav-height', '0px');
      root.style.setProperty(
        '--music-bottom-offset',
        'calc(var(--music-nav-height, 0px) + var(--music-dock-height, 0px))',
      );
    };
  }, [viewport.isCompactWidth, viewport.isShortLandscape, viewport.keyboardOpen]);

  // Listen to hashchange / popstate / custom route events
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncFromHash = () => {
      if (!window.location.hash.startsWith('#/music-lab')) return;
      const parsed = parseMusicHash(window.location.hash);
      const sanitized = sanitizeColdMusicRoute(parsed.route, {
        hasActiveTrack: Boolean(useMusicStore.getState().currentRecordingId),
      });
      if (parsed.sanitized || sanitized.changed) {
        navigateMusicRoute(sanitized.route, { replace: true });
      }
      setRoute(sanitized.route);
      if (sanitized.route.q !== undefined) setSearchQuery(sanitized.route.q);
    };
    window.addEventListener('hashchange', syncFromHash);
    window.addEventListener('popstate', syncFromHash);
    window.addEventListener('imagex:music-route-change', syncFromHash);
    return () => {
      window.removeEventListener('hashchange', syncFromHash);
      window.removeEventListener('popstate', syncFromHash);
      window.removeEventListener('imagex:music-route-change', syncFromHash);
    };
  }, []);

  // Restore scroll position when route changes
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const saved = getSavedMusicScrollPosition(route);
    requestAnimationFrame(() => {
      el.scrollTop = saved;
    });
  }, [route]);

  const handleNavigate = useCallback(
    (next: MusicRouteState, opts?: { replace?: boolean }) => {
      if (canvasRef.current) {
        saveMusicScrollPosition(route, canvasRef.current.scrollTop);
      }
      setRoute(next);
      navigateMusicRoute(next, opts);
    },
    [route],
  );

  const handleBack = useCallback(() => {
    if (typeof window !== 'undefined' && window.history.length > 1) {
      window.history.back();
    } else {
      handleNavigate({ screen: 'home' }, { replace: true });
    }
  }, [handleNavigate]);

  const handleForward = useCallback(() => {
    if (typeof window !== 'undefined') {
      window.history.forward();
    }
  }, []);

  const handleSearchChange = useCallback(
    (q: string) => {
      setSearchQuery(q);
      if (route.screen === 'search') {
        handleNavigate({ ...route, q: q || undefined }, { replace: true });
      }
    },
    [route, handleNavigate],
  );

  const handleSearchSubmit = useCallback(
    (q: string) => {
      handleNavigate({ screen: 'search', q: q.trim() || undefined, filter: route.filter || 'all' });
    },
    [route.filter, handleNavigate],
  );

  const handleLanPairSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!lanToken.trim() || lanPairingBusy) return;
    setLanPairingBusy(true);
    setLanPairErr(null);
    try {
      await pairLanDevice(lanToken.trim());
      setLanToken('');
      onLanPaired?.();
    } catch {
      setLanPairErr(t.states.lanPairError);
    } finally {
      setLanPairingBusy(false);
    }
  };

  const contextOpen = route.panel === 'context' && Boolean(currentRecordingId);

  return (
    <div className="music-hub" data-music-screen={route.screen}>
      {/* Mobile Header (< 640px) */}
      <MusicMobileHeader
        route={route}
        onNavigate={handleNavigate}
        onBack={handleBack}
        onOpenMobileMenu={onOpenMobileMenu}
      />

      {/* Desktop & Intermediate Top Bar (>= 640px) */}
      <MusicTopBar
        route={route}
        searchQuery={searchQuery}
        onSearchQueryChange={handleSearchChange}
        onSearchSubmit={handleSearchSubmit}
        onNavigate={handleNavigate}
        onBack={handleBack}
        onForward={handleForward}
        isOfflineShell={isOfflineShell}
      />

      {/* Intermediate Tablet Strip (640px - 959px) */}
      <div className="music-hub-tablet-strip" role="navigation" aria-label={t.appName}>
        {(
          [
            ['home', t.nav.home, Home],
            ['explore', t.nav.explore, Compass],
            ['library', t.nav.library, Library],
            ['imports', t.nav.imports, Link2],
            ['preferences', t.nav.preferences, Settings],
          ] as const
        ).map(([screenId, label, Icon]) => {
          const active = route.screen === screenId;
          return (
            <button
              key={screenId}
              type="button"
              onClick={() => handleNavigate({ screen: screenId })}
              className={`px-3 py-1.5 rounded-full text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap transition-colors ${
                active
                  ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.18))] text-[var(--music-accent-strong)] border border-[var(--tl-accent-border,rgba(56,189,248,0.45))]'
                  : 'bg-[var(--tl-surface,#111827)] text-[var(--tl-text-secondary,#94a3b8)] border border-[var(--tl-border,rgba(148,163,184,0.14))] hover:text-[var(--tl-text-primary,#f1f5f9)]'
              }`}
            >
              <Icon size={14} />
              {label}
            </button>
          );
        })}
      </div>

      {/* Main 3-Panel Body */}
      <div className="music-hub-body" data-context-open={contextOpen ? 'true' : 'false'}>
        <MusicLibraryRail route={route} onNavigate={handleNavigate} />

        <div ref={canvasRef} className="music-hub-canvas">
          <div className="max-w-[1440px] mx-auto w-full">
            {legacyContent ? (
              legacyContent
            ) : (
              <MusicScreenState
                variant="empty"
                title={t.screens.homeWelcome}
                description={t.states.emptyDesc}
              />
            )}
          </div>
        </div>

        {/* Right Context Panel placeholder slot (populated in Phase 8 / U4) */}
        <aside
          className="music-hub-context-panel"
          data-open={contextOpen ? 'true' : 'false'}
          aria-label="Now Playing Context"
        >
          <div className="p-4 flex items-center gap-2 text-xs text-[var(--tl-text-secondary,#94a3b8)]">
            <Music size={15} />
            <span>{t.appName}</span>
          </div>
        </aside>
      </div>

      {/* Mobile Bottom Nav (< 640px) or Short-Landscape Left Rail */}
      <MusicMobileNav route={route} onNavigate={handleNavigate} />

      {/* LAN Pairing Sheet on 401 lan_token_required (§7.2) */}
      <MusicBottomSheet
        open={lanPairingRequired}
        onClose={() => onDismissLanPairing?.()}
        title={t.states.lanPairTitle}
        containsInput
        dragHandleLabel={t.sheet.dragHandle}
        closeLabel={t.close}
      >
        <form onSubmit={handleLanPairSubmit} className="space-y-4">
          <div className="flex items-start gap-3 text-sm text-[var(--tl-text-secondary,#94a3b8)]">
            <Lock size={18} className="text-[var(--music-accent-strong)] shrink-0 mt-0.5" />
            <p>{t.states.lanPairDesc}</p>
          </div>
          <input
            type="password"
            value={lanToken}
            onChange={(e) => setLanToken(e.target.value)}
            placeholder={t.states.lanPairPlaceholder}
            className="w-full h-11 px-3.5 rounded-xl bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.25))] text-base text-[var(--tl-text-primary,#f1f5f9)] focus:outline-none focus:border-[var(--tl-accent,#38bdf8)]"
          />
          {lanPairErr && <p className="text-xs font-medium text-rose-400">{lanPairErr}</p>}
          <div className="flex flex-col gap-2">
            <button
              type="submit"
              disabled={lanPairingBusy || !lanToken.trim()}
              className="min-h-[44px] w-full rounded-full font-semibold text-sm bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] disabled:opacity-50"
            >
              {t.states.lanPairConnect}
            </button>
            <button
              type="button"
              onClick={() => {
                onDismissLanPairing?.();
                handleNavigate({ screen: 'library', tab: 'offline' });
              }}
              className="min-h-[44px] w-full rounded-full font-medium text-sm border border-[var(--tl-border-strong,rgba(148,163,184,0.25))] text-[var(--tl-text-primary,#f1f5f9)]"
            >
              {t.states.lanPairContinueOffline}
            </button>
          </div>
        </form>
      </MusicBottomSheet>
    </div>
  );
};
