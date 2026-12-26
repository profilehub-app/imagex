import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ArrowLeft,
  Bookmark,
  Check,
  CheckSquare,
  Clock,
  Download,
  ExternalLink,
  Film,
  FolderInput,
  HardDriveDownload,
  Heart,
  History,
  Images,
  ListPlus,
  ListVideo,
  Loader2,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Search,
  SkipBack,
  SkipForward,
  Sparkles,
  Square,
  ThumbsUp,
  Trash2,
  UserRound,
  X,
} from 'lucide-react';
import { Language } from '../../../types';
import { NotificationBellButton } from '../../common/NotificationBellButton';
import { useAppStore } from '../../../store/useAppStore';
import {
  CreatorWatchReturnTarget,
  useProfileTimelineStore,
} from '../../../store/useProfileTimelineStore';
import { useProfileHubLibraryStore } from '../../../store/useProfileHubLibraryStore';
import { useContentSafetyStore } from '../../../store/useContentSafetyStore';
import { useMiniPlayerStore } from '../../../store/useMiniPlayerStore';
import {
  releaseOfflineBlobUrl,
  retainOfflineBlobUrl,
} from '../../../services/offlineBlobUrlRegistry';
import { translations } from '../../../i18n/translations';
import { handleProxiedImageError } from '../../../services/profileHubImageFallback';
import {
  FavoritesMediaFilter,
  LibraryMediaItem,
  LibraryPlaylist,
  filterLibraryFavoritesByKind,
  libraryItemToTimelinePost,
} from '../../../services/profileHubLibraryModel';
import { TimelineWatchSession, TimelineWatchView } from '../timeline/TimelineWatchView';
import { TimelineSaveVideoButton } from '../timeline/TimelineSaveVideoButton';
import { TimelineLightboxState } from '../timeline/timelineModel';
import { PhotoLightboxModal } from '../timeline/PhotoLightboxModal';
import { SourceAvatar } from '../common/SourceAvatar';
import { SafeModeToggleButton } from '../../common/SafeModeToggleButton';
import { ContentSafetyBadge, ContentSafetyMenuItem } from '../../common/ContentSafetyMenuItem';
import { useProfileAvatarStore } from '../../../store/useProfileAvatarStore';
import { fetchAlbumPhotos } from '../../../services/profileHubApi';
import {
  type BatchOfflineProgress,
  getOfflineAvatarUrlSync,
  getOfflineTimelineVideoIds,
  getOfflineWatchMetaSummarySync,
  getOfflineWatchMetaSummaryVersion,
  getPendingPlaylistOfflineQueues,
  hydrateOfflineTimelineThumbnails,
  hydrateOfflineWatchMetaSummaries,
  isTimelinePlaylistSaveableItem,
  loadOfflineWatchMetaFull,
  removeTimelineItemOffline,
  retryFailedPlaylistOffline,
  saveTimelineItemOffline,
  saveTimelinePlaylistOffline,
  scheduleOfflineWatchMetaBackfill,
  subscribeOfflineWatchMetaSummaries,
  TIMELINE_PLAYLIST_OFFLINE_CHANGED_EVENT,
  timelineOfflineVideoId,
} from '../../../services/timelinePlaylistOffline';
import {
  OfflineVideoPausedError,
  VIDEO_OFFLINE_CHANGED_EVENT,
  getOfflineVideoBlobs,
} from '../../../services/videoOfflineDb';
import { OfflineVideoQualityDialog } from '../../common/OfflineVideoQualityDialog';
import { MusicActionMenu, MusicActionMenuItem } from '../../music/hub/parts/MusicActionMenu';
import '../../music/music-hub.css';
import type { OfflineVideoQuality } from '../../../types';

export type ProfileHubLibraryMode = 'history' | 'playlists' | 'favorites' | 'liked';

type OfflineQualityPromptState =
  | { mode: 'batch'; playlist: LibraryPlaylist; subsetItems?: LibraryMediaItem[] }
  | { mode: 'single'; playlist: LibraryPlaylist; item: LibraryMediaItem };

const LIBRARY_VIEW_BY_MODE: Record<ProfileHubLibraryMode, CreatorWatchReturnTarget['viewId']> = {
  history: 'timeline-history',
  playlists: 'timeline-playlists',
  favorites: 'timeline-favorites',
  liked: 'timeline-liked',
};

interface ProfileHubLibraryViewProps {
  mode: ProfileHubLibraryMode;
  onOpenMobileMenu?: () => void;
}

function formatActionTimestamp(ms: number | undefined, language: Language): string {
  if (!ms || !Number.isFinite(ms)) return '';
  const diffSec = Math.round((ms - Date.now()) / 1000);
  const absSec = Math.abs(diffSec);
  if (typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function') {
    const rtf = new Intl.RelativeTimeFormat(language, { numeric: 'auto' });
    if (absSec < 60) return rtf.format(diffSec, 'second');
    if (absSec < 3600) return rtf.format(Math.round(diffSec / 60), 'minute');
    if (absSec < 86400) return rtf.format(Math.round(diffSec / 3600), 'hour');
    if (absSec < 2592000) return rtf.format(Math.round(diffSec / 86400), 'day');
  }
  return new Intl.DateTimeFormat(language, { dateStyle: 'medium' }).format(new Date(ms));
}

function matchesSearch(item: LibraryMediaItem, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const fields = [
    item.title,
    item.creatorName,
    item.creatorHandle,
    item.platform,
    ...(item.tags || []),
  ];
  return fields.some((field) => field && field.toLowerCase().includes(normalizedQuery));
}

