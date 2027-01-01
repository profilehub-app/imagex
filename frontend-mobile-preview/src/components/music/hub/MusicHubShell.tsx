/**
 * Adaptive Mobile-First -> 3-Panel Desktop Music Hub Shell (Phases 4–5 / U1–U2).
 *
 * - Single React tree scaling from 320px mobile PWA to 1440px+ 3-panel desktop.
 * - Routes Discovery screens (`home`, `explore`, `mood`, `search`, `collection`, `artist`, `album`)
 *   and falls back to `legacyContent` for Library/Imports until Phase 6 lands.
 * - Publishes `--music-nav-height` and `--music-bottom-offset` on `document.documentElement`.
 * - Handles LAN Pairing sheet (`401 lan_token_required`) and unified `MusicTrackMenu`.
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Compass, Home, Library, Link2, Lock, Music, Settings } from 'lucide-react';
import '../music-hub.css';
import { useAppStore } from '../../../store/useAppStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../../store/useContentSafetyStore';
import { useMusicStore } from '../../../store/useMusicStore';
import { useBrowserOnline } from '../../../hooks/useBrowserOnline';
import { useMusicPreferencesStore } from '../../../store/useMusicPreferencesStore';
import { useMusicPlayerStore, withFreshEntryId } from '../../../store/useMusicPlayerStore';
import { translations } from '../../../i18n/translations';
import { refKey, type Shelf, type Song } from '../../../types/musicCatalog';
import type { MusicQueueContextSource, MusicRouteState } from '../../../types/musicHub';
import type { MusicRecording } from '../../../types/musicLab';
import { playMusicUiSound } from './parts/musicLivingMotion';
import {
  getSavedMusicScrollPosition,
  musicRouteKey,
  navigateMusicRoute,
  parseMusicHash,
  sanitizeColdMusicRoute,
  saveMusicScrollPosition,
} from '../../../services/musicNavigation';
import { getCoverUrl, pairLanDevice } from '../../../services/musicApi';
import { cacheRemoteCoverBlob } from '../../../services/musicCoverBlobCache';
import { getCoverBlob } from '../../../services/musicOfflineDb';
import { albumDownloadId, replaceAlbumTrackOffline } from '../../../services/musicAlbumDownload';
import { artworkFromStoredCover, editionReleaseId, localCoverReadUrl, shareableSavedAlbumArtwork } from '../../../services/musicCoverArt';
import { selectPlayableQueue } from '../../../services/musicQueueSelection';
import { registerMusicSafetyCleanup } from '../../../services/musicSafetySession';
import {
  emitBackgroundNotification,
  getActivityLanguage,
  removeBackgroundActivity,
  upsertBackgroundActivity,
} from '../../../services/backgroundActivityStore';
import { launchFlyToBell } from '../../../services/flyToBell';
import {
  exportDiscoveredSongToFile,
  findLocalRecordingIdForSong,
  saveDiscoveredSongOffline,
} from '../../../services/musicActions';
import { useMobileViewport } from '../../../hooks/useMobileViewport';
import { smoothScrollToTop } from '../../../utils/smoothScrollToTop';
import { MusicTopBar } from './MusicTopBar';
import { MusicLibraryRail } from './MusicLibraryRail';
import { MusicMobileHeader, MusicMobileNav } from './MusicMobileNav';
import { MusicBottomSheet } from './parts/MusicBottomSheet';
import { MusicScreenState } from './parts/MusicScreenState';
import { PullToRefreshPill, usePullToRefresh } from '../../common/usePullToRefresh';
import { MusicTrackMenu, type MusicPlaylistTrackActions } from './parts/MusicTrackMenu';
import { MusicArtistPickerSheet } from './parts/MusicArtistPickerSheet';
import {
  navigateToMusicArtist,
  resolveSongArtistCredits,
  type ArtistCreditItem,
} from '../../../services/musicArtistLinks';
import { MusicAddToPlaylistModal } from './parts/MusicAddToPlaylistModal';
import { MusicContextPanel } from './parts/MusicContextPanel';
import { MusicHome } from './screens/MusicHome';
import { MusicExplore } from './screens/MusicExplore';
import { MusicSearch } from './screens/MusicSearch';
import { MusicCollection } from './screens/MusicCollection';
import { MusicArtist } from './screens/MusicArtist';
import { MusicRelease } from './screens/MusicRelease';
import { MusicSong } from './screens/MusicSong';
import { MusicLibrary } from './screens/MusicLibrary';
import { MusicPlaylist } from './screens/MusicPlaylist';
import { MusicImports } from './screens/MusicImports';
import { MusicPodcast } from './screens/MusicPodcast';
import { MusicEpisode } from './screens/MusicEpisode';
import { MusicListeningProfile } from './screens/MusicListeningProfile';
import { MusicHistory } from './screens/MusicHistory';
import { MusicRecap } from './screens/MusicRecap';
import { MusicPreferences } from './screens/MusicPreferences';
import { MusicAudiobook } from './screens/MusicAudiobook';
import { MusicPresave } from './screens/MusicPresave';
import { MusicJamSession } from './screens/MusicJamSession';
import { MusicEqualizer } from '../player/MusicEqualizer';
import { MusicLyricsView } from '../player/MusicLyricsView';
import { MusicShortcutsDialog } from './parts/MusicShortcutsDialog';
import { MusicShareDialog, type MusicShareTarget } from './parts/MusicShareDialog';
import { attachMusicKeyboardShortcuts } from '../../../services/musicKeyboardShortcuts';
import { musicTransport } from '../../../services/musicTransportController';

export interface MusicHubShellProps {
  onOpenMobileMenu?: () => void;
  offlineShell?: boolean;
  legacyContent?: React.ReactNode;
  lanPairingRequired?: boolean;
  onLanPaired?: () => void;
  onDismissLanPairing?: () => void;
}

function songToRecording(song: Song): MusicRecording {
  return {
    recording_id: song.ref.provider === 'device' ? song.ref.id : `rec:${song.ref.provider}:${song.ref.id}`,
    track_id: null,
    title: song.title,
    version_tag: song.version_tag,
    recording_type: 'unknown',
    track_artists: song.artists.map((a) => a.name),
    featuring_artists: song.featuring.map((f) => f.name),
    duration_ms: song.duration_ms,
    recording_year: null,
    isrc: null,
    source_ref:
      song.ref.provider === 'device'
        ? null
        : {
            provider: song.ref.provider === 'youtube_music' ? 'youtube' : song.ref.provider,
            external_id: song.ref.id,
            source_url: null,
          },
    cover_url: song.art?.path ?? null,
    manual_override_fields: [],
  };
}

export const MusicHubShell: React.FC<MusicHubShellProps> = ({
  onOpenMobileMenu,
  offlineShell = false,
  legacyContent,
  lanPairingRequired = false,
  onLanPaired,
  onDismissLanPairing,
}) => {
  const language = useAppStore((s) => s.settings.language);
  const theme = useAppStore((s) => s.settings.theme);
  const safeModeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);
  const isBrowserOnline = useBrowserOnline();

  const hydrated = useMusicStore((s) => s.hydrated);
  const currentRecordingId = useMusicStore((s) => s.currentRecordingId);
  const recordings = useMusicStore((s) => s.recordings);
  const releases = useMusicStore((s) => s.releases);
  const savedAlbums = useMusicStore((s) => s.savedAlbums);
  const savedArtists = useMusicStore((s) => s.savedArtists);
  const likedTracks = useMusicStore((s) => s.likedTracks);
  const playlists = useMusicStore((s) => s.playlists);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const entityAliases = useMusicStore((s) => s.entityAliases);
  const upsertRecordingLocal = useMusicStore((s) => s.upsertRecordingLocal);
  const playRecording = useMusicStore((s) => s.playRecording);
  const toggleLike = useMusicStore((s) => s.toggleLike);
  const createPlaylist = useMusicStore((s) => s.createPlaylist);
  const addToPlaylist = useMusicStore((s) => s.addToPlaylist);
  const removeFromPlaylist = useMusicStore((s) => s.removeFromPlaylist);
  const setOfflineJobState = useMusicStore((s) => s.setOfflineJobState);
  const commitOfflineTrack = useMusicStore((s) => s.commitOfflineTrack);
  const removeOffline = useMusicStore((s) => s.removeOffline);
  const recordEntityAlias = useMusicStore((s) => s.recordEntityAlias);

  const preferredQuality = useMusicPreferencesStore((s) => s.preferredQuality);
  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const contextPanelOpen = useMusicPlayerStore((s) => s.contextPanelOpen);
  const setContextPanelOpen = useMusicPlayerStore((s) => s.setContextPanelOpen);
  const setNowPlayingOpen = useMusicPlayerStore((s) => s.setNowPlayingOpen);
  const playNextInQueue = useMusicPlayerStore((s) => s.playNextInQueue);
  const addToUserQueue = useMusicPlayerStore((s) => s.addToUserQueue);

  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const dt = t.discovery;
  const lt = t.library;

  const isOfflineShell = offlineShell || !onOpenMobileMenu;
  const showOfflineStrip = isOfflineShell || offlineModeManual || !isBrowserOnline;
  const shellRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const homeKeepAliveRef = useRef<HTMLDivElement | null>(null);
  const openedSongs = useRef(new Map<string, Song>());
  const openedHomeCollections = useRef(new Map<string, Shelf>());
  useEffect(() => registerMusicSafetyCleanup(() => {
    openedSongs.current.clear();
    openedHomeCollections.current.clear();
  }), []);
  const [isRailAutoCompactBand, setIsRailAutoCompactBand] = useState<boolean>(() => {
    const w = typeof window !== 'undefined' ? window.innerWidth : 1280;
    return w >= 1080 && w < 1260;
  });

  useLayoutEffect(() => {
    const viewport = canvasRef.current?.parentElement;
    const nav = shellRef.current?.querySelector('.music-hub-mobile-nav');
    if (!viewport || !nav) return;

    let lastInset = -1;
    let rafId = 0;
    const sync = () => {
      const navRect = nav.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      const center = (viewportRect.left + viewportRect.right) / 2;
      const isBottomNav = navRect.height > 0 && navRect.left <= center && navRect.right >= center;
      const inset = isBottomNav ? Math.max(0, viewportRect.bottom - navRect.top) : 0;
      if (inset !== lastInset) {
        lastInset = inset;
        viewport.style.setProperty('--music-collection-nav-inset', `${inset}px`);
      }
    };
    const scheduleSync = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        sync();
      });
    };
    sync();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleSync);
    observer?.observe(viewport);
    observer?.observe(nav);
    window.addEventListener('resize', scheduleSync);
    window.visualViewport?.addEventListener('resize', scheduleSync);
    window.visualViewport?.addEventListener('scroll', scheduleSync);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener('resize', scheduleSync);
      window.visualViewport?.removeEventListener('resize', scheduleSync);
      window.visualViewport?.removeEventListener('scroll', scheduleSync);
      viewport.style.removeProperty('--music-collection-nav-inset');
    };
  }, []);

  // Measure real module width `W_mod` for Rail auto-compaction (1080-1259px -> 72px, Plan 3 §3.2)
  useEffect(() => {
    const el = shellRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width;
      if (typeof w === 'number' && w > 0) {
        const nextBand = w >= 1080 && w < 1260;
        setIsRailAutoCompactBand((prev) => (prev === nextBand ? prev : nextBand));
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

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
  const activeRouteRef = useRef<MusicRouteState>(route);
  activeRouteRef.current = route;

  const [searchQuery, setSearchQuery] = useState<string>(route.q || '');
  const atmosphericRoute = `${route.screen}:${route.scope}:${route.provider}:${route.id}`;
  const [atmosphericColor, setAtmosphericColor] = useState<{ route: string; hex: string | null } | null>(null);
  const atmosphericHex = atmosphericColor?.route === atmosphericRoute ? atmosphericColor.hex : null;
  const setAtmosphericHex = useCallback((hex: string | null) => {
    setAtmosphericColor({ route: atmosphericRoute, hex });
  }, [atmosphericRoute]);
  const [trackMenu, setTrackMenu] = useState<{ song: Song; playlistActions?: MusicPlaylistTrackActions } | null>(null);
  const [artistPicker, setArtistPicker] = useState<{ credits: ArtistCreditItem[]; provider: string } | null>(null);
  const menuSong = trackMenu?.song ?? null;
  const openSongMenu = (song: Song, playlistActions?: MusicPlaylistTrackActions) => setTrackMenu({ song, playlistActions });
  const [addToPlaylistRecIds, setAddToPlaylistRecIds] = useState<string[]>([]);
  const [pendingImportUrl, setPendingImportUrl] = useState<string>('');
  const [undoToast, setUndoToast] = useState<{ message: string; onUndo: () => void } | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  const [statusToast, setStatusToast] = useState<string | null>(null);
  const statusToastTimerRef = useRef<number | null>(null);
  const [localLanPrompt, setLocalLanPrompt] = useState(false);
  const handleLanAuthRequired = useCallback(() => setLocalLanPrompt(true), []);
  const [lanToken, setLanToken] = useState('');
  const [lanPairErr, setLanPairErr] = useState<string | null>(null);
  const [lanPairingBusy, setLanPairingBusy] = useState(false);
  const [eqOpen, setEqOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [immersiveLyricsOpen, setImmersiveLyricsOpen] = useState(false);
  const [shareTarget, setShareTarget] = useState<MusicShareTarget | null>(null);

  useEffect(() => {
    const onOpenEq = () => setEqOpen(true);
    const onOpenLyrics = (e: Event) => {
      const detail = (e as CustomEvent<{ immersive?: boolean }>).detail;
      if (detail?.immersive) setImmersiveLyricsOpen((v) => !v);
    };
    const onCloseImmersiveLyrics = () => setImmersiveLyricsOpen(false);
    window.addEventListener('imagex:music-open-eq', onOpenEq);
    window.addEventListener('imagex:music-open-lyrics', onOpenLyrics);
    window.addEventListener('imagex:music-close-immersive-lyrics', onCloseImmersiveLyrics);
    return () => {
      window.removeEventListener('imagex:music-open-eq', onOpenEq);
      window.removeEventListener('imagex:music-open-lyrics', onOpenLyrics);
      window.removeEventListener('imagex:music-close-immersive-lyrics', onCloseImmersiveLyrics);
    };
  }, []);

  // Boot IMAGEX Connect LAN presence when online & Safe Mode is unlocked (Phase 12 / U8)
  const prevSafeModeRef = useRef(safeModeLocked);
  useEffect(() => {
    if (prevSafeModeRef.current && !safeModeLocked) {
      // Safe Mode just unlocked: re-hydrate IDB library into RAM immediately (no reload needed)
      void useMusicStore.getState().hydrateOfflineLibrary();
    }
    prevSafeModeRef.current = safeModeLocked;
  }, [safeModeLocked]);

  const showUndoToast = useCallback((message: string, onUndo: () => void) => {
    if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
    setUndoToast({ message, onUndo });
    undoTimerRef.current = window.setTimeout(() => {
      setUndoToast(null);
      undoTimerRef.current = null;
    }, 7000);
  }, []);

  const showStatusToast = useCallback((message: string) => {
    if (statusToastTimerRef.current !== null) window.clearTimeout(statusToastTimerRef.current);
    setStatusToast(message);
    statusToastTimerRef.current = window.setTimeout(() => {
      setStatusToast(null);
      statusToastTimerRef.current = null;
    }, 5000);
  }, []);

  const sessionPersistenceFailed = useMusicPlayerStore(state => state.sessionPersistenceFailed);
  useEffect(() => {
    if (sessionPersistenceFailed) showStatusToast(dt.sessionPersistenceFailed);
  }, [sessionPersistenceFailed, showStatusToast, dt.sessionPersistenceFailed]);

  const viewport = useMobileViewport({
    theme,
    atmosphericHex,
    safeModeLocked,
  });

  const coverBackfillAttemptedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!hydrated || isOfflineShell || offlineModeManual || !isBrowserOnline || safeModeLocked) return;
    const releaseIds = Array.from(
      new Set(
        Object.values(offlineIndex)
          .map((item) => item.release_id?.trim())
          .filter((id): id is string => Boolean(id)),
      ),
    ).filter((id) => !coverBackfillAttemptedRef.current.has(id));
    if (releaseIds.length === 0) return;

    const controller = new AbortController();
    void (async () => {
      for (const releaseId of releaseIds) {
        if (controller.signal.aborted) break;
        coverBackfillAttemptedRef.current.add(releaseId);
        const catalogKey = `catalog-cover:${releaseId}`;
        const existingCatalog = await getCoverBlob(catalogKey).catch(() => undefined);
        if (controller.signal.aborted) {
          coverBackfillAttemptedRef.current.delete(releaseId);
          break;
        }
        if (existingCatalog?.blob) {
          const needsLink = Object.values(offlineIndex).some(
            (item) => item.release_id === releaseId && !item.cover_blob_key,
          );
          if (needsLink) {
            const res = await cacheRemoteCoverBlob(null, catalogKey, {
              releaseIdToLink: releaseId,
              signal: controller.signal,
            }).catch(() => null);
            if (controller.signal.aborted) {
              coverBackfillAttemptedRef.current.delete(releaseId);
              break;
            }
            if (res?.updatedOfflineRecords.length) {
              useMusicStore.setState((s) => {
                const nextIndex = { ...s.offlineIndex };
                for (const rec of res.updatedOfflineRecords) {
                  nextIndex[rec.recording_id] = rec;
                }
                return { offlineIndex: nextIndex };
              });
            }
          }
          continue;
        }

        const rel = releases[releaseId] ?? releases[`catalog:youtube_music:${releaseId}`];
        const linkedTrackCoverKey = Object.values(offlineIndex).find(
          (item) => item.release_id === releaseId && item.cover_blob_key,
        )?.cover_blob_key;
        const matchedSaved = Object.values(savedAlbums).find(
          (sa) =>
            sa.release_id === releaseId ||
            (sa.ref && `catalog:${sa.ref.provider}:${sa.ref.id}` === releaseId) ||
            sa.album_key === `device:${releaseId}` ||
            sa.album_key === releaseId,
        );
        const candidatePath =
          (linkedTrackCoverKey ? `idb-cover:${linkedTrackCoverKey}` : null) ??
          (rel?.cover_art?.cover_id ? `idb-cover:cover:${rel.cover_art.cover_id}` : null);
        if (candidatePath) {
          const linked = await cacheRemoteCoverBlob(candidatePath, catalogKey, {
            releaseIdToLink: releaseId,
            signal: controller.signal,
          }).catch(() => null);
          if (controller.signal.aborted) {
            coverBackfillAttemptedRef.current.delete(releaseId);
            break;
          }
          if (linked) {
            if (linked.updatedOfflineRecords.length > 0) {
              useMusicStore.setState((s) => {
                const nextIndex = { ...s.offlineIndex };
                for (const rec of linked.updatedOfflineRecords) {
                  nextIndex[rec.recording_id] = rec;
                }
                return { offlineIndex: nextIndex };
              });
            }
            continue;
          }
        }
        const remotePath =
          (rel?.cover_art?.cover_id ? getCoverUrl(rel.cover_art.cover_id) : null) ??
          (matchedSaved?.art?.path?.startsWith('/api/music/') ? matchedSaved.art.path : null);
        if (!remotePath) continue;
        const cached = await cacheRemoteCoverBlob(remotePath, catalogKey, {
          releaseIdToLink: releaseId,
          signal: controller.signal,
        }).catch(() => null);
        if (controller.signal.aborted) {
          coverBackfillAttemptedRef.current.delete(releaseId);
          break;
        }
        if (cached?.updatedOfflineRecords.length) {
          useMusicStore.setState((s) => {
            const nextIndex = { ...s.offlineIndex };
            for (const rec of cached.updatedOfflineRecords) {
              nextIndex[rec.recording_id] = rec;
            }
            return { offlineIndex: nextIndex };
          });
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [hydrated, isOfflineShell, offlineModeManual, isBrowserOnline, safeModeLocked, offlineIndex, releases, savedAlbums]);

  const hasMobileBottomNav = viewport.isCompactWidth && !viewport.isShortLandscape && !viewport.keyboardOpen;

  // Publish --music-nav-height & --music-bottom-offset on document.documentElement (§10.2)
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    const navHeight = hasMobileBottomNav
      ? showOfflineStrip
        ? 'calc(68px + max(6px, calc(env(safe-area-inset-bottom, 0px) - 10px)))'
        : 'calc(46px + max(6px, calc(env(safe-area-inset-bottom, 0px) - 10px)))'
      : '0px';
    root.style.setProperty('--music-nav-height', navHeight);
    root.style.setProperty(
      '--music-bottom-offset',
      'calc(var(--music-nav-height, 0px) + var(--music-dock-height, 0px) + var(--music-passive-banner-height, 0px) + var(--music-visual-footer-inset, 0px))',
    );
    return () => {
      root.style.setProperty('--music-nav-height', '0px');
      root.style.setProperty(
        '--music-bottom-offset',
        'calc(var(--music-nav-height, 0px) + var(--music-dock-height, 0px) + var(--music-passive-banner-height, 0px) + var(--music-visual-footer-inset, 0px))',
      );
    };
  }, [hasMobileBottomNav, showOfflineStrip]);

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
      const prevRoute = activeRouteRef.current;
      if (canvasRef.current && musicRouteKey(prevRoute) !== musicRouteKey(sanitized.route)) {
        saveMusicScrollPosition(prevRoute, canvasRef.current.scrollTop);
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

  // Restore scroll position synchronously before paint when route changes
  useLayoutEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const saved = getSavedMusicScrollPosition(route);
    el.scrollTop = saved;
    const raf = requestAnimationFrame(() => {
      if (canvasRef.current) canvasRef.current.scrollTop = saved;
    });
    return () => cancelAnimationFrame(raf);
  }, [route]);

  // Keep hidden Home non-interactive while preserving its mounted DOM & decoded images
  useEffect(() => {
    const el = homeKeepAliveRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (!el) return;
    el.inert = route.screen !== 'home';
  }, [route.screen, safeModeLocked]);

  const handleNavigate = useCallback(
    (next: MusicRouteState, opts?: { replace?: boolean }) => {
      const isSameRoute =
        next.screen === route.screen &&
        next.id === route.id &&
        next.provider === route.provider &&
        next.scope === route.scope &&
        next.q === route.q &&
        next.filter === route.filter &&
        next.tab === route.tab &&
        next.origin === route.origin &&
        next.folder === route.folder &&
        next.sort === route.sort &&
        next.panel === route.panel &&
        next.dialog === route.dialog;
      if (isSameRoute) {
        if (canvasRef.current) {
          smoothScrollToTop(canvasRef.current);
        }
        return;
      }
      if (canvasRef.current) {
        saveMusicScrollPosition(route, canvasRef.current.scrollTop);
      }
      setRoute(next);
      navigateMusicRoute(next, opts);
    },
    [route],
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.documentElement.dataset.musicScreen = route.screen;
    return () => {
      if (document.documentElement.dataset.musicScreen === route.screen) {
        delete document.documentElement.dataset.musicScreen;
      }
    };
  }, [route.screen]);

  const settingsFocusSection = useAppStore((s) => s.settingsFocusSection);
  useEffect(() => {
    if (settingsFocusSection === 'youtube-session' && route.screen !== 'preferences') {
      handleNavigate({ screen: 'preferences' });
    }
  }, [settingsFocusSection, route.screen, handleNavigate]);

  const handleBack = useCallback(() => {
    if (typeof window !== 'undefined' && window.history.length > 1) {
      window.history.back();
    } else {
      handleNavigate({ screen: 'home' }, { replace: true });
    }
  }, [handleNavigate]);

  const handleOpenSong = useCallback((song: Song) => {
    if (safeModeLocked) return;
    const album = song.album;
    const library = useMusicStore.getState();
    const recordingId = findLocalRecordingIdForSong(song, library.recordings, library.entityAliases);
    const verifiedLocalAlbum = album?.provider === 'device'
      && library.releases[album.id]?.tracks.some((track) => track.recording_id === recordingId);
    const offlineOnly =
      isOfflineShell ||
      useMusicPreferencesStore.getState().offlineModeManual ||
      (typeof navigator !== 'undefined' && navigator.onLine === false);
    const availableAlbum = album?.provider === 'device'
      ? verifiedLocalAlbum
      : album && (!offlineOnly || library.releases[albumDownloadId(album)] || library.releases[album.id]);
    if (album && availableAlbum) {
      handleNavigate({
        screen: 'album',
        scope: album.provider === 'device' ? 'device' : 'remote',
        provider: album.provider === 'device' ? undefined : album.provider,
        id: album.id,
      });
      return;
    }

    const recent = openedSongs.current;
    const key = refKey(song.ref);
    recent.delete(key);
    recent.set(key, song);
    if (recent.size > 20) {
      const oldest = recent.keys().next().value;
      if (oldest !== undefined) recent.delete(oldest);
    }
    handleNavigate({
      screen: 'song',
      scope: song.ref.provider === 'device' ? 'device' : 'remote',
      provider: song.ref.provider === 'device' ? undefined : song.ref.provider,
      id: song.ref.id,
    });
  }, [handleNavigate, isOfflineShell, safeModeLocked]);

  const handleOpenHomeCollection = (shelf: Shelf) => {
    if (safeModeLocked) return;
    openedHomeCollections.current.set(shelf.id, shelf);
    handleNavigate({ screen: 'collection', scope: 'device', id: shelf.id });
  };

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

  // WCAG-safe Keyboard Shortcuts (Phase 9 / U5 — Plan 3 §7.4)
  useEffect(() => {
    if (safeModeLocked) return;
    return attachMusicKeyboardShortcuts({
      onTogglePlay: () => musicTransport.togglePlay(),
      onSeekDelta: (deltaSec) => musicTransport.seekDelta(deltaSec),
      onPreviousTrack: () => musicTransport.previous(),
      onNextTrack: () => musicTransport.next(),
      onVolumeDelta: (delta) => musicTransport.volumeDelta(delta),
      onToggleMute: () => musicTransport.toggleMute(),
      onToggleShuffle: () => musicTransport.toggleShuffle(),
      onCycleRepeat: () => musicTransport.cycleRepeat(),
      onToggleQueue: () => {
        const ps = useMusicPlayerStore.getState();
        ps.setNowPlayingOpen(!ps.nowPlayingOpen);
      },
      onToggleLyrics: (immersive) => {
        if (immersive) {
          window.dispatchEvent(new CustomEvent('imagex:music-open-lyrics', { detail: { immersive: true } }));
        } else {
          useMusicPlayerStore.getState().setNowPlayingOpen(true);
          window.dispatchEvent(new CustomEvent('imagex:music-open-lyrics', { detail: { immersive: false } }));
        }
      },
      onToggleEqualizer: () => setEqOpen((v) => !v),
      onToggleDevices: () => {
        window.dispatchEvent(new CustomEvent('imagex:music-toggle-devices'));
      },
      onToggleContextPanel: () => {
        const ps = useMusicPlayerStore.getState();
        ps.setContextPanelOpen(!ps.contextPanelOpen);
      },
      onToggleLikeCurrent: () => {
        const ps = useMusicPlayerStore.getState();
        if (ps.connectMode === 'remote_controlling') return;
        const cur = ps.currentEntry;
        if (!cur) return;
        const ms = useMusicStore.getState();
        const recId = cur.recording_id || `rec:${cur.ref?.provider || 'device'}:${cur.ref?.id || cur.entry_id}`;
        const existing = ms.recordings[recId];
        if (existing) {
          void ms.toggleLike(existing, cur.release_id ?? null);
        }
      },
      onFocusSearch: () => {
        handleNavigate({ screen: 'search', q: searchQuery || undefined });
        requestAnimationFrame(() => window.dispatchEvent(new CustomEvent('imagex:music-focus-search')));
      },
      onFocusLibraryRail: () => {
        window.dispatchEvent(new CustomEvent('imagex:music-focus-rail'));
      },
      onOpenShortcutsHelp: () => setShortcutsOpen((v) => !v),
      isSpokenActive: () => {
        const k = useMusicPlayerStore.getState().currentEntry?.kind;
        return k === 'episode' || k === 'chapter';
      },
    });
  }, [safeModeLocked, handleNavigate, searchQuery]);

  // Unified Song actions bridge (Catalog v1 -> Plan 1 Store & Engine)
  const ensureRecordingId = useCallback(
    async (song: Song): Promise<string> => {
      const existing = findLocalRecordingIdForSong(song, recordings, entityAliases);
      if (existing) {
        const cur = recordings[existing];
        if (cur && !cur.cover_url && song.art?.path) {
          await upsertRecordingLocal({ ...cur, cover_url: song.art.path });
        }
        return existing;
      }
      const rec = songToRecording(song);
      await upsertRecordingLocal(rec);
      return rec.recording_id;
    },
    [recordings, entityAliases, upsertRecordingLocal],
  );

  const songToQueueEntry = useCallback((s: Song, recId: string, source?: MusicQueueContextSource) => {
    const artistDisplay = [
      s.artists.map((a) => a.name).join(', '),
      s.featuring.length > 0 ? `feat. ${s.featuring.map((a) => a.name).join(', ')}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const library = useMusicStore.getState();
    const off = library.offlineIndex[recId];
    const albumRef = source?.kind === 'album' && source.ref?.kind === 'album'
      ? { ...source.ref, kind: 'album' as const }
      : s.album;
    const editionArt = source?.album_art ??
      (albumRef
        ? artworkFromStoredCover(library.releases[editionReleaseId(albumRef)]?.cover_art) ??
          shareableSavedAlbumArtwork(albumRef, library.savedAlbums)
        : null);
    return withFreshEntryId({
      kind: 'song',
      ref: s.ref,
      catalogOccurrence: s.catalogOccurrence,
      artOwner: s.artOwner,
      recording_id: recId,
      release_id: albumRef?.id ?? (s.catalogOccurrence ? null : off?.release_id ?? null),
      album_ref: albumRef,
      album_art: editionArt && { ...editionArt, path: localCoverReadUrl(editionArt.path) ?? editionArt.path },
      title: s.title,
      version_tag: s.version_tag,
      artist_display: artistDisplay,
      artists: s.artists,
      featuring: s.featuring,
      album_title: null,
      art: s.art ?? null,
      cover_blob_key: off?.cover_blob_key ?? null,
      duration_ms: s.duration_ms,
      explicit: s.explicit,
      media_kind: s.media_kind,
      video_id: s.video_id ?? null,
      video_duration_ms: s.video_duration_ms ?? null,
    });
  }, []);

  const handlePlaySong = useCallback(
    (song: Song, queueSongs?: Song[], source?: MusicQueueContextSource, selectedIndex?: number) => {
      if (!song.available) return;
      const selection = selectPlayableQueue(song, queueSongs, selectedIndex);
      const activeList = selection.songs;

      const { recordings: latestRecordings, entityAliases: latestAliases } = useMusicStore.getState();
      const entries = [];
      const queueIds: string[] = [];
      const startIndex = selection.startIndex;

      for (let i = 0; i < activeList.length; i += 1) {
        const s = activeList[i];
        const existingId = findLocalRecordingIdForSong(s, latestRecordings, latestAliases);
        const recId = existingId || songToRecording(s).recording_id;
        queueIds.push(recId);
        entries.push(songToQueueEntry(s, recId, source));
      }

      if (entries.length === 0) return;
      const activeRecId = queueIds[startIndex] || queueIds[0];
      useMusicStore.setState({
        currentRecordingId: activeRecId,
        queue: queueIds,
        isPlaying: true,
      });
      useMusicPlayerStore.getState().playEntries(entries, startIndex, source);

      const clickedExistingId = findLocalRecordingIdForSong(song, latestRecordings, latestAliases);
      if (clickedExistingId) {
        const cur = latestRecordings[clickedExistingId];
        if (cur && !cur.cover_url && song.art?.path) {
          void upsertRecordingLocal({ ...cur, cover_url: song.art.path }).catch(() => undefined);
        }
      } else {
        void upsertRecordingLocal(songToRecording(song)).catch(() => undefined);
      }
    },
    [songToQueueEntry, upsertRecordingLocal],
  );

  const handleToggleLikeSong = useCallback(
    async (song: Song) => {
      const recId = await ensureRecordingId(song);
      const rec = useMusicStore.getState().recordings[recId] || songToRecording(song);
      await toggleLike(rec, song.album?.id ?? null);
    },
    [ensureRecordingId, toggleLike],
  );

  const handleSaveSongOffline = useCallback(
    async (song: Song, releaseId?: string | null, playConfirmation = true, origin?: Element | DOMRect | null) => {
      const recId = findLocalRecordingIdForSong(song, recordings, entityAliases) || `rec:${song.ref.provider}:${song.ref.id}`;
      const existingRec = recordings[recId] || recordings[song.ref.id];
      const remoteExtId = existingRec?.source_ref?.external_id ?? null;
      const remoteProvider = existingRec?.source_ref?.provider ?? null;
      const hasValidRemoteSource = Boolean(
        remoteExtId &&
        /^[A-Za-z0-9_-]{11}$/.test(remoteExtId) &&
        (remoteProvider === 'youtube_music' || remoteProvider === 'youtube'),
      );
      if (!song.available || !song.can_save_offline) return false;
      if (song.ref.provider === 'device' && !existingRec?.track_id && !hasValidRemoteSource) return false;
      if (useMusicStore.getState().offlineIndex[recId]) return true;
      const targetSong: Song =
        song.ref.provider === 'device' && !existingRec?.track_id && hasValidRemoteSource && remoteExtId
          ? { ...song, ref: { provider: 'youtube_music', kind: 'song', id: remoteExtId } }
          : song;
      const activityId = `music-track:${recId}`;
      const isEnAct = getActivityLanguage() === 'en-US';
      const musicRoute = `#/music-lab?screen=song&p=${encodeURIComponent(song.ref.provider)}&id=${encodeURIComponent(song.ref.id)}`;
      if (origin !== undefined) {
        launchFlyToBell(origin, 'music_collection');
      }
      upsertBackgroundActivity({
        id: activityId,
        kind: 'music_collection',
        title: song.title,
        subtitle: isEnAct ? 'Saving track offline...' : 'Salvando faixa offline...',
        status: 'running',
        percent: null,
        linkViewId: 'music-lab',
        musicRoute,
        updatedAt: Date.now(),
      });
      setOfflineJobState(recId, 'downloading', {
        releaseId: releaseId ?? song.album?.id ?? null,
        qualityProfile: preferredQuality,
        progress: 0,
      });
      try {
        const { alias } = await saveDiscoveredSongOffline(targetSong, {
          quality: preferredQuality,
          existingRecordingId: recId,
          existingRecording: existingRec,
          releaseId: releaseId ?? song.album?.id ?? null,
          commitOffline: async (indexRec, audioBlob, rec) => {
            await commitOfflineTrack(indexRec, audioBlob, null, rec);
          },
          onPersisting: () => setOfflineJobState(recId, 'persisting_client'),
        });
        await recordEntityAlias(alias).catch(() => undefined);
        upsertBackgroundActivity({
          id: activityId,
          kind: 'music_collection',
          title: song.title,
          subtitle: isEnAct ? 'Available offline' : 'Disponível offline',
          status: 'completed',
          percent: 100,
          linkViewId: 'music-lab',
          musicRoute,
          updatedAt: Date.now(),
          onDismiss: () => removeBackgroundActivity(activityId),
        });
        emitBackgroundNotification({
          type: 'success',
          title: isEnAct ? 'Track saved offline' : 'Faixa salva offline',
          message: isEnAct
            ? `"${song.title}" is ready offline.`
            : `"${song.title}" está disponível offline.`,
          linkViewId: 'music-lab',
          musicRoute,
          category: 'music',
        });
        if (playConfirmation) playMusicUiSound('save', true);
        return true;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'offline_failed';
        setOfflineJobState(recId, 'error', {
          errorCode: errMsg,
          retryable: true,
        });
        upsertBackgroundActivity({
          id: activityId,
          kind: 'music_collection',
          title: song.title,
          subtitle: isEnAct ? 'Download failed' : 'Falha no download',
          status: 'failed',
          percent: 0,
          errorMessage: errMsg,
          linkViewId: 'music-lab',
          musicRoute,
          updatedAt: Date.now(),
          onRetry: () => { void handleSaveSongOffline(song, releaseId, playConfirmation, null); },
          onDismiss: () => removeBackgroundActivity(activityId),
        });
        emitBackgroundNotification({
          type: 'error',
          title: isEnAct ? 'Track offline save failed' : 'Falha ao salvar faixa offline',
          message: `"${song.title}"`,
          linkViewId: 'music-lab',
          musicRoute,
          category: 'music',
        });
        return false;
      }
    },
    [recordings, entityAliases, preferredQuality, setOfflineJobState, commitOfflineTrack, recordEntityAlias],
  );

  const handleReplaceOfflineSong = useCallback(
    async (song: Song) => {
      const recId = findLocalRecordingIdForSong(song, recordings, entityAliases);
      if (!recId) return;
      const offEntry = useMusicStore.getState().offlineIndex[recId];
      const releaseId = offEntry?.release_id ?? song.album?.id ?? null;
      showStatusToast(dt.menu.replacingOfflineAudio);
      const res = await replaceAlbumTrackOffline({
        recordingId: recId,
        releaseId,
        song,
        quality: preferredQuality,
      });
      if (res.ok) {
        playMusicUiSound('save', true);
        showStatusToast(dt.menu.replaceOfflineSuccess);
      } else if (res.errorCode === 'audio_export_busy') {
        showStatusToast(dt.menu.replaceOfflineBusy);
      } else if (res.errorCode?.startsWith('album_audio_unavailable')) {
        showStatusToast(dt.menu.replaceOfflineUnavailable);
      } else {
        showStatusToast(dt.menu.replaceOfflineFailed);
      }
    },
    [recordings, entityAliases, preferredQuality, showStatusToast, dt.menu],
  );

  const handleExportSong = useCallback(
    async (song: Song) => {
      if (!song.can_export) return;
      try {
        const { blob, filename } = await exportDiscoveredSongToFile(song, preferredQuality);
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      } catch {
        // Non-fatal export failure
      }
    },
    [preferredQuality],
  );

  const handleLanPairSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!lanToken.trim() || lanPairingBusy) return;
    setLanPairingBusy(true);
    setLanPairErr(null);
    try {
      await pairLanDevice(lanToken.trim());
      setLanToken('');
      setLocalLanPrompt(false);
      onLanPaired?.();
    } catch {
      setLanPairErr(t.states.lanPairError);
    } finally {
      setLanPairingBusy(false);
    }
  };

  const menuSongRecId = useMemo(
    () => (menuSong ? findLocalRecordingIdForSong(menuSong, recordings, entityAliases) : null),
    [menuSong, recordings, entityAliases],
  );
  const menuSongCanReplaceOffline = useMemo(() => {
    if (!menuSong || !menuSongRecId || !offlineIndex[menuSongRecId]) return false;
    const rec = recordings[menuSongRecId];
    if (menuSong.ref.provider === 'youtube_music') return true;
    const provider = rec?.source_ref?.provider;
    return Boolean(
      rec?.source_ref?.external_id &&
      (provider === 'youtube_music' || provider === 'youtube'),
    );
  }, [menuSong, menuSongRecId, offlineIndex, recordings]);

  const showLanSheet = lanPairingRequired || localLanPrompt;

  const renderScreen = () => {
    switch (route.screen) {
      case 'home':
        return null;
      case 'explore':
        return (
          <MusicExplore
            mode="explore"
            provider={route.provider || 'youtube_music'}
            isOfflineShell={isOfflineShell}
            onNavigate={handleNavigate}
            onBack={handleBack}
            onPlaySong={handlePlaySong}
            onLanAuthRequired={() => setLocalLanPrompt(true)}
          />
        );
      case 'mood':
        return (
          <MusicExplore
            mode="mood"
            provider={route.provider || 'youtube_music'}
            moodId={route.id}
            isOfflineShell={isOfflineShell}
            onNavigate={handleNavigate}
            onBack={handleBack}
            onLanAuthRequired={() => setLocalLanPrompt(true)}
          />
        );
      case 'search':
        return (
          <MusicSearch
            route={route}
            isOfflineShell={isOfflineShell}
            onNavigate={handleNavigate}
            onPlaySong={(s, q) => void handlePlaySong(s, q)}
            onToggleLikeSong={(s) => void handleToggleLikeSong(s)}
            onOpenSongMenu={openSongMenu}
            onOpenImportWithLink={(url) => {
              setPendingImportUrl(url);
              handleNavigate({ screen: 'imports' });
            }}
            onLanAuthRequired={() => setLocalLanPrompt(true)}
          />
        );
      case 'collection': {
        const generatedTitle = route.id === 'local_home_station' ? t.recommendations.discoveryStationTitle
          : route.id === 'local_home_recommendations' ? t.recommendations.discoveryTitle : undefined;
        return (
          <MusicCollection
            key={`${route.scope}:${route.provider}:${route.id}`}
            provider={route.provider || 'youtube_music'}
            scope={route.scope || 'remote'}
            collectionId={route.id || ''}
            isOfflineShell={isOfflineShell}
            generatedTitle={generatedTitle}
            generatedShelf={generatedTitle && !safeModeLocked && route.id ? openedHomeCollections.current.get(route.id) : undefined}
            onNavigate={handleNavigate}
            onBack={handleBack}
            onOpenSong={handleOpenSong}
            onPlaySong={(s, q) => void handlePlaySong(s, q)}
            onLanAuthRequired={handleLanAuthRequired}
          />
        );
      }
      case 'artist':
        return (
          <MusicArtist
            key={`${route.scope}:${route.provider}:${route.id}`}
            provider={route.provider || 'youtube_music'}
            scope={route.scope || 'remote'}
            artistId={route.id || ''}
            isOfflineShell={isOfflineShell}
            onNavigate={handleNavigate}
            onBack={handleBack}
            onPlaySong={(s, q, source) => void handlePlaySong(s, q, source)}
            onToggleLikeSong={(s) => void handleToggleLikeSong(s)}
            onOpenSongMenu={openSongMenu}
            onAtmosphericColor={setAtmosphericHex}
            onLanAuthRequired={handleLanAuthRequired}
          />
        );
      case 'album':
        return (
          <MusicRelease
            key={`${route.scope}:${route.provider}:${route.id}`}
            provider={route.provider || 'youtube_music'}
            scope={route.scope || 'remote'}
            albumId={route.id || ''}
            isOfflineShell={isOfflineShell}
            onNavigate={handleNavigate}
            onBack={handleBack}
            onPlaySong={handlePlaySong}
            onBuildQueueEntry={(s, source) => {
              const { recordings, entityAliases } = useMusicStore.getState();
              return songToQueueEntry(s, findLocalRecordingIdForSong(s, recordings, entityAliases) ||
                songToRecording(s).recording_id, source);
            }}
            onToggleLikeSong={(s) => void handleToggleLikeSong(s)}
            onOpenSongMenu={openSongMenu}
            onAtmosphericColor={setAtmosphericHex}
            onLanAuthRequired={handleLanAuthRequired}
          />
        );
      case 'song': {
        const provider = route.scope === 'device' ? 'device' : route.provider || 'youtube_music';
        const songRef = { provider, kind: 'song' as const, id: route.id || '' };
        const key = refKey(songRef);
        return (
          <MusicSong
            key={`${key}:${safeModeLocked}`}
            songRef={songRef}
            initialSong={safeModeLocked ? undefined : openedSongs.current.get(key)}
            isOfflineShell={isOfflineShell}
            safeModeLocked={safeModeLocked}
            onNavigate={handleNavigate}
            onBack={handleBack}
            onPlaySong={(s, q, source) => void handlePlaySong(s, q, source)}
            onToggleLikeSong={(s) => void handleToggleLikeSong(s)}
            onSaveSongOffline={(s, origin) => void handleSaveSongOffline(s, undefined, true, origin)}
            onOpenLyrics={() => setImmersiveLyricsOpen(true)}
            onOpenSongMenu={openSongMenu}
            onAtmosphericColor={setAtmosphericHex}
            onLanAuthRequired={handleLanAuthRequired}
          />
        );
      }
      case 'library':
        return (
          <MusicLibrary
            route={route}
            onNavigate={handleNavigate}
            onPlaySong={(s, q) => void handlePlaySong(s, q)}
            onToggleLikeSong={(s) => void handleToggleLikeSong(s)}
            onOpenSongMenu={openSongMenu}
            onOpenAddToPlaylist={(ids) => setAddToPlaylistRecIds(ids)}
            onShowUndoToast={showUndoToast}
          />
        );
      case 'playlist':
        return (
          <MusicPlaylist
            key={`${route.scope}:${route.provider}:${route.id}`}
            provider={route.provider || 'youtube_music'}
            scope={route.scope || (route.provider && route.provider !== 'device' ? 'remote' : 'device')}
            playlistId={route.id || ''}
            isOfflineShell={isOfflineShell}
            onNavigate={handleNavigate}
            onBack={handleBack}
            onPlaySong={(s, q, source, index) => void handlePlaySong(s, q, source, index)}
            onBuildQueueEntry={(s, source) => {
              const { recordings: currentRecordings, entityAliases: currentAliases } = useMusicStore.getState();
              const recId = findLocalRecordingIdForSong(s, currentRecordings, currentAliases) || songToRecording(s).recording_id;
              return songToQueueEntry(s, recId, source);
            }}
            onToggleLikeSong={(s) => void handleToggleLikeSong(s)}
            onOpenSongMenu={openSongMenu}
            onShowUndoToast={showUndoToast}
            onAtmosphericColor={setAtmosphericHex}
            onLanAuthRequired={handleLanAuthRequired}
          />
        );
      case 'imports':
        return (
          <MusicImports
            initialUrl={pendingImportUrl}
            onNavigate={handleNavigate}
            onLanAuthRequired={() => setLocalLanPrompt(true)}
          />
        );
      case 'podcast':
        return (
          <MusicPodcast
            route={route}
            isOfflineShell={isOfflineShell}
            onNavigate={handleNavigate}
            onLanAuthRequired={() => setLocalLanPrompt(true)}
          />
        );
      case 'episode':
        return (
          <MusicEpisode
            route={route}
            isOfflineShell={isOfflineShell}
            onNavigate={handleNavigate}
            onLanAuthRequired={() => setLocalLanPrompt(true)}
          />
        );
      case 'profile':
        return (
          <MusicListeningProfile
            onNavigate={handleNavigate}
            onPlaySong={(s, q) => void handlePlaySong(s, q)}
          />
        );
      case 'history':
        return (
          <MusicHistory
            onNavigate={handleNavigate}
            onPlaySong={(s, q) => void handlePlaySong(s, q)}
          />
        );
      case 'recap':
        return <MusicRecap onNavigate={handleNavigate} />;
      case 'preferences':
        return (
          <MusicPreferences
            onNavigate={handleNavigate}
            onOpenShortcuts={() => setShortcutsOpen(true)}
          />
        );
      case 'audiobook':
        return <MusicAudiobook audiobookId={route.id} onNavigate={handleNavigate} />;
      case 'presave':
        return <MusicPresave onNavigate={handleNavigate} />;
      case 'jam':
        return <MusicJamSession onNavigate={handleNavigate} />;
      default:
        return legacyContent ? (
          legacyContent
        ) : (
          <MusicScreenState
            variant="empty"
            title={t.screens.homeWelcome}
            description={t.states.emptyDesc}
          />
        );
    }
  };

  const contextOpen = Boolean(contextPanelOpen || route.panel === 'context') && !safeModeLocked;
  const autoCompactRail = contextOpen && isRailAutoCompactBand;
  const isCollectionDetail = route.screen === 'album' || route.screen === 'playlist' || route.screen === 'song';

  const musicPtrLabels = useMemo(() => {
    const s = translations[language]?.settings || translations['pt-BR'].settings;
    return {
      pull: s.pullToRefreshPull || (language === 'en-US' ? 'Pull to refresh' : 'Puxe para atualizar'),
      release: s.pullToRefreshRelease || (language === 'en-US' ? 'Release to refresh' : 'Solte para atualizar'),
      refreshing: s.pullToRefreshRefreshing || (language === 'en-US' ? 'Refreshing...' : 'Atualizando...'),
    };
  }, [language]);

  const musicPtr = usePullToRefresh({
    enabled: !safeModeLocked && route.screen === 'home',
    boundaryRef: canvasRef,
    getScrollContainer: () => canvasRef.current,
    onRefresh: async () => {
      if (safeModeLocked) return;
      try {
        await useMusicStore.getState().hydrateOfflineLibrary?.();
      } catch {
        // Non-destructive best-effort refresh
      }
      if (typeof window !== 'undefined') {
        await new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          window.dispatchEvent(
            new CustomEvent('imagex:music-pull-refresh', {
              detail: { screen: route.screen, done },
            }),
          );
          window.setTimeout(done, 1200);
        });
      }
    },
    labels: musicPtrLabels,
  });

  if (safeModeLocked) {
    return (
      <div ref={shellRef} className="music-hub" data-music-screen="safe-mode-locked">
        <MusicMobileHeader
          route={{ screen: 'home' }}
          onNavigate={handleNavigate}
          onBack={handleBack}
          onOpenMobileMenu={onOpenMobileMenu}
        />
        <main
          className="flex-1 min-h-0 overflow-y-auto flex items-center justify-center px-4 py-6"
          style={{
            paddingTop: 'max(1.5rem, env(safe-area-inset-top, 0px))',
            paddingBottom: 'max(1.5rem, env(safe-area-inset-bottom, 0px))',
          }}
        >
          <MusicScreenState
            variant="locked"
            title={t.states.safeModeLockedTitle}
            description={t.states.safeModeLockedDesc}
            actionLabel={t.states.unlockSafeMode}
            onAction={() => {
              void useContentSafetyStore.getState().requestUnlock();
            }}
            secondaryActionLabel={t.states.openSafeModeSettings}
            onSecondaryAction={() => {
              useAppStore.getState().setSettingsFocusSection('safe-mode');
              useAppStore.getState().navigateToView('settings');
            }}
          />
        </main>
      </div>
    );
  }

  return (
    <div ref={shellRef} className="music-hub" data-music-screen={route.screen}>
      {!isCollectionDetail && (
        <MusicMobileHeader
          route={route}
          onNavigate={handleNavigate}
          onBack={handleBack}
          onOpenMobileMenu={onOpenMobileMenu}
          onOpenEqualizer={() => setEqOpen(true)}
        />
      )}

      <MusicTopBar
        route={route}
        searchQuery={searchQuery}
        onSearchQueryChange={handleSearchChange}
        onSearchSubmit={handleSearchSubmit}
        onNavigate={handleNavigate}
        onBack={handleBack}
        onForward={handleForward}
        onOpenEqualizer={() => setEqOpen(true)}
        onOpenShortcuts={() => setShortcutsOpen(true)}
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
        <MusicLibraryRail
          route={route}
          onNavigate={handleNavigate}
          forceCompact={autoCompactRail}
        />

        <div
          className="music-hub-viewport"
          data-collection-navbar={isCollectionDetail || undefined}
          style={{ '--music-collection-atmosphere': atmosphericHex || undefined } as React.CSSProperties}
        >
          <div className="music-compact-header-slot" />
          <PullToRefreshPill bindings={musicPtr} initialLabel={musicPtrLabels.pull} />
          <div ref={canvasRef} className="music-hub-canvas">
            {isCollectionDetail && (
              <div className="music-collection-navbar-anchor">
                <header
                  className="music-collection-navbar"
                  data-music-collection-navbar
                >
                  <button
                    type="button"
                    onClick={handleBack}
                    aria-label={t.back}
                    className="music-tier1 music-collection-navbar-button inline-flex w-11 h-11 items-center justify-center rounded-full"
                  >
                    <ArrowLeft size={20} />
                  </button>
                  <div className="music-collection-navbar-slot" />
                </header>
              </div>
            )}
            <div
              ref={homeKeepAliveRef}
              hidden={route.screen !== 'home'}
              aria-hidden={route.screen !== 'home' || undefined}
              className={`music-hub-canvas-content mx-auto w-full ${
                route.screen === 'home' ? 'music-screen-enter' : 'hidden'
              }`}
            >
              <MusicHome
                isActive={route.screen === 'home'}
                isOfflineShell={isOfflineShell}
                onNavigate={handleNavigate}
                onOpenSong={handleOpenSong}
                onOpenHomeCollection={handleOpenHomeCollection}
                onPlaySong={(s, q) => void handlePlaySong(s, q)}
                onOpenSongMenu={openSongMenu}
                onLanAuthRequired={handleLanAuthRequired}
              />
            </div>
            {route.screen !== 'home' && (
              <div key={route.screen} className="music-hub-canvas-content music-screen-enter mx-auto w-full">
                {renderScreen()}
              </div>
            )}
          </div>
        </div>

        <aside
          className="music-hub-context-panel"
          data-open={contextOpen ? 'true' : 'false'}
          aria-label={t.player.nowPlayingHeading}
        >
          <MusicContextPanel
            onNavigate={handleNavigate}
            onClose={() => setContextPanelOpen(false)}
            onOpenQueue={() => setNowPlayingOpen(true)}
          />
        </aside>
      </div>

      <MusicMobileNav
        route={route}
        onNavigate={handleNavigate}
        showOfflineStrip={showOfflineStrip && hasMobileBottomNav}
      />

      {/* Canonical Track Context Menu (§7.1) */}
      <MusicTrackMenu
        song={menuSong}
        playlistActions={trackMenu?.playlistActions}
        open={Boolean(menuSong)}
        isLiked={Boolean(menuSongRecId && likedTracks[menuSongRecId])}
        isOffline={Boolean(menuSongRecId && offlineIndex[menuSongRecId])}
        canReplaceOffline={menuSongCanReplaceOffline}
        offlineOnly={isOfflineShell || offlineModeManual}
        labels={{
          ...dt.menu,
          close: t.close,
          dragHandle: t.sheet.dragHandle,
        }}
        onClose={() => setTrackMenu(null)}
        onPlayNow={(s) => void handlePlaySong(s)}
        onPlayNext={(s) => {
          void ensureRecordingId(s).then((recId) => {
            playNextInQueue(songToQueueEntry(s, recId));
          });
        }}
        onAddToQueue={(s) => {
          void ensureRecordingId(s).then((recId) => {
            addToUserQueue(songToQueueEntry(s, recId));
          });
        }}
        onToggleLike={(s) => void handleToggleLikeSong(s)}
        onAddToPlaylist={(s) => {
          void ensureRecordingId(s).then((recId) => setAddToPlaylistRecIds([recId]));
        }}
        onGoToArtist={(s) => {
          const provider = s.ref.provider !== 'device' ? s.ref.provider : 'youtube_music';
          const credits = resolveSongArtistCredits(s.artists, s.featuring, savedArtists, provider).all;
          if (credits.length === 1) {
            navigateToMusicArtist(credits[0], {
              savedArtists,
              defaultProvider: provider,
              onNavigate: handleNavigate,
            });
          } else if (credits.length > 1) {
            setArtistPicker({ credits, provider });
          }
        }}
        onGoToAlbum={(s) => {
          if (s.album) {
            handleNavigate({
              screen: 'album',
              scope: s.album.provider === 'device' ? 'device' : 'remote',
              provider: s.album.provider === 'device' ? undefined : s.album.provider,
              id: s.album.id,
            });
          }
        }}
        onSaveOffline={(s) => void handleSaveSongOffline(s, undefined, true, null)}
        onReplaceOffline={
          menuSongRecId ? (s) => void handleReplaceOfflineSong(s) : undefined
        }
        onRemoveOffline={
          menuSongRecId ? () => void removeOffline(menuSongRecId) : undefined
        }
        onExportFile={(s) => void handleExportSong(s)}
        onShare={(s) =>
          setShareTarget({
            kindLabel: dt.kindLabels.song,
            title: s.version_tag ? `${s.title} (${s.version_tag})` : s.title,
            subtitle: s.artists.map((a) => a.name).join(', '),
            shareUrl:
              typeof window !== 'undefined'
                ? `${window.location.origin}/#/music-lab?screen=search&q=${encodeURIComponent(s.title)}`
                : '',
          })
        }
      />

      {/* Multi-Select Add to Playlist Modal (§5.6) */}
      <MusicAddToPlaylistModal
        open={addToPlaylistRecIds.length > 0}
        recordingIds={addToPlaylistRecIds}
        playlists={playlists}
        labels={{
          title: lt.addToPlaylistTitle,
          newPlaylist: lt.newPlaylist,
          done: lt.done,
          batchDuplicatesPrompt: lt.batchDuplicatesPrompt,
          skipDuplicates: lt.skipDuplicates,
          addAllAnyway: lt.addAllAnyway,
          tracksCount: t.rail.tracksCount,
          close: t.close,
          dragHandle: t.sheet.dragHandle,
        }}
        onClose={() => setAddToPlaylistRecIds([])}
        onQuickCreatePlaylist={(name) => createPlaylist(name)}
        onApply={async ({ addTo, removeFrom, skipDuplicates }) => {
          for (const plId of addTo) {
            const pl = useMusicStore.getState().playlists.find((p) => p.playlist_id === plId);
            const existing = new Set(pl?.entries.map((e) => e.recording_id) || []);
            for (const recId of addToPlaylistRecIds) {
              if (skipDuplicates && existing.has(recId)) continue;
              await addToPlaylist(plId, recId, null);
            }
          }
          if (addToPlaylistRecIds.length === 1) {
            const targetRecId = addToPlaylistRecIds[0];
            for (const plId of removeFrom) {
              const pl = useMusicStore.getState().playlists.find((p) => p.playlist_id === plId);
              const entry = pl?.entries.find((e) => e.recording_id === targetRecId);
              if (entry) await removeFromPlaylist(plId, entry.entry_id);
            }
          }
        }}
      />

      {/* Status Feedback Toast (e.g., offline audio replacement) */}
      {statusToast && !undoToast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed left-4 right-4 sm:left-auto sm:right-6 z-40 sm:max-w-sm rounded-xl bg-[var(--tl-surface-elevated,#151e30)] border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] shadow-2xl px-4 py-3 flex items-center justify-between gap-3"
          style={{ bottom: 'calc(var(--music-bottom-offset, 0px) + 16px)' }}
        >
          <span className="text-xs font-semibold text-[var(--tl-text-primary,#f1f5f9)]">
            {statusToast}
          </span>
        </div>
      )}

      {/* Universal 5s Undo Toast (§7.2) */}
      {undoToast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed left-4 right-4 sm:left-auto sm:right-6 z-40 sm:max-w-sm rounded-xl bg-[var(--tl-surface-elevated,#151e30)] border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] shadow-2xl px-4 py-3 flex items-center justify-between gap-3"
          style={{ bottom: 'calc(var(--music-bottom-offset, 0px) + 16px)' }}
        >
          <span className="text-xs font-semibold text-[var(--tl-text-primary,#f1f5f9)]">
            {undoToast.message}
          </span>
          <button
            type="button"
            onClick={() => {
              const fn = undoToast.onUndo;
              setUndoToast(null);
              fn();
            }}
            className="text-xs font-extrabold text-[var(--music-accent-strong)] hover:underline shrink-0"
          >
            {lt.undo}
          </button>
        </div>
      )}

      {/* LAN Pairing Sheet on 401 lan_token_required (§7.2) */}
      <MusicBottomSheet
        open={showLanSheet}
        onClose={() => {
          setLocalLanPrompt(false);
          onDismissLanPairing?.();
        }}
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
                setLocalLanPrompt(false);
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

      {/* Equalizer Modal (`E` shortcut & Avatar Menu — Phase 9 / U5) */}
      <MusicEqualizer open={eqOpen && !safeModeLocked} onClose={() => setEqOpen(false)} />

      {/* Keyboard Shortcuts Reference Dialog (`?` — Phase 9 / U5) */}
      <MusicShortcutsDialog
        open={shortcutsOpen && !safeModeLocked}
        onClose={() => setShortcutsOpen(false)}
      />

      {/* Immersive Lyrics Stage (`Shift+L` — Phase 11 / U7) */}
      <MusicLyricsView
        immersive
        open={immersiveLyricsOpen && !safeModeLocked}
        onClose={() => setImmersiveLyricsOpen(false)}
      />

      {/* Local PNG Share Card Dialog (Phase 13 / U9) */}
      <MusicShareDialog
        open={Boolean(shareTarget) && !safeModeLocked}
        target={shareTarget}
        onClose={() => setShareTarget(null)}
      />

      {/* Multi-Artist Picker from Track Menu */}
      <MusicArtistPickerSheet
        artists={safeModeLocked ? null : artistPicker?.credits ?? null}
        defaultProvider={artistPicker?.provider || 'youtube_music'}
        onClose={() => setArtistPicker(null)}
        onNavigate={handleNavigate}
      />

      {/* Subtle blended bottom offline strip (desktop / tablet / short landscape) */}
      {showOfflineStrip && !hasMobileBottomNav && (
        <div
          role="status"
          aria-live="polite"
          data-testid="music-offline-strip"
          className="fixed inset-x-0 bottom-0 z-40 pointer-events-none flex items-center justify-center px-4 pt-1 pb-[max(4px,env(safe-area-inset-bottom,0px))]"
          style={{
            background: 'var(--music-surface-glass, var(--tl-surface-glass, var(--tl-bg, #0b0f19)))',
            backdropFilter: 'blur(16px)',
            WebkitBackdropFilter: 'blur(16px)',
          }}
        >
          <span className="music-hub-mobile-nav-offline-text">
            {t.player.offlineStatusStrip}
          </span>
        </div>
      )}
    </div>
  );
};
