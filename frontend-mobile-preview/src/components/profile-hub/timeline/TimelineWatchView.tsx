import React, {useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {flushSync} from 'react-dom';
import {ArrowLeft, Bookmark, Calendar, Check, ChevronDown, Clock, ExternalLink, Eye, Film, Heart, ListPlus, Share2, ThumbsDown, UserPlus} from 'lucide-react';
import {timelinePlaybackRect, TimelinePostCard, TimelinePlaybackHandoff} from './TimelinePostCard';
import {
  buildTimelineStreamUrl,
  buildWatchFollowTarget,
  formatPortalMetric,
  isWatchPageOnlyUrl,
  normalizeTimelineQualities,
  shouldRetryTransientWatchFetch,
  TimelinePost,
  TimelineVideoQuality,
} from './timelineModel';
import {useProfileTimelineStore} from '../../../store/useProfileTimelineStore';
import {useProfileHubLibraryStore} from '../../../store/useProfileHubLibraryStore';
import {canonicalLibraryMediaKey, normalizeTimelinePostToLibraryItem} from '../../../services/profileHubLibraryModel';
import {profileShortcutIdentity, profileShortcutMatchKey, useProfileDirectoryLibraryStore} from '../../../store/useProfileDirectoryLibraryStore';
import {useMiniPlayerStore} from '../../../store/useMiniPlayerStore';
import {getOfflineVideoBlobs} from '../../../services/videoOfflineDb';
import {
  SPRING_PRESETS,
  SpringController,
  VelocityTracker,
  decideDragCommit,
  isEdgeBackZone,
  rubberBand,
  shouldYieldToNestedGesture,
} from '../../../services/motionGestures';
import { triggerHaptic } from '../../../services/haptics';
import { registerOverlayBack } from '../../../services/overlayBackStack';
import {usePersistentPlayerStore} from '../../../store/usePersistentPlayerStore';
import {runViewTransitionSafe} from '../../video-player/engine/playerMotion';
import {detectIsIosWebKit} from '../../video-player/engine/videoPlayerCore';
import {SourceComments} from './SourceComments';
import {SourceAvatar} from '../common/SourceAvatar';
import {avatarIdentityKey, useProfileAvatarStore, useResolvedAvatar} from '../../../store/useProfileAvatarStore';
import {getSpeedMs} from '../../../services/motionConfig';
import {useAppStore} from '../../../store/useAppStore';
import {translations} from '../../../i18n/translations';
import {selectPreferredPublishDate} from '../../../utils/formatMediaPublishDate';
import {timelineCommentsSourceUrl} from '../../../services/profileHubComments';
import {engagementSourceUrl} from '../../../services/profileHubEngagement';
import {handleProxiedImageError} from '../../../services/profileHubImageFallback';
import {fetchProfileHubRelated, ProfileHubRelatedResponse, ProfileHubRelatedVideo} from '../../../services/profileHubRelated';
import {fetchWatchVideoDetails, WatchVideoArtist, WatchVideoDetails} from '../../../services/profileHubWatchApi';
import {WatchArtistsRow, filterVisibleWatchArtists} from './WatchArtistsRow';
import {TimelineSaveVideoButton} from './TimelineSaveVideoButton';
import {OfflineCommentsPanel} from './OfflineCommentsPanel';
import {
  type HydratedOfflineWatchMeta,
  loadOfflineWatchMetaFull,
} from '../../../services/timelinePlaylistOffline';
import {releaseOfflineAvatarBlobUrl} from '../../../services/offlineBlobUrlRegistry';

export interface TimelineWatchSession {
  post: TimelinePost;
  handoff: TimelinePlaybackHandoff;
  authorUrl?: string;
  initialOfflineWatchMeta?: HydratedOfflineWatchMeta | null;
}
export interface WatchCreatorSeed {name?: string; avatar?: string | null;}
// Match the existing md layout breakpoint to the actual viewer width, including phone preview frames.
const WATCH_SIDEBAR_MIN_WIDTH = 768;
// Existing app entrance easing from index.css; duration comes from its motion settings.
const WATCH_OPEN_EASING = 'cubic-bezier(0.16, 1, 0.3, 1)';
import { registerTimelineSafetyCleanup } from '../../../services/timelineSafetySync';
interface Props {
  onOpenCreator: (url: string, seed?: WatchCreatorSeed) => void;
  initialSection?: 'comments'|'related';
  onSectionChange?: (value:'comments'|'related') => void;
  active?: boolean;
  registerPlaybackSnapshot?: (snapshot: (() => TimelinePlaybackHandoff) | null) => void;
  session: TimelineWatchSession;
  onClose: () => void;
  onChangeVideo: (session: TimelineWatchSession) => void;
  onVideoEnded?: () => void;
  miniPlayerReturnRoute?: {
    view?: string;
    onRestore?: (handoff: {
      currentTime: number;
      isPlaying: boolean;
      isMuted?: boolean;
      volume?: number;
      playbackRate?: number;
      selectedQuality?: number | 'auto';
      qualities?: TimelineVideoQuality[];
      masterHlsUrl?: string;
    }) => void;
  };
}
const WATCH_METADATA_CACHE_MAX = 64;
const watchMetadataCache = new Map<string, { related?: ProfileHubRelatedResponse; details?: WatchVideoDetails }>();
function setWatchMetadataCacheEntry(
  key: string,
  value: { related?: ProfileHubRelatedResponse; details?: WatchVideoDetails }
) {
  if (watchMetadataCache.has(key)) {
    watchMetadataCache.delete(key);
  }
  watchMetadataCache.set(key, value);
  while (watchMetadataCache.size > WATCH_METADATA_CACHE_MAX) {
    const oldestKey = watchMetadataCache.keys().next().value;
    if (oldestKey === undefined) break;
    watchMetadataCache.delete(oldestKey);
  }
}
registerTimelineSafetyCleanup(() => {
  watchMetadataCache.clear();
});

export const TimelineWatchView: React.FC<Props> = ({session, onClose, onChangeVideo, onOpenCreator, active = true, registerPlaybackSnapshot, initialSection = 'related', onSectionChange, onVideoEnded, miniPlayerReturnRoute}) => {
  const isEn = useAppStore(state => state.settings.language === 'en-US');
  const disableMotion = useAppStore(state => state.settings.disableAllAnimations);
  const animationSpeed = useAppStore(state => state.settings.animationSpeed);
  const addNotification = useAppStore(state => state.addNotification);
  const creators = useProfileTimelineStore(state => state.creators);
  const creatorProfiles = useProfileTimelineStore(state => state.creatorProfiles);
  const likedPostIds = useProfileTimelineStore(state => state.likedPostIds);
  const favoritedPostIds = useProfileTimelineStore(state => state.favoritedPostIds);
  const toggleLike = useProfileTimelineStore(state => state.toggleLike);
  const toggleFavorite = useProfileTimelineStore(state => state.toggleFavorite);
  const toggleFollowCreator = useProfileTimelineStore(state => state.toggleFollowCreator);
  const favorites = useProfileDirectoryLibraryStore(state => state.favorites);
  const libraryLiked = useProfileHubLibraryStore(state => state.liked);
  const libraryFavorites = useProfileHubLibraryStore(state => state.favorites);
  const recordHistory = useProfileHubLibraryStore(state => state.recordHistory);
  const openPlaylistModal = useProfileHubLibraryStore(state => state.openPlaylistModal);
  const hydrateLibrary = useProfileHubLibraryStore(state => state.hydrateLibrary);
  const lastRecordedWatchRef = useRef<string | null>(null);
  const lastEnrichedHistoryRef = useRef<string | null>(null);
  const [aboutExpanded, setAboutExpanded] = useState(false);
  const [followPulseKey, setFollowPulseKey] = useState(0);
  const [likePulseKey, setLikePulseKey] = useState(0);
  const [favoritePulseKey, setFavoritePulseKey] = useState(0);
  const [playlistPulseKey, setPlaylistPulseKey] = useState(0);
  const [shareCopied, setShareCopied] = useState(false);
  const shareResetTimerRef = useRef<number | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<HTMLDivElement | null>(null);
  const animatedSessionRef = useRef<TimelineWatchSession | null>(null);
  const sourceUrl = timelineCommentsSourceUrl(session.post);
  const isOfflineBlob = Boolean(session.post.videoUrl?.startsWith('blob:') || session.post.isOfflineLocal);
  const isNavigatorOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const isOfflineReadOnly = isOfflineBlob && isNavigatorOffline;
  const tLib = translations[isEn ? 'en-US' : 'pt-BR'].profileHubLibrary;
  const [hydratedOfflineMeta, setHydratedOfflineMeta] = useState<HydratedOfflineWatchMeta | null>(() =>
    isOfflineBlob ? (session.initialOfflineWatchMeta ?? null) : null,
  );
  useEffect(() => {
    if (!isOfflineBlob) {
      setHydratedOfflineMeta(null);
      return;
    }
    if (session.initialOfflineWatchMeta) {
      setHydratedOfflineMeta(session.initialOfflineWatchMeta);
    }
    let cancelled = false;
    let retainedKeys: string[] = [];
    void loadOfflineWatchMetaFull(session.post.offlineVideoId, sourceUrl, 'library-watch')
      .then((loaded) => {
        if (cancelled) {
          if (loaded?.meta.creatorAvatarKey) {
            releaseOfflineAvatarBlobUrl(loaded.meta.creatorAvatarKey, 'library-watch', { deferMs: 500 });
          }
          if (loaded?.meta.artistAvatarKeys) {
            for (const key of Object.values(loaded.meta.artistAvatarKeys)) {
              releaseOfflineAvatarBlobUrl(key, 'library-watch', { deferMs: 500 });
            }
          }
          return;
        }
        if (loaded) {
          retainedKeys = [
            ...(loaded.meta.creatorAvatarKey ? [loaded.meta.creatorAvatarKey] : []),
            ...Object.values(loaded.meta.artistAvatarKeys || {}),
          ];
          setHydratedOfflineMeta(loaded);
        } else if (!session.initialOfflineWatchMeta) {
          setHydratedOfflineMeta(null);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      for (const key of retainedKeys) {
        releaseOfflineAvatarBlobUrl(key, 'library-watch', { deferMs: 500 });
      }
    };
  }, [isOfflineBlob, session.post.offlineVideoId, sourceUrl, session.initialOfflineWatchMeta]);
  const offlineWatchMeta = hydratedOfflineMeta?.meta ?? null;
  const offlineAvatarDataUrl =
    hydratedOfflineMeta?.creatorAvatarUrl ||
    (session.post.creatorAvatar?.startsWith('data:image/') || session.post.creatorAvatar?.startsWith('blob:')
      ? session.post.creatorAvatar
      : null);
  const offlineArtistAvatarUrls = hydratedOfflineMeta?.artistAvatarUrls;
  const offlineRelatedNoticeText = tLib.offlineRelatedNotice;
  const notifyOfflineActionOnly = useCallback(() => {
    addNotification({
      type: 'info',
      title: isEn ? 'Offline' : 'Offline',
      message: tLib.offlineActionOnlineOnly,
    });
  }, [addNotification, isEn, tLib.offlineActionOnlineOnly]);
  const watchContainerRef = useRef<HTMLElement | null>(null);
  const relatedRef = useRef<HTMLDivElement | null>(null);
  const panelId = useId();
  const [section, setSection] = useState<{source:string|null; value:'comments'|'related'}>(() => ({source:sourceUrl,value:initialSection}));
  const activeSection = section.source === sourceUrl ? section.value : 'related';
  const pendingSectionScroll = useRef(false);
  const [commentTotal, setCommentTotal] = useState<{source:string|null; total:number|null}>({source:null,total:null});
  const [wide, setWide] = useState<boolean | null>(null);
  const [isTheater, setIsTheater] = useState(false);
  const toggleTheaterWithMotion = useCallback((next: boolean) => {
    void runViewTransitionSafe(() => flushSync(() => setIsTheater(next)), {
      element: playerRef.current,
      transitionName: 'timeline-theater-player',
      disableAllAnimations: disableMotion,
    });
  }, [disableMotion]);
  const localSnapshotRef = useRef<(() => TimelinePlaybackHandoff) | null>(null);
  const handleMinimizeRef = useRef<(() => void) | null>(null);
  const handleRegisterPlaybackSnapshot = useCallback((snapshot: (() => TimelinePlaybackHandoff) | null) => {
    localSnapshotRef.current = snapshot;
    registerPlaybackSnapshot?.(snapshot);
  }, [registerPlaybackSnapshot]);
  useEffect(() => {
    if (!active) return;
    useMiniPlayerStore.getState().setActiveWatchVideoId(session.post.id);
    return () => {
      useMiniPlayerStore.getState().setActiveWatchVideoId(null);
    };
  }, [active, session.post.id]);
  const effectiveHandoff = useMemo<TimelinePlaybackHandoff>(() => {
    const pendingRecord = useMiniPlayerStore.getState().pendingExpandHandoff;
    const miniHandoff =
      pendingRecord &&
      (pendingRecord.source.id === session.post.id ||
        pendingRecord.source.streamUrl === session.post.id)
        ? pendingRecord.handoff
        : null;
    if (miniHandoff) {
      return {
        ...session.handoff,
        currentTime: miniHandoff.currentTime,
        isMuted: Boolean(miniHandoff.isMuted ?? session.handoff.isMuted),
        isPlaying: miniHandoff.isPlaying,
        volume: miniHandoff.volume ?? session.handoff.volume,
        playbackRate: miniHandoff.playbackRate ?? session.handoff.playbackRate,
        selectedQuality: miniHandoff.selectedQuality ?? session.handoff.selectedQuality,
        qualities: miniHandoff.qualities
          ? miniHandoff.qualities
              .filter((q): q is { height: number; label: string; streamUrl: string } => Boolean(q.streamUrl))
              .map((q) => ({ label: q.label, streamUrl: q.streamUrl, height: q.height }))
          : session.handoff.qualities,
        masterHlsUrl: miniHandoff.masterHlsUrl ?? session.handoff.masterHlsUrl,
      };
    }
    return session.handoff;
  }, [session.handoff, session.post.id]);
  useEffect(() => {
    const id = session.post.id;
    const raf = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(() => useMiniPlayerStore.getState().consumePendingExpandHandoff(id))
      : window.setTimeout(() => useMiniPlayerStore.getState().consumePendingExpandHandoff(id), 0);
    return () => {
      if (typeof cancelAnimationFrame === 'function' && typeof raf === 'number') {
        cancelAnimationFrame(raf);
      } else {
        clearTimeout(raf);
      }
    };
  }, [session.post.id]);
  useLayoutEffect(() => {
    setSection(previous => previous.source === sourceUrl ? previous : {source:sourceUrl,value:'related'});
    setCommentTotal(previous => previous.source === sourceUrl ? previous : {source:sourceUrl,total:null});
    setAboutExpanded(false);
    setShareCopied(false);
    setIsTheater(false);
    if (shareResetTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(shareResetTimerRef.current);
      shareResetTimerRef.current = null;
    }
  }, [sourceUrl]);
  useEffect(() => () => {
    if (shareResetTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(shareResetTimerRef.current);
      shareResetTimerRef.current = null;
    }
  }, []);
  useLayoutEffect(() => {
    const element = watchContainerRef.current;
    if (!element || !active) return;
    const update = () => setWide(element.clientWidth >= WATCH_SIDEBAR_MIN_WIDTH);
    update();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [active]);
  useLayoutEffect(() => {
    const element = playerRef.current;
    const from = session.handoff.sourceRect;
    if (!active || !element || wide === null || !from || animatedSessionRef.current === session) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (disableMotion || reduced?.matches || typeof element.animate !== 'function') return;
    let animation: Animation | undefined;
    element.style.visibility = 'hidden';
    const frame = requestAnimationFrame(() => {
      element.style.visibility = '';
      const to = element.getBoundingClientRect();
      if (!to.width || !to.height) return;
      animatedSessionRef.current = session;
      animation = element.animate([
        {transformOrigin:'top left', transform:`translate(${from.x-to.x}px, ${from.y-to.y}px) scale(${from.width/to.width}, ${from.height/to.height})`},
        {transformOrigin:'top left', transform:'translate(0, 0) scale(1, 1)'},
      ], {duration:getSpeedMs(animationSpeed), easing:WATCH_OPEN_EASING});
    });
    const changed = () => { if (reduced?.matches) { cancelAnimationFrame(frame); animation?.cancel(); element.style.visibility = ''; } };
    reduced?.addEventListener?.('change', changed);
    return () => { cancelAnimationFrame(frame); animation?.cancel(); element.style.visibility = ''; reduced?.removeEventListener?.('change', changed); };
  }, [active, session, wide, disableMotion, animationSpeed]);
  const backRef = useRef<HTMLButtonElement | null>(null);
  const commentsRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!active || !pendingSectionScroll.current) return;
    pendingSectionScroll.current = false;
    const panel = activeSection === 'comments' ? commentsRef.current : relatedRef.current;
    const player = playerRef.current;
    if (!panel || !player) return;
    const main = watchContainerRef.current?.closest('main');
    const stickyTop = parseFloat(getComputedStyle(player).top) || 0;
    const contentTop = (main?.getBoundingClientRect().top || 0) + stickyTop + player.getBoundingClientRect().height;
    const distance = panel.getBoundingClientRect().top-contentTop;
    // Keep focus on the clicked native button; move only the canonical scroller.
    if (main) main.scrollBy({top:distance, behavior:'instant' as ScrollBehavior});
    else window.scrollBy({top:distance, behavior:'instant' as ScrollBehavior});
  }, [active, section, activeSection, sourceUrl, wide]);
  const selectSection = (value:'comments'|'related') => {
    pendingSectionScroll.current = true;
    setSection({source:sourceUrl,value});
    onSectionChange?.(value);
  };
  const [attempt, setAttempt] = useState(0);
  const [tagsExpandedFor, setTagsExpandedFor] = useState<string | null>(null);
  const showAllTags = tagsExpandedFor === (sourceUrl || '__watch__');
  const [related, setRelated] = useState<{key:string; data?:ProfileHubRelatedResponse; error?:boolean} | null>(() => {
    if (!sourceUrl) return null;
    const cached = watchMetadataCache.get(sourceUrl)?.related;
    return cached ? { key: sourceUrl, data: cached } : null;
  });
  const [details, setDetails] = useState<{key:string; data?:WatchVideoDetails; error?:boolean} | null>(() => {
    if (!sourceUrl) return null;
    const cached = watchMetadataCache.get(sourceUrl)?.details;
    return cached ? { key: sourceUrl, data: cached } : null;
  });
  const shouldDeferMetadataForMobile =
    detectIsIosWebKit() ||
    (typeof window !== 'undefined' &&
      (window.innerWidth < 768 ||
        Boolean(window.matchMedia?.('(hover: none), (pointer: coarse)').matches)));
  const [metadataFetchUnlockedFor, setMetadataFetchUnlockedFor] = useState<string | null>(() =>
    shouldDeferMetadataForMobile ? null : (sourceUrl || null)
  );
  const isMetadataFetchUnlocked =
    !shouldDeferMetadataForMobile || metadataFetchUnlockedFor === sourceUrl;
  const handleWatchVideoReady = useCallback(() => {
    if (sourceUrl) {
      setMetadataFetchUnlockedFor(sourceUrl);
    }
  }, [sourceUrl]);
  useEffect(() => {
    if (!active || !sourceUrl) return;
    if (isOfflineBlob && isNavigatorOffline) return;
    if (!shouldDeferMetadataForMobile) {
      if (metadataFetchUnlockedFor !== sourceUrl) {
        setMetadataFetchUnlockedFor(sourceUrl);
      }
      return;
    }
    if (metadataFetchUnlockedFor === sourceUrl) return;
    const timerId = window.setTimeout(() => {
      setMetadataFetchUnlockedFor(sourceUrl);
    }, 700);
    return () => window.clearTimeout(timerId);
  }, [active, sourceUrl, shouldDeferMetadataForMobile, metadataFetchUnlockedFor]);
  useEffect(() => { if (active) backRef.current?.focus({preventScroll:true}); }, [active]);
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (!active || event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]') || document.fullscreenElement) return;
      event.preventDefault(); onClose();
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  }, [active, onClose]);
  useEffect(() => {
    if (!active || !sourceUrl) return;
    if (isOfflineBlob && isNavigatorOffline) return;
    const cached = watchMetadataCache.get(sourceUrl);
    if (cached?.related && (related?.key !== sourceUrl || !related.data)) {
      setRelated({ key: sourceUrl, data: cached.related });
    }
    if (cached?.details && (details?.key !== sourceUrl || !details.data)) {
      setDetails({ key: sourceUrl, data: cached.details });
    }
    const hasRelated = (related?.key === sourceUrl && !related.error && Boolean(related.data)) || Boolean(cached?.related);
    const hasDetails = (details?.key === sourceUrl && !details.error && Boolean(details.data)) || Boolean(cached?.details);
    if (hasRelated && hasDetails) return;
    if (!isMetadataFetchUnlocked) return;
    const controller = new AbortController();
    let current = true;
    const retryTimers: number[] = [];

    const loadWithRetry = <T,>(
      fetcher: (url: string, signal: AbortSignal) => Promise<T>,
      onSuccess: (data: T) => void,
      onError: () => void,
    ) => {
      fetcher(sourceUrl, controller.signal)
        .then(data => { if (current) onSuccess(data); })
        .catch(error => {
          if (!current || controller.signal.aborted) return;
          if (!shouldRetryTransientWatchFetch(error, false)) {
            onError();
            return;
          }
          const timerId = window.setTimeout(() => {
            if (!current || controller.signal.aborted) return;
            fetcher(sourceUrl, controller.signal)
              .then(data => { if (current) onSuccess(data); })
              .catch(() => { if (current && !controller.signal.aborted) onError(); });
          }, 450);
          retryTimers.push(timerId);
        });
    };

    if (!hasRelated) {
      loadWithRetry(
        fetchProfileHubRelated,
        data => {
          const prev = watchMetadataCache.get(sourceUrl) || {};
          setWatchMetadataCacheEntry(sourceUrl, { ...prev, related: data });
          setRelated({key:sourceUrl,data});
        },
        () => setRelated({key:sourceUrl,error:true}),
      );
    }
    if (!hasDetails) {
      loadWithRetry(
        fetchWatchVideoDetails,
        data => {
          const prev = watchMetadataCache.get(sourceUrl) || {};
          setWatchMetadataCacheEntry(sourceUrl, { ...prev, details: data });
          setDetails({key:sourceUrl,data});
        },
        () => setDetails({key:sourceUrl,error:true}),
      );
    }
    return () => {
      current = false;
      retryTimers.forEach(timerId => window.clearTimeout(timerId));
      controller.abort();
    };
  }, [active, sourceUrl, attempt, isMetadataFetchUnlocked, isOfflineBlob, isNavigatorOffline]);
  const activeRelated = related?.key === sourceUrl ? related : null;
  const activeDetails = details?.key === sourceUrl ? details : null;
  const data = activeDetails?.data || offlineWatchMeta?.details || undefined;
  // Only source-confirmed uploader identity authorizes navigation and post fallbacks.
  // A followed profile is not evidence that it uploaded this particular video.
  const creatorUrl = engagementSourceUrl(data?.author_url || offlineWatchMeta?.creatorUrl);
  const creatorIdentity = creatorUrl ? profileShortcutIdentity(creatorUrl) : null;
  const knownCreatorsList = Object.keys(creatorProfiles).length ? Object.values(creatorProfiles) : creators;
  const knownCreator =
    knownCreatorsList.find(
      (c) =>
        (creatorIdentity && c.profileUrl && profileShortcutIdentity(c.profileUrl) === creatorIdentity) ||
        (!!creatorUrl && c.id === session.post.creatorId)
    ) || null;
  const knownCreatorAvatar =
    knownCreator?.profileUrl && creatorIdentity && profileShortcutIdentity(knownCreator.profileUrl) === creatorIdentity
      ? engagementSourceUrl(knownCreator.avatar)
      : null;
  const postCreatorMatches = Boolean(
    creatorUrl &&
      (typeof avatarIdentityKey === 'function'
        ? avatarIdentityKey(creatorUrl) && avatarIdentityKey(creatorUrl) === avatarIdentityKey(session.authorUrl)
        : engagementSourceUrl(session.authorUrl) === creatorUrl)
  );
  const confirmedCreatorName = (
    data?.author_name ||
    offlineWatchMeta?.creatorName ||
    ((postCreatorMatches || isOfflineBlob) ? session.post.creatorName : '') ||
    ''
  ).trim();
  const hasConfirmedCreator = Boolean(creatorUrl || confirmedCreatorName);
  const detailsResolvedCleanly = Boolean(
    (data && !activeDetails?.error) || offlineWatchMeta?.detailsStatus === 'ready'
  );
  const visibleArtists = useMemo(
    () => filterVisibleWatchArtists(data?.artists || [], creatorIdentity),
    [data?.artists, creatorIdentity],
  );
  const creatorName =
    confirmedCreatorName ||
    (isOfflineReadOnly
      ? tLib.offlineCreatorUnavailable
      : isEn
        ? 'Unknown creator'
        : 'Criador desconhecido');
  const creatorAvatar = data?.author_avatar_url || ((postCreatorMatches || isOfflineBlob) ? engagementSourceUrl(session.post.creatorAvatar) : null);
  const inlineOrKnownCreatorAvatar = creatorAvatar || knownCreatorAvatar;
  const creatorAvatarResolution = useResolvedAvatar(creatorUrl, inlineOrKnownCreatorAvatar, {
    hydrate: active && !offlineAvatarDataUrl && Boolean(creatorUrl) && !inlineOrKnownCreatorAvatar,
  });
  const resolvedCreatorAvatar = offlineAvatarDataUrl || creatorAvatarResolution.src || inlineOrKnownCreatorAvatar;
  const creatorImage = offlineAvatarDataUrl ? (
    <img
      src={offlineAvatarDataUrl}
      alt={creatorName}
      data-offline-creator-avatar="true"
      className="w-10 h-10 rounded-full object-cover shrink-0 bg-[var(--tl-surface-elevated)]"
    />
  ) : (
    <SourceAvatar
      name={creatorName}
      src={inlineOrKnownCreatorAvatar}
      profileUrl={creatorUrl}
      referer={creatorUrl || sourceUrl}
      hydrate={active && Boolean(creatorUrl) && !inlineOrKnownCreatorAvatar}
      disableMotion={disableMotion}
      className="w-10 h-10 rounded-full object-cover shrink-0 bg-[var(--tl-surface-elevated)]"
    />
  );
  const knownCreatorMatchesIdentity = Boolean(
    knownCreator?.profileUrl &&
      creatorIdentity &&
      profileShortcutIdentity(knownCreator.profileUrl) === creatorIdentity
  );
  const rawAudienceText =
    data?.audience_count_text && data.audience_kind
      ? data.audience_count_text
      : knownCreatorMatchesIdentity
        ? (knownCreator?.stats?.subscribers ?? knownCreator?.stats?.followers ?? null)
        : null;
  const resolvedAudienceKind: 'subscribers' | 'followers' | null =
    data?.audience_count_text && data.audience_kind
      ? data.audience_kind
      : knownCreatorMatchesIdentity
        ? (knownCreator?.stats?.subscribers
            ? 'subscribers'
            : knownCreator?.stats?.followers
              ? 'followers'
              : null)
        : null;
  const formatWatchAudience = (
    raw: string | number | null | undefined,
    kind: 'subscribers' | 'followers' | null,
  ): string | null => {
    if (raw === null || raw === undefined) return null;
    const text = String(raw).replace(/\s+/g, ' ').trim();
    if (!text) return null;
    const hasUnit = /\b(subscribers?|followers?|inscritos?|seguidores?)\b/i.test(text);
    if (hasUnit) {
      if (isEn) return text;
      return text
        .replace(/\bsubscribers?\b/i, 'inscritos')
        .replace(/\bfollowers?\b/i, 'seguidores');
    }
    const compact = formatPortalMetric(text, isEn ? 'en-US' : 'pt-BR') || text;
    const unit = kind === 'followers'
      ? (isEn ? 'followers' : 'seguidores')
      : (isEn ? 'subscribers' : 'inscritos');
    return `${compact} ${unit}`;
  };
  const watchLocale = isEn ? 'en-US' : 'pt-BR';
  const rawViewsValue = data?.view_count_text || session.post.views;
  const formattedWatchViews = useMemo(() => {
    const compact = formatPortalMetric(rawViewsValue, watchLocale);
    if (!compact) return null;
    if (/\b(views?|visualiza[çc][õo]es)\b/i.test(compact)) return compact;
    return `${compact} ${isEn ? 'views' : 'visualizações'}`;
  }, [rawViewsValue, watchLocale, isEn]);
  const publishDateInfo = useMemo(
    () =>
      selectPreferredPublishDate(
        data?.upload_date,
        session.post.date || session.post.publicationDateRaw,
        watchLocale,
      ),
    [data?.upload_date, session.post.date, session.post.publicationDateRaw, watchLocale],
  );
  const formattedWatchDate = publishDateInfo?.short ?? null;
  const uploadDateLabel = translations[watchLocale].timelineBrowse.uploadDateLabel;
  const expandedPublishDateText = publishDateInfo
    ? publishDateInfo.isRelative
      ? publishDateInfo.long
      : publishDateInfo.relative && publishDateInfo.relative !== publishDateInfo.long
        ? `${uploadDateLabel}: ${publishDateInfo.long} · ${publishDateInfo.relative}`
        : `${uploadDateLabel}: ${publishDateInfo.long}`
    : null;
  const formattedCreatorAudience = formatWatchAudience(rawAudienceText, resolvedAudienceKind);
  const creatorAudience = formattedCreatorAudience
    ? formattedCreatorAudience
    : activeDetails?.error
      ? (isEn ? 'Could not load creator details.' : 'Não foi possível carregar os detalhes do criador.')
      : (isOfflineBlob && isNavigatorOffline)
        ? null
        : sourceUrl && !activeDetails
          ? (isEn ? 'Loading creator details…' : 'Carregando detalhes do criador…')
          : null;
  const followedProfileIdentities = favorites
    .filter(item => item.kind === 'profile')
    .map(item => profileShortcutIdentity(item.url))
    .filter((id): id is string => Boolean(id));
  const followedProfileMatchKeys = favorites
    .filter(item => item.kind === 'profile')
    .map(item => profileShortcutMatchKey(item.url))
    .filter((id): id is string => Boolean(id));
  const creatorMatchKey = profileShortcutMatchKey(creatorUrl || knownCreator?.profileUrl || '');
  const isFollowing = Boolean(
    (creatorMatchKey && followedProfileMatchKeys.includes(creatorMatchKey)) ||
    (knownCreator?.profileUrl && followedProfileMatchKeys.includes(profileShortcutMatchKey(knownCreator.profileUrl) || ''))
  );
  const followTarget = buildWatchFollowTarget({
    creatorUrl,
    creatorName: confirmedCreatorName,
    creatorAvatar: resolvedCreatorAvatar,
    audienceCountText: data?.audience_count_text,
    audienceKind: data?.audience_kind,
    normalizedIdentity: creatorIdentity,
    existingCreators: knownCreatorsList,
  });
  const watchCreatorSnapshot = followTarget || (confirmedCreatorName || creatorUrl ? {
    id: knownCreator?.id || creatorUrl || session.post.creatorId,
    name: confirmedCreatorName || knownCreator?.name || '',
    handle: knownCreator?.handle || '',
    avatar: resolvedCreatorAvatar || knownCreator?.avatar || '',
    profileUrl: creatorUrl || knownCreator?.profileUrl || '',
    site: knownCreator?.site || session.post.source,
  } : knownCreator);
  const watchLibraryItem = normalizeTimelinePostToLibraryItem(session.post, watchCreatorSnapshot);
  const watchLibKey = canonicalLibraryMediaKey(session.post);
  useEffect(() => {
    void hydrateLibrary();
  }, [hydrateLibrary]);
  useEffect(() => {
    if (!active) {
      lastRecordedWatchRef.current = null;
      lastEnrichedHistoryRef.current = null;
      return;
    }
    const trackingKey = `${session.post.id}|${sourceUrl || ''}`;
    const creatorNameResolved = (watchCreatorSnapshot?.name || '').trim();
    const hasMeaningfulCreator = Boolean(
      creatorNameResolved && !/^(unknown creator|criador desconhecido|unknown)$/i.test(creatorNameResolved)
    );
    const resolvedUploadDate = (data?.upload_date || '').trim();
    const enrichKey = `${trackingKey}|${creatorNameResolved}|${watchCreatorSnapshot?.profileUrl || ''}|${resolvedCreatorAvatar || ''}|${resolvedUploadDate}`;
    const postForHistory = resolvedUploadDate ? { ...session.post, date: resolvedUploadDate } : session.post;
    const historyItem = normalizeTimelinePostToLibraryItem(postForHistory, watchCreatorSnapshot);
    if (!historyItem) return;

    if (lastRecordedWatchRef.current !== trackingKey) {
      lastRecordedWatchRef.current = trackingKey;
      lastEnrichedHistoryRef.current = (hasMeaningfulCreator || Boolean(resolvedUploadDate)) ? enrichKey : null;
      void recordHistory(historyItem);
      return;
    }
    if ((hasMeaningfulCreator || Boolean(resolvedUploadDate)) && lastEnrichedHistoryRef.current !== enrichKey) {
      lastEnrichedHistoryRef.current = enrichKey;
      void recordHistory(historyItem, { enrichOnly: true });
    }
  }, [active, session.post, sourceUrl, watchCreatorSnapshot, data?.upload_date, resolvedCreatorAvatar, recordHistory]);
  const isPostLiked = Boolean(
    likedPostIds[session.post.id] ||
    (watchLibKey && libraryLiked.some(item => item.key === watchLibKey || item.id === session.post.id))
  );
  const isPostFavorited = Boolean(
    favoritedPostIds[session.post.id] ||
    (watchLibKey && libraryFavorites.some(item => item.key === watchLibKey || item.id === session.post.id))
  );
  const handleToggleFollow = () => {
    if (isOfflineReadOnly) {
      notifyOfflineActionOnly();
      return;
    }
    if (!followTarget) return;
    if (!isFollowing && !disableMotion) {
      setFollowPulseKey(previous => previous + 1);
    }
    toggleFollowCreator(followTarget);
  };
  const handleToggleLike = () => {
    if (!isPostLiked && !disableMotion) {
      setLikePulseKey(previous => previous + 1);
    }
    toggleLike(session.post.id, session.post, watchCreatorSnapshot);
  };
  const handleToggleFavorite = () => {
    if (!isPostFavorited && !disableMotion) {
      setFavoritePulseKey(previous => previous + 1);
    }
    toggleFavorite(session.post.id, session.post, watchCreatorSnapshot);
  };
  const handleOpenPlaylist = () => {
    if (!watchLibraryItem) return;
    if (!disableMotion) {
      setPlaylistPulseKey(previous => previous + 1);
    }
    openPlaylistModal(watchLibraryItem);
  };
  const handleShareVideo = async () => {
    const shareTarget = sourceUrl || engagementSourceUrl(session.post.originalUrl);
    if (!shareTarget) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.share) {
        await navigator.share({title: data?.title || session.post.title, url: shareTarget});
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(shareTarget);
        setShareCopied(true);
        if (typeof window !== 'undefined') {
          if (shareResetTimerRef.current !== null) window.clearTimeout(shareResetTimerRef.current);
          shareResetTimerRef.current = window.setTimeout(() => {
            setShareCopied(false);
            shareResetTimerRef.current = null;
          }, 1800);
        }
        addNotification({type: 'success', title: isEn ? 'Share' : 'Compartilhar', message: isEn ? 'Video link copied!' : 'Link do vídeo copiado!'});
      }
    } catch {
      // User dismissed share sheet or clipboard was unavailable.
    }
  };
  const supportsNativeFocusgroup = typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype;
  const syncToolbarRovingTabindex = (activeElement?: HTMLElement | null) => {
    if (supportsNativeFocusgroup) return;
    const container = toolbarRef.current;
    if (!container) return;
    const items = Array.from(container.querySelectorAll<HTMLElement>('button:not(:disabled), a[href]'));
    if (items.length === 0) return;
    const target = activeElement && items.includes(activeElement)
      ? activeElement
      : items.find(el => el.getAttribute('tabindex') === '0') || items[0];
    items.forEach(el => el.setAttribute('tabindex', el === target ? '0' : '-1'));
  };
  useEffect(() => {
    syncToolbarRovingTabindex();
  }, [sourceUrl, Boolean(watchLibraryItem), data?.reaction_kind]);
  const handleToolbarKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (supportsNativeFocusgroup) return;
    const container = toolbarRef.current;
    if (!container) return;
    const items = Array.from(container.querySelectorAll<HTMLElement>('button:not(:disabled), a[href]'));
    if (items.length === 0) return;
    const currentIndex = items.indexOf(event.target as HTMLElement);
    if (currentIndex === -1) return;
    const isRtl = typeof window !== 'undefined' && window.getComputedStyle(container).direction === 'rtl';
    let nextIndex = -1;
    if (event.key === 'ArrowRight') {
      nextIndex = isRtl ? (currentIndex - 1 + items.length) % items.length : (currentIndex + 1) % items.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = isRtl ? (currentIndex + 1) % items.length : (currentIndex - 1 + items.length) % items.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = items.length - 1;
    }
    if (nextIndex === -1) return;
    event.preventDefault();
    const nextItem = items[nextIndex];
    syncToolbarRovingTabindex(nextItem);
    nextItem.focus();
  };
  const handleToolbarFocusCapture = (event: React.FocusEvent<HTMLDivElement>) => {
    if (supportsNativeFocusgroup) return;
    const target = event.target as HTMLElement | null;
    if (target && target.matches('button:not(:disabled), a[href]')) {
      syncToolbarRovingTabindex(target);
    }
  };
  const descriptionText =
    data?.description ||
    session.post.caption ||
    (activeDetails?.error
      ? (isEn ? 'Could not load video details.' : 'Não foi possível carregar os detalhes do vídeo.')
      : isOfflineReadOnly
        ? (offlineWatchMeta?.detailsStatus === 'ready' || Boolean(data)
            ? (isEn ? 'No description available from the source.' : 'Descrição indisponível na origem.')
            : tLib.offlineDetailsNotSaved)
        : !activeDetails
          ? (isEn ? 'Loading video details…' : 'Carregando detalhes do vídeo…')
          : (isEn ? 'No description available from the source.' : 'Descrição indisponível na origem.'));
  const aboutPanelId = `${panelId}-about`;
  const openRelated = (video: ProfileHubRelatedVideo, sourceRect?:TimelinePlaybackHandoff['sourceRect']) => {
    const rawViews = (video as ProfileHubRelatedVideo & { views?: string | null }).views;
    const views = typeof rawViews === 'string' && rawViews.trim() ? rawViews.trim() : undefined;
    const post: TimelinePost = {id:video.id, creatorId:'', creatorName:video.author_name || '', creatorHandle:'',creatorAvatar:'',type:'video',originalUrl:video.source_url,videoUrl:video.source_url,title:video.title || '',thumbnail:video.thumbnail_url || undefined,duration:video.duration || undefined,views,comments:[],likes:null,date:''};
    onChangeVideo({post,handoff:{currentTime:0,isMuted:true,isPlaying:true,sourceRect},authorUrl:video.author_url || undefined});
    backRef.current?.focus({preventScroll:true});
  };
  const handleMinimizeToMiniPlayer = useCallback(() => {
    const snap = localSnapshotRef.current ? localSnapshotRef.current() : effectiveHandoff;
    const isLocalOffline = isOfflineBlob || Boolean(session.post.isOfflineLocal);
    const rawQualities = isLocalOffline
      ? []
      : normalizeTimelineQualities(snap.qualities ?? session.post.qualities);
    const qualities = rawQualities.map((q: TimelineVideoQuality) => ({
      label: q.label,
      streamUrl: buildTimelineStreamUrl(q.streamUrl, session.post.originalUrl || session.post.videoUrl),
      height: q.height,
    }));
    const selectedOpt = !isLocalOffline && snap.selectedQuality !== undefined && snap.selectedQuality !== 'auto'
      ? qualities.find(q => q.height === snap.selectedQuality)
      : undefined;
    const rawFallbackUrl = isLocalOffline
      ? (session.post.videoUrl || '')
      : (selectedOpt?.streamUrl || session.post.videoUrl || session.post.originalUrl || '');
    const resolvedStreamUrl = isLocalOffline
      ? rawFallbackUrl
      : isWatchPageOnlyUrl(rawFallbackUrl) && qualities.length > 0
      ? qualities[0].streamUrl
      : buildTimelineStreamUrl(rawFallbackUrl, session.post.originalUrl || session.post.videoUrl);
    if (!resolvedStreamUrl) return;
    const playerBox = playerRef.current?.getBoundingClientRect();
    if (playerBox && playerBox.width > 0 && playerBox.height > 0) {
      usePersistentPlayerStore.getState().setPendingFlipRect({
        left: playerBox.left,
        top: playerBox.top,
        width: playerBox.width,
        height: playerBox.height,
        capturedAt: Date.now(),
      });
    }
    useMiniPlayerStore.getState().openMiniPlayer({
      source: {
        id: session.post.id,
        sourceType: 'timeline',
        title: data?.title || session.post.title || (isEn ? 'Untitled video' : 'Vídeo sem título'),
        creatorName: creatorName || session.post.creatorName,
        streamUrl: resolvedStreamUrl,
        originalUrl: sourceUrl || session.post.originalUrl || session.post.videoUrl,
        sourceUrl: sourceUrl || session.post.originalUrl || session.post.videoUrl,
        referer: isLocalOffline ? undefined : (sourceUrl || session.post.originalUrl || session.post.videoUrl),
        posterUrl: session.post.thumbnail,
        thumbnailUrl: session.post.thumbnail,
        qualities: isLocalOffline ? [] : qualities,
        masterHlsUrl: isLocalOffline ? undefined : snap.masterHlsUrl,
        isOfflineLocal: isLocalOffline ? true : undefined,
        offlineVideoId: isLocalOffline ? session.post.offlineVideoId : undefined,
        ...(isLocalOffline && session.post.offlineVideoId
          ? {
              onRehydrateOfflineBlob: async () => {
                const blobs = await getOfflineVideoBlobs(session.post.offlineVideoId!);
                if (!blobs?.video) return null;
                return URL.createObjectURL(blobs.video);
              },
            }
          : {}),
        source: session.post.source,
        youtubeId: session.post.youtubeId,
        isWatchPageOnly: isLocalOffline ? false : isWatchPageOnlyUrl(session.post.videoUrl),
        rawPost: session.post,
        returnRoute: miniPlayerReturnRoute ?? {
          view: 'timeline-preview',
        },
        originContext: {
          surface: 'timeline-watch',
          postId: session.post.id,
          creatorName: confirmedCreatorName || undefined,
          creatorAvatar: resolvedCreatorAvatar || (postCreatorMatches || isOfflineBlob ? session.post.creatorAvatar : undefined),
          creatorUrl: creatorUrl || ((postCreatorMatches || isOfflineBlob) ? session.authorUrl : undefined),
          routeHash: typeof window !== 'undefined' ? window.location.hash : '#/timeline-preview',
        },
      },
      handoff: {
        currentTime: snap.currentTime,
        isMuted: snap.isMuted,
        isPlaying: snap.isPlaying,
        volume: snap.volume,
        playbackRate: snap.playbackRate,
        selectedQuality: isLocalOffline ? 'auto' : snap.selectedQuality,
        qualities: isLocalOffline ? [] : qualities,
        masterHlsUrl: isLocalOffline ? undefined : snap.masterHlsUrl,
      },
    });
    useMiniPlayerStore.getState().setActiveWatchVideoId(null);
    onClose();
  }, [confirmedCreatorName, creatorUrl, data?.title, effectiveHandoff, isEn, isOfflineBlob, miniPlayerReturnRoute, onClose, postCreatorMatches, resolvedCreatorAvatar, session.authorUrl, session.post, sourceUrl]);

  handleMinimizeRef.current = handleMinimizeToMiniPlayer;

  const onVideoEndedRef = useRef(onVideoEnded);
  onVideoEndedRef.current = onVideoEnded;
  useEffect(() => {
    if (!active) return;
    const playerEl = playerRef.current;
    if (!playerEl) return;
    const handleEnded = (event: Event) => {
      if (event.target instanceof HTMLVideoElement) {
        onVideoEndedRef.current?.();
      }
    };
    playerEl.addEventListener('ended', handleEnded, true);
    return () => {
      playerEl.removeEventListener('ended', handleEnded, true);
    };
  }, [active, session.post.id]);

  // Register Android system Back dismissal while Watch View is active.
  useEffect(() => {
    if (!active) return;
    return registerOverlayBack(() => {
      if (document.fullscreenElement || document.querySelector('dialog[open]')) {
        return false;
      }
      onClose();
      return true;
    });
  }, [active, onClose]);

  // YouTube-style continuous 1:1 swipe-down on Watch player to minimize into FloatingMiniPlayer.
  useEffect(() => {
    if (!active) return;
    const playerEl = playerRef.current;
    if (!playerEl) return;

    const getScrollContainer = (): HTMLElement | null => {
      let cur: HTMLElement | null = playerEl.parentElement;
      while (cur) {
        const style = typeof window !== 'undefined' ? window.getComputedStyle(cur) : null;
        if (style && (style.overflowY === 'auto' || style.overflowY === 'scroll')) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return playerEl.closest('main') as HTMLElement | null;
    };

    const applyDrag = (y: number) => {
      const h = Math.max(360, window.innerHeight || 720);
      const clamped = Math.max(0, y);
      const progress = Math.min(1, clamped / (h * 0.45));
      const scale = 1 - progress * 0.24;
      playerEl.style.transform =
        clamped <= 0.5
          ? ''
          : `translate3d(0, ${clamped.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
      playerEl.style.transformOrigin = clamped <= 0.5 ? '' : 'center top';
    };

    const ySpring = new SpringController(0, applyDrag);
    const vyTracker = new VelocityTracker(100, 80);

    let touchId: number | null = null;
    let startX = 0;
    let startY = 0;
    let dragging = false;
    let axisRejected = false;
    let armedMinimize = false;

    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      if (document.fullscreenElement || playerEl.querySelector('[data-uvp-zoomed="true"]')) return;
      if (shouldYieldToNestedGesture(e.target, playerEl, 'y')) return;
      const t = e.touches[0];
      if (isEdgeBackZone(t.clientX)) return;
      const scroller = getScrollContainer();
      if (scroller && scroller.scrollTop > 4) return;
      if (ySpring.isAnimating()) ySpring.stop();
      touchId = t.identifier;
      startX = t.clientX;
      startY = t.clientY;
      dragging = false;
      axisRejected = false;
      armedMinimize = false;
      vyTracker.reset();
      vyTracker.add(t.clientY, e.timeStamp);
    };

    const onMove = (e: TouchEvent) => {
      if (touchId === null || e.touches.length !== 1) {
        if (touchId !== null && e.touches.length > 1) {
          touchId = null;
          dragging = false;
          ySpring.animateTo(0, { config: SPRING_PRESETS.sheet });
        }
        return;
      }
      const t = e.touches[0];
      if (t.identifier !== touchId) return;
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      if (!dragging) {
        if (axisRejected) return;
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 12) return;
        if (dy > 0 && dy > Math.abs(dx) * 1.25) {
          dragging = true;
        } else {
          axisRejected = true;
          return;
        }
      }
      vyTracker.add(t.clientY, e.timeStamp);
      const damped = dy < 0 ? 0 : dy;
      ySpring.set(damped);
      const nextArmed = damped >= 110;
      if (nextArmed && !armedMinimize) triggerHaptic('tick');
      armedMinimize = nextArmed;
    };

    const finish = (ts: number, cancelled: boolean) => {
      if (touchId === null) return;
      const wasDragging = dragging;
      const curY = ySpring.getValue();
      const vy = cancelled ? 0 : vyTracker.getVelocity(ts);
      touchId = null;
      dragging = false;
      axisRejected = false;
      armedMinimize = false;
      if (!wasDragging) {
        if (ySpring.getValue() > 0.5) {
          ySpring.animateTo(0, { config: SPRING_PRESETS.sheet });
        }
        return;
      }

      const shouldMinimize = !cancelled && decideDragCommit({
        distancePx: curY,
        velocityPxPerMs: vy,
        distanceThresholdPx: 110,
        flickDistancePx: 36,
        flickVelocityPxPerMs: 0.48,
      });

      if (shouldMinimize && handleMinimizeRef.current) {
        triggerHaptic('gesture_end');
        playerEl.style.transform = '';
        playerEl.style.transformOrigin = '';
        handleMinimizeRef.current();
      } else {
        ySpring.animateTo(0, { velocity: vy, config: SPRING_PRESETS.sheet });
      }
    };

    const onEnd = (e: TouchEvent) => finish(e.timeStamp, false);
    const onCancel = (e: TouchEvent) => finish(e.timeStamp, true);

    playerEl.addEventListener('touchstart', onStart, { passive: true });
    playerEl.addEventListener('touchmove', onMove, { passive: true });
    playerEl.addEventListener('touchend', onEnd, { passive: true });
    playerEl.addEventListener('touchcancel', onCancel, { passive: true });

    return () => {
      ySpring.stop();
      playerEl.style.transform = '';
      playerEl.removeEventListener('touchstart', onStart);
      playerEl.removeEventListener('touchmove', onMove);
      playerEl.removeEventListener('touchend', onEnd);
      playerEl.removeEventListener('touchcancel', onCancel);
    };
  }, [active]);
  const retryFailedRequests = () => {
    if (activeRelated?.error || !activeRelated) setRelated(null);
    if (activeDetails?.error || !activeDetails) setDetails(null);
    setAttempt(value => value + 1);
  };
  const retry = <button type="button" onClick={retryFailedRequests} className="py-2 text-xs font-semibold text-[var(--tl-accent-text)] underline">{isEn ? 'Try again' : 'Tentar novamente'}</button>;
  const showOfflineRelatedNotice = isOfflineBlob && (isNavigatorOffline || Boolean(activeRelated?.error));
  const showOfflineCommentsNotice = isOfflineBlob && isNavigatorOffline;
  const effectiveCommentTotal = showOfflineCommentsNotice
    ? (offlineWatchMeta?.commentsReportedTotal ??
        (offlineWatchMeta?.comments && offlineWatchMeta.comments.length > 0
          ? offlineWatchMeta.comments.length
          : null))
    : commentTotal.source === sourceUrl
      ? commentTotal.total
      : null;
  const handleSafeOpenCreator = (url: string, seed?: WatchCreatorSeed) => {
    if (isOfflineReadOnly) {
      notifyOfflineActionOnly();
      return;
    }
    onOpenCreator(url, seed);
  };
  const relatedContent = (
    <aside className="min-w-0 space-y-3" aria-label={isEn ? 'Related videos' : 'Vídeos relacionados'}>
        <h3 className={wide ? 'text-sm font-bold text-[var(--tl-text-primary)]' : 'sr-only'}>{isEn ? 'Related videos' : 'Vídeos relacionados'}</h3>
        {showOfflineRelatedNotice ? <p role="status" className="text-xs text-[var(--tl-text-muted)]">{offlineRelatedNoticeText}</p> : !sourceUrl ? <p className="text-xs text-[var(--tl-text-muted)]">{isEn ? 'The original video URL is unavailable.' : 'A URL original do vídeo não está disponível.'}</p> : !activeRelated ? <p role="status" className="text-xs text-[var(--tl-text-muted)]">{isEn ? 'Loading related videos…' : 'Carregando vídeos relacionados…'}</p> : activeRelated.error ? <div role="alert" className="text-xs text-[var(--tl-text-muted)]"><p>{isEn ? 'Could not load related videos.' : 'Não foi possível carregar os vídeos relacionados.'}</p>{retry}</div> : activeRelated.data?.status === 'unsupported' ? <p className="text-xs text-[var(--tl-text-muted)]">{isEn ? 'Related videos are not supported for this source.' : 'Vídeos relacionados não são suportados nesta origem.'}</p> : activeRelated.data?.videos.length === 0 ? <p className="text-xs text-[var(--tl-text-muted)]">{isEn ? 'No related videos were confirmed by the source.' : 'Nenhum vídeo relacionado foi confirmado pela origem.'}</p> : activeRelated.data?.videos.map(video => <button key={video.id} type="button" onClick={event => openRelated(video, timelinePlaybackRect(event.currentTarget.querySelector('img') || event.currentTarget))} className={`group/rel w-full text-left flex gap-3 rounded-xl p-2 bg-[var(--tl-surface)] border border-[var(--tl-border)] hover:border-[var(--tl-accent-border)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-hover)]${disableMotion ? '' : ' cute-card-lift'}`}>
          <span className="relative w-36 sm:w-40 shrink-0 aspect-video rounded-lg bg-[var(--tl-surface-elevated)] overflow-hidden">{video.thumbnail_url && <img key={video.thumbnail_url} src={video.thumbnail_url} alt="" loading="lazy" referrerPolicy="no-referrer" className={`w-full h-full object-cover${disableMotion ? '' : ' transition-transform duration-300 group-hover/rel:scale-105'}`} onError={(e) => handleProxiedImageError(e, {rawUrl: video.thumbnail_url, referer: video.source_url, hideOnExhausted: true})}/>}{video.duration && <span className="absolute right-1 bottom-1 bg-black/80 px-1 rounded text-[10px] text-white font-mono">{video.duration}</span>}</span>
          <span className="min-w-0 space-y-1"><span className="block text-xs font-bold text-[var(--tl-text-primary)] line-clamp-2 leading-snug">{video.title || (isEn ? 'Untitled video' : 'Vídeo sem título')}</span>{video.author_name && <span className="block text-[10px] text-[var(--tl-text-muted)]">{video.author_name}</span>}</span>
        </button>)}
        {activeRelated?.data?.status === 'ready' && !activeRelated.data.complete && <p className="text-[10px] text-[var(--tl-text-muted)]">{isEn ? 'Related videos provided by the source; more may be available there.' : 'Vídeos relacionados fornecidos pela origem; pode haver mais no site.'}</p>}
      </aside>
  );
  return <section ref={watchContainerRef} data-timeline-watch data-watch-loading={!!sourceUrl && (!activeRelated || !activeDetails)} className="w-full max-w-full min-w-0 text-[var(--tl-text-primary)] space-y-4">
    <button ref={backRef} type="button" onClick={onClose} className={`group/back mx-2 sm:mx-0 flex items-center gap-2 px-3 py-2 rounded-xl text-sm font-semibold text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)] hover:bg-[var(--tl-surface-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-hover)]${disableMotion ? '' : ' cute-press'}`}><ArrowLeft className={`w-4 h-4${disableMotion ? '' : ' cute-nudge-left'}`}/>{isEn ? 'Back' : 'Voltar'}</button>
    <div className="grid gap-x-5 gap-y-4 items-stretch min-w-0" style={{gridTemplateColumns:(wide && !isTheater) ? 'minmax(0,1fr) minmax(16rem,22rem)' : 'minmax(0,1fr)'}}>
      {/* Independent desktop flow avoids sidebar height stretching the player track.
          On mobile, contents keeps both panels inside the sticky player's containing grid. */}
      <div className={wide ? 'min-w-0 space-y-4' : 'min-w-0'} style={{display:(wide && !isTheater) ? 'block' : 'contents'}}>
        <div ref={playerRef} style={{top:'var(--timeline-watch-top, 0px)'}} className="sticky self-start z-20 min-w-0 bg-[var(--tl-bg)]" data-watch-sticky-player>
          {active && <TimelinePostCard registerPlaybackSnapshot={handleRegisterPlaybackSnapshot} key={`${session.post.id}:${sourceUrl}`} post={session.post} watchPresentation playbackHandoff={effectiveHandoff} isTheater={isTheater} onToggleTheater={toggleTheaterWithMotion} onWatchVideoReady={handleWatchVideoReady} onMinimizeToMiniPlayer={handleMinimizeToMiniPlayer} onOpenProfile={() => {}} onOpenComments={() => selectSection('comments')} onOpenLightbox={() => {}}/>}
        </div>
        <div className="min-w-0 space-y-4 px-3.5 sm:px-0">
          <h2 className="text-lg sm:text-xl font-bold text-[var(--tl-text-primary)] leading-snug break-words">{data?.title || session.post.title || (isEn ? 'Untitled video' : 'Vídeo sem título')}</h2>
          {(formattedWatchViews || formattedWatchDate || session.post.resolution || session.post.duration) && (
            <div className="tl-watch-stats-bar" data-watch-stats-bar>
              {formattedWatchViews && (
                <span className="tl-watch-stat-pill" data-watch-views>
                  <Eye className="w-3.5 h-3.5 opacity-75 shrink-0" aria-hidden="true" />
                  <span>{formattedWatchViews}</span>
                </span>
              )}
              {formattedWatchDate && (
                <span className="tl-watch-stat-pill" data-watch-upload-date>
                  <Calendar className="w-3.5 h-3.5 opacity-75 shrink-0" aria-hidden="true" />
                  <span>{formattedWatchDate}</span>
                </span>
              )}
              {session.post.resolution && (
                <span className="tl-watch-stat-pill" data-watch-resolution>
                  <Film className="w-3.5 h-3.5 opacity-75 shrink-0" aria-hidden="true" />
                  <span>{session.post.resolution}</span>
                </span>
              )}
              {session.post.duration && (
                <span className="tl-watch-stat-pill" data-watch-duration>
                  <Clock className="w-3.5 h-3.5 opacity-75 shrink-0" aria-hidden="true" />
                  <span>{session.post.duration}</span>
                </span>
              )}
            </div>
          )}
          {detailsResolvedCleanly && !hasConfirmedCreator ? (
            visibleArtists.length === 0 ? (
              <p
                data-watch-creator-unlisted
                className="text-xs font-medium text-[var(--tl-text-muted)]"
              >
                {isEn ? 'Uploader not listed by source' : 'Canal não informado na origem'}
              </p>
            ) : null
          ) : (
            <div className="flex items-center justify-between gap-3 min-w-0">
              <div data-watch-creator className="flex items-center gap-3 min-w-0 flex-1">
                {creatorUrl ? <button type="button" onClick={() => handleSafeOpenCreator(creatorUrl, {name: creatorName, avatar: resolvedCreatorAvatar})} aria-label={isEn ? `Open ${creatorName}'s profile in Timeline` : `Abrir perfil de ${creatorName} na timeline`} className={`shrink-0 rounded-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-hover)]${disableMotion ? '' : ' cute-press'}`}>{creatorImage}</button> : creatorImage}
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="text-sm font-semibold text-[var(--tl-text-primary)] truncate min-w-0">{creatorUrl ? <button type="button" onClick={() => handleSafeOpenCreator(creatorUrl, {name: creatorName, avatar: resolvedCreatorAvatar})} aria-label={isEn ? `Open ${creatorName}'s profile in Timeline` : `Abrir perfil de ${creatorName} na timeline`} className="inline-flex items-center gap-1.5 text-left hover:text-[var(--tl-accent-text)] rounded max-w-full truncate focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-hover)]">{creatorName}</button> : <span className="truncate">{creatorName}</span>}</div>
                  {creatorAudience && <p data-watch-creator-audience className="text-xs text-[var(--tl-text-muted)] truncate" role={sourceUrl && !activeDetails ? 'status' : undefined}>{creatorAudience}</p>}
                  {activeDetails?.error && <div>{retry}</div>}
                </div>
              </div>
              <button
                type="button"
                data-watch-follow
                disabled={!followTarget}
                onClick={handleToggleFollow}
                aria-pressed={isFollowing}
                aria-label={!followTarget ? (isEn ? 'Waiting for creator identity from source' : 'Aguardando identificação do criador na origem') : isFollowing ? (isEn ? 'Following' : 'Seguindo') : (isEn ? 'Follow' : 'Seguir')}
                title={!followTarget ? (isEn ? 'Waiting for creator identity from source' : 'Aguardando identificação do criador na origem') : isFollowing ? (isEn ? 'Following' : 'Seguindo') : (isEn ? 'Follow' : 'Seguir')}
                className={`shrink-0 inline-flex items-center px-3.5 py-1.5 rounded-full text-xs font-bold smooth-transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-hover)] ${
                  disableMotion ? '' : 'cute-press '
                }${
                  !followTarget
                    ? 'bg-[var(--tl-surface-elevated)] text-[var(--tl-text-muted)] border border-[var(--tl-border)] cursor-not-allowed opacity-60'
                    : isFollowing
                      ? 'bg-[var(--tl-accent-soft)] text-[var(--tl-accent-text-strong)] border border-[var(--tl-accent-border)] hover:bg-[var(--tl-accent-soft-hover)]'
                      : 'bg-[var(--tl-accent)] text-[var(--tl-accent-contrast)] hover:bg-[var(--tl-accent-hover)] shadow-sm'
                }`}
              >
                <span
                  key={followPulseKey > 0 ? `follow-${followPulseKey}` : 'follow-idle'}
                  className={`inline-flex items-center gap-1.5 ${
                    followPulseKey > 0 && isFollowing && !disableMotion ? 'follow-spring' : ''
                  }`}
                >
                  {isFollowing ? <Check className="w-3.5 h-3.5" aria-hidden="true" /> : <UserPlus className="w-3.5 h-3.5" aria-hidden="true" />}
                  <span>{isFollowing ? (isEn ? 'Following' : 'Seguindo') : (isEn ? 'Follow' : 'Seguir')}</span>
                </span>
              </button>
            </div>
          )}
          <WatchArtistsRow
            artists={data?.artists || []}
            sourceUrl={sourceUrl}
            creatorIdentity={creatorIdentity}
            followedProfileIdentities={followedProfileIdentities}
            offlineAvatarUrls={offlineArtistAvatarUrls}
            isEn={isEn}
            disableMotion={disableMotion}
            onOpenArtist={(artist: WatchVideoArtist) => {
              const resolvedArtistAvatar =
                offlineArtistAvatarUrls?.[artist.url] ||
                artist.avatar_url ||
                useProfileAvatarStore.getState().getAvatarEntry(artist.url)?.avatarUrl ||
                null;
              handleSafeOpenCreator(artist.url, {name: artist.name, avatar: resolvedArtistAvatar});
            }}
          />
          <div
            ref={toolbarRef}
            data-watch-reaction-box
            role="toolbar"
            aria-label={isEn ? 'Video actions' : 'Ações do vídeo'}
            {...({ focusgroup: 'toolbar' } as Record<string, string>)}
            onKeyDown={handleToolbarKeyDown}
            onFocusCapture={handleToolbarFocusCapture}
            className="watch-swipe-row flex flex-nowrap items-center gap-2 min-w-0 overflow-x-auto py-1.5 px-0.5"
          >
            <div
              role="group"
              aria-label={isEn ? 'Reactions' : 'Reações'}
              className={`inline-flex items-center shrink-0 rounded-full border smooth-transition ${
                isPostLiked
                  ? 'bg-rose-500/15 border-rose-500/45 text-rose-200'
                  : 'bg-[var(--tl-surface)] border-[var(--tl-border)] text-[var(--tl-text-primary)] hover:border-rose-400/35'
              }`}
            >
              <button
                type="button"
                data-watch-like
                onClick={handleToggleLike}
                aria-pressed={isPostLiked}
                aria-label={isPostLiked ? (isEn ? 'Remove local like mark' : 'Remover marcação local de curtida') : (isEn ? 'Mark as liked on this device' : 'Marcar curtida neste dispositivo')}
                title={isPostLiked ? (isEn ? 'Remove local like mark' : 'Remover marcação local de curtida') : (isEn ? 'Mark as liked on this device' : 'Marcar curtida neste dispositivo')}
                className={`relative h-[36px] inline-flex items-center gap-1.5 ${
                  data?.like_count != null ? 'px-3' : 'w-[38px] justify-center'
                } text-xs font-semibold smooth-transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-hover)] ${
                  disableMotion ? '' : 'cute-press '
                }${
                  data?.reaction_kind === 'like_dislike' ? 'rounded-l-full ' : 'rounded-full '
                }${
                  isPostLiked ? 'text-rose-300' : 'text-[var(--tl-text-secondary)] hover:text-rose-300'
                }`}
              >
                {likePulseKey > 0 && isPostLiked && !disableMotion && (
                  <span
                    key={`like-halo-${likePulseKey}`}
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 rounded-full border border-rose-400/70 cute-halo-pulse"
                  />
                )}
                <Heart
                  key={likePulseKey > 0 && isPostLiked ? `heart-${likePulseKey}` : 'heart-idle'}
                  className={`w-4 h-4 shrink-0 ${
                    isPostLiked
                      ? `fill-rose-500 text-rose-500${likePulseKey > 0 && !disableMotion ? ' heart-pop' : ''}`
                      : ''
                  }`}
                  aria-hidden="true"
                />
                {data?.like_count != null && (
                  <span
                    data-source-like-count
                    title={isEn ? `Source likes (read-only): ${data.like_count.toLocaleString(watchLocale)}` : `Curtidas na origem (somente leitura): ${data.like_count.toLocaleString(watchLocale)}`}
                    className="font-mono text-[11px] font-semibold tabular-nums"
                  >
                    {formatPortalMetric(data.like_count, watchLocale) ?? data.like_count}
                  </span>
                )}
              </button>
              {data?.reaction_kind === 'like_dislike' && (
                <>
                  <span role="separator" aria-orientation="vertical" className="w-px h-4 bg-[var(--tl-border)] shrink-0" />
                  <span
                    aria-label={data.dislike_count != null ? (isEn ? `Source dislikes: ${data.dislike_count.toLocaleString(watchLocale)}` : `Descurtidas na origem: ${data.dislike_count.toLocaleString(watchLocale)}`) : (isEn ? 'Source dislikes unavailable' : 'Descurtidas indisponíveis na origem')}
                    title={data.dislike_count != null ? (isEn ? `Source dislikes: ${data.dislike_count.toLocaleString(watchLocale)}` : `Descurtidas na origem: ${data.dislike_count.toLocaleString(watchLocale)}`) : (isEn ? 'Source dislikes unavailable' : 'Descurtidas indisponíveis na origem')}
                    className="h-[36px] inline-flex items-center gap-1 px-2.5 text-xs text-[var(--tl-text-secondary)] rounded-r-full shrink-0"
                  >
                    <ThumbsDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    {data.dislike_count != null && (
                      <span className="font-mono text-[11px] tabular-nums">
                        {formatPortalMetric(data.dislike_count, watchLocale) ?? data.dislike_count}
                      </span>
                    )}
                  </span>
                </>
              )}
            </div>
            <div
              role="group"
              aria-label={isEn ? 'Post actions' : 'Ações do vídeo'}
              className="flex items-center gap-2 shrink-0"
            >
              <button
                type="button"
                data-watch-favorite
                onClick={handleToggleFavorite}
                aria-pressed={isPostFavorited}
                aria-label={isPostFavorited ? (isEn ? 'Remove from favorites' : 'Remover dos favoritos') : (isEn ? 'Favorite post' : 'Favoritar post')}
                title={isPostFavorited ? (isEn ? 'Remove from favorites' : 'Remover dos favoritos') : (isEn ? 'Favorite post' : 'Favoritar post')}
                className={`relative w-[38px] h-[38px] inline-flex items-center justify-center rounded-full border smooth-transition shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-hover)] ${
                  disableMotion ? '' : 'cute-icon-btn '
                }${
                  isPostFavorited
                    ? 'bg-[var(--tl-accent-soft)] border-[var(--tl-accent-border)] text-[var(--tl-accent-text)]'
                    : 'bg-[var(--tl-surface)] border-[var(--tl-border)] text-[var(--tl-text-secondary)] hover:text-[var(--tl-accent-text)] hover:border-[var(--tl-accent-border)]'
                }`}
              >
                {favoritePulseKey > 0 && isPostFavorited && !disableMotion && (
                  <span
                    key={`fav-halo-${favoritePulseKey}`}
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 rounded-full border border-[var(--tl-accent-hover)] cute-halo-pulse"
                  />
                )}
                <Bookmark
                  key={favoritePulseKey > 0 && isPostFavorited ? `fav-${favoritePulseKey}` : 'fav-idle'}
                  className={`w-4 h-4 ${
                    isPostFavorited
                      ? `fill-current text-[var(--tl-accent-text)]${favoritePulseKey > 0 && !disableMotion ? ' bookmark-boing' : ''}`
                      : ''
                  }`}
                  aria-hidden="true"
                />
              </button>
              <TimelineSaveVideoButton
                videoUrl={sourceUrl || session.post.originalUrl || session.post.videoUrl}
                videoId={session.post.id}
                title={data?.title || session.post.title || ''}
                profileUrl={creatorUrl || session.authorUrl || session.post.sourcePage}
                profileName={confirmedCreatorName || ((postCreatorMatches || isOfflineBlob) ? (session.post.creatorName || session.post.creatorHandle) : '') || ''}
                thumbnailUrl={session.post.thumbnail}
                streamUrl={
                  effectiveHandoff.masterHlsUrl ||
                  effectiveHandoff.qualities?.[0]?.streamUrl ||
                  (session.post.videoUrl && !isWatchPageOnlyUrl(session.post.videoUrl)
                    ? session.post.videoUrl
                    : undefined)
                }
                variant="watch"
              />
              {watchLibraryItem && (
                <button
                  type="button"
                  data-watch-playlist
                  aria-label={isEn ? 'Add to playlist' : 'Adicionar à playlist'}
                  title={isEn ? 'Add to playlist' : 'Adicionar à playlist'}
                  onClick={handleOpenPlaylist}
                  className={`relative w-[38px] h-[38px] inline-flex items-center justify-center rounded-full bg-[var(--tl-surface)] border border-[var(--tl-border)] text-[var(--tl-text-secondary)] hover:text-[var(--tl-accent-text)] hover:border-[var(--tl-accent-border)] smooth-transition shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-hover)] ${
                    disableMotion ? '' : 'cute-icon-btn'
                  }`}
                >
                  <ListPlus
                    key={playlistPulseKey > 0 ? `pl-${playlistPulseKey}` : 'pl-idle'}
                    className={`w-4 h-4 ${disableMotion ? '' : playlistPulseKey > 0 ? 'bookmark-boing cute-tilt-hop' : 'cute-tilt-hop'}`}
                    aria-hidden="true"
                  />
                </button>
              )}
              {sourceUrl && (
                <button
                  type="button"
                  data-watch-share
                  aria-label={shareCopied ? (isEn ? 'Link copied' : 'Link copiado') : (isEn ? 'Share' : 'Compartilhar')}
                  title={shareCopied ? (isEn ? 'Link copied' : 'Link copiado') : (isEn ? 'Share' : 'Compartilhar')}
                  onClick={handleShareVideo}
                  className={`relative w-[38px] h-[38px] inline-flex items-center justify-center rounded-full border smooth-transition shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-hover)] ${
                    disableMotion ? '' : 'cute-icon-btn '
                  }${
                    shareCopied
                      ? 'bg-emerald-500/15 border-emerald-500/45 text-emerald-300'
                      : 'bg-[var(--tl-surface)] border-[var(--tl-border)] text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)] hover:border-[var(--tl-border-strong)]'
                  }`}
                >
                  {shareCopied
                    ? <Check className={`w-4 h-4 ${disableMotion ? '' : 'follow-spring'}`} aria-hidden="true" />
                    : <Share2 className="w-4 h-4" aria-hidden="true" />}
                </button>
              )}
              {sourceUrl && (
                <a
                  href={sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={isEn ? 'Open original source' : 'Abrir no site original'}
                  title={isEn ? 'Open original source' : 'Abrir no site original'}
                  className={`relative w-[38px] h-[38px] inline-flex items-center justify-center rounded-full bg-[var(--tl-surface)] border border-[var(--tl-border)] text-[var(--tl-accent-text)] hover:text-[var(--tl-text-primary)] hover:border-[var(--tl-accent-border)] smooth-transition shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-hover)] ${
                    disableMotion ? '' : 'cute-icon-btn'
                  }`}
                >
                  <ExternalLink className={`w-4 h-4 ${disableMotion ? '' : 'cute-nudge-ne'}`} aria-hidden="true" />
                </a>
              )}
            </div>
          </div>
          {((data?.categories && data.categories.length > 0) || (data?.tags && data.tags.length > 0)) && (() => {
            const allTags = data?.tags || [];
            const visibleTags = showAllTags ? allTags : allTags.slice(0, 8);
            const extraTagCount = Math.max(0, allTags.length - 8);
            return (
              <div className="flex flex-wrap items-center gap-1.5" data-watch-metadata-chips>
                {data?.categories?.slice(0, 6).map((cat) => (
                  <button
                    key={`wcat-${cat.url}`}
                    type="button"
                    data-watch-category={cat.name}
                    onClick={() => handleSafeOpenCreator(cat.url, { name: cat.name })}
                    className="tl-watch-category-subtle"
                  >
                    {cat.name}
                  </button>
                ))}
                {visibleTags.map((tag) => (
                  <button
                    key={`wtag-${tag.url}`}
                    type="button"
                    data-watch-tag={tag.name}
                    onClick={() => handleSafeOpenCreator(tag.url, { name: tag.name })}
                    className="tl-watch-tags-muted"
                  >
                    #{tag.name}
                  </button>
                ))}
                {extraTagCount > 0 && (
                  <button
                    type="button"
                    data-watch-tags-toggle
                    aria-expanded={showAllTags}
                    onClick={() => setTagsExpandedFor(showAllTags ? null : (sourceUrl || '__watch__'))}
                    className="tl-watch-category-subtle"
                  >
                    {showAllTags
                      ? (isEn ? 'Show fewer tags' : 'Ocultar tags extras')
                      : (isEn ? `+${extraTagCount} more tags` : `+${extraTagCount} tags`)}
                  </button>
                )}
              </div>
            );
          })()}
          <div data-watch-about className="rounded-2xl bg-[var(--tl-surface)] border border-[var(--tl-border)] hover:border-[var(--tl-accent-border)] smooth-transition overflow-hidden">
            <button
              type="button"
              data-watch-about-toggle
              aria-expanded={aboutExpanded}
              aria-controls={aboutPanelId}
              onClick={() => setAboutExpanded(previous => !previous)}
              className="w-full flex items-center justify-between gap-3 px-3.5 py-2.5 text-left hover:bg-[var(--tl-surface-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-hover)]"
            >
              <div className="min-w-0 flex-1 flex items-center gap-2">
                <span className="text-xs font-bold text-[var(--tl-text-primary)] shrink-0">{isEn ? 'About' : 'Sobre'}</span>
                {!aboutExpanded && <span className="text-xs text-[var(--tl-text-muted)] truncate min-w-0">{descriptionText}</span>}
              </div>
              <span className="shrink-0 inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--tl-accent-text)]">
                <span>{aboutExpanded ? (isEn ? 'Show less' : 'Mostrar menos') : (isEn ? 'Show more' : 'Mostrar mais')}</span>
                <ChevronDown className={`w-3.5 h-3.5 ${disableMotion ? '' : 'transition-transform duration-300 '}${aboutExpanded ? 'rotate-180' : ''}`} aria-hidden="true" />
              </span>
            </button>
            <div id={aboutPanelId} className="watch-about-accordion" data-expanded={aboutExpanded} aria-hidden={!aboutExpanded}>
              <div className="watch-about-accordion-inner">
                <div className="px-3.5 pb-3.5 pt-1 border-t border-[var(--tl-border)] text-xs text-[var(--tl-text-secondary)] whitespace-pre-wrap break-words leading-relaxed space-y-2">
                  {expandedPublishDateText && (
                    <p data-watch-publish-date className="text-[11px] font-semibold text-[var(--tl-text-muted)]">
                      {expandedPublishDateText}
                    </p>
                  )}
                  <p>{descriptionText}</p>
                  {activeDetails?.error && <div>{retry}</div>}
                </div>
              </div>
            </div>
          </div>
          <div hidden={!!wide} data-watch-section-controls className={`${wide ? 'hidden' : 'flex'} items-center gap-2 border-b border-[var(--tl-border)] pb-1 overflow-x-auto no-scrollbar`}>
            {(['related','comments'] as const).map(value => <button key={value} type="button" data-watch-section={value} aria-pressed={activeSection === value} aria-controls={`${panelId}-${value}`} onClick={() => selectSection(value)} className={`flex items-center gap-2 py-2 px-3 border-b-2 font-bold text-xs whitespace-nowrap transition-all focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-hover)] ${disableMotion ? '' : 'cute-press '}${activeSection === value ? 'border-[var(--tl-accent)] text-[var(--tl-accent-text)]' : 'border-transparent text-[var(--tl-text-muted)] hover:text-[var(--tl-text-primary)]'}`}>
              {value === 'related' ? (isEn ? 'Related videos' : 'Vídeos relacionados') : (isEn ? 'Comments' : 'Comentários')}
              {value === 'comments' && effectiveCommentTotal !== null && <span className={`px-1.5 rounded-full text-[10px] font-mono ${disableMotion ? '' : 'cute-badge-pop '}${activeSection === value ? 'bg-[var(--tl-accent-soft)] text-[var(--tl-accent-text-strong)]' : 'bg-[var(--tl-surface-elevated)] text-[var(--tl-text-muted)]'}`}>{effectiveCommentTotal}</span>}
            </button>)}
          </div>
        </div>
        <div ref={commentsRef} id={`${panelId}-comments`} data-watch-comments-panel hidden={!wide && activeSection !== 'comments'} className={`min-w-0 max-w-full rounded-2xl bg-[var(--tl-surface)] border border-[var(--tl-border)] p-3.5${!wide && activeSection === 'comments' && !disableMotion ? ' watch-panel-reveal' : ''}`}>
          {showOfflineCommentsNotice ? (
            <OfflineCommentsPanel
              comments={offlineWatchMeta?.comments || []}
              status={offlineWatchMeta?.commentsStatus || 'missing'}
              reportedTotal={offlineWatchMeta?.commentsReportedTotal ?? null}
              complete={offlineWatchMeta?.commentsComplete ?? false}
              repliesTruncated={offlineWatchMeta?.repliesTruncated ?? false}
              isEn={isEn}
              disableMotion={disableMotion}
            />
          ) : sourceUrl ? <SourceComments suspended={!active} sourceUrl={sourceUrl} active={active && (!!wide || activeSection === 'comments')} onReportedTotal={total => setCommentTotal({source:sourceUrl,total})}/> : <p className="text-xs text-[var(--tl-text-muted)]">{isEn ? 'The original video URL is unavailable.' : 'A URL original do vídeo não está disponível.'}</p>}
        </div>
      </div>
        <div ref={relatedRef} id={`${panelId}-related`} data-watch-related-panel hidden={!wide && activeSection !== 'related'} className={`min-w-0 max-w-full${!wide && activeSection === 'related' && !disableMotion ? ' watch-panel-reveal' : ''}`}>{relatedContent}</div>
    </div>
  </section>;
};
