import { useShallow } from 'zustand/react/shallow';
import React, { useState, useEffect, useMemo } from 'react';
import {
  FolderHeart,
  Folder,
  FolderPlus,
  Edit2,
  Search,
  Download,
  Trash2,
  ArrowUpDown,
  Layers,
  Sparkles,
  CheckSquare,
  Check,
  Square,
  X,
  Image as ImageIcon,
  Video as VideoIcon,
  HardDrive,
  Cloud,
  Clapperboard,
  Calendar,
  Clock,
  Heart,
  Flame,
  RefreshCw,
  Eye,
  SlidersHorizontal,
  WifiOff,
  Compass,
  Filter,
  Loader2,
} from 'lucide-react';
import { useAppStore, getCanonicalMediaFingerprint } from '../../store/useAppStore';
import { ContentSafetyBadge, ContentSafetyMenuItem } from '../common/ContentSafetyMenuItem';
import { reconcileOfflineSafetyFromCatalog, resolveEffectiveIsNsfw, useContentSafetyStore } from '../../store/useContentSafetyStore';
import { Album } from '../../types';
import { translations } from '../../i18n/translations';
import { matchesPaletteFuzzy } from '../../services/colorExtractor';
import { formatFileSize } from '../../utils/formatters';
import { getAlbumMediaSummary, hasAlbumVideoTransport, matchesAlbumMediaFilter } from '../../utils/mediaClassification';
import { ColorFilterPopover } from '../common/ColorFilterPopover';
import { OfflineSafetySelector, type OfflineSafetyFilter } from '../common/OfflineSafetySelector';
import { ModalPortal } from '../common/ModalPortal';
import { StableVirtualTable, VirtualCollection } from '../common/VirtualCollection';
import { PullToRefreshPill, usePullToRefresh } from '../common/usePullToRefresh';
import { GalleryFolderMegaMenu } from './GalleryFolderMegaMenu';
import { OfflineSavedBadge } from '../common/OfflineSavedBadge';
import {
  OFFLINE_PHOTOS_CHANGED_EVENT,
  listOfflinePhotoAlbumIds,
  listOfflinePhotoAlbumsAsAlbums,
} from '../../services/photoOfflineDb';
import { isAndroidEmbeddedApp, isServerConfigured } from '../../services/apiBase';
import { useBrowserOnline } from '../../hooks/useBrowserOnline';
import type { Album as GalleryAlbum } from '../../types';
import { formatFolderDisplayName, syncDeletedFolderInCategories, syncRenamedFolderInCategories } from '../../services/galleryFolderCategories';

