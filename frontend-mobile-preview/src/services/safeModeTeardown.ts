import { clearAllMediaSessions } from '../components/video-player/engine/useMediaSession';
import { clearSessionBufferedRanges } from '../components/video-player/engine/sessionBufferTracker';
import { clearTimelineCatalog, setSafeModeCatalogLocked } from './timelineCatalogCache';
import { clearConnectorSessionCache } from './connectorSessionCache';
import { MUSIC_MEDIA_SESSION_OWNER_ID } from './musicPlaybackSession';
import { runMusicSafetyTeardown, unlockMusicSafetySession } from './musicSafetySession';
import { runTimelineSafetyRehydrate, runTimelineSafetyTeardown } from './timelineSafetySync';
import { suspendNsfwOfflinePhotoSaves } from './photoOfflineDb';
import { teardownOfflineWatchMetaRuntime } from './offlineWatchMetaDb';
import { abortAllOfflineWatchMetaFetches } from './timelinePlaylistOffline';
import { useAppStore } from '../store/useAppStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../store/useContentSafetyStore';
import { useMiniPlayerStore } from '../store/useMiniPlayerStore';
import { usePersistentPlayerStore } from '../store/usePersistentPlayerStore';
import { useProfileHubStore } from '../store/useProfileHubStore';
import { useProfileDirectoryLibraryStore } from '../store/useProfileDirectoryLibraryStore';
import { useProfileHubLibraryStore } from '../store/useProfileHubLibraryStore';
import { useProfileTimelineStore } from '../store/useProfileTimelineStore';
import { useProfileAvatarStore } from '../store/useProfileAvatarStore';
import { useProfileDirectoryStore } from '../store/useProfileDirectoryStore';
import { useProfileHubExecutionStore } from '../store/useProfileHubExecutionStore';
import { useSavedDirectoriesStore } from '../store/useSavedDirectoriesStore';

const TRANSIENT_LOCAL_KEYS = [
  'imagex_profile_history_v1',
  'imagex_profile_hub_library_v1',
  'imagex_web_scraper_draft',
  'imagex_multi_album_state',
  'imagex_profile_favorites_v1',
  'imagex_saved_directories_v1',
  'imagex_profile_avatar_cache_v1',
  'imagex_timeline_interactions_v1',
  'imagex_favorite_albums',
  'imagex_favorite_images',
  'app_custom_album_folders_cache',
  'imagex_active_album',
];

function clearTransientLocalStorage(): void {
  if (typeof localStorage === 'undefined') return;
  for (const key of TRANSIENT_LOCAL_KEYS) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore storage access failures
    }
  }
}

function scrubLocationHash(scrubMusicLab: boolean): void {
  if (typeof window === 'undefined' || !window.location || !window.history) return;
  const h = String(window.location.hash || '');
  if (
    h.includes('album-detail') ||
    h.includes('profile-hub') ||
    h.includes('timeline-') ||
    h.includes('domain-patterns') ||
    (scrubMusicLab && h.includes('music-lab'))
  ) {
    try {
      window.history.replaceState(null, '', '#/home');
    } catch {
      // Ignore history restrictions
    }
  }
}

export interface TeardownOptions {
  blockedAlbumIds?: string[];
  blockedVideoIds?: string[];
  preserveSafeView?: boolean;
  skipBackendResync?: boolean;
}

let activeTeardown: Promise<void> | null = null;