export const ProfileHubLibraryView: React.FC<ProfileHubLibraryViewProps> = ({
  mode,
  onOpenMobileMenu,
}) => {
  const language = useAppStore((state) => state.settings.language);
  const defaultOfflineQuality = useAppStore((state) =>
    state.settings.offlineVideoQuality && state.settings.offlineVideoQuality !== 'auto'
      ? state.settings.offlineVideoQuality
      : '1080',
  );
  const updateSettings = useAppStore((state) => state.updateSettings);
  const isEn = language === 'en-US';
  const navigateToView = useAppStore((state) => state.navigateToView);
  const addNotification = useAppStore((state) => state.addNotification);
  const setNotificationDrawerOpen = useAppStore((state) => state.setNotificationDrawerOpen);
  const unreadCount = useAppStore((state) => state.notifications.filter((n) => !n.isRead).length);

  const t = translations[language].profileHubLibrary;
  const sidebarT = translations[language].sidebar;

  const history = useProfileHubLibraryStore((state) => state.history);
  const liked = useProfileHubLibraryStore((state) => state.liked);
  const favorites = useProfileHubLibraryStore((state) => state.favorites);
  const playlists = useProfileHubLibraryStore((state) => state.playlists);
  const hydrateLibrary = useProfileHubLibraryStore((state) => state.hydrateLibrary);
  const removeHistoryItem = useProfileHubLibraryStore((state) => state.removeHistoryItem);
  const clearHistory = useProfileHubLibraryStore((state) => state.clearHistory);
  const setLikedItem = useProfileHubLibraryStore((state) => state.setLikedItem);
  const setFavoriteItem = useProfileHubLibraryStore((state) => state.setFavoriteItem);
  const createPlaylist = useProfileHubLibraryStore((state) => state.createPlaylist);
  const renamePlaylist = useProfileHubLibraryStore((state) => state.renamePlaylist);
  const deletePlaylist = useProfileHubLibraryStore((state) => state.deletePlaylist);
  const setPlaylistItem = useProfileHubLibraryStore((state) => state.setPlaylistItem);
  const batchRemovePlaylistItems = useProfileHubLibraryStore((state) => state.batchRemovePlaylistItems);
  const batchMovePlaylistItems = useProfileHubLibraryStore((state) => state.batchMovePlaylistItems);
  const openPlaylistModal = useProfileHubLibraryStore((state) => state.openPlaylistModal);

  const setPendingCreatorProfileUrl = useProfileTimelineStore((state) => state.setPendingCreatorProfileUrl);
  const pendingLibraryWatchRestore = useProfileTimelineStore((state) => state.pendingLibraryWatchRestore);
  const setPendingLibraryWatchRestore = useProfileTimelineStore((state) => state.setPendingLibraryWatchRestore);
  const clearPendingLibraryWatchRestore = useProfileTimelineStore((state) => state.clearPendingLibraryWatchRestore);
  const safeModeEnabled = useContentSafetyStore((state) => state.enabled);

  const [searchQuery, setSearchQuery] = useState('');
  const [favoriteFilter, setFavoriteFilter] = useState<FavoritesMediaFilter>('all');
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);

  // Playlists sub-navigation state
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [creatingPlaylist, setCreatingPlaylist] = useState(false);
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [newPlaylistDesc, setNewPlaylistDesc] = useState('');
  const [editingPlaylistId, setEditingPlaylistId] = useState<string | null>(null);
  const [editPlaylistName, setEditPlaylistName] = useState('');
  const [editPlaylistDesc, setEditPlaylistDesc] = useState('');
  const [confirmDeletePlaylistId, setConfirmDeletePlaylistId] = useState<string | null>(null);

  // Offline playlist saving state
  const [offlineVideoIds, setOfflineVideoIds] = useState<Set<string>>(() => new Set());
  const [offlineThumbUrls, setOfflineThumbUrls] = useState<Record<string, string>>({});
  const [offlineBatchProgress, setOfflineBatchProgress] = useState<BatchOfflineProgress | null>(null);
  const [failedQueueCounts, setFailedQueueCounts] = useState<Record<string, number>>({});
  const [offlineQualityPrompt, setOfflineQualityPrompt] = useState<OfflineQualityPromptState | null>(null);
  const [savingOfflineProgress, setSavingOfflineProgress] = useState<Record<string, number>>({});
  const [removingOfflineIds, setRemovingOfflineIds] = useState<Set<string>>(() => new Set());
  const [isBrowserOnline, setIsBrowserOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
  );
  const offlineAbortRef = useRef<AbortController | null>(null);
  const savingOfflineIdsRef = useRef<Set<string>>(new Set());
  const removingOfflineIdsRef = useRef<Set<string>>(new Set());
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleOnline = () => setIsBrowserOnline(true);
    const handleOffline = () => setIsBrowserOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Hydrate locally cached thumbnail blob URLs so offline playlist covers/cards render without Wi-Fi
  useEffect(() => {
    if (offlineVideoIds.size === 0) {
      setOfflineThumbUrls({});
      return;
    }
    let active = true;
    let revokeFn: (() => void) | null = null;
    const idsList = Array.from(offlineVideoIds);
    void hydrateOfflineWatchMetaSummaries(idsList, 'library-list').catch(() => undefined);
    void hydrateOfflineTimelineThumbnails(idsList)
      .then(({ urls, revokeAll }) => {
        if (!active) {
          revokeAll();
          return;
        }
        revokeFn = revokeAll;
        setOfflineThumbUrls(urls);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      revokeFn?.();
    };
  }, [offlineVideoIds]);

  // Subscribe to sync summary updates so list avatars/creators update without per-row IDB reads.
  useSyncExternalStore(
    subscribeOfflineWatchMetaSummaries,
    getOfflineWatchMetaSummaryVersion,
    getOfflineWatchMetaSummaryVersion,
  );

  // Multi-select mode state (playlists detail)
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [moveModalOpen, setMoveModalOpen] = useState(false);
  const [moveNewPlaylistName, setMoveNewPlaylistName] = useState('');
  const [autoAdvancePlaylist, setAutoAdvancePlaylist] = useState(true);
  const [refreshingOfflineMeta, setRefreshingOfflineMeta] = useState(false);

  const syncFailedQueueCounts = () => {
    try {
      const nextCounts: Record<string, number> = {};
      for (const entry of getPendingPlaylistOfflineQueues()) {
        const failedCount = entry.items.filter((it) => it.status === 'failed').length;
        if (failedCount > 0) nextCounts[entry.playlistId] = failedCount;
      }
      setFailedQueueCounts(nextCounts);
    } catch {
      // Ignore storage read errors.
    }
  };

  useEffect(() => {
    let active = true;
    const refresh = () => {
      void getOfflineTimelineVideoIds()
        .then((ids) => {
          if (active) setOfflineVideoIds(ids);
        })
        .catch(() => undefined);
      if (active) syncFailedQueueCounts();
    };
    refresh();
    window.addEventListener(TIMELINE_PLAYLIST_OFFLINE_CHANGED_EVENT, refresh);
    window.addEventListener(VIDEO_OFFLINE_CHANGED_EVENT, refresh);
    return () => {
      active = false;
      window.removeEventListener(TIMELINE_PLAYLIST_OFFLINE_CHANGED_EVENT, refresh);
      window.removeEventListener(VIDEO_OFFLINE_CHANGED_EVENT, refresh);
    };
  }, []);

  useEffect(() => {
    // Clear selection when leaving a playlist or switching tabs
    setSelectionMode(false);
    setSelectedKeys(new Set());
    setMoveModalOpen(false);
    setOfflineQualityPrompt(null);
  }, [selectedPlaylistId, mode]);

  // Inline playback (Watch View + Album Lightbox)
  const [watchSession, setWatchSession] = useState<TimelineWatchSession | null>(null);
  const [watchPlaylistContext, setWatchPlaylistContext] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<TimelineLightboxState>({
    isOpen: false,
    images: [],
    items: [],
    currentIndex: 0,
    title: '',
    albumUrl: undefined,
    isLoadingAlbum: false,
  });

  useEffect(() => {
    void hydrateLibrary(true);
  }, [hydrateLibrary, mode]);

  useEffect(() => {
    if (!safeModeEnabled) return;
    setWatchSession(null);
    setWatchPlaylistContext(null);
    setLightbox({
      isOpen: false,
      images: [],
      items: [],
      currentIndex: 0,
      title: '',
      albumUrl: undefined,
      isLoadingAlbum: false,
    });
    setSelectedPlaylistId(null);
    setEditingPlaylistId(null);
    setConfirmDeletePlaylistId(null);
    setSearchQuery('');
    setOfflineQualityPrompt(null);
  }, [safeModeEnabled]);

  useEffect(() => {
    setWatchSession(null);
    setWatchPlaylistContext(null);
    setConfirmClearHistory(false);
    setConfirmDeletePlaylistId(null);
    setEditingPlaylistId(null);
    setOfflineQualityPrompt(null);
    if (mode !== 'playlists') {
      setSelectedPlaylistId(null);
    }
  }, [mode]);

  useEffect(() => {
    if (!pendingLibraryWatchRestore) return;
    if (pendingLibraryWatchRestore.viewId !== LIBRARY_VIEW_BY_MODE[mode]) return;
    if (pendingLibraryWatchRestore.playlistId && mode === 'playlists') {
      setSelectedPlaylistId(pendingLibraryWatchRestore.playlistId);
    }
    if (pendingLibraryWatchRestore.watchSession) {
      setWatchPlaylistContext(pendingLibraryWatchRestore.playlistId);
      setWatchSession(pendingLibraryWatchRestore.watchSession);
    }
    clearPendingLibraryWatchRestore();
  }, [pendingLibraryWatchRestore, mode, clearPendingLibraryWatchRestore]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const selectedPlaylist = useMemo<LibraryPlaylist | null>(
    () => (selectedPlaylistId ? playlists.find((pl) => pl.id === selectedPlaylistId) || null : null),
    [playlists, selectedPlaylistId]
  );

  const displayedItems = useMemo(() => {
    if (mode === 'history') {
      return history.filter((item) => matchesSearch(item, normalizedQuery));
    }
    if (mode === 'liked') {
      return liked.filter((item) => matchesSearch(item, normalizedQuery));
    }
    if (mode === 'favorites') {
      return filterLibraryFavoritesByKind(favorites, favoriteFilter).filter((item) =>
        matchesSearch(item, normalizedQuery)
      );
    }
    if (mode === 'playlists' && selectedPlaylist) {
      return selectedPlaylist.items.filter((item) => matchesSearch(item, normalizedQuery));
    }
    return [];
  }, [mode, history, liked, favorites, favoriteFilter, selectedPlaylist, normalizedQuery]);

  const filteredPlaylists = useMemo(() => {
    if (mode !== 'playlists' || selectedPlaylist) return [];
    if (!normalizedQuery) return playlists;
    return playlists.filter(
      (pl) =>
        pl.name.toLowerCase().includes(normalizedQuery) ||
        pl.description.toLowerCase().includes(normalizedQuery)
    );
  }, [mode, selectedPlaylist, playlists, normalizedQuery]);

  const offlinePlayUrlRef = useRef<string | null>(null);
  const openWatchSeqRef = useRef(0);
  const revokeOfflinePlayUrl = () => {
    if (offlinePlayUrlRef.current) {
      const prevUrl = offlinePlayUrlRef.current;
      offlinePlayUrlRef.current = null;
      releaseOfflineBlobUrl(prevUrl, 'library-watch', { deferMs: 80 });
    }
  };
  useEffect(() => () => {
    openWatchSeqRef.current += 1;
    revokeOfflinePlayUrl();
  }, []);

  const handleOpenWatch = (item: LibraryMediaItem, playlistId: string | null = null) => {
    const seq = ++openWatchSeqRef.current;
    const post = libraryItemToTimelinePost(item);
    setWatchPlaylistContext(playlistId);
    const offlineId = isTimelinePlaylistSaveableItem(item) ? timelineOfflineVideoId(item) : null;
    if (offlineId && offlineVideoIds.has(offlineId)) {
      const miniSession = useMiniPlayerStore.getState().activeSession;
      const reusableMiniBlobUrl =
        miniSession?.source?.isOfflineLocal &&
        miniSession?.source?.offlineVideoId === offlineId &&
        typeof miniSession.source.streamUrl === 'string' &&
        miniSession.source.streamUrl.toLowerCase().startsWith('blob:')
          ? miniSession.source.streamUrl
          : null;
      if (reusableMiniBlobUrl) {
        if (offlinePlayUrlRef.current && offlinePlayUrlRef.current !== reusableMiniBlobUrl) {
          revokeOfflinePlayUrl();
        }
        retainOfflineBlobUrl(reusableMiniBlobUrl, 'library-watch');
        offlinePlayUrlRef.current = reusableMiniBlobUrl;
        void loadOfflineWatchMetaFull(offlineId, item.sourceUrl, 'library-watch')
          .catch(() => null)
          .then((hydratedMeta) => {
            if (openWatchSeqRef.current !== seq) return;
            const watchMeta = hydratedMeta?.meta ?? null;
            setWatchSession({
              post: {
                ...post,
                isOfflineLocal: true,
                offlineVideoId: offlineId,
                videoUrl: reusableMiniBlobUrl,
                thumbnail: offlineThumbUrls[offlineId] || post.thumbnail,
                creatorName: watchMeta?.creatorName || post.creatorName,
                creatorAvatar: hydratedMeta?.creatorAvatarUrl || post.creatorAvatar,
                masterHlsUrl: undefined,
                qualities: [],
              },
              handoff: { currentTime: miniSession?.handoff?.currentTime ?? 0, isMuted: miniSession?.handoff?.isMuted ?? false, isPlaying: true },
              authorUrl: watchMeta?.creatorUrl || watchMeta?.details?.author_url || item.creatorUrl || undefined,
              initialOfflineWatchMeta: hydratedMeta,
            });
          });
        return;
      }
      void Promise.all([
        getOfflineVideoBlobs(offlineId),
        loadOfflineWatchMetaFull(offlineId, item.sourceUrl, 'library-watch').catch(() => null),
      ])
        .then(([blobs, hydratedMeta]) => {
          if (openWatchSeqRef.current !== seq) return;
          if (blobs?.video) {
            const blobUrl = URL.createObjectURL(blobs.video);
            if (openWatchSeqRef.current !== seq) {
              try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
              return;
            }
            retainOfflineBlobUrl(blobUrl, 'library-watch');
            revokeOfflinePlayUrl();
            offlinePlayUrlRef.current = blobUrl;
            const watchMeta = hydratedMeta?.meta ?? null;
            const offlinePost = {
              ...post,
              isOfflineLocal: true,
              offlineVideoId: offlineId,
              videoUrl: blobUrl,
              thumbnail: offlineThumbUrls[offlineId] || post.thumbnail,
              creatorName: watchMeta?.creatorName || post.creatorName,
              creatorAvatar: hydratedMeta?.creatorAvatarUrl || post.creatorAvatar,
              masterHlsUrl: undefined,
              qualities: [],
            };
            setWatchSession({
              post: offlinePost,
              handoff: { currentTime: 0, isMuted: false, isPlaying: true },
              authorUrl: watchMeta?.creatorUrl || watchMeta?.details?.author_url || item.creatorUrl || undefined,
              initialOfflineWatchMeta: hydratedMeta,
            });
            return;
          }
          setWatchSession({
            post,
            handoff: { currentTime: 0, isMuted: false, isPlaying: true },
            authorUrl: item.creatorUrl || undefined,
          });
        })
        .catch(() => {
          setWatchSession({
            post,
            handoff: { currentTime: 0, isMuted: false, isPlaying: true },
            authorUrl: item.creatorUrl || undefined,
          });
        });
      return;
    }
    revokeOfflinePlayUrl();
    setWatchSession({
      post,
      handoff: { currentTime: 0, isMuted: false, isPlaying: true },
      authorUrl: item.creatorUrl || undefined,
    });
  };

  const handleOpenAlbum = async (item: LibraryMediaItem) => {
    const initialImages = item.photos && item.photos.length > 0 ? item.photos : item.thumbnailUrl ? [item.thumbnailUrl] : [];
    setLightbox({
      isOpen: true,
      images: initialImages,
      items: initialImages.map((url) => ({ url, thumbnailUrl: url })),
      currentIndex: 0,
      title: item.title || t.unknownTitle,
      albumUrl: item.sourceUrl,
      isLoadingAlbum: Boolean(item.sourceUrl && initialImages.length <= 1),
    });
    if (item.sourceUrl) {
      try {
        const res = await fetchAlbumPhotos(item.sourceUrl);
        if (Array.isArray(res.photos) && res.photos.length > 0) {
          const resolvedItems = res.photos
            .map((photo) => {
              const url = photo.originalUrl || photo.thumbnailUrl || '';
              if (!url) return null;
              return {
                url,
                thumbnailUrl: photo.thumbnailUrl,
                pageUrl: photo.pageUrl,
              };
            })
            .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
          if (resolvedItems.length > 0) {
            setLightbox((prev) => ({
              ...prev,
              images: resolvedItems.map((entry) => entry.url),
              items: resolvedItems,
              isLoadingAlbum: false,
            }));
            return;
          }
        }
      } catch {
        // Keep available cover image on fetch failure.
      }
      setLightbox((prev) => ({ ...prev, isLoadingAlbum: false }));
    }
  };

  const handleActivateItem = (item: LibraryMediaItem, playlistId: string | null = null) => {
    if (item.kind === 'album') {
      void handleOpenAlbum(item);
      return;
    }
    if (item.kind === 'playlist') {
      if (item.creatorUrl) {
        setPendingCreatorProfileUrl(item.creatorUrl);
        navigateToView('timeline-preview');
        return;
      }
      if (item.sourceUrl) {
        window.open(item.sourceUrl, '_blank', 'noopener,noreferrer');
      }
      return;
    }
    handleOpenWatch(item, playlistId);
  };

  const handleOpenCreator = (creatorUrl: string, seed?: { name?: string; avatar?: string | null }) => {
    const isDesktopViewport = typeof window !== 'undefined' && window.innerWidth >= 768;
    const returnTarget: CreatorWatchReturnTarget = {
      viewId: LIBRARY_VIEW_BY_MODE[mode],
      watchSession,
      playlistId: selectedPlaylistId || watchPlaylistContext || null,
      preferDesktopPreview: isDesktopViewport,
    };
    setWatchSession(null);
    setPendingCreatorProfileUrl(creatorUrl, seed || null, returnTarget);
    navigateToView('timeline-preview');
  };

  const handleCreatePlaylist = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = newPlaylistName.trim();
    if (!trimmed) return;
    const created = await createPlaylist(trimmed, newPlaylistDesc.trim());
    if (created) {
      addNotification({
        type: 'success',
        title: created.name,
        message: t.playlistCreatedToast.replace('{name}', created.name),
      });
      setNewPlaylistName('');
      setNewPlaylistDesc('');
      setCreatingPlaylist(false);
    }
  };

  const handleSaveRename = async (event: React.FormEvent, playlistId: string) => {
    event.preventDefault();
    const trimmed = editPlaylistName.trim();
    if (!trimmed) return;
    await renamePlaylist(playlistId, trimmed, editPlaylistDesc.trim());
    setEditingPlaylistId(null);
  };

  const handleConfirmDeletePlaylist = async (playlistId: string) => {
    await deletePlaylist(playlistId);
    setConfirmDeletePlaylistId(null);
    if (selectedPlaylistId === playlistId) {
      setSelectedPlaylistId(null);
    }
    addNotification({
      type: 'info',
      title: sidebarT.hubPlaylists,
      message: t.playlistDeletedToast,
    });
  };

  const headerMeta: Record<ProfileHubLibraryMode, { title: string; subtitle: string; icon: React.ReactNode; count: number }> = {
    history: {
      title: t.historyTitle,
      subtitle: t.historySubtitle,
      icon: <History className="w-5 h-5 text-[var(--tl-accent-text)] shrink-0" />,
      count: history.length,
    },
    playlists: {
      title: selectedPlaylist ? selectedPlaylist.name : t.playlistsTitle,
      subtitle: selectedPlaylist
        ? (selectedPlaylist.description || t.playlistsSubtitle)
        : t.playlistsSubtitle,
      icon: <ListVideo className="w-5 h-5 text-[var(--tl-accent-text)] shrink-0" />,
      count: selectedPlaylist ? selectedPlaylist.items.length : playlists.length,
    },
    favorites: {
      title: t.favoritesTitle,
      subtitle: t.favoritesSubtitle,
      icon: <Heart className="w-5 h-5 text-[var(--tl-accent-text)] shrink-0" />,
      count: filterLibraryFavoritesByKind(favorites, 'all').length,
    },
    liked: {
      title: t.likedTitle,
      subtitle: t.likedSubtitle,
      icon: <ThumbsUp className="w-5 h-5 text-rose-400 shrink-0" />,
      count: liked.length,
    },
  };

  const meta = headerMeta[mode];
  const quickTabs: Array<{ mode: ProfileHubLibraryMode; viewId: 'timeline-history' | 'timeline-playlists' | 'timeline-favorites' | 'timeline-liked'; label: string }> = [
    { mode: 'history', viewId: 'timeline-history', label: sidebarT.hubHistory },
    { mode: 'playlists', viewId: 'timeline-playlists', label: sidebarT.hubPlaylists },
    { mode: 'favorites', viewId: 'timeline-favorites', label: sidebarT.hubFavorites },
    { mode: 'liked', viewId: 'timeline-liked', label: sidebarT.hubLiked },
  ];

  const activeWatchPlaylist = watchPlaylistContext
    ? playlists.find((pl) => pl.id === watchPlaylistContext) || null
    : null;

  const activePlayableQueue = useMemo(
    () =>
      activeWatchPlaylist
        ? activeWatchPlaylist.items.filter((plItem) => plItem.kind === 'video' || plItem.kind === 'gif')
        : [],
    [activeWatchPlaylist],
  );

  const activeWatchIndex = useMemo(() => {
    if (!watchSession || activePlayableQueue.length === 0) return -1;
    return activePlayableQueue.findIndex((plItem) => plItem.id === watchSession.post.id);
  }, [watchSession, activePlayableQueue]);

  const handleWatchNext = () => {
    if (!activeWatchPlaylist || activeWatchIndex < 0) return;
    const nextItem = activePlayableQueue[activeWatchIndex + 1];
    if (nextItem) {
      handleOpenWatch(nextItem, activeWatchPlaylist.id);
    }
  };

  const handleWatchPrev = () => {
    if (!activeWatchPlaylist || activeWatchIndex <= 0) return;
    const prevItem = activePlayableQueue[activeWatchIndex - 1];
    if (prevItem) {
      handleOpenWatch(prevItem, activeWatchPlaylist.id);
    }
  };

  const handleSaveOfflineBatch = async (
    playlist: LibraryPlaylist,
    subsetItems?: LibraryMediaItem[],
    quality?: OfflineVideoQuality,
  ) => {
    if (offlineBatchProgress && !offlineBatchProgress.done) return;
    const targetItems = (subsetItems ?? playlist.items).filter(isTimelinePlaylistSaveableItem);
    if (targetItems.length === 0) {
      addNotification({
        type: 'info',
        title: playlist.name,
        message: t.offlineNoVideosToSave,
      });
      return;
    }
    const controller = new AbortController();
    offlineAbortRef.current = controller;
    const result = await saveTimelinePlaylistOffline(
      playlist,
      targetItems,
      (progress) => setOfflineBatchProgress(progress),
      controller.signal,
      quality ? { quality } : undefined,
    );
    offlineAbortRef.current = null;
    try {
      const refreshed = await getOfflineTimelineVideoIds();
      setOfflineVideoIds(refreshed);
    } catch {
      // ignore
    }
    syncFailedQueueCounts();
    if (result.savedIds.length > 0) {
      addNotification({
        type: 'success',
        title: playlist.name,
        message: t.offlineSavedToast.replace('{count}', String(result.savedIds.length)),
      });
    }
    if (result.failedItems.length > 0) {
      addNotification({
        type: 'warning',
        title: playlist.name,
        message: t.offlineSaveFailedToast.replace('{failed}', String(result.failedItems.length)),
      });
    }
    window.setTimeout(() => {
      setOfflineBatchProgress((prev) => (prev?.done ? null : prev));
    }, 2500);
  };

  const handleSaveSingleItemOffline = async (
    playlist: LibraryPlaylist,
    item: LibraryMediaItem,
    quality?: OfflineVideoQuality,
  ) => {
    if (!isTimelinePlaylistSaveableItem(item)) return;
    const offlineId = timelineOfflineVideoId(item);
    if (
      savingOfflineIdsRef.current.has(offlineId) ||
      offlineVideoIds.has(offlineId) ||
      (offlineBatchProgress && !offlineBatchProgress.done && offlineBatchProgress.currentItemKey === item.key)
    ) {
      return;
    }
    savingOfflineIdsRef.current.add(offlineId);
    setSavingOfflineProgress((prev) => ({ ...prev, [offlineId]: 0 }));
    try {
      await saveTimelineItemOffline(
        item,
        playlist,
        (pct) => {
          if (isMountedRef.current) {
            setSavingOfflineProgress((prev) => ({ ...prev, [offlineId]: pct }));
          }
        },
        quality ? { quality } : undefined,
      );
    } catch (err) {
      // Completion, error, and live retry notifications are emitted by videoOfflineDb.ts.
      if (err instanceof OfflineVideoPausedError) {
        // User paused the download cleanly.
      }
    } finally {
      savingOfflineIdsRef.current.delete(offlineId);
      if (isMountedRef.current) {
        setSavingOfflineProgress((prev) => {
          if (!(offlineId in prev)) return prev;
          const next = { ...prev };
          delete next[offlineId];
          return next;
        });
        try {
          const refreshed = await getOfflineTimelineVideoIds();
          if (isMountedRef.current) setOfflineVideoIds(refreshed);
        } catch {
          // ignore
        }
        if (isMountedRef.current) syncFailedQueueCounts();
      }
    }
  };

  const handleRemoveSingleItemOffline = async (item: LibraryMediaItem) => {
    if (!isTimelinePlaylistSaveableItem(item)) return;
    const offlineId = timelineOfflineVideoId(item);
    if (removingOfflineIdsRef.current.has(offlineId)) return;
    removingOfflineIdsRef.current.add(offlineId);
    setRemovingOfflineIds((prev) => {
      const next = new Set(prev);
      next.add(offlineId);
      return next;
    });
    try {
      await removeTimelineItemOffline(item);
      if (isMountedRef.current) {
        setOfflineVideoIds((prev) => {
          if (!prev.has(offlineId)) return prev;
          const next = new Set(prev);
          next.delete(offlineId);
          return next;
        });
        syncFailedQueueCounts();
        addNotification({
          type: 'info',
          title: item.title || t.unknownTitle,
          message: t.offlineRemovedToast,
        });
      }
    } catch {
      if (isMountedRef.current) {
        addNotification({
          type: 'error',
          title: item.title || t.unknownTitle,
          message: t.offlineRemoveFailedToast,
        });
      }
    } finally {
      removingOfflineIdsRef.current.delete(offlineId);
      if (isMountedRef.current) {
        setRemovingOfflineIds((prev) => {
          if (!prev.has(offlineId)) return prev;
          const next = new Set(prev);
          next.delete(offlineId);
          return next;
        });
      }
    }
  };

  const handleRetryFailedOffline = async (playlist: LibraryPlaylist) => {
    if (offlineBatchProgress && !offlineBatchProgress.done) return;
    const controller = new AbortController();
    offlineAbortRef.current = controller;
    const result = await retryFailedPlaylistOffline(playlist.id, {
      onProgress: (progress) => setOfflineBatchProgress(progress),
      signal: controller.signal,
    });
    offlineAbortRef.current = null;
    try {
      const refreshed = await getOfflineTimelineVideoIds();
      setOfflineVideoIds(refreshed);
    } catch {
      // ignore
    }
    syncFailedQueueCounts();
    if (result.savedIds.length > 0) {
      addNotification({
        type: 'success',
        title: playlist.name,
        message: t.offlineSavedToast.replace('{count}', String(result.savedIds.length)),
      });
    }
    if (result.failedItems.length > 0) {
      addNotification({
        type: 'warning',
        title: playlist.name,
        message: t.offlineSaveFailedToast.replace('{failed}', String(result.failedItems.length)),
      });
    }
    window.setTimeout(() => {
      setOfflineBatchProgress((prev) => (prev?.done ? null : prev));
    }, 2500);
  };

  const handleToggleSelectKey = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleBatchRemove = async () => {
    if (!selectedPlaylist || selectedKeys.size === 0) return;
    const keys = Array.from(selectedKeys);
    const removed = await batchRemovePlaylistItems(selectedPlaylist.id, keys);
    setSelectedKeys(new Set());
    setSelectionMode(false);
    addNotification({
      type: 'info',
      title: selectedPlaylist.name,
      message: t.removedSelectedToast.replace('{count}', String(removed || keys.length)),
    });
  };

  const handleBatchMoveToPlaylist = async (targetPlaylistId: string, targetName: string) => {
    if (!selectedPlaylist || selectedKeys.size === 0) return;
    const keys = Array.from(selectedKeys);
    const moved = await batchMovePlaylistItems(selectedPlaylist.id, targetPlaylistId, keys);
    setMoveModalOpen(false);
    setMoveNewPlaylistName('');
    setSelectedKeys(new Set());
    setSelectionMode(false);
    addNotification({
      type: 'success',
      title: targetName,
      message: t.movedToPlaylistToast
        .replace('{count}', String(moved || keys.length))
        .replace('{name}', targetName),
    });
  };

  const handleCreateAndMove = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = moveNewPlaylistName.trim();
    if (!trimmed) return;
    const created = await createPlaylist(trimmed, '');
    if (created) {
      await handleBatchMoveToPlaylist(created.id, created.name);
    }
  };

  return (
    <div className="flex-1 tl-themed bg-[var(--tl-bg)] text-[var(--tl-text-primary)] flex flex-col w-full max-w-full min-w-0">
      {/* Mobile Header matching Timeline's approved app-icon + IMAGEX menu trigger */}
      <header
        className="md:hidden sticky top-0 z-40 bg-[var(--tl-surface-glass)] backdrop-blur-xl border-b border-[var(--tl-border)] px-3.5 pb-2 shrink-0 flex items-center justify-between gap-2"
        style={{
          paddingTop: 'calc(6px + var(--safe-top-compact, env(safe-area-inset-top, 0px)))',
          minHeight: 'calc(54px + var(--safe-top-compact, env(safe-area-inset-top, 0px)))',
        }}
      >
        <button
          type="button"
          onClick={() => onOpenMobileMenu?.()}
          className="flex items-center gap-2.5 min-w-0 min-h-[40px] cursor-pointer group rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--tl-accent-text)]"
          title={isEn ? 'Open navigation menu' : 'Abrir menu de navegação'}
          aria-label={isEn ? 'Open navigation menu' : 'Abrir menu de navegação'}
        >
          <img
            src="/app-icon.png"
            alt="IMAGEX"
            className="w-7 h-7 rounded-lg object-cover shadow-md shrink-0"
          />
          <span className="font-extrabold text-[15px] text-[var(--tl-text-primary)] tracking-tight truncate">
            IMAGEX
          </span>
        </button>

        <div className="flex items-center gap-2 shrink-0">
          <SafeModeToggleButton variant="mobile" className="!w-10 !h-10 !min-w-0 !min-h-0 shrink-0" />
          <NotificationBellButton
            onClick={() => setNotificationDrawerOpen(true)}
            unreadCount={unreadCount}
            className="w-10 h-10 rounded-full bg-[var(--tl-surface-elevated)] border border-[var(--tl-border-strong)] flex items-center justify-center text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)] transition-colors relative shrink-0"
            title={isEn ? 'Notifications' : 'Notificações'}
            ariaLabel={isEn ? `Notifications (${unreadCount} unread)` : `Notificações (${unreadCount} não lidas)`}
            iconSize={20}
            unreadDotClassName="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[var(--tl-accent)] ring-2 ring-[var(--tl-surface)]"
          />
        </div>
      </header>

      {watchSession ? (
        <div className="w-full imagex-desktop-shell-container max-w-7xl mx-auto px-0 sm:px-6 py-2 sm:py-4 space-y-4">
          {activeWatchPlaylist && activePlayableQueue.length > 0 && (
            <div className="mx-3.5 sm:mx-0 rounded-2xl bg-[var(--tl-surface)] border border-[var(--tl-border)] p-3 flex items-center justify-between gap-3 flex-wrap" data-playlist-watch-bar>
              <div className="flex items-center gap-2 min-w-0">
                <ListVideo className="w-4 h-4 text-[var(--tl-accent-text)] shrink-0" />
                <span className="text-xs font-bold text-[var(--tl-text-primary)] truncate">
                  {activeWatchPlaylist.name}
                </span>
                <span className="text-[11px] font-mono text-[var(--tl-accent-text)] shrink-0">
                  {activeWatchIndex >= 0 ? `${activeWatchIndex + 1} / ${activePlayableQueue.length}` : activePlayableQueue.length}
                </span>
                <span className="text-[11px] text-[var(--tl-text-muted)] shrink-0 hidden sm:inline">
                  • {t.playlistVideosUpNext}
                </span>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap max-w-full">
                {activePlayableQueue.length > 1 && (
                  <>
                    <button
                      type="button"
                      data-playlist-prev
                      disabled={activeWatchIndex <= 0}
                      onClick={handleWatchPrev}
                      title={t.previousVideo}
                      aria-label={t.previousVideo}
                      className="h-8 w-8 inline-flex items-center justify-center rounded-lg bg-[var(--tl-surface-elevated)] border border-[var(--tl-border-strong)] text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)] disabled:opacity-40 transition-colors"
                    >
                      <SkipBack className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      data-playlist-next
                      disabled={activeWatchIndex < 0 || activeWatchIndex >= activePlayableQueue.length - 1}
                      onClick={handleWatchNext}
                      title={t.nextVideo}
                      aria-label={t.nextVideo}
                      className="h-8 w-8 inline-flex items-center justify-center rounded-lg bg-[var(--tl-surface-elevated)] border border-[var(--tl-border-strong)] text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)] disabled:opacity-40 transition-colors"
                    >
                      <SkipForward className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      data-playlist-auto-advance
                      aria-pressed={autoAdvancePlaylist}
                      onClick={() => setAutoAdvancePlaylist((prev) => !prev)}
                      className={`h-8 px-2.5 inline-flex items-center justify-center rounded-lg border text-[11px] font-semibold transition-colors ${
                        autoAdvancePlaylist
                          ? 'bg-[var(--tl-accent-soft)] border-[var(--tl-accent-border)] text-[var(--tl-accent-text)]'
                          : 'bg-[var(--tl-surface-elevated)] border-[var(--tl-border-strong)] text-[var(--tl-text-muted)]'
                      }`}
                    >
                      {t.autoAdvanceLabel}
                    </button>
                  </>
                )}
              </div>
              <div className="flex items-center gap-1.5 overflow-x-auto max-w-full no-scrollbar w-full pt-1">
                {activePlayableQueue.map((plItem, idx) => {
                  const activeItem = plItem.id === watchSession.post.id;
                  return (
                    <button
                      key={plItem.key}
                      type="button"
                      onClick={() => handleOpenWatch(plItem, activeWatchPlaylist.id)}
                      className={`h-7 px-2.5 inline-flex items-center gap-1 rounded-lg text-[11px] font-semibold truncate max-w-[180px] shrink-0 transition-colors ${
                        activeItem
                          ? 'bg-[var(--tl-accent)] text-[var(--tl-accent-contrast)]'
                          : 'bg-[var(--tl-surface-elevated)] text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)]'
                      }`}
                    >
                      <span className="font-mono opacity-75">{idx + 1}.</span>
                      <span className="truncate">{plItem.title || t.unknownTitle}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <TimelineWatchView
            session={watchSession}
            active={true}
            miniPlayerReturnRoute={{
              view: LIBRARY_VIEW_BY_MODE[mode],
              onRestore: (handoff) => {
                const videoUrl = watchSession.post.videoUrl;
                if (videoUrl && videoUrl.toLowerCase().startsWith('blob:')) {
                  retainOfflineBlobUrl(videoUrl, 'library-watch');
                  offlinePlayUrlRef.current = videoUrl;
                }
                setPendingLibraryWatchRestore({
                  viewId: LIBRARY_VIEW_BY_MODE[mode],
                  playlistId: watchPlaylistContext,
                  watchSession: {
                    ...watchSession,
                    handoff: {
                      currentTime: handoff.currentTime,
                      isMuted: Boolean(handoff.isMuted),
                      isPlaying: Boolean(handoff.isPlaying),
                      volume: handoff.volume,
                      playbackRate: handoff.playbackRate,
                      selectedQuality: handoff.selectedQuality,
                      qualities: handoff.qualities,
                      masterHlsUrl: handoff.masterHlsUrl,
                    },
                  },
                });
              },
            }}
            onClose={() => {
              revokeOfflinePlayUrl();
              setWatchSession(null);
              setWatchPlaylistContext(null);
            }}
            onChangeVideo={(next) => {
              setWatchSession(next);
              return true;
            }}
            onVideoEnded={() => {
              if (autoAdvancePlaylist && activeWatchPlaylist && activeWatchIndex >= 0 && activeWatchIndex < activePlayableQueue.length - 1) {
                handleWatchNext();
              }
            }}
            onOpenCreator={handleOpenCreator}
          />
        </div>
      ) : (
        <div className="w-full imagex-desktop-shell-container max-w-6xl mx-auto px-3.5 sm:px-6 py-4 sm:py-6 space-y-4 pb-24">
          {/* Header & Primary Action */}
          <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              {mode === 'playlists' && selectedPlaylist && (
                <button
                  type="button"
                  data-back-to-playlists
                  onClick={() => {
                    setSelectedPlaylistId(null);
                    setEditingPlaylistId(null);
                  }}
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--tl-accent-text)] hover:text-[var(--tl-text-primary)] mb-1 transition-colors"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>{t.backToPlaylists}</span>
                </button>
              )}
              <div className="flex items-center gap-2.5 min-w-0">
                {meta.icon}
                <h1 className="text-xl sm:text-2xl font-black text-[var(--tl-text-primary)] tracking-tight break-words min-w-0">
                  {meta.title}
                </h1>
                <span className="px-2 py-0.5 rounded-full bg-[var(--tl-surface-elevated)] border border-[var(--tl-border-strong)] text-xs font-mono text-[var(--tl-accent-text)] shrink-0">
                  {meta.count}
                </span>
              </div>
              <p className="text-xs text-[var(--tl-text-muted)] break-words">{meta.subtitle}</p>
            </div>

            <div className="flex items-center gap-2 shrink-0 flex-wrap">
              {mode === 'playlists' && !selectedPlaylist && (
                <button
                  type="button"
                  data-new-playlist-button
                  onClick={() => setCreatingPlaylist((prev) => !prev)}
                  className="h-9 inline-flex items-center justify-center gap-1.5 px-3.5 rounded-xl bg-[var(--tl-accent)] hover:bg-[var(--tl-accent-hover)] text-xs font-bold text-[var(--tl-accent-contrast)] shadow-lg shadow-[var(--tl-accent-shadow)] leading-tight transition-colors"
                >
                  <Plus className="w-4 h-4" />
                  <span>{t.newPlaylist}</span>
                </button>
              )}

              {mode === 'playlists' && selectedPlaylist && (
                <>
                  {selectedPlaylist.items.some((entry) => entry.kind === 'video' || entry.kind === 'gif') && (
                    <button
                      type="button"
                      data-playlist-play-all
                      onClick={() => {
                        const first = selectedPlaylist.items.find((entry) => entry.kind === 'video' || entry.kind === 'gif');
                        if (first) handleOpenWatch(first, selectedPlaylist.id);
                      }}
                      className="h-9 inline-flex items-center justify-center gap-1.5 px-4 rounded-full bg-[var(--tl-accent)] hover:bg-[var(--tl-accent-hover)] text-xs font-semibold text-[var(--tl-accent-contrast)] leading-tight transition-colors"
                    >
                      <Play className="w-3.5 h-3.5 fill-current translate-x-[1px]" />
                      <span>{t.playAll}</span>
                    </button>
                  )}
                  {selectedPlaylist.items.some(isTimelinePlaylistSaveableItem) && (
                    <button
                      type="button"
                      data-playlist-save-offline
                      disabled={Boolean(offlineBatchProgress && !offlineBatchProgress.done)}
                      onClick={() => setOfflineQualityPrompt({ mode: 'batch', playlist: selectedPlaylist })}
                      className="h-9 inline-flex items-center justify-center gap-1.5 px-3.5 rounded-full bg-[var(--tl-surface-elevated)] border border-[var(--tl-border)] hover:border-[var(--tl-border-strong)] text-xs font-medium text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)] disabled:opacity-60 leading-tight transition-colors"
                    >
                      {offlineBatchProgress && !offlineBatchProgress.done ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Download className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {offlineBatchProgress && !offlineBatchProgress.done
                          ? t.offlineProgressLabel
                              .replace('{completed}', String(offlineBatchProgress.completed))
                              .replace('{total}', String(offlineBatchProgress.total))
                          : t.saveAllOffline}
                      </span>
                    </button>
                  )}
                  {(failedQueueCounts[selectedPlaylist.id] ?? 0) > 0 && (
                    <button
                      type="button"
                      data-playlist-retry-failed
                      disabled={Boolean(offlineBatchProgress && !offlineBatchProgress.done)}
                      onClick={() => void handleRetryFailedOffline(selectedPlaylist)}
                      className="h-9 inline-flex items-center justify-center gap-1.5 px-3.5 rounded-full bg-rose-500/15 border border-rose-500/35 hover:bg-rose-500/25 text-xs font-semibold text-rose-200 disabled:opacity-60 leading-tight transition-colors"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>
                        {(t.retryFailedOfflineCount || t.retryFailedOffline).replace(
                          '{count}',
                          String(failedQueueCounts[selectedPlaylist.id]),
                        )}
                      </span>
                    </button>
                  )}
                  {typeof navigator !== 'undefined' &&
                    navigator.onLine !== false &&
                    selectedPlaylist.items.some((it) => {
                      if (!isTimelinePlaylistSaveableItem(it)) return false;
                      const oid = timelineOfflineVideoId(it);
                      if (!offlineVideoIds.has(oid)) return false;
                      const summary = getOfflineWatchMetaSummarySync(oid, it.sourceUrl);
                      return !summary || (summary.metaStatus !== 'complete' && summary.metaStatus !== 'unsupported');
                    }) && (
                      <button
                        type="button"
                        data-playlist-refresh-offline-meta
                        disabled={refreshingOfflineMeta}
                        onClick={() => {
                          if (refreshingOfflineMeta) return;
                          setRefreshingOfflineMeta(true);
                          void scheduleOfflineWatchMetaBackfill({
                            force: true,
                            playlistId: selectedPlaylist.id,
                          })
                            .then((count) => {
                              if (!isMountedRef.current) return;
                              addNotification({
                                type: 'success',
                                title: selectedPlaylist.name,
                                message: t.offlineDetailsRefreshedToast.replace('{count}', String(count)),
                              });
                            })
                            .finally(() => {
                              if (isMountedRef.current) setRefreshingOfflineMeta(false);
                            });
                        }}
                        className="h-9 inline-flex items-center justify-center gap-1.5 px-3.5 rounded-full bg-[var(--tl-surface-elevated)] border border-[var(--tl-border)] hover:border-[var(--tl-accent-border)] text-xs font-medium text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)] disabled:opacity-60 leading-tight transition-colors"
                      >
                        <RotateCcw className={`w-3.5 h-3.5${refreshingOfflineMeta ? ' animate-spin' : ''}`} />
                        <span>{refreshingOfflineMeta ? t.offlineRefreshingDetails : t.offlineRefreshDetails}</span>
                      </button>
                    )}
                  {selectedPlaylist.items.length > 0 && (
                    <button
                      type="button"
                      data-playlist-select-toggle
                      aria-pressed={selectionMode}
                      onClick={() => {
                        setSelectionMode((prev) => {
                          if (prev) setSelectedKeys(new Set());
                          return !prev;
                        });
                      }}
                      className={`h-9 inline-flex items-center justify-center gap-1.5 px-3.5 rounded-full border text-xs font-medium leading-tight transition-colors ${
                        selectionMode
                          ? 'bg-[var(--tl-accent-soft)] border-[var(--tl-accent-border)] text-[var(--tl-accent-text)]'
                          : 'bg-[var(--tl-surface-elevated)] border-[var(--tl-border)] hover:border-[var(--tl-border-strong)] text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)]'
                      }`}
                    >
                      <CheckSquare className="w-3.5 h-3.5" />
                      <span>{selectionMode ? t.exitSelection : t.selectItems}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    title={t.renamePlaylist}
                    aria-label={t.renamePlaylist}
                    onClick={() => {
                      setEditingPlaylistId(selectedPlaylist.id);
                      setEditPlaylistName(selectedPlaylist.name);
                      setEditPlaylistDesc(selectedPlaylist.description);
                    }}
                    className="h-9 w-9 inline-flex items-center justify-center rounded-full bg-[var(--tl-surface-elevated)] border border-[var(--tl-border)] hover:border-[var(--tl-border-strong)] text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)] transition-colors"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                  <ContentSafetyMenuItem
                    entityType="playlists"
                    entityId={selectedPlaylist.id}
                    safetyMeta={(selectedPlaylist as any).contentSafety}
                    variant="pill"
                  />
                </>
              )}

              {mode === 'history' && history.length > 0 && (
                confirmClearHistory ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      data-confirm-clear-history
                      onClick={() => {
                        void clearHistory();
                        setConfirmClearHistory(false);
                        addNotification({
                          type: 'info',
                          title: t.historyTitle,
                          message: t.historyClearedToast,
                        });
                      }}
                      className="px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-xs font-bold text-white transition-colors"
                    >
                      {t.confirmClearHistory}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmClearHistory(false)}
                      className="px-3 py-1.5 rounded-xl bg-[var(--tl-surface-elevated)] border border-[var(--tl-border-strong)] text-xs font-semibold text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)] transition-colors"
                    >
                      {t.cancel}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    data-clear-history
                    onClick={() => setConfirmClearHistory(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[var(--tl-surface-elevated)] border border-[var(--tl-border-strong)] hover:border-rose-500/40 text-xs font-semibold text-[var(--tl-text-secondary)] hover:text-rose-400 transition-colors"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>{t.clearHistory}</span>
                  </button>
                )
              )}
            </div>
          </div>

          {/* Quick section tabs */}
          <nav aria-label={sidebarT.profileHub} className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
            {quickTabs.map((tab) => (
              <button
                key={tab.viewId}
                type="button"
                aria-current={mode === tab.mode ? 'page' : undefined}
                onClick={() => navigateToView(tab.viewId)}
                className={`px-3 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap border transition-colors ${
                  mode === tab.mode
                    ? 'bg-[var(--tl-accent-soft)] border-[var(--tl-accent-border)] text-[var(--tl-accent-text-strong)]'
                    : 'bg-[var(--tl-surface)] border-[var(--tl-border)] text-[var(--tl-text-muted)] hover:text-[var(--tl-text-primary)]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </nav>

          {/* Search & Favorites Media Type Filters (ONLY Videos / Albums / Playlists / GIFs) */}
          <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
            <div className="relative flex-1 min-w-0">
              <Search className="w-4 h-4 text-[var(--tl-text-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                data-library-search
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t.searchPlaceholder}
                className="w-full rounded-xl bg-[var(--tl-surface)] border border-[var(--tl-border)] pl-9 pr-3 py-2 text-xs text-[var(--tl-text-primary)] placeholder-[var(--tl-text-muted)] focus:outline-none focus:ring-2 focus:ring-[var(--tl-accent-ring)]"
              />
            </div>

            {mode === 'favorites' && (
              <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar shrink-0" role="group" aria-label={t.favoritesTitle}>
                {(
                  [
                    { id: 'all', label: t.filterAll },
                    { id: 'video', label: t.filterVideos },
                    { id: 'album', label: t.filterAlbums },
                    { id: 'playlist', label: t.filterPlaylists },
                    { id: 'gif', label: t.filterGifs },
                  ] as const
                ).map((chip) => (
                  <button
                    key={chip.id}
                    type="button"
                    data-favorites-filter={chip.id}
                    aria-pressed={favoriteFilter === chip.id}
                    onClick={() => setFavoriteFilter(chip.id)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap border transition-colors ${
                      favoriteFilter === chip.id
                        ? 'bg-[var(--tl-accent)] border-[var(--tl-accent-border)] text-[var(--tl-accent-contrast)]'
                        : 'bg-[var(--tl-surface)] border-[var(--tl-border)] text-[var(--tl-text-muted)] hover:text-[var(--tl-text-primary)]'
                    }`}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Inline Create Playlist Form */}
          {mode === 'playlists' && !selectedPlaylist && creatingPlaylist && (
            <form
              onSubmit={(e) => void handleCreatePlaylist(e)}
              data-create-playlist-panel
              className="rounded-2xl bg-[var(--tl-surface)] border border-[var(--tl-accent-border)] p-4 space-y-3"
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-[var(--tl-text-primary)]">{t.createPlaylist}</h2>
                <button
                  type="button"
                  onClick={() => setCreatingPlaylist(false)}
                  aria-label={t.closeModal}
                  className="p-1 rounded-lg text-[var(--tl-text-muted)] hover:text-[var(--tl-text-primary)]"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="lib-new-playlist-name" className="block text-[11px] font-semibold text-[var(--tl-text-secondary)] mb-1">
                    {t.playlistNameLabel}
                  </label>
                  <input
                    id="lib-new-playlist-name"
                    type="text"
                    required
                    data-library-playlist-name
                    value={newPlaylistName}
                    onChange={(e) => setNewPlaylistName(e.target.value)}
                    placeholder={t.playlistNamePlaceholder}
                    maxLength={120}
                    className="w-full rounded-xl bg-[var(--tl-bg)] border border-[var(--tl-border-strong)] px-3 py-2 text-xs text-[var(--tl-text-primary)] placeholder-[var(--tl-text-muted)] focus:outline-none focus:ring-2 focus:ring-[var(--tl-accent-ring)]"
                  />
                </div>
                <div>
                  <label htmlFor="lib-new-playlist-desc" className="block text-[11px] font-semibold text-[var(--tl-text-secondary)] mb-1">
                    {t.playlistDescriptionLabel}
                  </label>
                  <input
                    id="lib-new-playlist-desc"
                    type="text"
                    value={newPlaylistDesc}
                    onChange={(e) => setNewPlaylistDesc(e.target.value)}
                    placeholder={t.playlistDescriptionPlaceholder}
                    maxLength={400}
                    className="w-full rounded-xl bg-[var(--tl-bg)] border border-[var(--tl-border-strong)] px-3 py-2 text-xs text-[var(--tl-text-primary)] placeholder-[var(--tl-text-muted)] focus:outline-none focus:ring-2 focus:ring-[var(--tl-accent-ring)]"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setCreatingPlaylist(false)}
                  className="px-3.5 py-1.5 rounded-xl text-xs font-semibold text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)]"
                >
                  {t.cancel}
                </button>
                <button
                  type="submit"
                  data-library-create-playlist-submit
                  disabled={!newPlaylistName.trim()}
                  className="px-4 py-1.5 rounded-xl bg-[var(--tl-accent)] hover:bg-[var(--tl-accent-hover)] disabled:opacity-50 text-xs font-bold text-[var(--tl-accent-contrast)] transition-colors"
                >
                  {t.createPlaylist}
                </button>
              </div>
            </form>
          )}

          {/* Inline Rename Form */}
          {mode === 'playlists' && editingPlaylistId && (
            <form
              onSubmit={(e) => void handleSaveRename(e, editingPlaylistId)}
              className="rounded-2xl bg-[var(--tl-surface)] border border-[var(--tl-accent-border)] p-4 space-y-3"
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="lib-edit-playlist-name" className="block text-[11px] font-semibold text-[var(--tl-text-secondary)] mb-1">
                    {t.playlistNameLabel}
                  </label>
                  <input
                    id="lib-edit-playlist-name"
                    type="text"
                    required
                    value={editPlaylistName}
                    onChange={(e) => setEditPlaylistName(e.target.value)}
                    maxLength={120}
                    className="w-full rounded-xl bg-[var(--tl-bg)] border border-[var(--tl-border-strong)] px-3 py-2 text-xs text-[var(--tl-text-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--tl-accent-ring)]"
                  />
                </div>
                <div>
                  <label htmlFor="lib-edit-playlist-desc" className="block text-[11px] font-semibold text-[var(--tl-text-secondary)] mb-1">
                    {t.playlistDescriptionLabel}
                  </label>
                  <input
                    id="lib-edit-playlist-desc"
                    type="text"
                    value={editPlaylistDesc}
                    onChange={(e) => setEditPlaylistDesc(e.target.value)}
                    maxLength={400}
                    className="w-full rounded-xl bg-[var(--tl-bg)] border border-[var(--tl-border-strong)] px-3 py-2 text-xs text-[var(--tl-text-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--tl-accent-ring)]"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditingPlaylistId(null)}
                  className="px-3.5 py-1.5 rounded-xl text-xs font-semibold text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)]"
                >
                  {t.cancel}
                </button>
                <button
                  type="submit"
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-xl bg-[var(--tl-accent)] hover:bg-[var(--tl-accent-hover)] text-xs font-bold text-[var(--tl-accent-contrast)]"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>{t.saveChanges}</span>
                </button>
              </div>
            </form>
          )}

          {/* PLAYLISTS OVERVIEW GRID */}
          {mode === 'playlists' && !selectedPlaylist ? (
            filteredPlaylists.length === 0 ? (
              <div className="rounded-2xl bg-[var(--tl-surface)] border border-[var(--tl-border)] p-8 text-center space-y-3">
                <ListVideo className="w-10 h-10 text-[var(--tl-accent-text)] opacity-75 mx-auto" />
                <div className="space-y-1">
                  <h2 className="text-sm font-bold text-[var(--tl-text-primary)]">
                    {normalizedQuery ? t.emptySearchTitle : t.emptyPlaylistsTitle}
                  </h2>
                  <p className="text-xs text-[var(--tl-text-muted)] max-w-md mx-auto">
                    {normalizedQuery ? t.emptySearchDesc : t.emptyPlaylistsDesc}
                  </p>
                </div>
                {!normalizedQuery && (
                  <button
                    type="button"
                    onClick={() => setCreatingPlaylist(true)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[var(--tl-accent)] hover:bg-[var(--tl-accent-hover)] text-xs font-bold text-[var(--tl-accent-contrast)]"
                  >
                    <Plus className="w-4 h-4" />
                    <span>{t.createPlaylist}</span>
                  </button>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
                {filteredPlaylists.map((playlist) => {
                  const thumbItems = playlist.items
                    .map((item) => {
                      const offlineThumb = isTimelinePlaylistSaveableItem(item)
                        ? offlineThumbUrls[timelineOfflineVideoId(item)]
                        : undefined;
                      const resolvedThumb = offlineThumb || item.thumbnailUrl;
                      return resolvedThumb ? { ...item, thumbnailUrl: resolvedThumb } : null;
                    })
                    .filter((item): item is LibraryMediaItem & { thumbnailUrl: string } => item !== null)
                    .slice(0, 4);
                  const countLabel =
                    playlist.items.length === 1 ? t.itemsCountSingular : t.itemsCountPlural;
                  const confirmingDelete = confirmDeletePlaylistId === playlist.id;
                  return (
                    <div
                      key={playlist.id}
                      data-library-playlist-card={playlist.id}
                      className="rounded-2xl bg-[var(--tl-surface)] border border-[var(--tl-border)] hover:border-[var(--tl-accent-border)] overflow-hidden flex flex-col transition-colors shadow-lg"
                    >
                      <button
                        type="button"
                        onClick={() => setSelectedPlaylistId(playlist.id)}
                        className="text-left group focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-text)]"
                      >
                        <div className="relative aspect-video bg-[var(--tl-surface-elevated)] overflow-hidden">
                          {thumbItems.length >= 4 ? (
                            <div className="grid grid-cols-2 grid-rows-2 w-full h-full gap-0.5 bg-[var(--tl-surface-elevated)]">
                              {thumbItems.map((thumbItem, idx) => (
                                <img
                                  key={`${playlist.id}-${idx}`}
                                  src={thumbItem.thumbnailUrl}
                                  alt=""
                                  referrerPolicy="no-referrer"
                                  className="w-full h-full object-cover"
                                  onError={
                                    thumbItem.thumbnailUrl.startsWith('blob:')
                                      ? undefined
                                      : (e) =>
                                          handleProxiedImageError(e, {
                                            rawUrl: thumbItem.thumbnailUrl,
                                            referer: thumbItem.sourceUrl || thumbItem.creatorUrl,
                                            hideOnExhausted: true,
                                          })
                                  }
                                />
                              ))}
                            </div>
                          ) : thumbItems.length > 0 ? (
                            <img
                              src={thumbItems[0].thumbnailUrl}
                              alt=""
                              referrerPolicy="no-referrer"
                              className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                              onError={
                                thumbItems[0].thumbnailUrl.startsWith('blob:')
                                  ? undefined
                                  : (e) =>
                                      handleProxiedImageError(e, {
                                        rawUrl: thumbItems[0].thumbnailUrl,
                                        referer: thumbItems[0].sourceUrl || thumbItems[0].creatorUrl,
                                        hideOnExhausted: true,
                                      })
                              }
                            />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center bg-[var(--tl-surface-elevated)]">
                              <ListVideo className="w-10 h-10 text-[var(--tl-accent-text)] opacity-65" />
                            </div>
                          )}
                          <div className="absolute bottom-2 right-2 px-2 py-0.5 rounded-full bg-black/80 text-[11px] font-bold text-white border border-white/10">
                            {playlist.items.length} {countLabel}
                          </div>
                        </div>
                      </button>

                      <div className="p-3.5 flex-1 flex flex-col justify-between gap-2.5 min-w-0">
                        <button
                          type="button"
                          onClick={() => setSelectedPlaylistId(playlist.id)}
                          className="text-left min-w-0 space-y-0.5"
                        >
                          <h2 className="text-sm font-bold text-[var(--tl-text-primary)] truncate">{playlist.name}</h2>
                          {playlist.description && (
                            <p className="text-xs text-[var(--tl-text-muted)] line-clamp-2 break-words">
                              {playlist.description}
                            </p>
                          )}
                        </button>

                        <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--tl-border)]">
                          <span className="text-[11px] text-[var(--tl-text-muted)]">
                            {formatActionTimestamp(playlist.updatedAt, language)}
                          </span>
                          <div className="flex items-center gap-1">
                            {confirmingDelete ? (
                              <>
                                <button
                                  type="button"
                                  data-confirm-delete-playlist={playlist.id}
                                  onClick={() => void handleConfirmDeletePlaylist(playlist.id)}
                                  className="px-2 py-1 rounded-lg bg-rose-600 text-[11px] font-bold text-white"
                                >
                                  {t.confirmDeletePlaylist}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeletePlaylistId(null)}
                                  className="px-2 py-1 rounded-lg text-[11px] text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)]"
                                >
                                  {t.cancel}
                                </button>
                              </>
                            ) : (
                              <>
                                <ContentSafetyBadge entityType="playlists" entityId={playlist.id} safetyMeta={(playlist as any).contentSafety} />
                                <ContentSafetyMenuItem entityType="playlists" entityId={playlist.id} safetyMeta={(playlist as any).contentSafety} variant="icon" />
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingPlaylistId(playlist.id);
                                    setEditPlaylistName(playlist.name);
                                    setEditPlaylistDesc(playlist.description);
                                  }}
                                  aria-label={t.renamePlaylist}
                                  title={t.renamePlaylist}
                                  className="p-1.5 rounded-lg text-[var(--tl-text-muted)] hover:text-[var(--tl-text-primary)] hover:bg-[var(--tl-surface-hover)] transition-colors"
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  data-delete-playlist={playlist.id}
                                  onClick={() => setConfirmDeletePlaylistId(playlist.id)}
                                  aria-label={t.deletePlaylist}
                                  title={t.deletePlaylist}
                                  className="p-1.5 rounded-lg text-[var(--tl-text-muted)] hover:text-rose-400 hover:bg-rose-500/10 transition-colors"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )
          ) : displayedItems.length === 0 ? (
            <div className="rounded-2xl bg-[var(--tl-surface)] border border-[var(--tl-border)] p-8 text-center space-y-3">
              {mode === 'history' && <Clock className="w-10 h-10 text-[var(--tl-accent-text)] opacity-75 mx-auto" />}
              {mode === 'liked' && <ThumbsUp className="w-10 h-10 text-rose-400 opacity-75 mx-auto" />}
              {mode === 'favorites' && <Bookmark className="w-10 h-10 text-[var(--tl-accent-text)] opacity-75 mx-auto" />}
              {mode === 'playlists' && <ListVideo className="w-10 h-10 text-[var(--tl-accent-text)] opacity-75 mx-auto" />}
              <div className="space-y-1">
                <h2 className="text-sm font-bold text-[var(--tl-text-primary)]">
                  {normalizedQuery
                    ? t.emptySearchTitle
                    : mode === 'history'
                      ? t.emptyHistoryTitle
                      : mode === 'liked'
                        ? t.emptyLikedTitle
                        : mode === 'favorites'
                          ? t.emptyFavoritesTitle
                          : t.emptyPlaylistDetailTitle}
                </h2>
                <p className="text-xs text-[var(--tl-text-muted)] max-w-md mx-auto">
                  {normalizedQuery
                    ? t.emptySearchDesc
                    : mode === 'history'
                      ? t.emptyHistoryDesc
                      : mode === 'liked'
                        ? t.emptyLikedDesc
                        : mode === 'favorites'
                          ? t.emptyFavoritesDesc
                          : t.emptyPlaylistDetailDesc}
                </p>
              </div>
              {!normalizedQuery && mode !== 'playlists' && (
                <button
                  type="button"
                  onClick={() => navigateToView('timeline-preview')}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[var(--tl-accent)] hover:bg-[var(--tl-accent-hover)] text-xs font-bold text-[var(--tl-accent-contrast)]"
                >
                  <span>{t.exploreTimelineCta}</span>
                </button>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3.5">
              {displayedItems.map((item) => {
                const timestamp = formatActionTimestamp(
                  mode === 'history'
                    ? item.watchedAt || item.addedAt
                    : mode === 'liked'
                      ? item.likedAt || item.addedAt
                      : item.addedAt,
                  language
                );
                const creatorDisplay = item.creatorName || item.creatorHandle || item.platform || '';
                const kindBadge =
                  item.kind === 'album'
                    ? { icon: <Images className="w-3 h-3" />, label: t.filterAlbums }
                    : item.kind === 'playlist'
                      ? { icon: <ListVideo className="w-3 h-3" />, label: t.filterPlaylists }
                      : item.kind === 'gif'
                        ? { icon: <Sparkles className="w-3 h-3" />, label: t.filterGifs }
                        : { icon: <Film className="w-3 h-3" />, label: t.filterVideos };

                const isSelected = selectionMode && selectedKeys.has(item.key);
                const saveableOffline = isTimelinePlaylistSaveableItem(item);
                const offlineId = saveableOffline ? timelineOfflineVideoId(item) : null;
                const isOfflineSaved = Boolean(offlineId && offlineVideoIds.has(offlineId));
                const singleSavePct = offlineId ? savingOfflineProgress[offlineId] : undefined;
                const batchSavingThisItem = Boolean(
                  offlineBatchProgress &&
                    !offlineBatchProgress.done &&
                    offlineBatchProgress.currentItemKey === item.key,
                );
                const isSavingThisItem = typeof singleSavePct === 'number' || batchSavingThisItem;
                const activeSavePct =
                  typeof singleSavePct === 'number'
                    ? singleSavePct
                    : batchSavingThisItem
                      ? offlineBatchProgress?.currentPercent ?? 0
                      : 0;
                const isRemovingThisItem = Boolean(offlineId && removingOfflineIds.has(offlineId));
                const effectiveThumb =
                  (isOfflineSaved && offlineId ? offlineThumbUrls[offlineId] : undefined) ||
                  item.thumbnailUrl;

                return (
                  <article
                    key={item.key}
                    data-library-card={item.key}
                    data-selected={isSelected ? 'true' : undefined}
                    className={`rounded-2xl bg-[var(--tl-surface)] border overflow-hidden flex flex-col transition-colors shadow-lg min-w-0 ${
                      isSelected
                        ? 'border-[var(--tl-accent)] ring-2 ring-[var(--tl-accent-ring)]'
                        : 'border-[var(--tl-border)] hover:border-[var(--tl-accent-border)]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        if (selectionMode && mode === 'playlists' && selectedPlaylist) {
                          handleToggleSelectKey(item.key);
                          return;
                        }
                        handleActivateItem(item, selectedPlaylist?.id || null);
                      }}
                      className="text-left group relative aspect-video bg-black overflow-hidden focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-text)]"
                    >
                      {effectiveThumb ? (
                        <img
                          src={effectiveThumb}
                          alt={item.title || t.unknownTitle}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                          onError={
                            effectiveThumb.startsWith('blob:')
                              ? undefined
                              : (e) =>
                                  handleProxiedImageError(e, {
                                    rawUrl: effectiveThumb,
                                    referer: item.sourceUrl || item.creatorUrl,
                                    hideOnExhausted: true,
                                  })
                          }
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center bg-[var(--tl-surface-elevated)]">
                          <Play className="w-9 h-9 text-[var(--tl-accent-text)] opacity-75" />
                        </div>
                      )}
                      <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-transparent to-black/25 pointer-events-none" />
                      {selectionMode && mode === 'playlists' && selectedPlaylist && (
                        <span
                          aria-hidden="true"
                          className={`absolute top-2 right-2 w-6 h-6 rounded-lg border flex items-center justify-center shadow-md ${
                            isSelected
                              ? 'bg-[var(--tl-accent)] border-[var(--tl-accent)] text-[var(--tl-accent-contrast)]'
                              : 'bg-black/65 border-white/40 text-white/80'
                          }`}
                        >
                          {isSelected ? <Check className="w-4 h-4" /> : <Square className="w-3.5 h-3.5 opacity-60" />}
                        </span>
                      )}
                      <div className="absolute top-2 left-2 flex items-center gap-1.5">
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-black/75 text-[10px] font-bold text-white border border-white/10">
                          {kindBadge.icon}
                          <span>{kindBadge.label}</span>
                        </span>
                        {isOfflineSaved && (
                          <span
                            data-offline-badge
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-black/75 backdrop-blur-md text-[10px] font-semibold text-emerald-300 border border-emerald-400/25"
                          >
                            <HardDriveDownload className="w-3 h-3" />
                            <span>Offline</span>
                          </span>
                        )}
                      </div>
                      {item.duration && (
                        <span className="absolute bottom-2 right-2 px-2 py-0.5 rounded bg-black/80 font-mono text-[10px] font-bold text-white">
                          {item.duration}
                        </span>
                      )}
                      {item.kind === 'album' && item.imageCount != null && (
                        <span className="absolute bottom-2 right-2 px-2 py-0.5 rounded bg-black/80 font-mono text-[10px] font-bold text-white">
                          {item.imageCount}
                        </span>
                      )}
                    </button>

                    <div className="p-3.5 flex-1 flex flex-col justify-between gap-2.5 min-w-0">
                      <div className="space-y-1.5 min-w-0">
                        <button
                          type="button"
                          onClick={() => handleActivateItem(item, selectedPlaylist?.id || null)}
                          className="text-left w-full"
                        >
                          <h2 className="text-xs sm:text-sm font-bold text-[var(--tl-text-primary)] line-clamp-2 break-words hover:text-[var(--tl-accent-text)] transition-colors">
                            {item.title || t.unknownTitle}
                          </h2>
                        </button>

                        <div className="flex items-center justify-between gap-2 min-w-0">
                          {item.creatorUrl ? (
                            <button
                              type="button"
                              onClick={() => {
                                const resolvedAvatar =
                                  item.creatorAvatar ||
                                  useProfileAvatarStore.getState().getAvatarEntry(item.creatorUrl)?.avatarUrl ||
                                  null;
                                handleOpenCreator(item.creatorUrl!, {
                                  name: creatorDisplay || undefined,
                                  avatar: resolvedAvatar,
                                });
                              }}
                              className="inline-flex items-center gap-1.5 min-w-0 text-xs text-[var(--tl-text-secondary)] hover:text-[var(--tl-accent-text)] transition-colors"
                            >
                              {(() => {
                                const offlineSummary = isOfflineSaved
                                  ? getOfflineWatchMetaSummarySync(timelineOfflineVideoId(item), item.sourceUrl)
                                  : null;
                                const offlineAvatar = offlineSummary
                                  ? getOfflineAvatarUrlSync(offlineSummary.creatorAvatarKey)
                                  : null;
                                return offlineAvatar ? (
                                  <img
                                    src={offlineAvatar}
                                    alt={creatorDisplay || 'creator'}
                                    className="w-5 h-5 rounded-full object-cover shrink-0 bg-[var(--tl-surface-elevated)]"
                                  />
                                ) : (
                                  <SourceAvatar
                                    name={creatorDisplay || 'creator'}
                                    src={item.creatorAvatar}
                                    profileUrl={item.creatorUrl}
                                    referer={item.creatorUrl || item.sourceUrl}
                                    hydrate
                                    className="w-5 h-5 rounded-full object-cover shrink-0 bg-[var(--tl-surface-elevated)]"
                                  />
                                );
                              })()}
                              <span className="truncate font-medium">
                                {creatorDisplay}
                              </span>
                            </button>
                          ) : creatorDisplay ? (
                            <span className="inline-flex items-center gap-1.5 min-w-0 text-xs text-[var(--tl-text-muted)]">
                              <UserRound className="w-3.5 h-3.5 shrink-0" />
                              <span className="truncate">{creatorDisplay}</span>
                            </span>
                          ) : (
                            <span />
                          )}

                          {timestamp && (
                            <span className="text-[11px] text-[var(--tl-text-muted)] shrink-0 whitespace-nowrap">
                              {timestamp}
                            </span>
                          )}
                        </div>
                      </div>

                      {mode === 'playlists' && selectedPlaylist ? (
                        <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--tl-border)] min-w-0">
                          {saveableOffline && offlineId ? (
                            isSavingThisItem ? (
                              <button
                                type="button"
                                disabled
                                aria-busy="true"
                                className="h-8 px-2.5 rounded-lg border border-[var(--tl-border)] bg-[var(--tl-surface-elevated)] text-[11px] font-semibold text-[var(--tl-text-secondary)] inline-flex items-center justify-center gap-1.5 leading-tight min-w-0 max-w-full opacity-80"
                              >
                                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                                <span className="truncate">
                                  {t.savingOfflineProgress.replace(
                                    '{progress}',
                                    String(Math.max(0, Math.min(100, Math.round(activeSavePct)))),
                                  )}
                                </span>
                              </button>
                            ) : isOfflineSaved ? (
                              <button
                                type="button"
                                data-playlist-item-remove-offline={item.key}
                                disabled={isRemovingThisItem}
                                onClick={() => void handleRemoveSingleItemOffline(item)}
                                title={t.removeOfflineCopy}
                                aria-label={t.removeOfflineCopy}
                                className="h-8 px-2.5 rounded-lg border text-[11px] font-semibold inline-flex items-center justify-center gap-1.5 leading-tight min-w-0 max-w-full transition-colors disabled:opacity-60 bg-amber-500/10 border-amber-500/25 text-amber-300 hover:bg-amber-500/20 [.theme-clean-light_&]:bg-amber-500/15 [.theme-clean-light_&]:border-amber-600/35 [.theme-clean-light_&]:!text-amber-800 [.theme-clean-light_&]:hover:bg-amber-500/25"
                              >
                                {isRemovingThisItem ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                                ) : (
                                  <Trash2 className="w-3.5 h-3.5 shrink-0" />
                                )}
                                <span className="truncate">{t.removeOfflineCopy}</span>
                              </button>
                            ) : isBrowserOnline ? (
                              <button
                                type="button"
                                data-playlist-item-save-offline={item.key}
                                onClick={() =>
                                  setOfflineQualityPrompt({
                                    mode: 'single',
                                    playlist: selectedPlaylist,
                                    item,
                                  })
                                }
                                title={t.saveOffline}
                                aria-label={t.saveOffline}
                                className="h-8 px-2.5 rounded-lg border border-[var(--tl-border)] bg-[var(--tl-surface-elevated)] hover:border-[var(--tl-border-strong)] text-[11px] font-semibold text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)] inline-flex items-center justify-center gap-1.5 leading-tight min-w-0 max-w-full transition-colors"
                              >
                                <Download className="w-3.5 h-3.5 shrink-0" />
                                <span className="truncate">{t.saveOffline}</span>
                              </button>
                            ) : (
                              <span />
                            )
                          ) : (
                            <span />
                          )}

                          <div className="flex items-center gap-1.5 shrink-0">
                            {item.kind === 'video' && (
                              <TimelineSaveVideoButton
                                videoUrl={item.sourceUrl || item.videoUrl}
                                videoId={item.id || item.key}
                                title={item.title || ''}
                                profileUrl={item.creatorUrl}
                                profileName={creatorDisplay || 'Creator'}
                                thumbnailUrl={item.thumbnailUrl}
                                streamUrl={item.masterHlsUrl || item.qualities?.[0]?.streamUrl || item.videoUrl}
                                variant="library"
                                className="h-8 w-8 !p-0 border border-transparent shrink-0"
                              />
                            )}
                            <MusicActionMenu
                              label={t.moreActions}
                              closeLabel={t.closeMenu}
                              dragHandleLabel={t.dragToClose}
                              className="w-8 h-8 text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)]"
                            >
                              {(close) => (
                                <>
                                  {item.sourceUrl && (
                                    <a
                                      href={item.sourceUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      onClick={close}
                                      className="music-tier1 min-h-10 inline-flex items-center gap-2 rounded-lg px-3 text-left text-sm leading-tight text-[var(--tl-text-primary)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                                    >
                                      <ExternalLink className="w-4 h-4 shrink-0 text-[var(--tl-text-secondary)]" />
                                      <span>{t.openOriginalSource}</span>
                                    </a>
                                  )}
                                  {item.kind !== 'playlist' && (
                                    <MusicActionMenuItem
                                      data-library-add-to-playlist
                                      onClick={() => {
                                        close();
                                        openPlaylistModal(item);
                                      }}
                                      className="text-[var(--tl-text-primary)]"
                                    >
                                      <ListPlus className="w-4 h-4 shrink-0 text-[var(--tl-text-secondary)]" />
                                      <span>{t.addToPlaylist}</span>
                                    </MusicActionMenuItem>
                                  )}
                                  {(item.sourceUrl || item.kind !== 'playlist') && (
                                    <div className="h-px bg-[var(--tl-border)] my-1" />
                                  )}
                                  <MusicActionMenuItem
                                    data-library-remove-item
                                    onClick={() => {
                                      close();
                                      void setPlaylistItem(selectedPlaylist.id, item, false);
                                    }}
                                    className="text-rose-400 [.theme-clean-light_&]:text-rose-700"
                                  >
                                    <Trash2 className="w-4 h-4 shrink-0" />
                                    <span>{t.removeFromPlaylist}</span>
                                  </MusicActionMenuItem>
                                </>
                              )}
                            </MusicActionMenu>
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--tl-border)]">
                          <div className="flex items-center gap-2 min-w-0">
                            {mode === 'history' && item.watchCount && item.watchCount > 1 && (
                              <span className="text-[10px] font-mono text-[var(--tl-accent-text)] bg-[var(--tl-accent-soft)] px-2 py-0.5 rounded-full border border-[var(--tl-accent-border)]">
                                {t.watchedCountLabel.replace('{count}', String(item.watchCount))}
                              </span>
                            )}
                            {item.sourceUrl && (
                              <a
                                href={item.sourceUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                title={t.openOriginalSource}
                                aria-label={t.openOriginalSource}
                                className="p-1.5 rounded-lg text-[var(--tl-text-muted)] hover:text-[var(--tl-accent-text)] hover:bg-[var(--tl-surface-hover)] transition-colors"
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                              </a>
                            )}
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            {item.kind === 'video' && (
                              <TimelineSaveVideoButton
                                videoUrl={item.sourceUrl || item.videoUrl}
                                videoId={item.id || item.key}
                                title={item.title || ''}
                                profileUrl={item.creatorUrl}
                                profileName={creatorDisplay || 'Creator'}
                                thumbnailUrl={item.thumbnailUrl}
                                streamUrl={item.masterHlsUrl || item.qualities?.[0]?.streamUrl || item.videoUrl}
                                variant="library"
                              />
                            )}
                            {item.kind !== 'playlist' && (
                              <button
                                type="button"
                                data-library-add-to-playlist
                                onClick={() => openPlaylistModal(item)}
                                title={t.addToPlaylist}
                                aria-label={t.addToPlaylist}
                                className="p-1.5 rounded-lg text-[var(--tl-text-muted)] hover:text-[var(--tl-accent-text)] hover:bg-[var(--tl-accent-soft)] transition-colors"
                              >
                                <ListPlus className="w-4 h-4" />
                              </button>
                            )}

                            {mode === 'history' && (
                              <button
                                type="button"
                                data-library-remove-item
                                onClick={() => void removeHistoryItem(item.key)}
                                title={t.removeFromHistory}
                                aria-label={t.removeFromHistory}
                                className="p-1.5 rounded-lg text-[var(--tl-text-muted)] hover:text-rose-400 hover:bg-rose-500/10 transition-colors"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            )}

                            {mode === 'liked' && (
                              <button
                                type="button"
                                data-library-remove-item
                                onClick={() => void setLikedItem(item, false)}
                                title={t.unlike}
                                aria-label={t.unlike}
                                className="p-1.5 rounded-lg text-rose-400 hover:text-rose-300 hover:bg-rose-500/10 transition-colors"
                              >
                                <Heart className="w-4 h-4 fill-rose-500" />
                              </button>
                            )}

                            {mode === 'favorites' && (
                              <button
                                type="button"
                                data-library-remove-item
                                onClick={() => void setFavoriteItem(item, false)}
                                title={t.unfavorite}
                                aria-label={t.unfavorite}
                                className="p-1.5 rounded-lg text-[var(--tl-accent-text)] hover:text-rose-400 hover:bg-rose-500/10 transition-colors"
                              >
                                <Bookmark className="w-4 h-4 fill-current" />
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Floating Multi-Select Action Bar inside Playlist Detail */}
      {mode === 'playlists' && selectedPlaylist && selectionMode && !watchSession && (
        <div
          data-playlist-selection-bar
          className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 w-[min(95vw,680px)] rounded-2xl bg-[var(--tl-surface)]/95 backdrop-blur-xl border border-[var(--tl-border-strong)] shadow-2xl px-3.5 py-2.5 flex items-center justify-between gap-2.5 flex-wrap"
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-semibold text-[var(--tl-text-primary)] whitespace-nowrap">
              {t.selectedCount.replace('{count}', String(selectedKeys.size))}
            </span>
            <button
              type="button"
              data-playlist-select-all
              onClick={() => {
                if (selectedKeys.size === displayedItems.length && displayedItems.length > 0) {
                  setSelectedKeys(new Set());
                } else {
                  setSelectedKeys(new Set(displayedItems.map((it) => it.key)));
                }
              }}
              className="h-9 px-3 rounded-full bg-[var(--tl-surface-elevated)] border border-[var(--tl-border)] text-xs font-medium text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)] leading-tight whitespace-nowrap transition-colors"
            >
              {selectedKeys.size === displayedItems.length && displayedItems.length > 0
                ? t.deselectAll
                : t.selectAll}
            </button>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              data-playlist-batch-save-offline
              disabled={selectedKeys.size === 0 || Boolean(offlineBatchProgress && !offlineBatchProgress.done)}
              onClick={() => {
                const subset = selectedPlaylist.items.filter((it) => selectedKeys.has(it.key));
                setOfflineQualityPrompt({ mode: 'batch', playlist: selectedPlaylist, subsetItems: subset });
              }}
              className="h-9 px-3 rounded-full bg-[var(--tl-surface-elevated)] border border-[var(--tl-border)] hover:border-emerald-500/40 text-xs font-medium text-[var(--tl-text-primary)] hover:text-emerald-300 inline-flex items-center gap-1.5 disabled:opacity-40 leading-tight whitespace-nowrap transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{t.saveOffline}</span>
            </button>
            <button
              type="button"
              data-playlist-batch-move
              disabled={selectedKeys.size === 0}
              onClick={() => setMoveModalOpen(true)}
              className="h-9 px-3.5 rounded-full bg-[var(--tl-accent)] hover:bg-[var(--tl-accent-hover)] text-xs font-semibold text-[var(--tl-accent-contrast)] inline-flex items-center gap-1.5 disabled:opacity-40 leading-tight whitespace-nowrap transition-colors"
            >
              <FolderInput className="w-3.5 h-3.5" />
              <span>{t.moveToPlaylist}</span>
            </button>
            <button
              type="button"
              data-playlist-batch-remove
              disabled={selectedKeys.size === 0}
              onClick={() => void handleBatchRemove()}
              title={t.removeFromPlaylist}
              aria-label={t.removeFromPlaylist}
              className="h-9 w-9 rounded-full bg-[var(--tl-surface-elevated)] border border-[var(--tl-border)] hover:border-rose-500/40 hover:bg-rose-500/15 text-[var(--tl-text-secondary)] hover:text-rose-300 inline-flex items-center justify-center disabled:opacity-40 transition-colors"
            >
              <Trash2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectionMode(false);
                setSelectedKeys(new Set());
              }}
              aria-label={t.cancel}
              className="h-9 w-9 rounded-full bg-[var(--tl-surface-elevated)] border border-[var(--tl-border)] text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)] inline-flex items-center justify-center transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Move Selected Items to Another Playlist Modal */}
      {moveModalOpen && selectedPlaylist && (
        <div
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          data-move-playlist-modal
          onClick={() => setMoveModalOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl bg-[var(--tl-surface)] border border-[var(--tl-border-strong)] shadow-2xl p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-bold text-[var(--tl-text-primary)]">
                {t.moveSelectedTitle.replace('{count}', String(selectedKeys.size))}
              </h2>
              <button
                type="button"
                onClick={() => setMoveModalOpen(false)}
                aria-label={t.closeModal}
                className="h-8 w-8 rounded-lg text-[var(--tl-text-muted)] hover:text-[var(--tl-text-primary)] hover:bg-[var(--tl-surface-hover)] inline-flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="max-h-56 overflow-y-auto space-y-1.5">
              {playlists.filter((pl) => pl.id !== selectedPlaylist.id).length === 0 ? (
                <p className="text-xs text-[var(--tl-text-muted)] py-3 text-center">{t.noOtherPlaylists}</p>
              ) : (
                playlists
                  .filter((pl) => pl.id !== selectedPlaylist.id)
                  .map((target) => (
                    <button
                      key={target.id}
                      type="button"
                      data-move-target-playlist={target.id}
                      onClick={() => void handleBatchMoveToPlaylist(target.id, target.name)}
                      className="w-full h-10 px-3 rounded-xl bg-[var(--tl-surface-elevated)] border border-[var(--tl-border)] hover:border-[var(--tl-accent-border)] flex items-center justify-between gap-2 text-xs font-semibold text-[var(--tl-text-primary)] transition-colors"
                    >
                      <span className="truncate flex items-center gap-2">
                        <ListVideo className="w-4 h-4 text-[var(--tl-accent-text)] shrink-0" />
                        <span className="truncate">{target.name}</span>
                      </span>
                      <span className="font-mono text-[11px] text-[var(--tl-text-muted)] shrink-0">
                        {target.items.length}
                      </span>
                    </button>
                  ))
              )}
            </div>
            <form onSubmit={(e) => void handleCreateAndMove(e)} className="pt-2 border-t border-[var(--tl-border)] flex items-center gap-2">
              <input
                type="text"
                value={moveNewPlaylistName}
                onChange={(e) => setMoveNewPlaylistName(e.target.value)}
                placeholder={t.playlistNamePlaceholder}
                className="flex-1 h-9 px-3 rounded-xl bg-[var(--tl-surface-elevated)] border border-[var(--tl-border)] text-xs text-[var(--tl-text-primary)] placeholder:text-[var(--tl-text-muted)] focus:outline-none focus:border-[var(--tl-accent)]"
              />
              <button
                type="submit"
                disabled={!moveNewPlaylistName.trim()}
                className="h-9 px-3 rounded-xl bg-[var(--tl-accent)] hover:bg-[var(--tl-accent-hover)] text-xs font-bold text-[var(--tl-accent-contrast)] disabled:opacity-40 whitespace-nowrap leading-tight"
              >
                {t.createAndMove}
              </button>
            </form>
          </div>
        </div>
      )}

      <OfflineVideoQualityDialog
        open={Boolean(offlineQualityPrompt)}
        title={
          offlineQualityPrompt?.mode === 'single'
            ? (offlineQualityPrompt.item.title || t.unknownTitle)
            : offlineQualityPrompt?.playlist.name
        }
        itemCount={
          offlineQualityPrompt
            ? offlineQualityPrompt.mode === 'single'
              ? 1
              : (offlineQualityPrompt.subsetItems ?? offlineQualityPrompt.playlist.items).filter(isTimelinePlaylistSaveableItem).length
            : undefined
        }
        defaultQuality={defaultOfflineQuality}
        language={language}
        onCancel={() => setOfflineQualityPrompt(null)}
        onConfirm={(quality, saveAsDefault) => {
          const target = offlineQualityPrompt;
          setOfflineQualityPrompt(null);
          if (!target) return;
          if (saveAsDefault) {
            updateSettings({ offlineVideoQuality: quality });
          }
          if (target.mode === 'single') {
            void handleSaveSingleItemOffline(target.playlist, target.item, quality);
          } else {
            void handleSaveOfflineBatch(target.playlist, target.subsetItems, quality);
          }
        }}
      />

      <PhotoLightboxModal
        lightbox={lightbox}
        onClose={() => setLightbox((prev) => ({ ...prev, isOpen: false, isLoadingAlbum: false }))}
        onNext={() =>
          setLightbox((prev) => ({
            ...prev,
            currentIndex: prev.images.length ? (prev.currentIndex + 1) % prev.images.length : 0,
          }))
        }
        onPrev={() =>
          setLightbox((prev) => ({
            ...prev,
            currentIndex: prev.images.length
              ? (prev.currentIndex - 1 + prev.images.length) % prev.images.length
              : 0,
          }))
        }
      />
    </div>
  );
};