export const GalleryView: React.FC = () => {
  // Always render the exact same GalleryView UX online and offline (never redirect to a separate offline page).
  const [offlineOnly, setOfflineOnly] = useState(false);
  const [offlineAlbumIds, setOfflineAlbumIds] = useState<Set<string>>(() => new Set());
  const [offlineAlbums, setOfflineAlbums] = useState<GalleryAlbum[]>([]);
  const [isDesktop, setIsDesktop] = useState<boolean>(() =>
    typeof window === 'undefined' ? true : window.matchMedia('(min-width: 768px)').matches
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(min-width: 768px)');
    const update = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    setIsDesktop(mq.matches);
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);
  const {
    albums,
    albumFolders,
    syncAlbums,
    syncAlbumFolders,
    activeAlbumFolder,
    setActiveAlbumFolder,
    activeAlbumFolderModal,
    setActiveAlbumFolderModal,
    createAlbumFolder,
    renameAlbumFolder,
    deleteAlbumFolder,
    moveAlbumsToFolder,
    galleryViewMode,
    setGalleryViewMode,
    gallerySearchQuery,
    setGallerySearchQuery,
    galleryColorFilter,
    setGalleryColorFilter,
    galleryTagFilter,
    setGalleryTagFilter,
    gallerySortBy,
    setGallerySortBy,
    gallerySortOrder,
    toggleGallerySortOrder,
    selectedAlbumIds,
    toggleSelectAlbum,
    selectAllAlbums,
    clearSelectedAlbums,
    toggleFavoriteAlbum,
    navigateToView,
    deleteAlbum,
    openExportModal,
    openLightbox,
    setSlideshowOpen,
    setGlobalSliderConfig,
    settings,
    highlightedItemId,
    isRenewingBatchStreams,
    batchRenewProgress,
    refreshBatchAlbumStreams,
  } = useAppStore(
    useShallow(state => ({
      albums: state.albums,
      albumFolders: state.albumFolders,
      syncAlbums: state.syncAlbums,
      syncAlbumFolders: state.syncAlbumFolders,
      activeAlbumFolder: state.activeAlbumFolder,
      setActiveAlbumFolder: state.setActiveAlbumFolder,
      activeAlbumFolderModal: state.activeAlbumFolderModal,
      setActiveAlbumFolderModal: state.setActiveAlbumFolderModal,
      createAlbumFolder: state.createAlbumFolder,
      renameAlbumFolder: state.renameAlbumFolder,
      deleteAlbumFolder: state.deleteAlbumFolder,
      moveAlbumsToFolder: state.moveAlbumsToFolder,
      galleryViewMode: state.galleryViewMode,
      setGalleryViewMode: state.setGalleryViewMode,
      gallerySearchQuery: state.gallerySearchQuery,
      setGallerySearchQuery: state.setGallerySearchQuery,
      galleryColorFilter: state.galleryColorFilter,
      setGalleryColorFilter: state.setGalleryColorFilter,
      galleryTagFilter: state.galleryTagFilter,
      setGalleryTagFilter: state.setGalleryTagFilter,
      gallerySortBy: state.gallerySortBy,
      setGallerySortBy: state.setGallerySortBy,
      gallerySortOrder: state.gallerySortOrder,
      toggleGallerySortOrder: state.toggleGallerySortOrder,
      selectedAlbumIds: state.selectedAlbumIds,
      toggleSelectAlbum: state.toggleSelectAlbum,
      selectAllAlbums: state.selectAllAlbums,
      clearSelectedAlbums: state.clearSelectedAlbums,
      toggleFavoriteAlbum: state.toggleFavoriteAlbum,
      navigateToView: state.navigateToView,
      deleteAlbum: state.deleteAlbum,
      openExportModal: state.openExportModal,
      openLightbox: state.openLightbox,
      setSlideshowOpen: state.setSlideshowOpen,
      setGlobalSliderConfig: state.setGlobalSliderConfig,
      settings: state.settings,
      highlightedItemId: state.highlightedItemId,
      isRenewingBatchStreams: state.isRenewingBatchStreams,
      batchRenewProgress: state.batchRenewProgress,
      refreshBatchAlbumStreams: state.refreshBatchAlbumStreams,
    }))
  );

  const isEn = settings?.language === 'en-US';
  const frosted = settings.interactiveMeshBackground === true && !settings.disableAllAnimations;

  const t: any = translations[settings.language].gallery || {};
  const tSafe = translations[settings.language]?.safeMode || translations['pt-BR'].safeMode;
  const safeModeEnabled = useContentSafetyStore(s => s.enabled);
  const setEntityOverridesBatch = useContentSafetyStore(s => s.setEntityOverridesBatch);
  const [batchSafetyAction, setBatchSafetyAction] = useState<'nsfw' | 'sfw' | null>(null);
  const addNotification = useAppStore(state => state.addNotification);
  const tGlobalSlider: any = translations[settings.language].globalSlider || {};
  const uploadPhotoAlbum = useAppStore(state => state.uploadPhotoAlbum);

  const safetyHydrated = useContentSafetyStore(s => s.hydrated);
  const canSyncRemote = safetyHydrated && !(isAndroidEmbeddedApp() && !isServerConfigured());

  // Sync albums and folders on mount (skip server calls when offline or Android has no server configured).
  useEffect(() => {
    if (!canSyncRemote) return;
    syncAlbums(false);
    syncAlbumFolders();
  }, [canSyncRemote, syncAlbums, syncAlbumFolders]);

  // Track offline-saved album IDs and hydrate offline album cards for seamless offline browsing.
  useEffect(() => {
    let active = true;
    let reqSeq = 0;
    let revoke: (() => void) | null = null;
    const refreshOffline = async () => {
      const mySeq = ++reqSeq;
      try {
        const ids = await listOfflinePhotoAlbumIds();
        if (!active || mySeq !== reqSeq) return;
        setOfflineAlbumIds(ids);
        const hydrated = await listOfflinePhotoAlbumsAsAlbums();
        if (!active || mySeq !== reqSeq) {
          hydrated.revokeAll();
          return;
        }
        if (revoke) revoke();
        revoke = hydrated.revokeAll;
        setOfflineAlbums(hydrated.albums);
      } catch {
        // IndexedDB unavailable.
      }
    };
    void refreshOffline();
    window.addEventListener(OFFLINE_PHOTOS_CHANGED_EVENT, refreshOffline);
    return () => {
      active = false;
      window.removeEventListener(OFFLINE_PHOTOS_CHANGED_EVENT, refreshOffline);
      if (revoke) revoke();
    };
  }, []);

  const hideNsfwOffline = useContentSafetyStore(
    s => s.connection === 'denied',
  );
  const safetyOverrides = useContentSafetyStore(s => s.overrides);
  const isBrowserOnline = useBrowserOnline();
  const onlineAlbumById = useMemo(
    () => new Map(albums.map(a => [a.id, a])),
    [albums],
  );
  useEffect(() => {
    if (!safeModeEnabled && albums.length > 0) {
      void reconcileOfflineSafetyFromCatalog(safetyOverrides).catch(() => {});
    }
  }, [safeModeEnabled, albums, safetyOverrides]);
  const isAlbumEffectiveNsfw = useMemo(() => {
    return (album: Album): boolean => {
      const onlineMeta = onlineAlbumById.get(album.id)?.contentSafety;
      return resolveEffectiveIsNsfw(
        'albums',
        album.id,
        onlineMeta ?? album.contentSafety,
        safetyOverrides,
        album.contentSafety?.isNsfw,
      );
    };
  }, [onlineAlbumById, safetyOverrides]);
  const visibleOfflineAlbums = useMemo(
    () => (hideNsfwOffline ? offlineAlbums.filter(a => !isAlbumEffectiveNsfw(a)) : offlineAlbums),
    [hideNsfwOffline, isAlbumEffectiveNsfw, offlineAlbums],
  );
  const offlineCoverMap = useMemo(
    () => new Map(visibleOfflineAlbums.map(a => [a.id, a.coverImage])),
    [visibleOfflineAlbums],
  );
  const isShowingOfflineList =
    offlineOnly || !isBrowserOnline || (!canSyncRemote && albums.length === 0);
  const displayAlbums = isShowingOfflineList ? visibleOfflineAlbums : albums;

  // Scroll to highlighted item if coming from redirect badge
  useEffect(() => {
    if (highlightedItemId) {
      const timer = setTimeout(() => {
        const el = document.querySelector(`[data-album-id="${highlightedItemId}"]`);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 200);
      return () => clearTimeout(timer);
    }
  }, [highlightedItemId]);

  const [localDomainFilter, setLocalDomainFilter] = useState<string>('');
  const [mediaTypeFilter, setMediaTypeFilter] = useState<'all' | 'photo' | 'video' | 'gif'>('all');
  const [originFilter, setOriginFilter] = useState<'all' | 'local' | 'remote'>('all');
  const defaultSafetyFilter: OfflineSafetyFilter = safeModeEnabled ? 'sfw' : 'all';
  const [safetyFilter, setSafetyFilter] = useState<OfflineSafetyFilter>(defaultSafetyFilter);
  useEffect(() => {
    setSafetyFilter(safeModeEnabled ? 'sfw' : 'all');
  }, [safeModeEnabled]);
  const showSafetySelector = !safeModeEnabled || isShowingOfflineList;
  const [favoritesOnly, setFavoritesOnly] = useState<boolean>(false);
  const [mobileMoreFiltersOpen, setMobileMoreFiltersOpen] = useState<boolean>(false);

  // Detect duplicate albums
  const duplicateAlbumMap = useMemo(() => {
    const counts = new Map<string, number>();
    displayAlbums.forEach(a => {
      const key = getCanonicalMediaFingerprint(a.title, a.sourceUrl);
      if (key) {
        counts.set(key, (counts.get(key) || 0) + 1);
      }
    });
    return counts;
  }, [displayAlbums]);

  // Manual Photo Album Upload States
  const [isUploadModalOpen, setIsUploadModalOpen] = useState(false);
  const [uploadTitle, setUploadTitle] = useState('');
  const [uploadFiles, setUploadFiles] = useState<File[]>([]);
  const [uploadFolder, setUploadFolder] = useState<string>('Geral');
  const [uploadCustomFolder, setUploadCustomFolder] = useState<string>('');
  const [isUploadingAlbum, setIsUploadingAlbum] = useState(false);
  const [albumToDelete, setAlbumToDelete] = useState<{ id: string; title: string } | null>(null);
  const [folderToDelete, setFolderToDelete] = useState<string | null>(null);
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [isConfirmingBatchDelete, setIsConfirmingBatchDelete] = useState(false);

  // Album Folders Modal States
  const [folderNameInput, setFolderNameInput] = useState('');
  const [targetMoveFolder, setTargetMoveFolder] = useState('Geral');

  const isLocalAlbum = (album: Album) =>
    album.sourceOrigin === 'local' ||
    album.sourceDomain === 'Upload Local' ||
    album.sourceUrl?.startsWith('local://') ||
    album.id.startsWith('manual-') ||
    album.id.startsWith('local-');

  // Counts for pills
  const mediaCounts = useMemo(() => {
    let photo = 0;
    let video = 0;
    let gif = 0;
    let local = 0;
    let remote = 0;
    let sfw = 0;
    let nsfw = 0;
    let favorites = 0;
    let totalImages = 0;
    for (const a of displayAlbums) {
      totalImages += a.imageCount || 0;
      if (a.isFavorite) favorites++;
      if (matchesAlbumMediaFilter(a, 'photo')) photo++;
      if (matchesAlbumMediaFilter(a, 'video')) video++;
      if (matchesAlbumMediaFilter(a, 'gif')) gif++;
      if (isLocalAlbum(a)) local++;
      else remote++;
      if (isAlbumEffectiveNsfw(a)) nsfw++;
      else sfw++;
    }
    return { photo, video, gif, local, remote, sfw, nsfw, favorites, totalImages };
  }, [displayAlbums, isAlbumEffectiveNsfw]);

  // Ultra-fast memoized filter & sort
  const filtered = useMemo(() => {
    const q = gallerySearchQuery.trim().toLowerCase();
    const result = displayAlbums.filter(album => {
      if (q) {
        const matchesTitle = album.title.toLowerCase().includes(q);
        const matchesDomain = album.sourceDomain.toLowerCase().includes(q);
        const matchesTag = album.tags.some(tag => tag.toLowerCase().includes(q));
        const matchesDate = (album.createdAt || '').toLowerCase().includes(q);
        if (!matchesTitle && !matchesDomain && !matchesTag && !matchesDate) return false;
      }

      if (favoritesOnly && !album.isFavorite) return false;
      if (galleryTagFilter && !album.tags.includes(galleryTagFilter)) return false;
      if (localDomainFilter && album.sourceDomain !== localDomainFilter) return false;
      if (!matchesAlbumMediaFilter(album, mediaTypeFilter)) return false;

      const local = isLocalAlbum(album);
      if (originFilter === 'local' && !local) return false;
      if (originFilter === 'remote' && local) return false;

      if (showSafetySelector) {
        const effectiveNsfw = isAlbumEffectiveNsfw(album);
        if (safetyFilter === 'sfw' && effectiveNsfw) return false;
        if (safetyFilter === 'nsfw' && !effectiveNsfw) return false;
      }

      if (galleryColorFilter) {
        const pal = album.coverColorPalette || [];
        if (!matchesPaletteFuzzy(pal, galleryColorFilter)) return false;
      }

      if (activeAlbumFolder && !favoritesOnly && (album.folder || 'Geral') !== activeAlbumFolder) return false;

      return true;
    });

    const parseTime = (dateStr?: string) => {
      if (!dateStr) return 0;
      const parsed = new Date(dateStr).getTime();
      if (!isNaN(parsed) && parsed > 0) return parsed;
      const clean = dateStr.replace(' UTC', 'Z').replace(' ', 'T');
      const fallback = new Date(clean).getTime();
      return !isNaN(fallback) ? fallback : 0;
    };

    result.sort((a, b) => {
      let cmp = 0;
      if (gallerySortBy === 'name') {
        cmp = a.title.localeCompare(b.title);
      } else if (gallerySortBy === 'count') {
        cmp = a.imageCount - b.imageCount;
      } else if (gallerySortBy === 'size') {
        cmp = a.totalSizeBytes - b.totalSizeBytes;
      } else if (gallerySortBy === 'favorites') {
        const favA = a.isFavorite ? 1 : 0;
        const favB = b.isFavorite ? 1 : 0;
        cmp = favA - favB;
        if (cmp === 0) {
          const timeA = parseTime(a.createdAt) || parseTime(a.updatedAt);
          const timeB = parseTime(b.createdAt) || parseTime(b.updatedAt);
          cmp = timeA - timeB;
        }
      } else if (gallerySortBy === 'modified') {
        const timeA = parseTime(a.updatedAt) || parseTime(a.createdAt);
        const timeB = parseTime(b.updatedAt) || parseTime(b.createdAt);
        cmp = timeA - timeB;
      } else {
        const timeA = parseTime(a.createdAt) || parseTime(a.updatedAt);
        const timeB = parseTime(b.createdAt) || parseTime(b.updatedAt);
        cmp = timeA - timeB;
      }

      if (cmp === 0) {
        cmp = (a.id || '').localeCompare(b.id || '');
      }

      return gallerySortOrder === 'asc' ? cmp : -cmp;
    });

    return result;
  }, [
    displayAlbums,
    gallerySearchQuery,
    favoritesOnly,
    galleryTagFilter,
    localDomainFilter,
    mediaTypeFilter,
    originFilter,
    showSafetySelector,
    safetyFilter,
    isAlbumEffectiveNsfw,
    galleryColorFilter,
    activeAlbumFolder,
    gallerySortBy,
    gallerySortOrder,
  ]);

  const allTags = useMemo<string[]>(() => {
    return Array.from(new Set(displayAlbums.flatMap(a => a.tags))).filter(Boolean).sort();
  }, [displayAlbums]);

  const allDomains = useMemo<string[]>(() => {
    return Array.from(new Set(displayAlbums.map(a => a.sourceDomain))).filter(Boolean).sort();
  }, [displayAlbums]);

  const isAlbumWithVideos = (album: Album) => hasAlbumVideoTransport(album);

  const showRenewStreamsBtn =
    mediaTypeFilter === 'video' || (Boolean(activeAlbumFolder) && filtered.some(isAlbumWithVideos));

  const videoAlbumsInList = useMemo(() => {
    return mediaTypeFilter === 'video' ? filtered : filtered.filter(isAlbumWithVideos);
  }, [filtered, mediaTypeFilter]);

  const handleRenewAllListStreams = async (targetIds?: string[]) => {
    const ids = targetIds && targetIds.length > 0 ? targetIds : videoAlbumsInList.map(a => a.id);
    if (!ids.length || isRenewingBatchStreams) return;
    await refreshBatchAlbumStreams(ids);
  };

  const resetAllFilters = () => {
    setMediaTypeFilter('all');
    setOriginFilter('all');
    setSafetyFilter(safeModeEnabled ? 'sfw' : 'all');
    setLocalDomainFilter('');
    setGalleryTagFilter(null);
    setGalleryColorFilter(null);
    setGallerySearchQuery('');
    setActiveAlbumFolder(null);
    setFavoritesOnly(false);
  };

  const hasActiveSecondaryFilters = Boolean(
    localDomainFilter ||
      galleryTagFilter ||
      galleryColorFilter ||
      originFilter !== 'all' ||
      (showSafetySelector && safetyFilter !== (safeModeEnabled ? 'sfw' : 'all'))
  );

  const handleQuickPreview = (e: React.MouseEvent, album: Album) => {
    e.stopPropagation();
    const firstImg = album.images?.[0];
    if (firstImg) {
      openLightbox(firstImg, album);
    } else if (album.coverImage) {
      openLightbox(
        {
          id: `${album.id}-cover`,
          thumbnailUrl: album.coverImage,
          originalUrl: album.rawCoverImage || album.coverImage,
          previewUrl: album.coverImage,
          title: album.title,
          width: 0,
          height: 0,
          fileSizeBytes: album.totalSizeBytes || 0,
          aspectRatio: '16:9',
          megapixels: 0,
          format: 'jpeg',
          isResolvedOriginal: true,
          status: 'resolved',
          aestheticScore: 0,
          sharpnessScore: 0,
          colorPalette: album.coverColorPalette || [],
          tags: album.tags || [],
        },
        album
      );
    } else {
      navigateToView('album-detail', album.id);
    }
  };

  // Surface helper classes: theme-aware Frosted Glass (ON) vs solid theme surface (OFF)
  const panelSurfaceCls = frosted
    ? 'bg-stitch-surface-low/45 backdrop-blur-xl border border-stitch-outline-variant/50 shadow-lg'
    : 'bg-stitch-surface-low border border-stitch-outline-variant';

  const inputSurfaceCls = frosted
    ? 'bg-stitch-surface-lowest/55 backdrop-blur-md border border-stitch-outline-variant/50'
    : 'bg-stitch-surface-lowest border border-stitch-outline-variant';

  const controlSurfaceCls = frosted
    ? 'bg-stitch-surface-container/55 backdrop-blur-md border border-stitch-outline-variant/50'
    : 'bg-stitch-surface-container border border-stitch-outline-variant';

  const cardSurfaceCls = frosted
    ? 'bg-stitch-surface-low/45 backdrop-blur-xl border border-stitch-outline-variant/50 hover:border-stitch-primary/50 shadow-lg'
    : 'bg-stitch-surface-low border border-stitch-outline-variant hover:border-stitch-primary/50';

  const galleryPtrLabels = useMemo(() => {
    const s = translations[settings.language].settings;
    return {
      pull: s.pullToRefreshPull || (isEn ? 'Pull to refresh' : 'Puxe para atualizar'),
      release: s.pullToRefreshRelease || (isEn ? 'Release to refresh' : 'Solte para atualizar'),
      refreshing: s.pullToRefreshRefreshing || (isEn ? 'Refreshing...' : 'Atualizando...'),
    };
  }, [isEn, settings.language]);

  const galleryPtrRef = React.useRef<HTMLDivElement>(null);
  const galleryPtr = usePullToRefresh({
    enabled: canSyncRemote,
    boundaryRef: galleryPtrRef,
    getScrollContainer: () => galleryPtrRef.current?.closest('main') as HTMLElement | null,
    onRefresh: async () => {
      if (!canSyncRemote) return;
      await Promise.allSettled([syncAlbums(false), syncAlbumFolders()]);
    },
    labels: galleryPtrLabels,
  });

  const subtitleText =
    filtered.length === displayAlbums.length
      ? `${displayAlbums.length} ${isEn ? 'albums' : 'álbuns'} • ${mediaCounts.totalImages.toLocaleString()} ${isEn ? 'originals on disk' : 'originais no disco'}`
      : `${filtered.length} / ${displayAlbums.length} ${isEn ? 'albums' : 'álbuns'} • ${filtered.reduce((acc, a) => acc + (a.imageCount || 0), 0).toLocaleString()} ${isEn ? 'items' : 'itens'}`;

  const mobileSubtitleText =
    filtered.length === displayAlbums.length
      ? `${displayAlbums.length} ${isEn ? 'albums' : 'álbuns'} • ${mediaCounts.totalImages.toLocaleString()} ${isEn ? 'originals' : 'originais'}`
      : `${filtered.length}/${displayAlbums.length} ${isEn ? 'albums' : 'álbuns'}`;

  return (
    <div
      ref={galleryPtrRef}
      data-testid="gallery-stitch-root"
      data-frosted={frosted ? 'on' : 'off'}
      className={`min-h-full w-full font-body text-stitch-on-background ${
        frosted ? 'bg-transparent' : 'bg-stitch-background'
      }`}
    >
      <PullToRefreshPill bindings={galleryPtr} initialLabel={galleryPtrLabels.pull} />
      <div className="px-3 py-3 pb-20 md:py-3 imagex-desktop-shell-container flex flex-col gap-3 md:gap-2.5 max-w-[1440px] w-full mx-auto min-w-0">
        {/* 3. Page Title & Primary Action Row (Single active tree: Desktop OR Mobile) */}
        {isDesktop ? (
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-[12px] bg-stitch-primary/20 border border-stitch-primary/40 flex items-center justify-center text-stitch-on-primary-container shrink-0">
              <FolderHeart size={20} />
            </div>
            <div className="min-w-0">
              <h1 className="font-headline text-stitch-headline-md text-stitch-on-surface truncate">
                {t.title || (isEn ? 'Saved Albums Library' : 'Biblioteca de Álbuns Salvos')}
              </h1>
              <p className="font-body text-stitch-body-sm text-stitch-on-surface-variant tabular-nums">
                {subtitleText}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
            {/* Offline Saved Albums Toggle Pill (filters the same GalleryView in-place) */}
            <button
              type="button"
              aria-pressed={offlineOnly}
              data-testid="gallery-offline-filter-btn"
              onClick={() => setOfflineOnly(v => !v)}
              title={translations[settings.language]?.localLibrary?.photos || (isEn ? 'Albums saved offline' : 'Álbuns salvos offline')}
              className={`inline-flex items-center gap-1.5 px-3 xl:px-3.5 py-2 rounded-full border font-label text-stitch-label-md shrink-0 transition-colors cursor-pointer ${
                offlineOnly
                  ? 'bg-emerald-600 text-white border-emerald-400/70 shadow-sm'
                  : 'bg-stitch-success-container/70 border-stitch-success/40 text-stitch-on-success-container hover:bg-stitch-success-container'
              }`}
            >
              <WifiOff size={15} className={offlineOnly ? 'text-white' : 'text-stitch-success'} aria-hidden="true" />
              <span>Offline ({visibleOfflineAlbums.length})</span>
            </button>

            {/* Slider Global Pill */}
            <button
              type="button"
              onClick={() => {
                if (activeAlbumFolder) {
                  setGlobalSliderConfig({
                    scope: 'all_app',
                    sequenceMode: 'folder',
                    selectedFolder: activeAlbumFolder,
                  });
                } else {
                  setGlobalSliderConfig({ scope: 'all_app' });
                }
                setSlideshowOpen(true, 0, 'global');
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-stitch-primary text-stitch-on-primary shadow-md hover:bg-stitch-primary-container font-label text-stitch-label-md shrink-0 transition-colors cursor-pointer"
            >
              <Sparkles size={15} />
              <span>{tGlobalSlider.launchButton || 'Slider Global (App Todo)'}</span>
            </button>

            {/* Shorts Pill */}
            <button
              type="button"
              onClick={() => navigateToView('shorts')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-stitch-error-container border border-stitch-error/40 text-stitch-on-error-container hover:bg-stitch-error/25 font-label text-stitch-label-md shrink-0 transition-colors cursor-pointer"
            >
              <Flame size={15} />
              <span>Shorts</span>
            </button>

            {/* Conditional Renew Streams */}
            {showRenewStreamsBtn && videoAlbumsInList.length > 0 && (
              <button
                type="button"
                onClick={() => handleRenewAllListStreams()}
                disabled={isRenewingBatchStreams}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-[12px] bg-stitch-primary/20 border border-stitch-primary/40 text-stitch-on-primary-container hover:bg-stitch-primary/30 font-label text-stitch-label-md shrink-0 transition-colors cursor-pointer disabled:opacity-50"
              >
                <RefreshCw size={15} className={isRenewingBatchStreams ? 'animate-spin' : ''} />
                <span>
                  {isRenewingBatchStreams
                    ? batchRenewProgress
                      ? `${isEn ? 'Renewing' : 'Renovando'} (${batchRenewProgress.current}/${batchRenewProgress.total})`
                      : isEn ? 'Renewing...' : 'Renovando...'
                    : t.renewStreams || (isEn ? 'Renew Streams' : 'Renovar Streams')}
                </span>
                {!isRenewingBatchStreams && (
                  <span className="px-1.5 py-0.5 rounded-[8px] bg-stitch-surface-lowest/40 font-stitch-mono text-stitch-mono-xs tabular-nums">
                    {videoAlbumsInList.length}
                  </span>
                )}
              </button>
            )}

            {/* Select Mode */}
            <button
              type="button"
              onClick={() => {
                if (isSelectionMode || selectedAlbumIds.length > 0) {
                  setIsSelectionMode(false);
                  clearSelectedAlbums();
                } else {
                  setIsSelectionMode(true);
                }
              }}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-[12px] font-label text-stitch-label-md shrink-0 transition-colors cursor-pointer ${
                isSelectionMode || selectedAlbumIds.length > 0
                  ? 'bg-stitch-primary text-stitch-on-primary shadow-md'
                  : 'bg-stitch-surface-container border border-stitch-outline-variant text-stitch-on-surface-variant hover:text-stitch-on-surface'
              }`}
            >
              <CheckSquare size={15} />
              <span>{isSelectionMode || selectedAlbumIds.length > 0 ? (t.done || (isEn ? 'Done' : 'Concluir')) : (t.select || (isEn ? 'Select' : 'Selecionar'))}</span>
            </button>

            {/* New Album */}
            <button
              type="button"
              onClick={() => setIsUploadModalOpen(true)}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-[12px] bg-stitch-primary text-stitch-on-primary shadow-md hover:bg-stitch-primary-container font-label text-stitch-label-md shrink-0 transition-colors cursor-pointer"
            >
              <FolderPlus size={15} />
              <span>{t.newAlbum || (isEn ? 'New Album' : 'Novo Álbum')}</span>
            </button>
          </div>
        </div>
        ) : (
        <div className="flex flex-col gap-2.5">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-9 h-9 rounded-[12px] bg-stitch-primary/20 border border-stitch-primary/40 flex items-center justify-center text-stitch-on-primary-container shrink-0">
                <FolderHeart size={18} />
              </div>
              <div className="min-w-0">
                <h1 className="font-headline text-stitch-title-md text-stitch-on-surface truncate">
                  {t.title || (isEn ? 'Saved Albums Library' : 'Biblioteca de Álbuns Salvos')}
                </h1>
                <p className="font-body text-stitch-body-sm text-stitch-on-surface-variant tabular-nums">
                  {mobileSubtitleText}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setIsUploadModalOpen(true)}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-[12px] bg-stitch-primary text-stitch-on-primary shadow-md font-label text-stitch-label-sm shrink-0 cursor-pointer"
            >
              <FolderPlus size={14} />
              <span>{isEn ? 'New' : 'Novo'}</span>
            </button>
          </div>

          <div className="flex items-center gap-2 overflow-x-auto no-scrollbar">
            <button
              type="button"
              aria-pressed={offlineOnly}
              data-testid="gallery-offline-filter-btn-mobile"
              onClick={() => setOfflineOnly(v => !v)}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full border font-label text-stitch-label-sm shrink-0 cursor-pointer transition-colors ${
                offlineOnly
                  ? 'bg-emerald-600 text-white border-emerald-400/70'
                  : 'bg-stitch-success-container/70 border-stitch-success/40 text-stitch-on-success-container'
              }`}
            >
              <WifiOff size={13} className={offlineOnly ? 'text-white' : 'text-stitch-success'} aria-hidden="true" />
              <span>Offline ({visibleOfflineAlbums.length})</span>
            </button>

            <button
              type="button"
              onClick={() => {
                if (isSelectionMode || selectedAlbumIds.length > 0) {
                  setIsSelectionMode(false);
                  clearSelectedAlbums();
                } else {
                  setIsSelectionMode(true);
                }
              }}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full font-label text-stitch-label-sm shrink-0 cursor-pointer ${
                isSelectionMode || selectedAlbumIds.length > 0
                  ? 'bg-stitch-primary text-stitch-on-primary'
                  : 'bg-stitch-surface-container border border-stitch-outline-variant text-stitch-on-surface-variant'
              }`}
            >
              <CheckSquare size={13} />
              <span>{isSelectionMode || selectedAlbumIds.length > 0 ? (t.done || (isEn ? 'Done' : 'Concluir')) : (t.select || (isEn ? 'Select' : 'Selecionar'))}</span>
            </button>

            <button
              type="button"
              onClick={() => navigateToView('shorts')}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-stitch-error-container border border-stitch-error/40 text-stitch-on-error-container font-label text-stitch-label-sm shrink-0 cursor-pointer"
            >
              <Flame size={13} />
              <span>Shorts</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setGlobalSliderConfig(
                  activeAlbumFolder
                    ? { scope: 'all_app', sequenceMode: 'folder', selectedFolder: activeAlbumFolder }
                    : { scope: 'all_app' }
                );
                setSlideshowOpen(true, 0, 'global');
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-stitch-primary text-stitch-on-primary font-label text-stitch-label-sm shrink-0 cursor-pointer"
            >
              <Sparkles size={13} />
              <span>{isEn ? 'Global Slider' : 'Slider Global'}</span>
            </button>
          </div>
        </div>
        )}

        {/* Batch Selection Bar (Shown only when Selection Mode or items selected) */}
        {(isSelectionMode || selectedAlbumIds.length > 0) && (
          <div className={`rounded-[16px] p-2.5 flex items-center justify-between gap-2 flex-wrap ${panelSurfaceCls}`}>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  if (selectedAlbumIds.length === filtered.length) clearSelectedAlbums();
                  else selectAllAlbums(filtered.map(a => a.id));
                }}
                className="px-3 py-1.5 rounded-[12px] bg-stitch-surface-container border border-stitch-outline-variant text-stitch-on-surface font-label text-stitch-label-sm hover:border-stitch-primary cursor-pointer"
              >
                {selectedAlbumIds.length === filtered.length
                  ? t.deselectAll || (isEn ? 'Deselect All' : 'Desmarcar Todos')
                  : t.selectAll || (isEn ? 'Select All' : 'Selecionar Todos')}
              </button>
              <span className="font-stitch-mono text-stitch-mono-xs text-stitch-on-primary-container">
                {selectedAlbumIds.length} {isEn ? 'selected' : 'selecionado(s)'}
              </span>
            </div>

            {selectedAlbumIds.length > 0 && (
              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  onClick={() => openExportModal(displayAlbums.find(a => a.id === selectedAlbumIds[0]) || displayAlbums[0])}
                  className="px-3 py-1.5 rounded-[12px] bg-stitch-primary text-stitch-on-primary font-label text-stitch-label-sm flex items-center gap-1.5 cursor-pointer"
                >
                  <Download size={13} />
                  <span>{t.batchZip || 'ZIP'} ({selectedAlbumIds.length})</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setTargetMoveFolder('Geral');
                    setActiveAlbumFolderModal({ type: 'move', albumIds: selectedAlbumIds });
                  }}
                  className="px-3 py-1.5 rounded-[12px] bg-stitch-primary/20 border border-stitch-primary/40 text-stitch-on-primary-container font-label text-stitch-label-sm flex items-center gap-1.5 cursor-pointer"
                >
                  <Folder size={13} />
                  <span>{t.move || (isEn ? 'Move' : 'Mover')} ({selectedAlbumIds.length})</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleRenewAllListStreams(selectedAlbumIds)}
                  disabled={isRenewingBatchStreams}
                  className="px-3 py-1.5 rounded-[12px] bg-stitch-surface-container border border-stitch-outline-variant text-stitch-on-surface font-label text-stitch-label-sm flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw size={13} className={isRenewingBatchStreams ? 'animate-spin' : ''} />
                  <span>{t.renewStreams || (isEn ? 'Renew' : 'Renovar')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setIsConfirmingBatchDelete(true)}
                  className="px-3 py-1.5 rounded-[12px] bg-stitch-error-container border border-stitch-error/40 text-stitch-on-error-container font-label text-stitch-label-sm flex items-center gap-1.5 cursor-pointer"
                >
                  <Trash2 size={13} />
                  <span>{t.batchDelete || (isEn ? 'Delete' : 'Excluir')} ({selectedAlbumIds.length})</span>
                </button>
                <button
                  type="button"
                  disabled={batchSafetyAction !== null}
                  onClick={async () => {
                    if (batchSafetyAction || selectedAlbumIds.length === 0) return;
                    const ids = [...selectedAlbumIds];
                    setBatchSafetyAction('nsfw');
                    try {
                      const res = await setEntityOverridesBatch('albums', ids, 'nsfw');
                      if (!res.ok) {
                        addNotification({
                          type: 'error',
                          title: tSafe.overrideMarkNsfw,
                          message: res.message || tSafe.blockedToastDesc,
                        });
                        return;
                      }
                      clearSelectedAlbums();
                      addNotification({
                        type: 'success',
                        title: tSafe.overrideMarkNsfw,
                        message: `${tSafe.overrideSavedToast} (${res.count ?? ids.length})`,
                      });
                    } finally {
                      setBatchSafetyAction(null);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[12px] bg-stitch-tertiary-container border border-stitch-tertiary/40 text-stitch-on-tertiary-container font-label text-stitch-label-sm cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {batchSafetyAction === 'nsfw' && <Loader2 size={13} className="animate-spin" />}
                  <span>{tSafe.overrideMarkNsfw}</span>
                </button>
                {!safeModeEnabled && (
                  <button
                    type="button"
                    disabled={batchSafetyAction !== null}
                    onClick={async () => {
                      if (batchSafetyAction || selectedAlbumIds.length === 0) return;
                      const ids = [...selectedAlbumIds];
                      setBatchSafetyAction('sfw');
                      try {
                        const res = await setEntityOverridesBatch('albums', ids, 'sfw');
                        if (!res.ok) {
                          addNotification({
                            type: 'error',
                            title: tSafe.overrideMarkSafe,
                            message: res.message || tSafe.blockedToastDesc,
                          });
                          return;
                        }
                        clearSelectedAlbums();
                        addNotification({
                          type: 'success',
                          title: tSafe.overrideMarkSafe,
                          message: `${tSafe.overrideSavedToast} (${res.count ?? ids.length})`,
                        });
                      } finally {
                        setBatchSafetyAction(null);
                      }
                    }}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[12px] bg-stitch-success-container border border-stitch-success/40 text-stitch-on-success-container font-label text-stitch-label-sm cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                  >
                    {batchSafetyAction === 'sfw' && <Loader2 size={13} className="animate-spin" />}
                    <span>{tSafe.overrideMarkSafe}</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* 4. Pinned Folders Bar + Category Mega-Menu (Desktop Popover / Mobile Bottom Sheet) */}
        <GalleryFolderMegaMenu
          albumFolders={albumFolders}
          totalAlbumsCount={displayAlbums.length}
          favoritesCount={mediaCounts.favorites}
          activeAlbumFolder={activeAlbumFolder}
          favoritesOnly={favoritesOnly}
          frosted={frosted}
          isEn={isEn}
          t={t}
          onSelectAll={() => {
            setFavoritesOnly(false);
            setActiveAlbumFolder(null);
          }}
          onSelectFavorites={() => {
            setActiveAlbumFolder(null);
            setFavoritesOnly(prev => !prev);
          }}
          onSelectFolder={folderName => {
            setFavoritesOnly(false);
            setActiveAlbumFolder(folderName);
          }}
          onCreateFolder={() => {
            setFolderNameInput('');
            setActiveAlbumFolderModal({ type: 'create' });
          }}
          onRenameFolder={folderName => {
            setFolderNameInput(folderName);
            setActiveAlbumFolderModal({ type: 'rename', folderName });
          }}
          onDeleteFolder={async folderName => {
            setFolderToDelete(folderName);
          }}
        />

        {/* 5. Structured Filter & Controls Container (Single active tree: Desktop OR Mobile) */}
        {isDesktop ? (
        <section
          aria-label={isEn ? 'Filters and sorting' : 'Filtros e ordenação'}
          className={`flex rounded-[16px] p-2.5 flex-col gap-2 ${panelSurfaceCls}`}
        >
          {/* Row 1: Search, Dropdowns, Color, Sort & View Size */}
          <div className="flex items-center gap-1.5 flex-wrap">
            <div data-stitch-well="true" className={`flex-1 min-w-[170px] flex items-center rounded-[12px] px-3 py-1.5 gap-2 ${inputSurfaceCls}`}>
              <Search size={15} className="text-stitch-on-surface-variant shrink-0" />
              <input
                type="search"
                value={gallerySearchQuery}
                onChange={e => setGallerySearchQuery(e.target.value)}
                aria-label={t.searchPlaceholder || (isEn ? 'Filter albums by title, URL or date' : 'Filtrar álbuns por título, URL ou data')}
                placeholder={t.searchPlaceholder || (isEn ? 'Filter albums by title, URL or date...' : 'Filtrar álbuns por título, URL ou data...')}
                className="w-full bg-transparent border-none p-0 font-body text-stitch-body-sm text-stitch-on-surface placeholder:text-stitch-on-surface-variant"
              />
            </div>

            <select
              value={localDomainFilter}
              onChange={e => setLocalDomainFilter(e.target.value)}
              aria-label={t.allWebsites || (isEn ? 'All Websites' : 'Todos os Websites')}
              className={`w-32 2xl:w-36 rounded-[12px] px-2.5 py-1.5 font-body text-stitch-body-sm text-stitch-on-surface cursor-pointer ${controlSurfaceCls}`}
            >
              <option value="" className="bg-stitch-surface-lowest">{t.allWebsites || (isEn ? 'All Websites' : 'Todos os Websites')}</option>
              {allDomains.map(d => (
                <option key={d} value={d} className="bg-stitch-surface-lowest">{d}</option>
              ))}
            </select>

            <select
              value={galleryTagFilter || ''}
              onChange={e => setGalleryTagFilter(e.target.value || null)}
              aria-label={t.artistsTags || (isEn ? 'Creators / Tags' : 'Criadores / Tags')}
              className={`w-32 2xl:w-36 rounded-[12px] px-2.5 py-1.5 font-body text-stitch-body-sm text-stitch-on-surface cursor-pointer ${controlSurfaceCls}`}
            >
              <option value="" className="bg-stitch-surface-lowest">{t.artistsTags || (isEn ? 'Creators / Tags' : 'Criadores / Tags')}</option>
              {allTags.map(tag => (
                <option key={tag} value={tag} className="bg-stitch-surface-lowest">#{tag}</option>
              ))}
            </select>

            <ColorFilterPopover
              variant="stitch"
              frosted={frosted}
              activeColor={galleryColorFilter}
              onSelectColor={setGalleryColorFilter}
              items={displayAlbums}
              language={settings.language}
              totalMatchedCount={galleryColorFilter ? filtered.length : undefined}
              singularLabel={isEn ? 'album' : 'álbum'}
              pluralLabel={isEn ? 'albums found' : 'álbuns encontrados'}
            />

            {/* Sort Control */}
            <div className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[12px] hover:border-stitch-primary shrink-0 ${controlSurfaceCls}`}>
              <ArrowUpDown size={14} className="text-stitch-on-surface-variant shrink-0" />
              <span className="hidden 2xl:inline font-label text-stitch-label-sm text-stitch-on-surface-variant">
                {t.sortBy || (isEn ? 'Sort:' : 'Ordenar:')}
              </span>
              <select
                value={gallerySortBy}
                onChange={e => setGallerySortBy(e.target.value as any)}
                aria-label={t.sortBy || (isEn ? 'Sort by' : 'Ordenar por')}
                className="bg-transparent font-label text-stitch-label-sm text-stitch-on-surface cursor-pointer max-w-[140px] 2xl:max-w-[165px] truncate"
              >
                <option value="recent" className="bg-stitch-surface-lowest">{isEn ? 'Most Recent (Downloaded)' : 'Mais Recentes (Download)'}</option>
                <option value="modified" className="bg-stitch-surface-lowest">{isEn ? 'Recently Modified' : 'Modificados Recentemente'}</option>
                <option value="favorites" className="bg-stitch-surface-lowest">{isEn ? 'Favorites First' : 'Favoritos Primeiro'}</option>
                <option value="name" className="bg-stitch-surface-lowest">{isEn ? 'Name (A–Z)' : 'Nome (A–Z)'}</option>
                <option value="count" className="bg-stitch-surface-lowest">{isEn ? 'Photo Count' : 'Qtd de Fotos'}</option>
                <option value="size" className="bg-stitch-surface-lowest">{isEn ? 'File Size' : 'Tamanho'}</option>
              </select>
              <button
                type="button"
                onClick={toggleGallerySortOrder}
                className={`px-1.5 py-0.5 rounded-[8px] font-stitch-mono text-stitch-mono-xs text-stitch-on-primary-container cursor-pointer ${
                  frosted ? 'bg-stitch-surface-high/70' : 'bg-stitch-surface-high'
                }`}
                title={gallerySortOrder === 'desc' ? (isEn ? 'Descending' : 'Decrescente') : (isEn ? 'Ascending' : 'Crescente')}
              >
                {gallerySortOrder === 'desc' ? '↓ DESC' : '↑ ASC'}
              </button>
            </div>

            {/* View Mode Switcher */}
            <div data-stitch-well="true" className={`inline-flex items-center gap-0.5 p-1 rounded-[12px] shrink-0 ${inputSurfaceCls}`}>
              {[
                { id: 'grid-xl', label: 'XL' },
                { id: 'grid-lg', label: 'L' },
                { id: 'grid-md', label: 'M' },
                { id: 'details', label: t.viewDetails || (isEn ? 'Details' : 'Detalhes') },
                { id: 'list', label: t.viewList || (isEn ? 'List' : 'Lista') },
              ].map(mode => (
                <button
                  key={mode.id}
                  type="button"
                  onClick={() => setGalleryViewMode(mode.id as any)}
                  className={`px-2 py-0.5 rounded-[8px] font-label text-stitch-label-sm shrink-0 transition-colors cursor-pointer ${
                    galleryViewMode === mode.id
                      ? 'bg-stitch-primary text-stitch-on-primary'
                      : 'text-stitch-on-surface-variant hover:text-stitch-on-surface'
                  }`}
                >
                  {mode.label}
                </button>
              ))}
            </div>
          </div>

          {/* Row 2: Media Type + Origin Pills + AI Visual Tags */}
          <div className="pt-2 border-t border-stitch-outline-variant/60 flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 flex-wrap">
              {/* Media Type Pills */}
              <div data-stitch-well="true" className="inline-flex items-center gap-1 p-1 h-[30px] rounded-[12px] bg-stitch-surface-lowest border border-stitch-outline-variant">
                <button
                  type="button"
                  onClick={() => setMediaTypeFilter('all')}
                  className={`inline-flex items-center justify-center gap-1 h-5 px-2.5 rounded-[8px] border font-label text-stitch-label-sm leading-tight shrink-0 transition-colors cursor-pointer ${
                    mediaTypeFilter === 'all'
                      ? 'bg-stitch-primary text-stitch-on-primary border-stitch-primary'
                      : 'border-transparent text-stitch-on-surface-variant hover:text-stitch-on-surface'
                  }`}
                >
                  <Layers size={13} />
                  <span>{t.mediaAll || (isEn ? 'All' : 'Todos')} ({displayAlbums.length})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setMediaTypeFilter('photo')}
                  className={`inline-flex items-center justify-center gap-1 h-5 px-2.5 rounded-[8px] border font-label text-stitch-label-sm leading-tight shrink-0 transition-colors cursor-pointer ${
                    mediaTypeFilter === 'photo'
                      ? 'bg-stitch-primary text-stitch-on-primary border-stitch-primary'
                      : 'border-transparent text-stitch-on-surface-variant hover:text-stitch-on-surface'
                  }`}
                >
                  <ImageIcon size={13} className={mediaTypeFilter === 'photo' ? 'text-white' : 'text-stitch-success'} />
                  <span>{t.mediaPhotos || (isEn ? 'Photo Albums' : 'Álbuns de Fotos')} ({mediaCounts.photo})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setMediaTypeFilter('video')}
                  className={`inline-flex items-center justify-center gap-1 h-5 px-2.5 rounded-[8px] border font-label text-stitch-label-sm leading-tight shrink-0 transition-colors cursor-pointer ${
                    mediaTypeFilter === 'video'
                      ? 'bg-stitch-primary text-stitch-on-primary border-stitch-primary'
                      : 'border-transparent text-stitch-on-surface-variant hover:text-stitch-on-surface'
                  }`}
                >
                  <VideoIcon size={13} className={mediaTypeFilter === 'video' ? 'text-white' : 'text-stitch-on-primary-container'} />
                  <span>{t.mediaVideos || (isEn ? 'Video Albums' : 'Álbuns de Vídeos')} ({mediaCounts.video})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setMediaTypeFilter('gif')}
                  className={`inline-flex items-center justify-center gap-1 h-5 px-2.5 rounded-[8px] border font-label text-stitch-label-sm leading-tight shrink-0 transition-colors cursor-pointer ${
                    mediaTypeFilter === 'gif'
                      ? 'bg-stitch-primary text-stitch-on-primary border-stitch-primary'
                      : 'border-transparent text-stitch-on-surface-variant hover:text-stitch-on-surface'
                  }`}
                >
                  <Clapperboard size={13} className={mediaTypeFilter === 'gif' ? 'text-white' : 'text-stitch-tertiary'} />
                  <span>{t.mediaGifs || (isEn ? 'With GIFs' : 'Com GIFs')} ({mediaCounts.gif})</span>
                </button>
              </div>

              {/* Origin Pills */}
              <div data-stitch-well="true" className="inline-flex items-center gap-1 p-1 h-[30px] rounded-[12px] bg-stitch-surface-lowest border border-stitch-outline-variant">
                <button
                  type="button"
                  onClick={() => setOriginFilter('all')}
                  className={`inline-flex items-center justify-center gap-1 h-5 px-2.5 rounded-[8px] border font-label text-stitch-label-sm leading-tight shrink-0 transition-colors cursor-pointer ${
                    originFilter === 'all'
                      ? 'bg-stitch-primary text-stitch-on-primary border-stitch-primary'
                      : 'border-transparent text-stitch-on-surface-variant hover:text-stitch-on-surface'
                  }`}
                >
                  <Compass size={13} />
                  <span>{t.originAll || (isEn ? 'All Origins' : 'Todas Origens')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setOriginFilter('local')}
                  className={`inline-flex items-center justify-center gap-1 h-5 px-2.5 rounded-[8px] border font-label text-stitch-label-sm leading-tight shrink-0 transition-colors cursor-pointer ${
                    originFilter === 'local'
                      ? 'bg-stitch-primary text-stitch-on-primary border-stitch-primary'
                      : 'border-transparent text-stitch-on-surface-variant hover:text-stitch-on-surface'
                  }`}
                >
                  <HardDrive size={13} className={originFilter === 'local' ? 'text-white' : 'text-stitch-tertiary'} />
                  <span>{t.originLocal || (isEn ? 'Local Server' : 'Servidor Local')} ({mediaCounts.local})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setOriginFilter('remote')}
                  className={`inline-flex items-center justify-center gap-1 h-5 px-2.5 rounded-[8px] border font-label text-stitch-label-sm leading-tight shrink-0 transition-colors cursor-pointer ${
                    originFilter === 'remote'
                      ? 'bg-stitch-primary text-stitch-on-primary border-stitch-primary'
                      : 'border-transparent text-stitch-on-surface-variant hover:text-stitch-on-surface'
                  }`}
                >
                  <Cloud size={13} className={originFilter === 'remote' ? 'text-white' : 'text-stitch-on-primary-container'} />
                  <span>{t.originRemote || (isEn ? 'Cloud' : 'Nuvem')} ({mediaCounts.remote})</span>
                </button>
              </div>

              {/* Glass Content Safety Selector (offline-only when Safe Mode is ON; always available when OFF) */}
              {showSafetySelector && (
                <OfflineSafetySelector
                  value={safetyFilter}
                  onChange={setSafetyFilter}
                  counts={{
                    all: displayAlbums.length,
                    sfw: mediaCounts.sfw,
                    nsfw: mediaCounts.nsfw,
                  }}
                  frosted={frosted}
                  size="sm"
                  testId="gallery-safety-filter"
                  label={t.safetyFilterLabel || (isEn ? 'Filter by content safety rating' : 'Filtrar por classificação de conteúdo')}
                  allLabel={t.safetyFilterAll || (isEn ? 'All' : 'Todos')}
                  sfwLabel={t.safetyFilterSfw || 'SFW'}
                  nsfwLabel={t.safetyFilterNsfw || 'NSFW'}
                />
              )}
            </div>

            {/* AI Visual Tags */}
            {allTags.length > 0 && (
              <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar max-w-md">
                <span className="font-label text-stitch-label-sm text-stitch-on-surface-variant shrink-0">
                  {t.tagCloudTitle || (isEn ? 'AI Visual Tags:' : 'Tags Visuais IA:')}
                </span>
                {allTags.slice(0, 8).map(tag => {
                  const active = galleryTagFilter === tag;
                  return (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => setGalleryTagFilter(active ? null : tag)}
                      className={`px-2 py-0.5 rounded-full font-stitch-mono text-stitch-mono-xs shrink-0 transition-colors cursor-pointer ${
                        active
                          ? 'bg-stitch-primary text-stitch-on-primary border border-stitch-primary'
                          : 'bg-stitch-surface-container border border-stitch-outline-variant text-stitch-on-surface-variant hover:border-stitch-primary'
                      }`}
                    >
                      #{tag}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </section>
        ) : (
        <section
          aria-label={isEn ? 'Filters and sorting' : 'Filtros e ordenação'}
          className={`flex rounded-[16px] p-2.5 flex-col gap-2 ${panelSurfaceCls}`}
        >
          {/* Row 1: Search + Sort + Filters Toggle */}
          <div className="flex items-center gap-1.5">
            <div data-stitch-well="true" className={`flex-1 min-w-0 flex items-center rounded-[12px] px-2.5 py-1.5 gap-1.5 ${inputSurfaceCls}`}>
              <Search size={15} className="text-stitch-on-surface-variant shrink-0" />
              <input
                type="search"
                value={gallerySearchQuery}
                onChange={e => setGallerySearchQuery(e.target.value)}
                placeholder={isEn ? 'Filter albums, URL or date...' : 'Filtrar álbuns, URL ou data...'}
                className="w-full bg-transparent border-none p-0 font-body text-stitch-body-sm text-stitch-on-surface placeholder:text-stitch-on-surface-variant"
              />
            </div>

            <button
              type="button"
              aria-label={isEn ? 'Toggle sort order' : 'Alternar ordenação'}
              onClick={toggleGallerySortOrder}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[12px] text-stitch-on-surface font-label text-stitch-label-sm shrink-0 cursor-pointer ${controlSurfaceCls}`}
            >
              <ArrowUpDown size={14} className="text-stitch-on-surface-variant" />
              <span className="font-stitch-mono text-stitch-mono-xs text-stitch-on-primary-container">
                {gallerySortOrder === 'desc' ? '↓' : '↑'}
              </span>
            </button>

            <button
              type="button"
              data-testid="mobile-more-filters-btn"
              aria-expanded={mobileMoreFiltersOpen}
              onClick={() => setMobileMoreFiltersOpen(prev => !prev)}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[12px] font-label text-stitch-label-sm shrink-0 cursor-pointer ${
                mobileMoreFiltersOpen || hasActiveSecondaryFilters
                  ? 'bg-stitch-primary text-stitch-on-primary'
                  : `${controlSurfaceCls} text-stitch-on-surface`
              }`}
            >
              <SlidersHorizontal size={14} className={mobileMoreFiltersOpen || hasActiveSecondaryFilters ? 'text-white' : 'text-stitch-on-primary-container'} />
              <span>{isEn ? 'Filters' : 'Filtros'}</span>
            </button>
          </div>

          {/* Row 2: Media Type Pills (Full Fit 4-Column Grid) */}
          <div data-stitch-well="true" className={`grid grid-cols-4 gap-1 p-1 rounded-[12px] ${inputSurfaceCls}`}>
            {[
              { id: 'all', label: `${isEn ? 'All' : 'Todos'} (${displayAlbums.length})` },
              { id: 'photo', label: `${isEn ? 'Photos' : 'Fotos'} (${mediaCounts.photo})` },
              { id: 'video', label: `${isEn ? 'Videos' : 'Vídeos'} (${mediaCounts.video})` },
              { id: 'gif', label: `GIFs (${mediaCounts.gif})` },
            ].map(item => (
              <button
                key={item.id}
                type="button"
                onClick={() => setMediaTypeFilter(item.id as any)}
                className={`py-1 rounded-[8px] font-label text-stitch-label-sm text-center truncate px-1 cursor-pointer ${
                  mediaTypeFilter === item.id
                    ? 'bg-stitch-primary text-stitch-on-primary'
                    : 'text-stitch-on-surface-variant'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          {/* Row 2b: Glass Content Safety Selector (Mobile — offline-only when Safe Mode is ON; always available when OFF) */}
          {showSafetySelector && (
            <OfflineSafetySelector
              value={safetyFilter}
              onChange={setSafetyFilter}
              counts={{
                all: displayAlbums.length,
                sfw: mediaCounts.sfw,
                nsfw: mediaCounts.nsfw,
              }}
              frosted={frosted}
              size="sm"
              className="w-full h-9"
              testId="gallery-safety-filter-mobile"
              label={t.safetyFilterLabel || (isEn ? 'Filter by content safety rating' : 'Filtrar por classificação de conteúdo')}
              allLabel={t.safetyFilterAll || (isEn ? 'All' : 'Todos')}
              sfwLabel={t.safetyFilterSfw || 'SFW'}
              nsfwLabel={t.safetyFilterNsfw || 'NSFW'}
            />
          )}

          {/* Collapsible Secondary Filters Drawer */}
          {mobileMoreFiltersOpen && (
            <div className="pt-2 border-t border-stitch-outline-variant/60 flex flex-col gap-2">
              <div className="grid grid-cols-2 gap-1.5">
                <select
                  value={localDomainFilter}
                  onChange={e => setLocalDomainFilter(e.target.value)}
                  aria-label={t.allWebsites || (isEn ? 'All Websites' : 'Todos os Sites')}
                  className="w-full rounded-[12px] bg-stitch-surface-container border border-stitch-outline-variant px-2 py-1.5 font-body text-stitch-body-sm text-stitch-on-surface"
                >
                  <option value="" className="bg-stitch-surface-lowest">{t.allWebsites || (isEn ? 'All Websites' : 'Todos os Sites')}</option>
                  {allDomains.map(d => (
                    <option key={d} value={d} className="bg-stitch-surface-lowest">{d}</option>
                  ))}
                </select>
                <select
                  value={galleryTagFilter || ''}
                  onChange={e => setGalleryTagFilter(e.target.value || null)}
                  aria-label={t.artistsTags || (isEn ? 'Creators / Tags' : 'Criadores / Tags')}
                  className="w-full rounded-[12px] bg-stitch-surface-container border border-stitch-outline-variant px-2 py-1.5 font-body text-stitch-body-sm text-stitch-on-surface"
                >
                  <option value="" className="bg-stitch-surface-lowest">{t.artistsTags || (isEn ? 'Creators / Tags' : 'Criadores / Tags')}</option>
                  {allTags.map(tag => (
                    <option key={tag} value={tag} className="bg-stitch-surface-lowest">#{tag}</option>
                  ))}
                </select>
              </div>

              <div className="flex items-center justify-between gap-1.5 flex-wrap">
                <ColorFilterPopover
                  variant="stitch"
                  frosted={frosted}
                  activeColor={galleryColorFilter}
                  onSelectColor={setGalleryColorFilter}
                  items={displayAlbums}
                  language={settings.language}
                />

                <div data-stitch-well="true" className="inline-flex items-center gap-0.5 p-1 rounded-[12px] bg-stitch-surface-lowest border border-stitch-outline-variant shrink-0">
                  {[
                    { id: 'grid-xl', label: 'XL' },
                    { id: 'grid-lg', label: 'L' },
                    { id: 'grid-md', label: 'M' },
                    { id: 'details', label: isEn ? 'Details' : 'Detalhes' },
                    { id: 'list', label: isEn ? 'List' : 'Lista' },
                  ].map(m => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setGalleryViewMode(m.id as any)}
                      className={`px-2 py-0.5 rounded-[8px] font-label text-stitch-label-sm ${
                        galleryViewMode === m.id
                          ? 'bg-stitch-primary text-stitch-on-primary'
                          : 'text-stitch-on-surface-variant'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>

              <div data-stitch-well="true" className="grid grid-cols-3 gap-1 p-1 rounded-[12px] bg-stitch-surface-lowest border border-stitch-outline-variant">
                {[
                  { id: 'all', label: isEn ? 'All Origins' : 'Todas' },
                  { id: 'local', label: `Local (${mediaCounts.local})` },
                  { id: 'remote', label: `${isEn ? 'Cloud' : 'Nuvem'} (${mediaCounts.remote})` },
                ].map(orig => (
                  <button
                    key={orig.id}
                    type="button"
                    onClick={() => setOriginFilter(orig.id as any)}
                    className={`py-1 rounded-[8px] font-label text-stitch-label-sm text-center ${
                      originFilter === orig.id
                        ? 'bg-stitch-primary text-stitch-on-primary'
                        : 'text-stitch-on-surface-variant'
                    }`}
                  >
                    {orig.label}
                  </button>
                ))}
              </div>

              {allTags.length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-label text-stitch-label-sm text-stitch-on-surface-variant shrink-0">
                    {t.tagCloudTitle || (isEn ? 'AI Visual Tags:' : 'Tags Visuais IA:')}
                  </span>
                  {allTags.slice(0, 8).map(tag => (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => setGalleryTagFilter(galleryTagFilter === tag ? null : tag)}
                      className={`px-2 py-0.5 rounded-full font-stitch-mono text-stitch-mono-xs ${
                        galleryTagFilter === tag
                          ? 'bg-stitch-primary text-stitch-on-primary'
                          : 'bg-stitch-surface-container border border-stitch-outline-variant text-stitch-on-surface-variant'
                      }`}
                    >
                      #{tag}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
        )}

        {/* 6. Visual Presentation Area by ViewMode */}
        {galleryViewMode === 'details' ? (
          <div className={`rounded-[16px] overflow-x-auto touch-scroll ${panelSurfaceCls}`}>
            <StableVirtualTable className="w-full text-left text-xs min-w-[700px] border-collapse">
              <thead className="bg-stitch-surface-lowest/80 border-b border-stitch-outline-variant text-stitch-on-surface-variant font-stitch-mono text-stitch-mono-xs uppercase tracking-wider">
                <tr>
                  <th className="p-3 w-10 text-center">
                    <input
                      type="checkbox"
                      checked={selectedAlbumIds.length === filtered.length && filtered.length > 0}
                      onChange={e => {
                        if (e.target.checked) selectAllAlbums(filtered.map(a => a.id));
                        else clearSelectedAlbums();
                      }}
                      className="rounded text-stitch-primary cursor-pointer w-4 h-4"
                    />
                  </th>
                  <th className="p-3 w-[250px]">{isEn ? 'Album Title' : 'Título do Álbum'}</th>
                  <th className="p-3">{isEn ? 'Photos' : 'Qtd Fotos'}</th>
                  <th className="p-3">{isEn ? 'Folder' : 'Pasta'}</th>
                  <th className="p-3">{isEn ? 'Size' : 'Tamanho'}</th>
                  <th className="p-3">{isEn ? 'Domain' : 'Domínio'}</th>
                  <th className="p-3">
                    <div className="flex items-center gap-1.5">
                      <Calendar size={13} />
                      <span>{isEn ? 'Date' : 'Data'}</span>
                    </div>
                  </th>
                  <th className="p-3 text-right">{isEn ? 'Actions' : 'Ações'}</th>
                </tr>
              </thead>
              <VirtualCollection
                items={filtered}
                itemKey={album => album.id}
                layoutKey="album-table"
                tableColumns={8}
                gap={0}
                estimatedRowHeight={72}
                highlightedKey={highlightedItemId}
                className="divide-y divide-stitch-outline-variant/40"
                renderItem={album => (
                  <tr
                    key={album.id}
                    onClick={() => navigateToView('album-detail', album.id)}
                    className="hover:bg-stitch-primary/10 transition-colors cursor-pointer group"
                  >
                    <td className="p-3 text-center" onClick={e => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={selectedAlbumIds.includes(album.id)}
                        onChange={() => toggleSelectAlbum(album.id)}
                        className="rounded text-stitch-primary cursor-pointer w-4 h-4"
                      />
                    </td>
                    <td className="p-3 font-title text-stitch-title-sm text-stitch-on-surface">
                      <div className="flex items-center gap-3">
                        <img
                          key={album.coverImage}
                          src={album.coverImage}
                          alt={album.title}
                          className="w-10 h-10 rounded-[8px] object-cover border border-stitch-outline-variant shrink-0"
                          referrerPolicy="no-referrer"
                          onLoad={e => {
                            e.currentTarget.style.display = '';
                          }}
                          onError={e => {
                            const offlineCover = offlineCoverMap.get(album.id);
                            if (offlineCover && e.currentTarget.src !== offlineCover) {
                              e.currentTarget.src = offlineCover;
                            } else if (album.rawCoverImage && e.currentTarget.src !== album.rawCoverImage) {
                              e.currentTarget.src = album.rawCoverImage;
                            }
                          }}
                        />
                        <span className="truncate max-w-[200px]">{album.title}</span>
                        {offlineAlbumIds.has(album.id) && <OfflineSavedBadge variant="compact" className="shrink-0" />}
                      </div>
                    </td>
                    <td className="p-3 font-stitch-mono text-stitch-mono-xs text-stitch-on-success-container">{album.imageCount}</td>
                    <td className="p-3 font-body text-stitch-body-sm text-stitch-on-primary-container">{formatFolderDisplayName(album.folder, isEn)}</td>
                    <td className="p-3 font-stitch-mono text-stitch-mono-xs text-stitch-on-surface-variant">
                      {album.totalSizeBytes > 0 ? formatFileSize(album.totalSizeBytes) : 'N/D'}
                    </td>
                    <td className="p-3 text-stitch-on-surface-variant truncate max-w-[130px]">{album.sourceDomain}</td>
                    <td className="p-3 font-stitch-mono text-stitch-mono-xs text-stitch-on-surface-variant">
                      {(() => {
                        if (!album.createdAt) return '—';
                        const d = new Date(album.createdAt);
                        return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString(settings.language || 'pt-BR');
                      })()}
                    </td>
                    <td className="p-3 text-right" onClick={e => e.stopPropagation()}>
                      <div className="flex items-center justify-end gap-1">
                        {album.sourceDomain !== 'offline' && (
                          <button
                            type="button"
                            onClick={() => toggleFavoriteAlbum(album.id)}
                            className={`w-7 h-7 rounded-[8px] bg-stitch-surface-container flex items-center justify-center cursor-pointer ${
                              album.isFavorite ? 'text-stitch-secondary' : 'text-stitch-on-surface-variant hover:text-stitch-secondary'
                            }`}
                          >
                            <Heart size={14} className={album.isFavorite ? 'fill-stitch-secondary' : ''} />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={e => handleQuickPreview(e, album)}
                          className="w-7 h-7 rounded-[8px] bg-stitch-primary/20 border border-stitch-primary/40 flex items-center justify-center text-stitch-on-primary-container hover:bg-stitch-primary hover:text-white cursor-pointer"
                        >
                          <Eye size={14} />
                        </button>
                        {album.sourceDomain !== 'offline' && (
                          <>
                            <button
                              type="button"
                              onClick={() => openExportModal(album)}
                              className="w-7 h-7 rounded-[8px] bg-stitch-surface-container flex items-center justify-center text-stitch-on-surface-variant hover:text-stitch-on-surface cursor-pointer"
                            >
                              <Download size={14} />
                            </button>
                            <button
                              type="button"
                              onClick={() => setAlbumToDelete({ id: album.id, title: album.title })}
                              className="w-7 h-7 rounded-[8px] bg-stitch-surface-container flex items-center justify-center text-stitch-on-surface-variant hover:text-stitch-error cursor-pointer"
                            >
                              <Trash2 size={14} />
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                )}
              />
            </StableVirtualTable>
          </div>
        ) : galleryViewMode === 'list' ? (
          <VirtualCollection
            items={filtered}
            itemKey={album => album.id}
            layoutKey="album-list"
            gap={14}
            estimatedRowHeight={150}
            highlightedKey={highlightedItemId}
            className="space-y-3"
            renderItem={album => (
              <div
                key={album.id}
                onClick={() => navigateToView('album-detail', album.id)}
                className={`p-3.5 rounded-[16px] cursor-pointer flex flex-col md:flex-row gap-4 items-start md:items-center justify-between transition-colors ${cardSurfaceCls}`}
              >
                <div className="flex items-center gap-3.5 min-w-0 flex-1">
                  <img
                    key={album.coverImage}
                    src={album.coverImage}
                    alt={album.title}
                    className="w-16 h-16 rounded-[12px] object-cover border border-stitch-outline-variant shrink-0"
                    referrerPolicy="no-referrer"
                    onLoad={e => {
                      e.currentTarget.style.display = '';
                    }}
                    onError={e => {
                      const offlineCover = offlineCoverMap.get(album.id);
                      if (offlineCover && e.currentTarget.src !== offlineCover) {
                        e.currentTarget.src = offlineCover;
                      } else if (album.rawCoverImage && e.currentTarget.src !== album.rawCoverImage) {
                        e.currentTarget.src = album.rawCoverImage;
                      }
                    }}
                  />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <h3 className="font-title text-stitch-title-sm text-stitch-on-surface truncate">{album.title}</h3>
                      {offlineAlbumIds.has(album.id) && <OfflineSavedBadge variant="compact" className="shrink-0" />}
                    </div>
                    <p className="font-body text-stitch-body-sm text-stitch-on-primary-container truncate">
                      {formatFolderDisplayName(album.folder, isEn)} • {album.imageCount} {isEn ? 'items' : 'itens'} •{' '}
                      {album.totalSizeBytes > 0 ? formatFileSize(album.totalSizeBytes) : 'N/D'}
                    </p>
                    <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                      {album.tags.slice(0, 3).map(tag => (
                        <span
                          key={tag}
                          className="px-2 py-0.5 rounded-[8px] bg-stitch-surface-container text-stitch-on-surface-variant font-stitch-mono text-stitch-mono-xs"
                        >
                          #{tag}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>

                <div
                  onWheel={e => {
                    e.currentTarget.scrollLeft += e.deltaY;
                  }}
                  className="flex items-center gap-2 overflow-x-auto no-scrollbar max-w-full md:max-w-md py-1"
                  onClick={e => e.stopPropagation()}
                >
                  {(album.images || []).slice(0, 12).map(img => (
                    <img
                      key={img.id}
                      src={img.thumbnailUrl}
                      alt={img.title}
                      loading="lazy"
                      decoding="async"
                      onClick={e => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        openLightbox(img, album, {
                          x: Math.round(rect.left),
                          y: Math.round(rect.top),
                          width: Math.round(rect.width),
                          height: Math.round(rect.height),
                        });
                      }}
                      className="w-12 h-12 rounded-[10px] object-cover border border-stitch-outline-variant hover:scale-105 transition-transform shrink-0 cursor-pointer"
                    />
                  ))}
                </div>
              </div>
            )}
          />
        ) : (
          /* Container-Aware Stitch Album Grid (compensates 256px Sidebar; XL = 2 cols w/ taller cinematic thumb; L = 300-375px cards; M = 225-275px) */
          <VirtualCollection
            items={filtered}
            itemKey={album => album.id}
            layoutKey={`album-${galleryViewMode}`}
            estimatedRowHeight={
              galleryViewMode === 'grid-xl'
                ? isDesktop ? 398 : 312
                : isDesktop ? 286 : 264
            }
            highlightedKey={highlightedItemId}
            containerColumns={
              galleryViewMode === 'grid-xl'
                ? [[0, 1], [620, 2], [1520, 3]]
                : galleryViewMode === 'grid-md'
                ? [[0, 2], [640, 3], [940, 4], [1280, 5], [1560, 6]]
                : [[0, 1], [560, 2], [880, 3], [1260, 4], [1580, 5]]
            }
            className="gpu-accelerated-grid grid gap-3 md:gap-3.5"
            renderItem={album => {
              const isSelected = selectedAlbumIds.includes(album.id);
              const mediaSummary = getAlbumMediaSummary(album);
              const albumKey = getCanonicalMediaFingerprint(album.title, album.sourceUrl);
              const isDuplicateAlbum = Boolean(albumKey && (duplicateAlbumMap.get(albumKey) || 0) > 1);
              const formattedDate = (() => {
                const d = new Date(album.createdAt);
                return isNaN(d.getTime()) ? '' : d.toLocaleDateString(settings.language || 'pt-BR');
              })();
              const isXlMode = galleryViewMode === 'grid-xl';
              const actionBtnSizeCls = isDesktop
                ? 'w-7 h-7'
                : galleryViewMode === 'grid-md'
                ? 'w-8 h-8'
                : 'w-11 h-11';
              const actionIconSize = isDesktop ? 14 : galleryViewMode === 'grid-md' ? 14 : 17;

              const countBadgeLabel =
                mediaSummary.mediaType === 'video'
                  ? `${album.imageCount || album.images?.length || 1} ${isEn ? 'Clips' : 'Clipes'}`
                  : mediaSummary.photoCount === 0 && mediaSummary.gifCount > 0
                  ? `${mediaSummary.gifCount} GIFs`
                  : `${album.imageCount || album.images?.length || 0} ${
                      isEn
                        ? (album.imageCount || album.images?.length || 0) === 1
                          ? 'photo'
                          : 'photos'
                        : (album.imageCount || album.images?.length || 0) === 1
                        ? 'foto'
                        : 'fotos'
                    }`;

              const handleCardActivate = () => {
                if (isSelectionMode || selectedAlbumIds.length > 0) {
                  toggleSelectAlbum(album.id);
                } else {
                  navigateToView('album-detail', album.id);
                }
              };

              return (
                <article
                  key={album.id}
                  data-album-id={album.id}
                  role="button"
                  tabIndex={0}
                  aria-label={album.title}
                  onClick={handleCardActivate}
                  onKeyDown={e => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleCardActivate();
                    }
                  }}
                  className={`group rounded-[16px] overflow-hidden flex flex-col transition-colors cursor-pointer ${cardSurfaceCls} ${
                    highlightedItemId === album.id ? 'ring-2 ring-stitch-primary' : ''
                  } ${
                    isSelected ? 'ring-2 ring-stitch-primary border-stitch-primary' : ''
                  }`}
                >
                  {/* Thumbnail Header (h-44 = 176px in L/M exact Stitch; taller cinematic h-56/64/72 in XL so it is never flattened) */}
                  <div className={`album-thumb relative bg-stitch-surface-lowest overflow-hidden ${isXlMode ? 'h-56 sm:h-64 md:h-72' : 'h-44'}`}>
                    {album.coverImage ? (
                      <img
                        key={album.coverImage}
                        src={album.coverImage}
                        alt={album.title}
                        loading="lazy"
                        decoding="async"
                        className="w-full h-full object-cover opacity-85 group-hover:opacity-100 group-hover:scale-105 transition-[transform,opacity] duration-300"
                        referrerPolicy="no-referrer"
                        onLoad={e => {
                          e.currentTarget.style.display = '';
                        }}
                        onError={e => {
                          const offlineCover = offlineCoverMap.get(album.id);
                          if (offlineCover && e.currentTarget.src !== offlineCover) {
                            e.currentTarget.src = offlineCover;
                          } else if (album.rawCoverImage && e.currentTarget.src !== album.rawCoverImage) {
                            e.currentTarget.src = album.rawCoverImage;
                          } else {
                            e.currentTarget.style.display = 'none';
                          }
                        }}
                      />
                    ) : (
                      <div className="w-full h-full flex flex-col items-center justify-center bg-stitch-surface-lowest p-4 text-center">
                        <ImageIcon size={28} className="text-stitch-outline mb-1.5" />
                        <span className="font-body text-stitch-body-sm text-stitch-on-surface-variant line-clamp-1">
                          {album.sourceDomain}
                        </span>
                      </div>
                    )}

                    {/* Selection Checkbox (visible when selecting or hovered) */}
                    <button
                      type="button"
                      onClick={e => {
                        e.stopPropagation();
                        toggleSelectAlbum(album.id);
                      }}
                      className={`absolute top-2.5 left-2.5 z-20 w-6 h-6 rounded-[8px] border flex items-center justify-center transition-opacity cursor-pointer ${
                        isSelected
                          ? 'bg-stitch-primary text-white border-stitch-primary opacity-100'
                          : isSelectionMode || selectedAlbumIds.length > 0
                          ? 'bg-stitch-surface-lowest/90 text-stitch-on-surface-variant border-stitch-outline-variant opacity-100'
                          : 'bg-stitch-surface-lowest/90 text-stitch-on-surface-variant border-stitch-outline-variant opacity-0 group-hover:opacity-100'
                      }`}
                      title={isSelected ? (t.deselectAlbum || 'Deselect') : (t.selectAlbum || 'Select')}
                    >
                      {isSelected ? <Check size={13} strokeWidth={3} /> : <Square size={12} />}
                    </button>

                    {/* Top-Left Green Mono Count Badge (GPU-composited translate-x instead of layout left transition) */}
                    <span
                      data-stitch-badge="true"
                      className={`absolute top-2.5 left-2.5 px-2 py-0.5 rounded-[8px] bg-stitch-success-container text-stitch-on-success-container font-stitch-mono text-stitch-mono-xs tabular-nums transition-transform ${
                        isSelected || isSelectionMode || selectedAlbumIds.length > 0
                          ? 'translate-x-7'
                          : 'translate-x-0 group-hover:translate-x-7'
                      }`}
                    >
                      {countBadgeLabel}
                    </span>

                    {/* Top-Right Amber Mono Badge (Duplicate / GIFs / PC) */}
                    {(isDuplicateAlbum || (mediaSummary.hasGifs && mediaSummary.photoCount > 0) || (album.sourceOrigin === 'local' && album.sourceDomain !== 'offline')) && (
                      <div className="absolute top-2.5 right-2.5 flex items-center gap-1 z-10">
                        {isDuplicateAlbum && (
                          <span data-stitch-badge="true" className="px-2 py-0.5 rounded-[8px] bg-stitch-tertiary-container text-stitch-on-tertiary-container font-stitch-mono text-stitch-mono-xs">
                            {t.duplicateBadge || (isEn ? 'Duplicate' : 'Duplicado')}
                          </span>
                        )}
                        {mediaSummary.hasGifs && mediaSummary.photoCount > 0 && (
                          <span data-stitch-badge="true" className="px-2 py-0.5 rounded-[8px] bg-stitch-tertiary-container text-stitch-on-tertiary-container font-stitch-mono text-stitch-mono-xs tabular-nums">
                            {mediaSummary.gifCount} GIFs
                          </span>
                        )}
                        {!isDuplicateAlbum && !(mediaSummary.hasGifs && mediaSummary.photoCount > 0) && album.sourceOrigin === 'local' && album.sourceDomain !== 'offline' && (
                          <span data-stitch-badge="true" className="px-2 py-0.5 rounded-[8px] bg-stitch-tertiary-container text-stitch-on-tertiary-container font-stitch-mono text-stitch-mono-xs">
                            PC
                          </span>
                        )}
                      </div>
                    )}

                    {/* Bottom-Left Dark Mono Size Badge */}
                    <span data-stitch-badge="true" className="absolute bottom-2.5 left-2.5 px-2 py-0.5 rounded-[8px] bg-stitch-surface-lowest/90 text-stitch-on-surface font-stitch-mono text-stitch-mono-xs tabular-nums">
                      {album.totalSizeBytes > 0 ? formatFileSize(album.totalSizeBytes) : 'N/D'}
                    </span>

                    {/* Bottom-Right Offline Saved Badge */}
                    {offlineAlbumIds.has(album.id) && (
                      <OfflineSavedBadge
                        variant="compact"
                        className="absolute bottom-2.5 right-2.5 z-10"
                      />
                    )}
                  </div>

                  {/* Card Body (Exact Stitch p-3 flex flex-col gap-2) */}
                  <div className="p-3 flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1 min-w-0">
                          <h3 className="font-title text-stitch-title-sm text-stitch-on-surface truncate">
                            {album.title}
                          </h3>
                          <ContentSafetyBadge entityType="albums" entityId={album.id} safetyMeta={onlineAlbumById.get(album.id)?.contentSafety ?? album.contentSafety} />
                        </div>
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation();
                            setFavoritesOnly(false);
                            setActiveAlbumFolder(album.folder || 'Geral');
                          }}
                          className="font-body text-stitch-body-sm text-stitch-on-primary-container hover:underline truncate block max-w-full text-left cursor-pointer"
                        >
                          {formatFolderDisplayName(album.folder, isEn)}
                        </button>
                      </div>

                      {/* Right Action Buttons (28x28 Desktop exact Stitch; 44x44 WCAG Mobile touch targets) */}
                      <div className="flex items-center gap-1 shrink-0" onClick={e => e.stopPropagation()}>
                        {album.sourceDomain !== 'offline' && (
                          <button
                            type="button"
                            aria-label={isEn ? 'Favorite' : 'Favoritar'}
                            onClick={() => toggleFavoriteAlbum(album.id)}
                            className={`${actionBtnSizeCls} rounded-[8px] bg-stitch-surface-container flex items-center justify-center transition-colors cursor-pointer ${
                              album.isFavorite
                                ? 'text-stitch-secondary'
                                : 'text-stitch-on-surface-variant hover:text-stitch-secondary'
                            }`}
                          >
                            <Heart size={actionIconSize} className={album.isFavorite ? 'fill-stitch-secondary' : ''} />
                          </button>
                        )}
                        <button
                          type="button"
                          aria-label={isEn ? 'Preview' : 'Pré-visualizar'}
                          onClick={e => handleQuickPreview(e, album)}
                          className={`${actionBtnSizeCls} rounded-[8px] bg-stitch-primary/20 border border-stitch-primary/40 flex items-center justify-center text-stitch-on-primary-container hover:bg-stitch-primary hover:text-stitch-on-primary transition-colors cursor-pointer`}
                        >
                          <Eye size={actionIconSize} />
                        </button>
                        {album.sourceDomain !== 'offline' && (
                          <>
                            <button
                              type="button"
                              aria-label={isEn ? 'Move folder' : 'Mover pasta'}
                              onClick={() => {
                                setTargetMoveFolder(album.folder || 'Geral');
                                setActiveAlbumFolderModal({ type: 'move', albumId: album.id, albumIds: [album.id] });
                              }}
                              className={`${actionBtnSizeCls} rounded-[8px] bg-stitch-surface-container flex items-center justify-center text-stitch-on-surface-variant hover:text-stitch-on-surface transition-colors cursor-pointer`}
                            >
                              <Folder size={actionIconSize} />
                            </button>
                            {isDesktop && (
                              <button
                                type="button"
                                aria-label={isEn ? 'Delete' : 'Excluir'}
                                onClick={() => setAlbumToDelete({ id: album.id, title: album.title })}
                                className="w-7 h-7 rounded-[8px] bg-stitch-surface-container flex items-center justify-center text-stitch-on-surface-variant hover:text-stitch-error transition-colors cursor-pointer"
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>

                    {isDesktop ? (
                      <>
                        <span className="font-stitch-mono text-stitch-mono-xs text-stitch-on-surface-variant tabular-nums">
                          {formattedDate}
                        </span>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {album.tags.slice(0, 3).map(tag => (
                            <span
                              key={tag}
                              data-stitch-tag="true"
                              className="px-2 py-0.5 rounded-[8px] bg-stitch-surface-container text-stitch-on-surface-variant font-stitch-mono text-stitch-mono-xs"
                            >
                              #{tag}
                            </span>
                          ))}
                        </div>
                      </>
                    ) : (
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                          {album.tags.slice(0, 2).map(tag => (
                            <span
                              key={tag}
                              data-stitch-tag="true"
                              className="px-2 py-0.5 rounded-[8px] bg-stitch-surface-container text-stitch-on-surface-variant font-stitch-mono text-stitch-mono-xs"
                            >
                              #{tag}
                            </span>
                          ))}
                        </div>
                        <span className="font-stitch-mono text-stitch-mono-xs text-stitch-on-surface-variant tabular-nums shrink-0">
                          {formattedDate}
                        </span>
                      </div>
                    )}
                  </div>
                </article>
              );
            }}
          />
        )}

        {/* Empty Filter State */}
        {filtered.length === 0 && (
          <div className={`rounded-[16px] p-8 flex flex-col items-center justify-center text-center gap-2 ${panelSurfaceCls}`}>
            <Filter size={28} className="text-stitch-on-primary-container" />
            <p className="font-title text-stitch-title-sm text-stitch-on-surface">
              {isEn ? 'No albums match current filters' : 'Nenhum álbum corresponde aos filtros atuais'}
            </p>
            <p className="font-body text-stitch-body-sm text-stitch-on-surface-variant">
              {isEn ? 'Try clearing the search or switching folders.' : 'Tente limpar a busca ou trocar de pasta.'}
            </p>
            <button
              type="button"
              onClick={resetAllFilters}
              className="mt-2 px-4 py-1.5 rounded-[12px] bg-stitch-primary text-stitch-on-primary font-label text-stitch-label-sm cursor-pointer"
            >
              {isEn ? 'Reset Filters' : 'Limpar Filtros'}
            </button>
          </div>
        )}
      </div>

      {/* Modal de Criação / Upload de Álbum de Fotos */}
      {isUploadModalOpen && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4 animate-fade-in select-none"
            onClick={() => {
              if (!isUploadingAlbum) setIsUploadModalOpen(false);
            }}
          >
            <div
              className="bg-stitch-surface-low border border-stitch-outline-variant rounded-[20px] p-5 sm:p-6 max-w-lg w-full space-y-4 shadow-2xl"
              onClick={e => e.stopPropagation()}
            >
              <div className="flex items-center gap-3">
                <div className="p-3 rounded-[16px] bg-stitch-primary/20 text-stitch-on-primary-container border border-stitch-primary/40">
                  <FolderHeart size={20} />
                </div>
                <div>
                  <h4 className="font-title text-stitch-title-md text-stitch-on-surface">
                    {isEn ? 'Create New Photo Album' : 'Criar Novo Álbum de Fotos'}
                  </h4>
                  <p className="font-body text-stitch-body-sm text-stitch-on-surface-variant">
                    {isEn ? 'Upload photos from your device to the gallery' : 'Faça upload de fotos do seu dispositivo para a galeria'}
                  </p>
                </div>
              </div>

              <form
                onSubmit={async e => {
                  e.preventDefault();
                  if (!uploadTitle.trim() || uploadFiles.length === 0 || isUploadingAlbum) return;
                  setIsUploadingAlbum(true);
                  const targetFolder =
                    uploadFolder === '__custom__' ? uploadCustomFolder.trim() || 'Geral' : uploadFolder || 'Geral';
                  try {
                    const success = await uploadPhotoAlbum(uploadTitle.trim(), uploadFiles, targetFolder);
                    if (success) {
                      setUploadTitle('');
                      setUploadFiles([]);
                      setUploadCustomFolder('');
                      setIsUploadModalOpen(false);
                    }
                  } finally {
                    setIsUploadingAlbum(false);
                  }
                }}
                className="space-y-4"
              >
                <div>
                  <label className="font-label text-stitch-label-md text-stitch-on-surface block mb-1.5">
                    {isEn ? 'Album Title:' : 'Título do Álbum:'}
                  </label>
                  <input
                    type="text"
                    required
                    placeholder={isEn ? 'Ex: Summer Vacation, Studio Session...' : 'Ex: Férias de Verão, Sessão de Fotos...'}
                    value={uploadTitle}
                    onChange={e => setUploadTitle(e.target.value)}
                    className="w-full bg-stitch-surface-lowest border border-stitch-outline-variant rounded-[12px] px-3.5 py-2.5 text-stitch-body-sm text-stitch-on-surface placeholder:text-stitch-on-surface-variant focus:outline-none focus:border-stitch-primary"
                  />
                </div>

                <div>
                  <label className="font-label text-stitch-label-md text-stitch-on-surface block mb-1.5">
                    {isEn ? 'Destination Folder:' : 'Pasta de Destino:'}
                  </label>
                  <select
                    value={uploadFolder}
                    onChange={e => setUploadFolder(e.target.value)}
                    className="w-full bg-stitch-surface-lowest border border-stitch-outline-variant rounded-[12px] px-3.5 py-2.5 text-stitch-body-sm text-stitch-on-surface focus:outline-none focus:border-stitch-primary"
                  >
                    {albumFolders.map(f => (
                      <option key={f.id} value={f.name}>
                        {formatFolderDisplayName(f.name, isEn)} ({f.count})
                      </option>
                    ))}
                    <option value="__custom__">{isEn ? '+ New Custom Folder...' : '+ Nova Pasta Personalizada...'}</option>
                  </select>
                  {uploadFolder === '__custom__' && (
                    <input
                      type="text"
                      placeholder={isEn ? 'New folder name...' : 'Nome da nova pasta...'}
                      value={uploadCustomFolder}
                      onChange={e => setUploadCustomFolder(e.target.value)}
                      className="mt-2 w-full bg-stitch-surface-lowest border border-stitch-primary/60 rounded-[12px] px-3.5 py-2 text-stitch-body-sm text-stitch-on-surface placeholder:text-stitch-on-surface-variant focus:outline-none focus:border-stitch-primary"
                      autoFocus
                    />
                  )}
                </div>

                <div>
                  <label className="font-label text-stitch-label-md text-stitch-on-surface block mb-1.5">
                    {isEn ? 'Select Photos (JPEG, PNG, WebP):' : 'Selecionar Fotos (JPEG, PNG, WebP):'}
                  </label>
                  <input
                    type="file"
                    multiple
                    accept="image/*"
                    required
                    onChange={e => {
                      if (e.target.files) setUploadFiles(Array.from(e.target.files));
                    }}
                    className="w-full bg-stitch-surface-lowest border border-stitch-outline-variant rounded-[12px] px-3 py-2 text-xs text-stitch-on-surface-variant file:mr-3 file:py-1.5 file:px-3 file:rounded-[10px] file:border-0 file:text-xs file:font-semibold file:bg-stitch-primary file:text-white hover:file:bg-stitch-primary-container cursor-pointer"
                  />
                  {uploadFiles.length > 0 && (
                    <p className="text-[11px] text-stitch-on-success-container font-stitch-mono mt-1.5 flex items-center gap-1">
                      <Check size={12} strokeWidth={3} />
                      <span>
                        {uploadFiles.length} {isEn ? 'photo(s) selected' : 'foto(s) selecionada(s)'}
                      </span>
                    </p>
                  )}
                </div>

                <div className="flex items-center justify-end gap-2.5 pt-2">
                  <button
                    type="button"
                    disabled={isUploadingAlbum}
                    onClick={() => setIsUploadModalOpen(false)}
                    className="px-4 py-2 rounded-[12px] bg-stitch-surface-container text-stitch-on-surface-variant font-label text-stitch-label-md border border-stitch-outline-variant cursor-pointer"
                  >
                    {isEn ? 'Cancel' : 'Cancelar'}
                  </button>
                  <button
                    type="submit"
                    disabled={isUploadingAlbum || !uploadTitle.trim() || uploadFiles.length === 0}
                    className="px-5 py-2 rounded-[12px] bg-stitch-primary hover:bg-stitch-primary-container disabled:opacity-50 text-white font-label text-stitch-label-md shadow-md cursor-pointer"
                  >
                    {isUploadingAlbum
                      ? isEn ? 'Uploading Photos...' : 'Enviando Fotos...'
                      : isEn ? 'Create Album Now' : 'Criar Álbum Agora'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* Modal de Confirmação de Exclusão de Álbum */}
      {albumToDelete && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4 select-none"
            onClick={() => setAlbumToDelete(null)}
          >
            <div
              className="bg-stitch-surface-low border border-stitch-error/40 rounded-[20px] p-6 max-w-sm w-full text-center space-y-4 shadow-2xl"
              onClick={e => e.stopPropagation()}
            >
              <div className="w-12 h-12 rounded-[16px] bg-stitch-error-container text-stitch-on-error-container border border-stitch-error/40 flex items-center justify-center mx-auto">
                <Trash2 size={22} />
              </div>
              <div>
                <h4 className="font-title text-stitch-title-md text-stitch-on-surface">
                  {isEn ? 'Delete Album?' : 'Excluir Álbum?'}
                </h4>
                <p className="font-body text-stitch-body-sm text-stitch-on-surface-variant mt-1.5 leading-relaxed">
                  {isEn ? (
                    <>Are you sure you want to delete album <span className="font-semibold text-stitch-on-surface">"{albumToDelete.title}"</span>? The album will be moved to trash.</>
                  ) : (
                    <>Tem certeza que deseja apagar o álbum <span className="font-semibold text-stitch-on-surface">"{albumToDelete.title}"</span>? O álbum será movido para a lixeira.</>
                  )}
                </p>
              </div>
              <div className="flex items-center gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setAlbumToDelete(null)}
                  className="flex-1 py-2.5 rounded-[12px] bg-stitch-surface-container text-stitch-on-surface-variant font-label text-stitch-label-md border border-stitch-outline-variant cursor-pointer"
                >
                  {isEn ? 'Cancel' : 'Cancelar'}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    if (!(await deleteAlbum(albumToDelete.id))) return;
                    setAlbumToDelete(null);
                  }}
                  className="flex-1 py-2.5 rounded-[12px] bg-stitch-error text-white font-label text-stitch-label-md shadow-md cursor-pointer"
                >
                  {isEn ? 'Yes, Delete' : 'Sim, Excluir'}
                </button>
              </div>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* Modal de Confirmação de Exclusão em Lote */}
      {isConfirmingBatchDelete && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4 select-none"
            onClick={() => setIsConfirmingBatchDelete(false)}
          >
            <div
              className="bg-stitch-surface-low border border-stitch-error/40 rounded-[20px] p-6 max-w-sm w-full text-center space-y-4 shadow-2xl"
              onClick={e => e.stopPropagation()}
            >
              <div className="w-12 h-12 rounded-[16px] bg-stitch-error-container text-stitch-on-error-container border border-stitch-error/40 flex items-center justify-center mx-auto">
                <Trash2 size={22} />
              </div>
              <div>
                <h4 className="font-title text-stitch-title-md text-stitch-on-surface">
                  {isEn ? `Delete ${selectedAlbumIds.length} Albums?` : `Excluir ${selectedAlbumIds.length} Álbuns?`}
                </h4>
                <p className="font-body text-stitch-body-sm text-stitch-on-surface-variant mt-1.5 leading-relaxed">
                  {isEn
                    ? `Are you sure you want to delete the ${selectedAlbumIds.length} selected albums? All will be moved to trash.`
                    : `Tem certeza que deseja apagar os ${selectedAlbumIds.length} álbuns selecionados? Todos serão movidos para a lixeira.`}
                </p>
              </div>
              <div className="flex items-center gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setIsConfirmingBatchDelete(false)}
                  className="flex-1 py-2.5 rounded-[12px] bg-stitch-surface-container text-stitch-on-surface-variant font-label text-stitch-label-md border border-stitch-outline-variant cursor-pointer"
                >
                  {isEn ? 'Cancel' : 'Cancelar'}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    let allDeleted = true;
                    for (const id of selectedAlbumIds) {
                      if (!(await deleteAlbum(id))) allDeleted = false;
                    }
                    if (!allDeleted) return;
                    clearSelectedAlbums();
                    setIsConfirmingBatchDelete(false);
                    setIsSelectionMode(false);
                  }}
                  className="flex-1 py-2.5 rounded-[12px] bg-stitch-error text-white font-label text-stitch-label-md shadow-md cursor-pointer"
                >
                  {isEn ? 'Yes, Delete All' : 'Sim, Excluir Todos'}
                </button>
              </div>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* Modal de Criação de Pasta */}
      {activeAlbumFolderModal?.type === 'create' && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4 select-none"
            onClick={() => setActiveAlbumFolderModal(null)}
          >
            <div
              className="bg-stitch-surface-low border border-stitch-primary/40 rounded-[20px] p-6 max-w-sm w-full space-y-4 shadow-2xl"
              onClick={e => e.stopPropagation()}
            >
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-[14px] bg-stitch-primary/20 text-stitch-on-primary-container border border-stitch-primary/40 flex items-center justify-center">
                  <FolderPlus size={20} />
                </div>
                <div>
                  <h4 className="font-title text-stitch-title-md text-stitch-on-surface">
                    {isEn ? 'New Album Folder' : 'Nova Pasta de Álbuns'}
                  </h4>
                  <p className="font-body text-stitch-body-sm text-stitch-on-surface-variant">
                    {isEn ? 'Organize your albums by artist or category' : 'Organize seus álbuns por artista ou categoria'}
                  </p>
                </div>
              </div>
              <div>
                <label className="block font-label text-stitch-label-md text-stitch-on-surface mb-1.5">
                  {isEn ? 'Folder Name:' : 'Nome da Pasta:'}
                </label>
                <input
                  type="text"
                  autoFocus
                  value={folderNameInput}
                  onChange={e => setFolderNameInput(e.target.value)}
                  onKeyDown={async e => {
                    if (e.key === 'Enter' && folderNameInput.trim()) {
                      await createAlbumFolder(folderNameInput.trim());
                      setActiveAlbumFolderModal(null);
                    }
                  }}
                  placeholder={isEn ? 'Ex: Travel, Favorites...' : 'Ex: Viagens, Favoritas...'}
                  className="w-full h-10 px-3.5 rounded-[12px] bg-stitch-surface-lowest border border-stitch-outline-variant text-stitch-on-surface text-xs outline-none focus:border-stitch-primary"
                />
              </div>
              <div className="flex items-center gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setActiveAlbumFolderModal(null)}
                  className="flex-1 py-2.5 rounded-[12px] bg-stitch-surface-container text-stitch-on-surface-variant font-label text-stitch-label-md border border-stitch-outline-variant cursor-pointer"
                >
                  {isEn ? 'Cancel' : 'Cancelar'}
                </button>
                <button
                  type="button"
                  disabled={!folderNameInput.trim()}
                  onClick={async () => {
                    if (folderNameInput.trim()) {
                      await createAlbumFolder(folderNameInput.trim());
                      setActiveAlbumFolderModal(null);
                    }
                  }}
                  className="flex-1 py-2.5 rounded-[12px] bg-stitch-primary hover:bg-stitch-primary-container disabled:opacity-50 text-white font-label text-stitch-label-md shadow-md cursor-pointer"
                >
                  {isEn ? 'Create Folder' : 'Criar Pasta'}
                </button>
              </div>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* Modal de Renomear Pasta */}
      {activeAlbumFolderModal?.type === 'rename' && activeAlbumFolderModal.folderName && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4 select-none"
            onClick={() => setActiveAlbumFolderModal(null)}
          >
            <div
              className="bg-stitch-surface-low border border-stitch-primary/40 rounded-[20px] p-6 max-w-sm w-full space-y-4 shadow-2xl"
              onClick={e => e.stopPropagation()}
            >
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-[14px] bg-stitch-primary/20 text-stitch-on-primary-container border border-stitch-primary/40 flex items-center justify-center">
                  <Edit2 size={20} />
                </div>
                <div>
                  <h4 className="font-title text-stitch-title-md text-stitch-on-surface">
                    {isEn ? 'Rename Folder' : 'Renomear Pasta'}
                  </h4>
                  <p className="font-body text-stitch-body-sm text-stitch-on-surface-variant">
                    {isEn ? 'Update selected folder name' : 'Atualize o nome da pasta selecionada'}
                  </p>
                </div>
              </div>
              <div>
                <label className="block font-label text-stitch-label-md text-stitch-on-surface mb-1.5">
                  {isEn ? 'New Name:' : 'Novo Nome:'}
                </label>
                <input
                  type="text"
                  autoFocus
                  value={folderNameInput}
                  onChange={e => setFolderNameInput(e.target.value)}
                  onKeyDown={async e => {
                    if (e.key === 'Enter' && folderNameInput.trim()) {
                      const oldName = activeAlbumFolderModal.folderName!;
                      const nextName = folderNameInput.trim();
                      await renameAlbumFolder(oldName, nextName);
                      syncRenamedFolderInCategories(oldName, nextName);
                      setActiveAlbumFolderModal(null);
                    }
                  }}
                  placeholder={activeAlbumFolderModal.folderName}
                  className="w-full h-10 px-3.5 rounded-[12px] bg-stitch-surface-lowest border border-stitch-outline-variant text-stitch-on-surface text-xs outline-none focus:border-stitch-primary"
                />
              </div>
              <div className="flex items-center gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setActiveAlbumFolderModal(null)}
                  className="flex-1 py-2.5 rounded-[12px] bg-stitch-surface-container text-stitch-on-surface-variant font-label text-stitch-label-md border border-stitch-outline-variant cursor-pointer"
                >
                  {isEn ? 'Cancel' : 'Cancelar'}
                </button>
                <button
                  type="button"
                  disabled={!folderNameInput.trim() || folderNameInput.trim() === activeAlbumFolderModal.folderName}
                  onClick={async () => {
                    if (folderNameInput.trim() && folderNameInput.trim() !== activeAlbumFolderModal.folderName) {
                      const oldName = activeAlbumFolderModal.folderName!;
                      const nextName = folderNameInput.trim();
                      await renameAlbumFolder(oldName, nextName);
                      syncRenamedFolderInCategories(oldName, nextName);
                      setActiveAlbumFolderModal(null);
                    }
                  }}
                  className="flex-1 py-2.5 rounded-[12px] bg-stitch-primary hover:bg-stitch-primary-container disabled:opacity-50 text-white font-label text-stitch-label-md shadow-md cursor-pointer"
                >
                  {isEn ? 'Save' : 'Salvar'}
                </button>
              </div>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* Modal de Mover Álbum(ns) */}
      {activeAlbumFolderModal?.type === 'move' && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4 select-none"
            onClick={() => setActiveAlbumFolderModal(null)}
          >
            <div
              className="bg-stitch-surface-low border border-stitch-primary/40 rounded-[20px] p-6 max-w-sm w-full space-y-4 shadow-2xl"
              onClick={e => e.stopPropagation()}
            >
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-[14px] bg-stitch-primary/20 text-stitch-on-primary-container border border-stitch-primary/40 flex items-center justify-center">
                  <Folder size={20} />
                </div>
                <div>
                  <h4 className="font-title text-stitch-title-md text-stitch-on-surface">
                    {isEn ? 'Move to Folder' : 'Mover para Pasta'}
                  </h4>
                  <p className="font-body text-stitch-body-sm text-stitch-on-surface-variant">
                    {isEn
                      ? `Moving ${activeAlbumFolderModal.albumIds?.length || 1} selected album(s)`
                      : `Movendo ${activeAlbumFolderModal.albumIds?.length || 1} álbum(ns) selecionado(s)`}
                  </p>
                </div>
              </div>
              <div>
                <label className="block font-label text-stitch-label-md text-stitch-on-surface mb-1.5">
                  {isEn ? 'Select or type folder name:' : 'Selecione ou digite o nome da pasta:'}
                </label>
                <input
                  type="text"
                  autoFocus
                  value={targetMoveFolder}
                  onChange={e => setTargetMoveFolder(e.target.value)}
                  list="gallery-move-folder-options"
                  placeholder={isEn ? 'General' : 'Geral'}
                  className="w-full h-10 px-3.5 rounded-[12px] bg-stitch-surface-lowest border border-stitch-outline-variant text-stitch-on-surface text-xs outline-none focus:border-stitch-primary"
                />
                <datalist id="gallery-move-folder-options">
                  <option value={isEn ? 'General' : 'Geral'} />
                  {albumFolders.map(f => (
                    <option key={f.name} value={f.name} />
                  ))}
                </datalist>
              </div>
              <div className="flex items-center gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setActiveAlbumFolderModal(null)}
                  className="flex-1 py-2.5 rounded-[12px] bg-stitch-surface-container text-stitch-on-surface-variant font-label text-stitch-label-md border border-stitch-outline-variant cursor-pointer"
                >
                  {isEn ? 'Cancel' : 'Cancelar'}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const ids =
                      activeAlbumFolderModal.albumIds ||
                      (activeAlbumFolderModal.albumId ? [activeAlbumFolderModal.albumId] : []);
                    if (ids.length > 0) {
                      await moveAlbumsToFolder(ids, targetMoveFolder.trim() || (isEn ? 'General' : 'Geral'));
                      clearSelectedAlbums();
                      setActiveAlbumFolderModal(null);
                      setIsSelectionMode(false);
                    }
                  }}
                  className="flex-1 py-2.5 rounded-[12px] bg-stitch-primary hover:bg-stitch-primary-container text-white font-label text-stitch-label-md shadow-md cursor-pointer"
                >
                  {isEn ? 'Confirm and Move' : 'Confirmar e Mover'}
                </button>
              </div>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* Modal de Confirmação de Exclusão de Pasta (substitui window.confirm bloqueante) */}
      {folderToDelete && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4 select-none"
            onClick={() => setFolderToDelete(null)}
          >
            <div
              role="dialog"
              aria-modal="true"
              className="bg-stitch-surface-low border border-stitch-error/40 rounded-[20px] p-6 max-w-sm w-full text-center space-y-4 shadow-2xl"
              onClick={e => e.stopPropagation()}
            >
              <div className="w-12 h-12 rounded-[16px] bg-stitch-error-container text-stitch-on-error-container border border-stitch-error/40 flex items-center justify-center mx-auto">
                <Trash2 size={22} />
              </div>
              <div>
                <h4 className="font-title text-stitch-title-md text-stitch-on-surface">
                  {isEn ? 'Delete Folder?' : 'Excluir Pasta?'}
                </h4>
                <p className="font-body text-stitch-body-sm text-stitch-on-surface-variant mt-1.5 leading-relaxed">
                  {t.deleteFolderConfirm
                    ? t.deleteFolderConfirm.replace('{folder}', folderToDelete)
                    : isEn
                    ? `Are you sure you want to delete folder "${folderToDelete}"? The albums inside will be safely moved to "General".`
                    : `Tem certeza que deseja excluir a pasta "${folderToDelete}"? Os álbuns dentro dela serão mantidos e movidos para "Geral".`}
                </p>
              </div>
              <div className="flex items-center gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setFolderToDelete(null)}
                  className="flex-1 py-2.5 rounded-[12px] bg-stitch-surface-container text-stitch-on-surface-variant font-label text-stitch-label-md border border-stitch-outline-variant cursor-pointer"
                >
                  {isEn ? 'Cancel' : 'Cancelar'}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const target = folderToDelete;
                    setFolderToDelete(null);
                    await deleteAlbumFolder(target);
                    syncDeletedFolderInCategories(target);
                  }}
                  className="flex-1 py-2.5 rounded-[12px] bg-stitch-error text-white font-label text-stitch-label-md shadow-md cursor-pointer"
                >
                  {isEn ? 'Yes, Delete' : 'Sim, Excluir'}
                </button>
              </div>
            </div>
          </div>
        </ModalPortal>
      )}
    </div>
  );
};