export async function runSafeModeTeardown(options?: TeardownOptions): Promise<void> {
  if (activeTeardown && !options?.blockedAlbumIds?.length && !options?.blockedVideoIds?.length) {
    return activeTeardown;
  }

  const run = (async () => {
    const musicLocked = selectIsMusicLockedBySafeMode(useContentSafetyStore.getState());
    (globalThis as any).__imagexSafeModeLocked = true;
    setSafeModeCatalogLocked(true);
    if (musicLocked) {
      runMusicSafetyTeardown();
    }
    runTimelineSafetyTeardown();
    suspendNsfwOfflinePhotoSaves();
    abortAllOfflineWatchMetaFetches();
    teardownOfflineWatchMetaRuntime();

    // 1. OS Media Session, RAM buffer range tracker & active hardware player metadata
    clearSessionBufferedRanges();
    clearAllMediaSessions(
      musicLocked ? undefined : { preserveOwnerIds: new Set([MUSIC_MEDIA_SESSION_OWNER_ID]) },
    );

    // 2. Dismiss floating mini-player & persistent player slots
    try {
      useMiniPlayerStore.getState().dismissMiniPlayer?.();
      useMiniPlayerStore.setState({
        activeSession: null,
        pendingExpandHandoff: null,
        queue: [],
        activeWatchVideoId: null,
      });
    } catch {}

    try {
      const pStore = usePersistentPlayerStore.getState();
      pStore.setModalSlot?.(null);
      pStore.setWatchSlot?.(null);
      pStore.setMiniSlot?.(null);
      pStore.setPendingFlipRect?.(null);
      pStore.setActiveSourceKey?.('');
    } catch {}

    // 3. Close modals, drawers, filter tabs/notifications/logs/chat, clear transient drafts
    try {
      useAppStore.getState().applySafeModePrivacyFilter?.({
        blockedAlbumIds: options?.blockedAlbumIds,
        blockedVideoIds: options?.blockedVideoIds,
        preserveSafeView: options?.preserveSafeView,
      });
    } catch {}

    // 4. Scrub sensitive URL hash
    scrubLocationHash(musicLocked);

    // 5. Reset Profile Hub / Timeline / Directory / Execution / Avatar stores in RAM
    try {
      useProfileTimelineStore.getState().resetForSafeMode?.();
      useProfileTimelineStore.setState({ pendingTimelineDeepLink: null });
    } catch {}

    try {
      useProfileHubStore.setState({
        pendingProfileOpenUrl: null,
        activeProfileKey: null,
        profiles: {},
        aliases: {},
        openProfileTabs: [],
        route: null,
        routeToken: null,
        reviewEntries: {},
        favoriteVideos: [],
        favoriteVideoIds: [],
      });
    } catch {}

    try {
      useProfileDirectoryStore.setState({ directories: {} });
    } catch {}

    try {
      useProfileDirectoryLibraryStore.setState({ history: [], favorites: [], contexts: {} });
    } catch {}

    try {
      useProfileHubLibraryStore.getState().closePlaylistModal?.();
      useProfileHubLibraryStore.setState({ history: [], liked: [], favorites: [], playlists: [], hydrated: false });
    } catch {}

    try {
      useSavedDirectoriesStore.setState({ items: [] });
    } catch {}

    try {
      useProfileAvatarStore.getState().clear?.();
    } catch {}

    try {
      useProfileHubExecutionStore.setState({ draft: null, batch: null, retryDraft: null, lastId: null, error: '' });
    } catch {}

    // 6. Wipe browser-side transient caches, IndexedDB catalog snapshot, & Chrome extension cache
    clearTransientLocalStorage();
    await Promise.allSettled([clearTimelineCatalog(), clearConnectorSessionCache()]);

    // 7. Re-sync ONLY filtered SFW state from backend if online
    if (!options?.skipBackendResync) {
      try {
        await Promise.allSettled([
          useAppStore.getState().syncBackendData?.(),
          useProfileHubLibraryStore.getState().hydrateLibrary?.(true),
          useProfileDirectoryLibraryStore.getState().initSync?.(),
          useSavedDirectoriesStore.getState().initSync?.(),
        ]);
        await useProfileTimelineStore.getState().loadIntegratedSources?.();
        await useProfileTimelineStore.getState().hydrateBrowseCapabilities?.(true);
        await useProfileTimelineStore.getState().loadTimelineData?.();
      } catch {}
    }

    if ((globalThis as any).__imagexSafeModeLocked) {
      clearTransientLocalStorage();
    }
  })();

  activeTeardown = run.finally(() => {
    if (activeTeardown === run) activeTeardown = null;
  });
  return activeTeardown;
}

export async function runSafeModeRehydrate(): Promise<void> {
  (globalThis as any).__imagexSafeModeLocked = false;
  setSafeModeCatalogLocked(false);
  unlockMusicSafetySession();
  try {
    useAppStore.getState().restoreSafeAiChatMedia?.();
  } catch {}
  try {
    await Promise.allSettled([
      useAppStore.getState().syncBackendData?.(),
      useProfileHubLibraryStore.getState().hydrateLibrary?.(true),
      useProfileDirectoryLibraryStore.getState().initSync?.(),
      useSavedDirectoriesStore.getState().initSync?.(),
    ]);
  } catch {}
  try {
    await runTimelineSafetyRehydrate();
  } catch {}
}
