import React, { useState, useRef, useEffect, useCallback, useMemo, useId, useLayoutEffect } from 'react';
import Hls from 'hls.js';
import { resolveApiUrl } from '../../../services/apiBase';
import {
  detectIsIosWebKit,
  isLocalBlobOrDataUrl,
  isOfflineLocalSource,
} from '../../video-player/engine/videoPlayerCore';
import { getOfflineVideoBlobs } from '../../../services/videoOfflineDb';
import {
  Heart,
  MessageSquare,
  Bookmark,
  Save,
  Share2,
  MoreHorizontal,
  Play,
  Pause,
  Volume2,
  VolumeX,
  Maximize,
  Minimize,
  Youtube,
  Settings,
  Check,
  Loader2,
  Globe,
  UserPlus,
  ListPlus,
  AlertCircle,
  X,
  Repeat2,
  BarChart2,
  ExternalLink,
} from 'lucide-react';
import { useProfileHubLibraryStore } from '../../../store/useProfileHubLibraryStore';
import { canonicalLibraryMediaKey, normalizeTimelinePostToLibraryItem } from '../../../services/profileHubLibraryModel';
import {
  TimelinePost,
  TimelinePhotoItem,
  TimelineVideoQuality,
  createInitialAutoplayState,
  computeAutoplayTransition,
  classifyPlayError,
  pickFallbackStreamCandidate,
  buildTimelineStreamUrl,
  isHlsStreamUrl,
  isWatchPageOnlyUrl,
  isUnresolvedPageUrl,
  normalizeTimelineQualities,
  resolveCreatorHandle,
  resolveTimelinePlatform,
  unwrapProxiedVideoUrl,
  upgradePhotoUrlFast, sanitizeTimelinePost } from './timelineModel';
import { getSourceCapabilities } from './timelineSourceCapabilities';
import { getInitialsAvatar } from './TimelineStoriesBar';
import { SourceAvatar } from '../common/SourceAvatar';
import { useProfileTimelineStore } from '../../../store/useProfileTimelineStore';
import { useAppStore } from '../../../store/useAppStore';
import { useProfileHubEngagementState } from '../../../hooks/useProfileHubEngagement';
import { timelineCommentsSourceUrl } from '../../../services/profileHubComments';
import { formatTimelineDate } from '../../../services/timelineDate';
import { readTimelineSavedVideo, saveTimelineVideo, timelineVideoIdentity } from '../../../services/timelineVideoSave';
import {
  UniversalVideoPlayer,
  type UniversalVideoPlayerHandle,
} from '../../video-player/ui/UniversalVideoPlayer';
import { MorphingPlayPauseIcon } from '../../video-player/ui/MorphingPlayPauseIcon';
import { usePersistentPlayerStore } from '../../../store/usePersistentPlayerStore';
import { type UniversalVideoSource } from '../../video-player/engine/videoPlayerCore';
import { normalizePlayerHighlights } from '../../video-player/engine/playerHighlights';
import { usePlayerHighlights } from '../../video-player/engine/usePlayerHighlights';
import { PlayerHighlightMarkers } from '../../video-player/ui/PlayerHighlights';
import { isReducedMotionPreferred, runViewTransitionSafe } from '../../video-player/engine/playerMotion';
import { getSpeedMs } from '../../../services/motionConfig';
import { type PlaybackDiagnostic, fromMediaError, fromHlsError, parsePlaybackDiagnostic, playbackDiagnosticMessage } from '../../video-player/engine/playbackDiagnostics';
import './timeline-save-feedback.css';
import { TimelineSocialBody, TimelineSocialCarousel, TimelineSocialMetricsRow } from './TimelineSocialContent';
import { TimelinePostIdentity } from './TimelinePostIdentity';
import { translations } from '../../../i18n/translations';
import {
  emitTimelineContagiousWave,
  playTimelineUiSound,
  spawnTimelineHeartHalo,
} from './timelineLivingMotion';

const useIsomorphicLayoutEffect =
  typeof document !== 'undefined' ? useLayoutEffect : useEffect;

// A stalled origin must expose recovery instead of leaving an endless spinner.
const PLAYBACK_STARTUP_TIMEOUT_MS = 20_000;
const SAVE_CONFIRM_ANIMATION_TIMEOUT_MS = 600;
type FreshTimelineStreams = { qualities: TimelineVideoQuality[]; masterHls?: string; progressiveStream?: string; diagnostic?: PlaybackDiagnostic | null };

export interface TimelinePlaybackHandoff {
  currentTime: number;
  isMuted: boolean;
  isPlaying: boolean;
  volume?: number;
  playbackRate?: number;
  selectedQuality?: number | 'auto';
  qualities?: TimelineVideoQuality[];
  masterHlsUrl?: string;
  sourceRect?: {x:number; y:number; width:number; height:number};
}
export function timelinePlaybackRect(element: Element | null): TimelinePlaybackHandoff['sourceRect'] {
  if (!element) return undefined;
  const {x,y,width,height} = element.getBoundingClientRect();
  return width > 0 && height > 0 ? {x,y,width,height} : undefined;
}

interface TimelinePostCardProps {
  post: TimelinePost;
  sourceLabel?: string;
  inPortalMode?: boolean;
  onOpenProfile?: (creatorId: string, trigger?: HTMLElement) => void;
  onOpenEntity?: (
    entity: { name: string; url?: string; kind?: string },
    source?: string,
    trigger?: HTMLElement
  ) => void;
  onOpenThread?: (post: TimelinePost) => void;
  onOpenComments: (postId: string) => void;
  onOpenLightbox: (
    images: string[],
    index: number,
    title: string,
    albumUrl?: string,
    items?: TimelinePhotoItem[],
    expectedPhotoCount?: number
  ) => void;
  isDesktop?: boolean;
  autoStartWithControls?: boolean;
  isNextInQueue?: boolean;
  onOpenVideo?: (post: TimelinePost, handoff: TimelinePlaybackHandoff) => void | boolean;
  onOpenPlaylist?: (post: TimelinePost) => void;
  onOpenGallery?: (post: TimelinePost) => void;
  watchPresentation?: boolean;
  playbackHandoff?: TimelinePlaybackHandoff;
  registerPlaybackSnapshot?: (snapshot: (() => TimelinePlaybackHandoff) | null) => void;
  suspended?: boolean;
  onMinimizeToMiniPlayer?: () => void;
  onWatchVideoReady?: () => void;
  isTheater?: boolean;
  onToggleTheater?: (next: boolean) => void;
  onSelectSubfilter?: (subfilter: string) => void;
  onNotInterested?: (post: TimelinePost) => void;
  onShowLessCreator?: (post: TimelinePost) => void;
  cardLayout?: 'cinema' | 'stream';
}

export const TimelinePostCard: React.FC<TimelinePostCardProps> = ({
  post: rawPost,
  sourceLabel,
  inPortalMode = false,
  onOpenProfile,
  onOpenEntity,
  onOpenThread,
  onOpenComments,
  onOpenLightbox,
  isDesktop = false,
  autoStartWithControls = false,
  isNextInQueue = false,
  onOpenVideo,
  onOpenPlaylist,
  onOpenGallery,
  watchPresentation = false,
  playbackHandoff,
  registerPlaybackSnapshot,
  suspended = false,
  onMinimizeToMiniPlayer,
  onWatchVideoReady,
  isTheater,
  onToggleTheater,
  onSelectSubfilter,
  onNotInterested,
  onShowLessCreator,
  cardLayout = 'stream',
}) => {
  const post = useMemo(() => sanitizeTimelinePost(rawPost), [rawPost]);
  const isEn = useAppStore((state) => state.settings?.language === 'en-US');
  const tlStrings = translations[isEn ? 'en-US' : 'pt-BR'].profileTimeline;
  const disableMotion = useAppStore((state) => Boolean(state.settings?.disableAllAnimations));
  const animationSpeed = useAppStore((state) => state.settings?.animationSpeed);
  const addNotification = useAppStore((state) => state.addNotification);
  const sourcePlatform = resolveTimelinePlatform(post.originalUrl, post.source);
  const sourceCaps = useMemo(() => getSourceCapabilities(sourcePlatform, post), [sourcePlatform, post]);
  const isSocial = post.type === 'text' || post.text !== undefined || Boolean(post.relation || post.metrics)
    || sourcePlatform === 'x' || sourcePlatform === 'instagram';
  const socialText = (post.text || post.caption || (post.type === 'text' ? post.title : ''))?.trim();
  const socialPhotos = isSocial && (post.type === 'photo_grid' || post.type === 'album')
    ? (post.photos?.length ? post.photos : post.photoItems?.map(item => item.url))?.filter(Boolean) ?? []
    : [];
  const socialPreviews = socialPhotos.length ? new Map(post.photoItems?.map(item => [item.url, item.thumbnailUrl])) : undefined;

  const {
    likedPostIds,
    favoritedPostIds,
    toggleLike,
    toggleFavorite,
    activeAutoplayPostId,
    setActiveAutoplayPostId,
    updatePostStream,
  } = useProfileTimelineStore();

  const libraryLiked = useProfileHubLibraryStore((state) => state.liked);
  const libraryFavorites = useProfileHubLibraryStore((state) => state.favorites);
  const openPlaylistModal = useProfileHubLibraryStore((state) => state.openPlaylistModal);
  const postLibKey = canonicalLibraryMediaKey(post);

  const isLiked = Boolean(
    likedPostIds[post.id] ||
    (postLibKey && libraryLiked.some((entry) => entry.key === postLibKey || entry.id === post.id))
  );
  const cleanOriginalVideoUrl = (() => {
    const raw = (post.originalUrl || (post.youtubeId ? `https://www.youtube.com/watch?v=${post.youtubeId}` : '')).trim();
    if (!raw) return null;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || (parsed.port && parsed.port !== '443')) return null;
      parsed.hash = '';
      return parsed.toString();
    } catch {
      return null;
    }
  })();
  const videoIdentityKey = timelineVideoIdentity(cleanOriginalVideoUrl || undefined);
  const galleryVideos = useAppStore((state) => state.videos);
  const [savedVideo, setSavedVideo] = useState<{id: string; folder: string} | null>(null);
  const [isSavingVideo, setIsSavingVideo] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{kind: 'saving' | 'saved' | 'already' | 'error'; folder?: string; code?: string} | null>(null);
  const [saveConfirmedMotion, setSaveConfirmedMotion] = useState(false);
  const [closingSaveFeedback, setClosingSaveFeedback] = useState(false);
  const feedbackKindRef = useRef(saveFeedback?.kind);
  feedbackKindRef.current = saveFeedback?.kind;
  const clearFeedbackRef = useRef<(() => void) | null>(null);
  const savedStatusVersion = useRef(0);
  const activeVideoIdentity = useRef(videoIdentityKey);
  activeVideoIdentity.current = videoIdentityKey;
  useEffect(() => {
    const version = ++savedStatusVersion.current;
    if (post.type === 'video' && cleanOriginalVideoUrl && videoIdentityKey) {
      void readTimelineSavedVideo(cleanOriginalVideoUrl).then(status => {
        if (status === undefined || savedStatusVersion.current !== version) return;
        setSavedVideo(status);
        if (status === null && (feedbackKindRef.current === 'saved' || feedbackKindRef.current === 'already')) clearFeedbackRef.current?.();
      });
    }
    return () => { if (savedStatusVersion.current === version) savedStatusVersion.current++; };
  }, [post.type, cleanOriginalVideoUrl, videoIdentityKey, galleryVideos]);
  const isFav = Boolean(
    favoritedPostIds[post.id] ||
    (postLibKey && libraryFavorites.some((entry) => entry.key === postLibKey || entry.id === post.id))
  );
  const articleRef = useRef<HTMLElement | null>(null);
  const saveButtonRef = useRef<HTMLButtonElement | null>(null);
  const saveFeedbackRef = useRef<HTMLDivElement | null>(null);
  const saveOutlineRef = useRef<HTMLSpanElement | null>(null);
  const feedbackLayout = useRef<{height: number; siblings: Array<{element: HTMLElement; top: number}>} | null>(null);
  const feedbackAnimations = useRef<Animation[]>([]);
  const closingAnimation = useRef<Animation | null>(null);
  const restoreSaveFocus = useRef(false);
  useEffect(() => {
    setSavedVideo(null);
    closingAnimation.current?.cancel();
    closingAnimation.current = null;
    setSaveFeedback(null);
    setSaveConfirmedMotion(false);
    setClosingSaveFeedback(false);
  }, [videoIdentityKey]);
  useEffect(() => {
    if (!saveConfirmedMotion) return;
    const timer = window.setTimeout(() => setSaveConfirmedMotion(false), SAVE_CONFIRM_ANIMATION_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [saveConfirmedMotion]);
  const motionAllowed = () => !disableMotion && !isReducedMotionPreferred();
  const captureFeedbackLayout = () => {
    const article = articleRef.current;
    if (!article || !motionAllowed() || typeof article.animate !== 'function') { feedbackLayout.current = null; return; }
    const siblings: Array<{element: HTMLElement; top: number}> = [];
    for (let node = article.nextElementSibling; node; node = node.nextElementSibling) {
      if (!(node instanceof HTMLElement)) continue;
      const rect = node.getBoundingClientRect();
      if (rect.top > window.innerHeight + 100) break;
      if (rect.bottom >= -100) siblings.push({element: node, top: rect.top});
    }
    feedbackLayout.current = {height: article.getBoundingClientRect().height, siblings};
  };
  const updateSaveFeedback = (value: typeof saveFeedback) => {
    closingAnimation.current?.cancel();
    closingAnimation.current = null;
    setClosingSaveFeedback(false);
    captureFeedbackLayout();
    setSaveFeedback(value);
  };
  useIsomorphicLayoutEffect(() => {
    const previous = feedbackLayout.current;
    feedbackLayout.current = null;
    const article = articleRef.current;
    if (!previous || !article || !motionAllowed()) return;
    const height = article.getBoundingClientRect().height;
    if (!height || Math.abs(height - previous.height) < 1) return;
    feedbackAnimations.current.forEach(animation => animation.cancel());
    const duration = getSpeedMs();
    const options: KeyframeAnimationOptions = {duration, easing: 'cubic-bezier(0.22, 1, 0.36, 1)'};
    const animations: Animation[] = [];
    for (const {element, top} of previous.siblings) {
      const offset = top - element.getBoundingClientRect().top;
      if (Math.abs(offset) >= 1 && typeof element.animate === 'function') {
        animations.push(element.animate([{transform: `translateY(${offset}px)`}, {transform: 'translateY(0)'}], options));
      }
    }
    const outline = saveOutlineRef.current;
    if (outline && typeof outline.animate === 'function') {
      article.dataset.saveLayoutMotion = 'true';
      const animation = outline.animate([{transform: `scaleY(${previous.height / height})`, opacity: 1}, {transform: 'scaleY(1)', opacity: 1}], options);
      animations.push(animation);
      void animation.finished.catch(() => {}).finally(() => {
        if (feedbackAnimations.current.includes(animation)) delete article.dataset.saveLayoutMotion;
      });
    }
    feedbackAnimations.current = animations;
    return () => {
      animations.forEach(animation => animation.cancel());
      delete article.dataset.saveLayoutMotion;
      feedbackAnimations.current = [];
    };
  }, [saveFeedback]);
  useEffect(() => {
    const stopMotion = () => {
      feedbackAnimations.current.forEach(animation => animation.cancel());
      feedbackAnimations.current = [];
      if (articleRef.current) delete articleRef.current.dataset.saveLayoutMotion;
      if (closingAnimation.current) {
        closingAnimation.current.cancel(); closingAnimation.current = null;
        if (restoreSaveFocus.current && (saveFeedbackRef.current?.contains(document.activeElement) || document.activeElement === document.body)) {
          saveButtonRef.current?.focus({preventScroll: true});
        }
        restoreSaveFocus.current = false;
        setSaveFeedback(null); setClosingSaveFeedback(false);
      }
      setSaveConfirmedMotion(false);
    };
    if (disableMotion) stopMotion();
    const query = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
    const onChange = (event: MediaQueryListEvent) => { if (event.matches) stopMotion(); };
    query?.addEventListener?.('change', onChange);
    return () => query?.removeEventListener?.('change', onChange);
  }, [disableMotion]);
  useEffect(() => () => { closingAnimation.current?.cancel(); feedbackAnimations.current.forEach(animation => animation.cancel()); }, []);
  const closeSaveFeedback = () => {
    if (closingSaveFeedback) return;
    const panel = saveFeedbackRef.current;
    restoreSaveFocus.current = Boolean(panel?.contains(document.activeElement));
    const finish = () => {
      closingAnimation.current = null;
      if (restoreSaveFocus.current && (panel?.contains(document.activeElement) || document.activeElement === document.body)) saveButtonRef.current?.focus({preventScroll: true});
      restoreSaveFocus.current = false;
      captureFeedbackLayout();
      setSaveFeedback(null);
      setClosingSaveFeedback(false);
    };
    if (!panel || !motionAllowed() || typeof panel.animate !== 'function') { finish(); return; }
    setClosingSaveFeedback(true);
    const animation = panel.animate([{opacity: 1, transform: 'translateY(0)'}, {opacity: 0, transform: 'translateY(-4px)'}],
      {duration: getSpeedMs('fast'), easing: 'cubic-bezier(0.4, 0, 1, 1)', fill: 'forwards'});
    closingAnimation.current = animation;
    void animation.finished.then(() => { if (closingAnimation.current === animation) finish(); }).catch(() => {});
  };
  clearFeedbackRef.current = closeSaveFeedback;
  const engagementState = useProfileHubEngagementState(
    post.type === 'video'
    && !isSocial
    && !watchPresentation
    && !suspended
    && (sourceCaps.supportsSourceLikes || sourceCaps.supportsComments)
      ? timelineCommentsSourceUrl(post)
      : null,
    articleRef
  );
  const engagement = engagementState.data;
  const sourceLikeCount = engagement?.like_count;
  const sourceCommentCount = engagement?.comment_count;
  const engagementLoading = engagementState.status === 'loading';
  const engagementMessage = engagementLoading
    ? (isEn ? 'Loading source counts…' : 'Carregando contagens da origem…')
    : engagementState.status === 'error'
      ? (isEn ? 'Could not update source counts.' : 'Não foi possível atualizar as contagens da origem.')
      : engagementState.status === 'unsupported'
        ? (isEn ? 'Source counts are not supported.' : 'Contagens indisponíveis nesta origem.')
        : '';
  const unknownCountLabel = isEn ? 'Count not provided by the source' : 'Contagem não informada pela origem';

  // Autoplay & Player State Machine (YouTube-style: always muted on autoplay, controls only on click)
  const [autoplayState, setAutoplayState] = useState(() => watchPresentation ? {
    ...createInitialAutoplayState(), isPlaying: playbackHandoff?.isPlaying ?? true,
    isMuted: playbackHandoff?.isMuted ?? true, hasUserClickedVideo: true, showControls: true,
  } : createInitialAutoplayState());
  const { isPlaying, isAutoplayPreview, hasUserClickedVideo, showControls, isMuted } = autoplayState;

  const [isVideoReady, setIsVideoReady] = useState(false);
  const [decodedHeight, setDecodedHeight] = useState<number | null>(null);
  const [decodedAspect, setDecodedAspect] = useState<{identity: string; ratio: number} | null>(null);
  const videoIdentity = JSON.stringify([post.id, post.originalUrl, post.videoUrl]);
  const rememberDecodedDimensions = (video: HTMLVideoElement) => {
    setDecodedHeight(video.videoHeight || null);
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      const ratio = video.videoWidth / video.videoHeight;
      setDecodedAspect(previous => previous?.identity === videoIdentity && previous.ratio === ratio
        ? previous : {identity: videoIdentity, ratio});
    }
  };
  const [isBuffering, setIsBuffering] = useState(false);
  const [currentTime, setCurrentTime] = useState('0:00');
  const [duration, setDuration] = useState('0:00');
  const [progress, setProgress] = useState(0);

  // Qualities & Stream State
  const initialQualities = useMemo(
    () => normalizeTimelineQualities(playbackHandoff?.qualities || post.qualities, post.originalUrl),
    [playbackHandoff?.qualities, post.qualities, post.originalUrl]
  );
  const [qualities, setQualities] = useState<TimelineVideoQuality[]>(initialQualities);
  const [masterHlsUrl, setMasterHlsUrl] = useState<string | undefined>(playbackHandoff?.masterHlsUrl || post.masterHlsUrl);
  const [selectedQuality, setSelectedQuality] = useState<number | 'auto'>(playbackHandoff?.selectedQuality ?? 'auto');
  const [showQualityMenu, setShowQualityMenu] = useState(false);
  const [showOptionsMenu, setShowOptionsMenu] = useState(false);
  const [hasFetchedQualities, setHasFetchedQualities] = useState(false);
  const [playbackError, setPlaybackError] = useState(false);
  const [playbackDiagnostic, setPlaybackDiagnostic] = useState<PlaybackDiagnostic | null>(null);
  const [isCardHovered, setIsCardHovered] = useState(false);

  const optionsMenuId = useId();
  const qualityMenuId = useId();
  const optionsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const qualityTriggerRef = useRef<HTMLButtonElement | null>(null);
  const optionsMenuRef = useRef<HTMLDivElement | null>(null);
  const qualityMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!showOptionsMenu && !showQualityMenu) return;
    const menuRef = showOptionsMenu ? optionsMenuRef : qualityMenuRef;
    const triggerRef = showOptionsMenu ? optionsTriggerRef : qualityTriggerRef;
    const closeMenu = () => {
      setShowOptionsMenu(false);
      setShowQualityMenu(false);
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!menuRef.current?.contains(target) && !triggerRef.current?.contains(target)) {
        closeMenu();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        closeMenu();
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [showOptionsMenu, showQualityMenu]);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const uvpRef = useRef<UniversalVideoPlayerHandle | null>(null);
  const hostMounted = usePersistentPlayerStore((s) => s.hostMounted);
  const [watchSlotEl, setWatchSlotEl] = useState<HTMLDivElement | null>(null);
  const mediaContainerRef = useRef<HTMLDivElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const loadedSrcRef = useRef<string>('');
  const loadedMasterHlsRef = useRef<string | undefined>();
  const appliedQualityRef = useRef<number | 'auto'>(playbackHandoff?.selectedQuality ?? 'auto');
  const pendingResumeTimeRef = useRef<number | null>(playbackHandoff?.currentTime ?? null);
  const isHoveredRef = useRef<boolean>(false);
  const mountedRef = useRef(true);
  const playbackGenerationRef = useRef(0);
  const playbackIntentRef = useRef({ isPlaying, isMuted });
  playbackIntentRef.current = { isPlaying: isPlaying && !suspended, isMuted };
  // The owner reads the real element before navigation; no DOM/icon inference.
  const snapshotPlaybackRef = useRef<() => TimelinePlaybackHandoff>(() => playbackHandoff || {currentTime:0,isMuted:true,isPlaying:false});
  snapshotPlaybackRef.current = () => {
    const video = videoRef.current;
    const attached = !!loadedSrcRef.current;
    return {currentTime:attached && video && video.readyState >= 1 ? video.currentTime : pendingResumeTimeRef.current ?? playbackHandoff?.currentTime ?? 0,
      isMuted:video?.muted ?? isMuted, isPlaying:attached && video ? !video.paused && !video.ended : isPlaying,
      volume: video?.volume ?? playbackHandoff?.volume,
      playbackRate: video?.playbackRate ?? playbackHandoff?.playbackRate,
      selectedQuality, qualities, masterHlsUrl};
  };
  useIsomorphicLayoutEffect(() => {
    registerPlaybackSnapshot?.(() => {
      const activeWatchHandle = uvpRef.current || (hostMounted ? usePersistentPlayerStore.getState().playerHandle : null);
      if (watchPresentation && post.type !== 'gif' && activeWatchHandle) {
        const snap = activeWatchHandle.capturePlaybackSnapshot();
        return {
          currentTime: snap.currentTime,
          isMuted: Boolean(snap.isMuted ?? isMuted),
          isPlaying: snap.isPlaying,
          volume: snap.volume,
          playbackRate: snap.playbackRate,
          selectedQuality: snap.selectedQuality,
          qualities: (snap.qualities as TimelineVideoQuality[] | undefined) || qualities,
          masterHlsUrl: snap.masterHlsUrl || masterHlsUrl,
        };
      }
      return snapshotPlaybackRef.current();
    });
    return () => registerPlaybackSnapshot?.(null);
  }, [registerPlaybackSnapshot, watchPresentation, post.type, hostMounted, qualities, masterHlsUrl]);
  const renewalAttemptedRef = useRef(false);
  const renewalInFlightRef = useRef(false);
  const qualitiesFetchedRef = useRef(false);
  const failedUrlsRef = useRef<Set<string>>(new Set());
  const qualitiesRequestRef = useRef<{ controller: AbortController; generation: number; promise: Promise<FreshTimelineStreams | null> } | null>(null);
  const pendingMetadataCleanupRef = useRef<(() => void) | null>(null);
  const renewalHandlerRef = useRef<(diagnostic?: PlaybackDiagnostic | null) => void>(() => {});
  const playbackDiagnosticRef = useRef<PlaybackDiagnostic | null>(null);

  useEffect(() => {
    failedUrlsRef.current.clear();
    playbackDiagnosticRef.current = null;
    setPlaybackDiagnostic(null);
    setPlaybackError(false);
  }, [post.id]);

  const pauseForAutoplayBlock = useCallback(() => {
    if (!mountedRef.current) return;
    playbackGenerationRef.current++;
    setIsBuffering(false);
    setAutoplayState(prev => ({
      ...prev,
      isPlaying: false,
      hasUserClickedVideo: true,
      showControls: true,
    }));
  }, []);

  const hasUserClickedVideoRef = useRef(hasUserClickedVideo);
  hasUserClickedVideoRef.current = hasUserClickedVideo;

  const markPlaybackFailed = useCallback((diagnostic?: PlaybackDiagnostic | null) => {
    if (!mountedRef.current) return;
    playbackGenerationRef.current++;
    qualitiesRequestRef.current?.controller.abort();
    qualitiesRequestRef.current = null;
    pendingMetadataCleanupRef.current?.();
    pendingMetadataCleanupRef.current = null;
    const video = videoRef.current;
    if (video) { video.pause(); video.removeAttribute('src'); video.load(); }
    hlsRef.current?.destroy();
    hlsRef.current = null;
    loadedSrcRef.current = '';
    loadedMasterHlsRef.current = undefined;
    setIsBuffering(false);
    setDecodedHeight(null);
    // If this was a silent background autoplay preview in the feed (user never clicked play),
    // revert cleanly to the poster thumbnail instead of covering the card with an error overlay.
    if (!watchPresentation && !hasUserClickedVideoRef.current) {
      setIsVideoReady(false);
      setPlaybackError(false);
      setAutoplayState(prev => ({
        ...prev,
        isPlaying: false,
        isAutoplayPreview: false,
        showControls: false,
      }));
      return;
    }
    setPlaybackDiagnostic(diagnostic || playbackDiagnosticRef.current || { stage: 'playback', code: 'unknown' });
    setPlaybackError(true);
    setAutoplayState(prev => ({ ...prev, isPlaying: false, hasUserClickedVideo: true, showControls: true }));
  }, [watchPresentation]);

  useEffect(() => {
    setQualities(normalizeTimelineQualities(playbackHandoff?.qualities || post.qualities, post.originalUrl));
    setMasterHlsUrl(playbackHandoff?.masterHlsUrl || post.masterHlsUrl);
  }, [playbackHandoff, post.id, post.qualities, post.originalUrl, post.masterHlsUrl]);

  const canonicalReferer = useMemo(() => {
    if (post.originalUrl && post.originalUrl.startsWith('http')) return post.originalUrl;
    if (post.youtubeId) return `https://www.youtube.com/watch?v=${post.youtubeId}`;
    return undefined;
  }, [post.originalUrl, post.youtubeId]);

  const isLocalOfflinePost =
    Boolean(post.isOfflineLocal) || isLocalBlobOrDataUrl(post.videoUrl);

  const activeStreamUrl = useMemo(() => {
    if (isLocalOfflinePost && post.videoUrl) {
      return post.videoUrl;
    }
    if (selectedQuality !== 'auto') {
      const matched = qualities.find((q) => q.height === selectedQuality);
      if (matched && matched.streamUrl) {
        return matched.streamUrl;
      }
    }
    if (masterHlsUrl) {
      return masterHlsUrl;
    }
    if (qualities.length > 0) {
      // Pick 720p by default for fast startup, or highest available
      const pref = qualities.find((q) => q.height === 720) || qualities[0];
      if (pref?.streamUrl) return pref.streamUrl;
    }
    if (post.videoUrl && !isWatchPageOnlyUrl(post.videoUrl)) {
      return buildTimelineStreamUrl(post.videoUrl, canonicalReferer, undefined, post.youtubeId);
    }
    if (post.previewVideoUrl) {
      return buildTimelineStreamUrl(post.previewVideoUrl, canonicalReferer);
    }
    return buildTimelineStreamUrl(post.videoUrl, canonicalReferer, undefined, post.youtubeId);
  }, [
    isLocalOfflinePost,
    selectedQuality,
    qualities,
    masterHlsUrl,
    post.videoUrl,
    post.previewVideoUrl,
    post.youtubeId,
    canonicalReferer,
  ]);

  const isLocalOfflineMedia =
    isLocalOfflinePost || isLocalBlobOrDataUrl(activeStreamUrl);

  const fetchFreshQualities = useCallback(
    (force = false): Promise<FreshTimelineStreams | null> => {
      if (isLocalOfflineMedia || isLocalBlobOrDataUrl(post.videoUrl) || isLocalBlobOrDataUrl(activeStreamUrl)) {
        return Promise.resolve(null);
      }
      if (!force && qualitiesRequestRef.current?.generation === playbackGenerationRef.current) {
        return qualitiesRequestRef.current.promise;
      }
      qualitiesRequestRef.current?.controller.abort();
      qualitiesRequestRef.current = null;
      if (qualitiesFetchedRef.current && !force) return Promise.resolve(null);
      const targetUrl = canonicalReferer || post.videoUrl;
      if (!targetUrl) return Promise.resolve(null);
      const controller = new AbortController();
      const requestGeneration = playbackGenerationRef.current;
      const promise = (async (): Promise<FreshTimelineStreams | null> => {
        const timeoutId = typeof globalThis.setTimeout === 'function'
          ? globalThis.setTimeout(() => controller.abort(), 15000)
          : null;
        try {
          const res = await fetch(
            `/api/video-stream-qualities?url=${encodeURIComponent(targetUrl)}&referer=${encodeURIComponent(
              canonicalReferer || ''
            )}${force ? `&_t=${Date.now()}` : ''}`, { signal: controller.signal }
          );
          if (timeoutId !== null && typeof globalThis.clearTimeout === 'function') {
            globalThis.clearTimeout(timeoutId);
          }
          const headerDiag = (res.headers?.get?.('x-imagex-diagnostic') || '').trim().toLowerCase();
          if (res.status === 410 || headerDiag === 'source_unavailable') {
            return { qualities: [], diagnostic: { stage: 'resolution', code: 'source_unavailable', httpStatus: res.status } };
          }
          if (!res.ok) {
          if (res.status === 403 && (res.headers?.get?.('content-type') || '').includes('text/plain')) {
            const bodyText = await res.text().catch(() => '');
            if (bodyText.toLowerCase().includes('cloudflare')) {
              return { qualities: [], diagnostic: { stage: 'resolution', code: 'session_expired' } };
            }
          }
          return { qualities: [], diagnostic: { stage: 'resolution', code: 'request_failed', httpStatus: res.status } };
        }
        let data: any;
        try {
          data = await res.json();
        } catch {
          return controller.signal.aborted ? null : { qualities: [], diagnostic: { stage: 'resolution', code: 'unknown' } };
        }
        if (!mountedRef.current || controller.signal.aborted || requestGeneration !== playbackGenerationRef.current) return null;
        const norm = normalizeTimelineQualities(
          data?.qualities,
          data?.target_page || canonicalReferer
        );
        const mHls =
          typeof data?.master_hls_url === 'string' && data.master_hls_url
            ? data.master_hls_url
            : undefined;
        const progressiveStream = typeof data?.progressive_stream_url === 'string' && data.progressive_stream_url
          ? data.progressive_stream_url : undefined;

        if (norm.length > 0 || mHls || progressiveStream) {
          qualitiesFetchedRef.current = true;
          setHasFetchedQualities(true);
        }
        if (norm.length > 0) {
          setQualities(norm);
        }
        if (mHls) {
          setMasterHlsUrl(mHls);
        }
        if (!watchPresentation) updatePostStream(post.id, {
          qualities: norm.length > 0 ? norm : undefined,
          masterHlsUrl: mHls,
          videoUrl: norm[0]?.streamUrl || mHls || progressiveStream || post.videoUrl,
        });
        return { qualities: norm, masterHls: mHls, progressiveStream, diagnostic: parsePlaybackDiagnostic(data?.diagnostic) || (!norm.length && !mHls && !progressiveStream ? { stage: 'resolution', code: data?.is_hls ? 'hls_error' : (data?.error ? 'extraction_failed' : 'no_formats') } : null) };
      } catch {
        return controller.signal.aborted ? null : { qualities: [], diagnostic: { stage: 'resolution', code: 'network_error' } };
      } finally {
        if (timeoutId !== null && typeof globalThis.clearTimeout === 'function') {
          globalThis.clearTimeout(timeoutId);
        }
        if (qualitiesRequestRef.current?.controller === controller) qualitiesRequestRef.current = null;
      } })();
      qualitiesRequestRef.current = { controller, generation: requestGeneration, promise };
      return promise;
    },
    [canonicalReferer, post.videoUrl, post.id, updatePostStream, watchPresentation]
  );

  const attachAndPlayStream = useCallback(
    async (streamToLoad: string, hlsMaster?: string, forceReload = false, restorePaused = false) => {
      const video = videoRef.current;
      if (!video || !mountedRef.current || (!playbackIntentRef.current.isPlaying && !restorePaused)) return;
      if (!streamToLoad) { markPlaybackFailed(); return; }
      const generation = ++playbackGenerationRef.current;
      const isCurrent = () => mountedRef.current && (playbackIntentRef.current.isPlaying || restorePaused) && playbackGenerationRef.current === generation;

      // Enforce muted state from state machine
      video.muted = playbackIntentRef.current.isMuted;

      // If YouTube or watch-page-only URL hasn't resolved real stream qualities yet, resolve first
      let effectiveStream = streamToLoad;
      let effectiveMasterHls = hlsMaster;

      if (
        !isLocalOfflineMedia &&
        (isWatchPageOnlyUrl(canonicalReferer) || isUnresolvedPageUrl(post.videoUrl || streamToLoad, canonicalReferer)) &&
        !effectiveMasterHls &&
        qualities.length === 0
      ) {
        setIsBuffering(true);
        const fresh = await fetchFreshQualities(false);
        if (!isCurrent()) return;
        if (fresh) {
          if (fresh.masterHls) {
            effectiveMasterHls = fresh.masterHls;
            effectiveStream = fresh.masterHls;
          } else if (fresh.qualities.length > 0) {
            const pref =
              fresh.qualities.find((q) => q.height === 720) || fresh.qualities[0];
            effectiveStream = pref.streamUrl;
          } else if (fresh.progressiveStream) {
            effectiveStream = fresh.progressiveStream;
          }
        }
        if (!fresh?.masterHls && !fresh?.qualities.length && !fresh?.progressiveStream) { markPlaybackFailed(fresh?.diagnostic); return; }
      } else if (!isLocalOfflineMedia && !restorePaused && !qualitiesFetchedRef.current) {
        // Background fetch of full quality options without blocking playback
        void fetchFreshQualities(false);
      }

      // If using Hls.js with a multi-level master manifest and only changing quality level
      if (
        !forceReload &&
        hlsRef.current &&
        effectiveMasterHls &&
        loadedSrcRef.current === effectiveMasterHls &&
        hlsRef.current.levels.length > 1
      ) {
        if (selectedQuality === 'auto') {
          hlsRef.current.currentLevel = -1;
        } else {
          const levelIdx = hlsRef.current.levels.findIndex(
            (lvl) => lvl.height === selectedQuality
          );
          if (levelIdx !== -1) {
            hlsRef.current.currentLevel = levelIdx;
          }
        }
        if (video.paused && !restorePaused) {
          hlsRef.current.startLoad();
          video.play().catch(() => {});
        }
        return;
      }

      if (!forceReload && loadedSrcRef.current === effectiveStream && video.src) {
        if (video.paused && !restorePaused) {
          hlsRef.current?.startLoad();
          video.play().catch(() => {});
        }
        return;
      }

      const resumeTime = pendingResumeTimeRef.current ?? video.currentTime;

      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }

      setIsVideoReady(false);
      setDecodedHeight(null);
      setIsBuffering(true);
      const chosenStream =
        effectiveMasterHls && (selectedQuality === 'auto' || post.source === 'youtube')
          ? effectiveMasterHls
          : effectiveStream;
      const useHls = isHlsStreamUrl(chosenStream);
      const targetHlsSrc = chosenStream;
      loadedMasterHlsRef.current = useHls ? targetHlsSrc : undefined;

      const handlePlayRejection = (error: unknown, activeHls?: Hls) => {
        const action = classifyPlayError(error);
        if (action === 'ignore') return;
        if (activeHls ? hlsRef.current !== activeHls : !isCurrent()) return;
        if (action === 'autoplay_blocked') {
          pauseForAutoplayBlock();
          return;
        }
        renewalHandlerRef.current();
      };

      pendingMetadataCleanupRef.current?.();
      const restorePosition = () => {
        if (!isCurrent()) return;
        if (resumeTime === 0) pendingResumeTimeRef.current = null;
        if (resumeTime > 0 && video.duration && resumeTime < video.duration) {
          try {
            video.currentTime = resumeTime;
            pendingResumeTimeRef.current = null;
          } catch {
            // Metadata may still be incomplete; the metadata event retries the seek.
          }
        }
      };
      video.addEventListener('loadedmetadata', restorePosition, { once: true });
      pendingMetadataCleanupRef.current = () => video.removeEventListener('loadedmetadata', restorePosition);
      const isIos = detectIsIosWebKit();
      const preferNativeHls = useHls && isIos && Boolean(video.canPlayType?.('application/vnd.apple.mpegurl'));
      if (useHls && !preferNativeHls && Hls.isSupported()) {
        loadedSrcRef.current = targetHlsSrc;
        const hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          startLevel: -1,
          manifestLoadingTimeOut: 12000,
          levelLoadingTimeOut: 12000,
          fragLoadingTimeOut: 20000,
          backBufferLength: isIos ? 60 : 180,
        });
        hlsRef.current = hls;
        hls.loadSource(targetHlsSrc);
        hls.attachMedia(video);

        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          if (!isCurrent() || hlsRef.current !== hls) return;
          if (selectedQuality !== 'auto' && hls.levels.length > 1) {
            const idx = hls.levels.findIndex((l) => l.height === selectedQuality);
            if (idx !== -1) hls.currentLevel = idx;
          }
          restorePosition();
          video.muted = playbackIntentRef.current.isMuted;
          if (!restorePaused) video.play().catch(error => handlePlayRejection(error, hls));
        });

        hls.on(Hls.Events.ERROR, (_evt, data) => {
          if (data.fatal && hlsRef.current === hls) renewalHandlerRef.current(fromHlsError(data));
        });
      } else {
        // iOS Safari nativo (suporta HLS direto no <video src>) ou streams progressivos MP4/WebM
        const streamSource = chosenStream;
        loadedSrcRef.current = streamSource;
        video.src = streamSource;
        if (video.readyState >= 1) restorePosition();
        video.defaultMuted = true;
        video.muted = playbackIntentRef.current.isMuted;
        video.playsInline = true;
        video.setAttribute('playsinline', '');
        video.setAttribute('webkit-playsinline', '');
        if (playbackIntentRef.current.isMuted) {
          video.setAttribute('muted', '');
        }

        // play() already waits for enough data; extra canplay handlers can revive paused media.
        if (!restorePaused) video.play().catch(error => handlePlayRejection(error));
      }
    },
    [
      masterHlsUrl,
      post.source,
      post.videoUrl,
      qualities.length,
      fetchFreshQualities,
      selectedQuality,
      markPlaybackFailed,
      pauseForAutoplayBlock,
    ]
  );

  // Callback state (quality loading/renewal) must not restart media attachment.
  const attachStreamRef = useRef(attachAndPlayStream);
  attachStreamRef.current = attachAndPlayStream;
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = isMuted;
  }, [isMuted]);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const qualityChanged = appliedQualityRef.current !== selectedQuality;
    // A paused watch entry still restores metadata and its decoded frame, without play().
    const restorePaused = watchPresentation && !!playbackHandoff && !isPlaying && (!loadedSrcRef.current || qualityChanged);
    if (!suspended && (isPlaying || restorePaused)) {
      appliedQualityRef.current = selectedQuality;
      const reuseTransport = Boolean(loadedSrcRef.current) && !qualityChanged;
      const switchWithinHls = selectedQuality !== 'auto' && hlsRef.current
        && loadedMasterHlsRef.current === masterHlsUrl
        && hlsRef.current.levels.some(level => level.height === selectedQuality);
      const requestedMaster = selectedQuality === 'auto' || isHlsStreamUrl(activeStreamUrl) || switchWithinHls
        ? masterHlsUrl : undefined;
      void attachStreamRef.current(
        reuseTransport ? loadedSrcRef.current : activeStreamUrl,
        reuseTransport ? loadedMasterHlsRef.current : requestedMaster, false, restorePaused
      );
    } else {
      playbackGenerationRef.current++;
      pendingMetadataCleanupRef.current?.();
      pendingMetadataCleanupRef.current = null;
      hlsRef.current?.stopLoad();
      if (!video.paused) {
        video.pause();
      }
      setIsBuffering(false);
    }
    // Discovery only updates available options. It must not replace the transport
    // already waiting for metadata/playing. Explicit quality changes still apply.
  }, [isPlaying, suspended, selectedQuality, post.id]);

  useEffect(() => {
    if (suspended || !isPlaying || isVideoReady || playbackError) return;
    const timer = window.setTimeout(() => markPlaybackFailed({ stage: 'playback', code: 'startup_timeout' }), PLAYBACK_STARTUP_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [suspended, isPlaying, isVideoReady, playbackError, selectedQuality, markPlaybackFailed]);

  // Mid-stream stall watchdog: recover gracefully if buffering hangs while actively playing.
  useEffect(() => {
    if (suspended || !isPlaying || !isVideoReady || !isBuffering || playbackError) return;
    const timer = window.setTimeout(() => {
      renewalHandlerRef.current({ stage: 'playback', code: 'startup_timeout' });
    }, 15000);
    return () => window.clearTimeout(timer);
  }, [suspended, isPlaying, isVideoReady, isBuffering, playbackError]);

  // Configurações essenciais para iOS Safari e Android inline playback
  useEffect(() => {
    const v = videoRef.current;
    if (v) {
      v.defaultMuted = isMuted;
      v.muted = isMuted;
      v.setAttribute('playsinline', '');
      v.setAttribute('webkit-playsinline', '');
      if (isMuted) v.setAttribute('muted', '');
    }
  }, []);

  // Only idle adjacent/hovered media preload. The playback effect owns active src.
  useEffect(() => {
    if (suspended || post.type === 'text' || post.type === 'photo_grid' || post.type === 'album') return;
    const v = videoRef.current;
    if (!v || !activeStreamUrl) return;

    const isHls = isHlsStreamUrl(activeStreamUrl) && Hls.isSupported();
    if (isHls) return;

    const shouldPreload = !isPlaying && !playbackError && (isNextInQueue || isCardHovered) && !isUnresolvedPageUrl(activeStreamUrl, canonicalReferer);

    if (shouldPreload) {
      if (!v.getAttribute('src') && !hlsRef.current) {
        v.defaultMuted = true;
        v.muted = true;
        v.preload = 'metadata';
        v.src = activeStreamUrl;
        loadedSrcRef.current = activeStreamUrl;
        loadedMasterHlsRef.current = undefined;
      }
    } else if (!isPlaying && !watchPresentation && !hlsRef.current && v.getAttribute('src') && v.readyState === 0) {
      // Release idle hover-preloaded source once cursor leaves and card never started playing.
      v.preload = 'none';
      v.removeAttribute('src');
      v.load();
      loadedSrcRef.current = '';
      loadedMasterHlsRef.current = undefined;
    }
  }, [suspended, post.type, post.videoUrl, activeStreamUrl, canonicalReferer, isPlaying, playbackError, isNextInQueue, isCardHovered, masterHlsUrl]);

  useEffect(() => {
    if (suspended) {
      const video = videoRef.current;
      if (video) {
        if (Number.isFinite(video.currentTime) && video.currentTime > 0) {
          pendingResumeTimeRef.current = video.currentTime;
        }
        video.pause(); video.preload = 'none'; video.removeAttribute('src'); video.load();
      }
      hlsRef.current?.destroy(); hlsRef.current = null;
      loadedSrcRef.current = ''; loadedMasterHlsRef.current = undefined;
      qualitiesRequestRef.current?.controller.abort();
      setAutoplayState(prev => computeAutoplayTransition(prev, 'viewport_leave'));
    }
  }, [suspended]);

  // Se este post for ativado como post ativo de autoplay no feed
  useEffect(() => {
    if (
      !suspended && !watchPresentation && activeAutoplayPostId === post.id &&
      post.type !== 'text' &&
      post.type !== 'photo_grid' &&
      post.type !== 'album'
    ) {
      // React to activation identity, not this card's own pause. Otherwise
      // hover/viewport leave immediately reactivates the same preview.
      setAutoplayState((prev) => prev.isPlaying || prev.hasUserClickedVideo
        ? prev : computeAutoplayTransition(prev, 'viewport_enter'));
    }
  }, [suspended, watchPresentation, activeAutoplayPostId, post.id, post.type]);

  // Pause autoplay preview if another post becomes the active autoplay post
  useEffect(() => {
    if (
      activeAutoplayPostId &&
      activeAutoplayPostId !== post.id &&
      isPlaying &&
      !hasUserClickedVideo
    ) {
      setAutoplayState((prev) => computeAutoplayTransition(prev, 'pause_external'));
    }
  }, [activeAutoplayPostId, post.id, isPlaying, hasUserClickedVideo]);

  // Support autoStartWithControls when opened from creator Videos tab
  useEffect(() => {
    if (!suspended && !watchPresentation && autoStartWithControls && post.type !== 'text' && post.type !== 'photo_grid' && post.type !== 'album') {
      setActiveAutoplayPostId(post.id);
      setAutoplayState((prev) => ({
        ...computeAutoplayTransition(prev, 'video_click'),
        isMuted: false,
      }));
    }
  }, [suspended, watchPresentation, autoStartWithControls, post.id, post.type, setActiveAutoplayPostId]);

  // Mobile / Viewport Scroll Autoplay via IntersectionObserver
  useEffect(() => {
    if (suspended || watchPresentation || post.type === 'text' || post.type === 'photo_grid' || post.type === 'album') return;
    const el = mediaContainerRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;

    let dwellTimer: number | null = null;
    const clearDwellTimer = () => {
      if (dwellTimer !== null) {
        window.clearTimeout(dwellTimer);
        dwellTimer = null;
      }
    };

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;

        // Debounce mobile scroll autoplay (350ms dwell at >=50% visibility) to avoid starving iOS HTTP/1.1 connections
        if (entry.isIntersecting && entry.intersectionRatio >= 0.5) {
          const isTouchOrMobile =
            !isDesktop ||
            (typeof window !== 'undefined' &&
              (window.matchMedia?.('(hover: none), (pointer: coarse)').matches ||
                window.innerWidth < 768));
          if (isTouchOrMobile && dwellTimer === null) {
            dwellTimer = window.setTimeout(() => {
              dwellTimer = null;
              setActiveAutoplayPostId(post.id);
              setAutoplayState((prev) => computeAutoplayTransition(prev, 'viewport_enter'));
            }, 350);
          }
        } else {
          clearDwellTimer();
          if (!entry.isIntersecting || entry.intersectionRatio < 0.15) {
            setAutoplayState((prev) => {
              if (!prev.isPlaying && !prev.showControls) return prev;
              return computeAutoplayTransition(prev, 'viewport_leave');
            });
          }
        }
      },
      { threshold: [0, 0.15, 0.35, 0.5, 0.6, 0.85] }
    );

    observer.observe(el);
    return () => {
      clearDwellTimer();
      observer.disconnect();
    };
  }, [suspended, watchPresentation, post.id, post.type, isDesktop, setActiveAutoplayPostId]);

  // Destrava reprodução no primeiro toque/rolagem do usuário se o navegador mobile tiver bloqueado
  useEffect(() => {
    const unlockOnTouch = () => {
      const v = videoRef.current;
      if (!suspended && v && v.paused && isPlaying) {
        v.play().catch(() => {});
      }
    };
    window.addEventListener('touchstart', unlockOnTouch, { once: true, passive: true });
    return () => window.removeEventListener('touchstart', unlockOnTouch);
  }, [isPlaying, suspended]);

  // Cleanup Hls.js on unmount
  useEffect(() => {
    mountedRef.current = true;
    const video = videoRef.current;
    return () => {
      mountedRef.current = false;
      playbackGenerationRef.current++;
      qualitiesRequestRef.current?.controller.abort();
      pendingMetadataCleanupRef.current?.();
      if (video) { video.pause(); video.removeAttribute('src'); video.load(); }
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, []);

  // Desktop Hover Autoplay Handlers
  const handleMouseEnterVideo = () => {
    if (suspended || watchPresentation) return;
    isHoveredRef.current = true;
    setActiveAutoplayPostId(post.id);
    setAutoplayState((prev) => computeAutoplayTransition(prev, 'hover_enter'));
  };

  const handleMouseLeaveVideo = () => {
    if (suspended || watchPresentation) return;
    isHoveredRef.current = false;
    setShowQualityMenu(false);
    setAutoplayState((prev) => computeAutoplayTransition(prev, 'hover_leave'));
  };

  // User Click on Video -> Shows Controls & Plays (remains muted until user toggles mute)
  const handleVideoClick = (e: React.MouseEvent | React.KeyboardEvent) => {
    e.stopPropagation();
    if (suspended) return;
    if (onOpenVideo && post.type === 'video' && !watchPresentation) {
      const video = videoRef.current;
      const handoff: TimelinePlaybackHandoff = {currentTime: video?.currentTime || 0, isMuted: video?.muted ?? isMuted, isPlaying: true, ...(typeof video?.volume === 'number' ? {volume:video.volume} : {}), ...(typeof video?.playbackRate === 'number' ? {playbackRate:video.playbackRate} : {}), selectedQuality, qualities, masterHlsUrl, sourceRect:timelinePlaybackRect(mediaContainerRef.current)};
      mediaContainerRef.current?.focus({preventScroll:true});
      let opened = true;
      void runViewTransitionSafe(
        () => {
          if (onOpenVideo(post, handoff) === false) {
            opened = false;
          }
        },
        {
          element: mediaContainerRef.current,
          transitionName: 'timeline-video-morph',
          focusTarget: mediaContainerRef.current,
          disableAllAnimations: disableMotion,
        }
      );
      if (!opened) return;
      playbackIntentRef.current.isPlaying = false;
      video?.pause();
      hlsRef.current?.stopLoad();
      qualitiesRequestRef.current?.controller.abort();
      playbackGenerationRef.current++;
      setAutoplayState(prev => computeAutoplayTransition(prev, 'pause_external'));
      return;
    }
    setShowQualityMenu(false);
    setActiveAutoplayPostId(post.id);
    setAutoplayState((prev) => computeAutoplayTransition(prev, 'video_click'));
  };

  const handleTogglePlayPauseButton = (e: React.MouseEvent) => {
    e.stopPropagation();
    setShowQualityMenu(false);
    setActiveAutoplayPostId(post.id);
    setAutoplayState((prev) => {
      if (!prev.hasUserClickedVideo || !prev.showControls) {
        return computeAutoplayTransition(prev, 'video_click');
      }
      return {
        ...prev,
        isPlaying: !prev.isPlaying,
      };
    });
  };

  const handleToggleMuteButton = (e: React.MouseEvent) => {
    e.stopPropagation();
    setAutoplayState((prev) => computeAutoplayTransition(prev, 'toggle_mute'));
  };

  const handleSelectQuality = (e: React.MouseEvent, heightOrAuto: number | 'auto') => {
    e.stopPropagation();
    if (videoRef.current) {
      pendingResumeTimeRef.current = loadedSrcRef.current ? videoRef.current.currentTime : pendingResumeTimeRef.current ?? playbackHandoff?.currentTime ?? 0;
    }
    setSelectedQuality(heightOrAuto);
    setShowQualityMenu(false);

    if (
      hlsRef.current &&
      masterHlsUrl &&
      loadedSrcRef.current === masterHlsUrl &&
      hlsRef.current.levels.length > 1
    ) {
      if (heightOrAuto === 'auto') {
        hlsRef.current.currentLevel = -1;
      } else {
        const idx = hlsRef.current.levels.findIndex((l) => l.height === heightOrAuto);
        if (idx !== -1) hlsRef.current.currentLevel = idx;
      }
    }
  };

  const formatSeconds = (sec: number) => {
    if (isNaN(sec) || sec <= 0) return '0:00';
    const mins = Math.floor(sec / 60);
    const secs = Math.floor(sec % 60);
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
  };

  const handleTimeUpdate = () => {
    if (!videoRef.current) return;
    const cur = videoRef.current.currentTime;
    const dur = videoRef.current.duration || 0;
    if (cur > 0.05 && !isVideoReady) {
      setIsVideoReady(true);
      setIsBuffering(false);
    }
    setCurrentTime(formatSeconds(cur));
    if (dur > 0 && Number.isFinite(dur)) {
      setDuration(formatSeconds(dur));
      setProgress((cur / dur) * 100);
    }
  };

  const handleScrubberChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    e.stopPropagation();
    const val = parseFloat(e.target.value);
    setProgress(val);
    if (videoRef.current && videoRef.current.duration && Number.isFinite(videoRef.current.duration)) {
      videoRef.current.currentTime = (val / 100) * videoRef.current.duration;
    }
  };

  const [isFullscreen, setIsFullscreen] = useState(false);
  const orientationLockOwnedRef = useRef(false);
  const unlockOrientation = useCallback(() => {
    if (!orientationLockOwnedRef.current) return;
    try { screen.orientation?.unlock?.(); } catch { /* Unsupported browser. */ }
    orientationLockOwnedRef.current = false;
  }, []);
  useEffect(() => {
    const video = videoRef.current;
    const changed = () => {
      const nativeFullscreen = Boolean((video as HTMLVideoElement & {webkitDisplayingFullscreen?:boolean} | null)?.webkitDisplayingFullscreen);
      const active = document.fullscreenElement === mediaContainerRef.current || nativeFullscreen;
      setIsFullscreen(active);
      if (!active) unlockOrientation();
    };
    document.addEventListener('fullscreenchange', changed);
    video?.addEventListener('webkitbeginfullscreen', changed);
    video?.addEventListener('webkitendfullscreen', changed);
    return () => {
      document.removeEventListener('fullscreenchange', changed);
      video?.removeEventListener('webkitbeginfullscreen', changed);
      video?.removeEventListener('webkitendfullscreen', changed);
      unlockOrientation();
    };
  }, [unlockOrientation]);
  const handleFullscreen = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const video = videoRef.current as HTMLVideoElement & {webkitEnterFullscreen?:()=>void; webkitExitFullscreen?:()=>void; webkitDisplayingFullscreen?:boolean} | null;
    if (!video) return;
    try {
      if (document.fullscreenElement === mediaContainerRef.current) { await document.exitFullscreen(); unlockOrientation(); return; }
      if (video.webkitDisplayingFullscreen && video.webkitExitFullscreen) { video.webkitExitFullscreen(); unlockOrientation(); return; }
      if (mediaContainerRef.current?.requestFullscreen) await mediaContainerRef.current.requestFullscreen();
      else if (video.webkitEnterFullscreen) { video.webkitEnterFullscreen(); return; }
      else throw new Error('Fullscreen unavailable');
    } catch {
      addNotification({type:'info', title:isEn ? 'Fullscreen unavailable' : 'Tela cheia indisponível', message:isEn ? 'Your browser did not allow fullscreen. You can continue watching here.' : 'O navegador não permitiu tela cheia. Você pode continuar assistindo aqui.'});
      return;
    }
    const orientation = screen.orientation as ScreenOrientation & {lock?: (value:string)=>Promise<void>};
    try {
      if (!orientation?.lock) throw new Error('Orientation lock unavailable');
      await orientation.lock('landscape');
      orientationLockOwnedRef.current = true;
      if (!mountedRef.current || document.fullscreenElement !== mediaContainerRef.current) unlockOrientation();
    } catch {
      if (window.innerHeight > window.innerWidth) addNotification({type:'info', title:isEn ? 'Rotate your device' : 'Gire seu dispositivo', message:isEn ? 'Fullscreen is open. Rotate your device for landscape viewing.' : 'A tela cheia está aberta. Gire seu dispositivo para assistir na horizontal.'});
    }
  };

  const handleVideoError = (diagnostic?: PlaybackDiagnostic | null) => {
    if (!mountedRef.current || !playbackIntentRef.current.isPlaying) return;
    if (renewalInFlightRef.current) return;
    if (diagnostic) playbackDiagnosticRef.current = diagnostic;
    const failedSrc = loadedSrcRef.current;
    if (failedSrc) failedUrlsRef.current.add(failedSrc);

    const localFallback =
      failedUrlsRef.current.size <= 4
        ? pickFallbackStreamCandidate({
            activeStreamUrl: failedSrc,
            qualities,
            masterHlsUrl,
            selectedQuality,
            failedUrls: failedUrlsRef.current,
          })
        : null;
    if (localFallback) {
      void attachStreamRef.current(localFallback.streamUrl, localFallback.masterHls, true);
      return;
    }

    if (!renewalAttemptedRef.current && canonicalReferer) {
      renewalAttemptedRef.current = true;
      renewalInFlightRef.current = true;
      const generation = playbackGenerationRef.current;
      void fetchFreshQualities(true).then((fresh) => {
        if (!mountedRef.current || !playbackIntentRef.current.isPlaying || generation !== playbackGenerationRef.current) return;
        const freshQualities = fresh?.qualities || [];
        const freshMaster = fresh?.masterHls;
        const freshCandidate =
          (freshMaster && !failedUrlsRef.current.has(freshMaster)
            ? { streamUrl: freshMaster, masterHls: freshMaster }
            : null) ||
          pickFallbackStreamCandidate({
            activeStreamUrl: '',
            qualities: freshQualities,
            masterHlsUrl: freshMaster,
            selectedQuality,
            failedUrls: failedUrlsRef.current,
          }) || (fresh?.progressiveStream && !failedUrlsRef.current.has(fresh.progressiveStream)
            ? { streamUrl: fresh.progressiveStream, masterHls: undefined } : null);
        if (freshCandidate) {
          void attachStreamRef.current(freshCandidate.streamUrl, freshCandidate.masterHls, true);
        } else {
          const resolutionDiagnostic = fresh?.diagnostic;
          markPlaybackFailed(resolutionDiagnostic?.code === 'unknown'
            ? playbackDiagnosticRef.current || resolutionDiagnostic
            : resolutionDiagnostic || playbackDiagnosticRef.current);
        }
      }).finally(() => { renewalInFlightRef.current = false; });
    } else {
      markPlaybackFailed();
    }
  };
  renewalHandlerRef.current = handleVideoError;

  const handleRetryPlayback = (event: React.MouseEvent) => {
    event.stopPropagation();
    failedUrlsRef.current.clear();
    renewalAttemptedRef.current = false;
    qualitiesFetchedRef.current = false;
    playbackDiagnosticRef.current = null;
    setPlaybackDiagnostic(null);
    setPlaybackError(false);
    setIsVideoReady(false);
    setIsBuffering(true);
    setAutoplayState(prev => ({ ...prev, isPlaying: true, hasUserClickedVideo: true, showControls: true }));
  };

  const handleShare = () => {
    const shareUrl = post.originalUrl || window.location.href;
    const showManualCopy = () => addNotification({
      type: 'info',
      title: isEn ? 'Copy link manually' : 'Copie o link manualmente',
      message: isEn ? `Automatic copying is unavailable. Copy this link: ${shareUrl}` : `A cópia automática está indisponível. Copie este link: ${shareUrl}`,
    });
    if (typeof navigator.clipboard?.writeText === 'function') {
      navigator.clipboard
        .writeText(shareUrl)
        .then(() => {
          addNotification({
            type: 'info',
            title: isEn ? 'Link copied' : 'Link copiado',
            message: isEn
              ? 'Post link copied to clipboard'
              : 'Link do post copiado para a área de transferência',
          });
        })
        .catch(showManualCopy);
    } else showManualCopy();
  };

  const normalizeHttpsSaveUrl = (raw?: string): string | null => {
    if (!raw) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const { innerUrl } = unwrapProxiedVideoUrl(trimmed);
    const candidate = (innerUrl || trimmed).trim();
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || (parsed.port && parsed.port !== '443')) {
        return null;
      }
      parsed.hash = '';
      return parsed.toString();
    } catch {
      return null;
    }
  };

  const creatorProfileUrl = useProfileTimelineStore(
    (state) => state.creatorProfiles[post.creatorId]?.profileUrl || state.creators.find((c) => c.id === post.creatorId)?.profileUrl || null
  );
  const handleSaveVideo = async () => {
    if (isSavingVideo) return;
    if (savedVideo) {
      updateSaveFeedback({kind: 'already', folder: savedVideo.folder});
      addNotification({ type: 'info', title: isEn ? 'Already in video gallery' : 'Já está na galeria de vídeos',
        message: isEn ? `Folder: ${savedVideo.folder}.` : `Pasta: ${savedVideo.folder}.` });
      return;
    }
    const cleanVideoUrl = cleanOriginalVideoUrl;
    const rawProfileCandidate =
      creatorProfileUrl ||
      post.sourcePage ||
      post.artists?.[0]?.url ||
      post.channels?.[0]?.url ||
      undefined;
    let effectiveProfileUrl = normalizeHttpsSaveUrl(rawProfileCandidate);
    if (!effectiveProfileUrl && cleanVideoUrl) {
      try {
        const videoOrigin = new URL(cleanVideoUrl).origin;
        const fallbackSlug = encodeURIComponent((post.creatorHandle || post.creatorName || post.creatorId || 'creator').replace(/^@+/, '') || 'creator');
        effectiveProfileUrl = `${videoOrigin}/@${fallbackSlug}`;
      } catch {
        effectiveProfileUrl = null;
      }
    }
    if (!effectiveProfileUrl || !cleanVideoUrl || !videoIdentityKey) {
      updateSaveFeedback({kind: 'error', code: 'missing_source'});
      addNotification({ type: 'error', title: isEn ? 'Could not save video' : 'Não foi possível salvar o vídeo',
        message: isEn ? 'The original video or profile address is unavailable.' : 'O endereço original do vídeo ou do perfil não está disponível.' });
      return;
    }
    const qualityWithAudio = qualities.find((q) => (q as TimelineVideoQuality & { has_audio?: boolean | null }).has_audio !== false);
    const rawStreamCandidate =
      masterHlsUrl ||
      qualityWithAudio?.streamUrl ||
      (post.videoUrl && !isWatchPageOnlyUrl(post.videoUrl) ? post.videoUrl : undefined);
    const unwrappedStream = normalizeHttpsSaveUrl(rawStreamCandidate);
    const fallbackStreamUrl =
      unwrappedStream && timelineVideoIdentity(unwrappedStream) && unwrappedStream !== cleanVideoUrl
        ? unwrappedStream
        : undefined;
    const cleanThumbnailUrl = normalizeHttpsSaveUrl(post.thumbnail);
    savedStatusVersion.current++;
    setIsSavingVideo(true);
    updateSaveFeedback({kind: 'saving'});
    try {
      const result = await saveTimelineVideo({
        profile_url: effectiveProfileUrl,
        profile_name: post.creatorName || post.creatorHandle || 'Creator',
        video_url: cleanVideoUrl,
        video_id: post.id,
        title: post.title || '',
        ...(cleanThumbnailUrl ? { thumbnail_url: cleanThumbnailUrl } : {}),
        ...(fallbackStreamUrl ? { stream_url: fallbackStreamUrl } : {}),
      });
      if (activeVideoIdentity.current === videoIdentityKey) {
        setSavedVideo({ id: result.id, folder: result.folder });
        updateSaveFeedback({kind: result.already_saved ? 'already' : 'saved', folder: result.folder});
        if (!result.already_saved && motionAllowed()) setSaveConfirmedMotion(true);
      }
      void useAppStore.getState().syncVideos();
      addNotification({ type: 'success', title: result.already_saved ? (isEn ? 'Already in video gallery' : 'Já está na galeria de vídeos') : (isEn ? 'Saved to video gallery' : 'Salvo na galeria de vídeos'),
        message: isEn ? `Folder: ${result.folder}. Available as a web stream.` : `Pasta: ${result.folder}. Disponível como Web Stream.` });
    } catch (error) {
      const unsupported = error instanceof Error && ['unsupported_execution_source', 'unsupported_media_route'].includes(error.message);
      const unresolved = error instanceof Error && error.message === 'video_stream_unresolved';
      if (activeVideoIdentity.current === videoIdentityKey) updateSaveFeedback({kind: 'error', code: unsupported ? 'unsupported' : unresolved ? 'unresolved' : 'unknown'});
      addNotification({ type: 'error', title: isEn ? 'Could not save video' : 'Não foi possível salvar o vídeo',
        message: unsupported ? (isEn ? 'Saving from this source is not supported yet.' : 'Ainda não é possível salvar desta fonte.')
          : unresolved ? (isEn ? 'A video stream with audio could not be resolved.' : 'Não foi possível obter uma transmissão de vídeo com áudio.')
          : (isEn ? 'Check the connection and try again. The video may not have been saved.' : 'Verifique a conexão e tente novamente. O vídeo pode não ter sido salvo.') });
    } finally { setIsSavingVideo(false); }
  };
  const initialFallback = getInitialsAvatar(post.creatorName);
  const hasValidAvatar = Boolean(
    typeof post.creatorAvatar === 'string' &&
      !post.creatorAvatar.startsWith('data:image/gif') &&
      post.creatorAvatar.length > 20
  );

  const currentQualityLabel = useMemo(() => {
    if (selectedQuality === 'auto') {
      return decodedHeight ? `${decodedHeight}p` : '—';
    }
    const found = qualities.find((q) => q.height === selectedQuality);
    return found?.label || `${selectedQuality}p`;
  }, [selectedQuality, decodedHeight, qualities]);

  const maxQualityLabel = useMemo(() => {
    if (qualities.length > 0) {
      const highest = [...qualities].sort((a, b) => (b.height || 0) - (a.height || 0))[0];
      if (highest?.label) return highest.label;
      if (highest?.height) return `${highest.height}p HD`;
    }
    if (post.resolution) return post.resolution;
    return '—';
  }, [qualities, post.resolution]);

  const totalAlbumPhotos = Math.max(
    post.photoCount || 0,
    Array.isArray(post.photos) ? post.photos.length : 0
  );
  const hasKnownPhotoCount = typeof post.photoCount === 'number' && post.photoCount > 0;
  const showAlbumCountBadge = totalAlbumPhotos > 1 || (hasKnownPhotoCount && totalAlbumPhotos === 1);
  const canOpenGalleryView = Boolean(
    onOpenGallery && sourceCaps.archetype === 'gallery_catalog' && (post.albumUrl || post.originalUrl)
  );
  const openAlbumGalleryOrLightbox = (photoIndex: number) => {
    if (canOpenGalleryView && onOpenGallery) {
      onOpenGallery(post);
      return;
    }
    onOpenLightbox(
      effectiveAlbumPhotos,
      photoIndex,
      post.title,
      post.albumUrl || post.originalUrl,
      post.photoItems,
      post.photoCount
    );
  };
  // Grids use the source thumbnail; only the lightbox receives original URLs.
  const effectiveAlbumPhotos = Array.isArray(post.photos) && post.photos.length > 0
    ? post.photos
    : (post.thumbnail ? [post.thumbnail] : []);
  const albumGridUrls = [0, 1].map(index => post.photoItems?.[index]?.thumbnailUrl || effectiveAlbumPhotos[index] || '');
  const isImageOnlyGif = post.type === 'gif'
    && !post.videoUrl
    && !post.masterHlsUrl
    && !post.streamResolverUrl
    && Boolean(post.thumbnail || post.originalUrl);

  const embeddedHighlights = useMemo(() => normalizePlayerHighlights(post), [post]);
  const universalVideoSource = useMemo<UniversalVideoSource>(() => {
    const isOffline =
      isLocalOfflineMedia ||
      isOfflineLocalSource({ isOfflineLocal: post.isOfflineLocal, streamUrl: activeStreamUrl });
    const offlineId = post.offlineVideoId;
    return {
      id: post.id,
      sourceType: 'timeline',
      highlights: embeddedHighlights,
      title: post.title,
      creatorName: post.creatorName,
      streamUrl: activeStreamUrl,
      originalUrl: post.originalUrl || post.videoUrl,
      referer: isOffline ? undefined : canonicalReferer,
      posterUrl: post.thumbnail || undefined,
      thumbnailUrl: post.thumbnail || undefined,
      masterHlsUrl: isOffline ? undefined : masterHlsUrl,
      qualities: isOffline ? [] : qualities,
      source: post.source,
      youtubeId: post.youtubeId,
      isWatchPageOnly: isOffline ? false : isWatchPageOnlyUrl(post.videoUrl),
      ...(isOffline
        ? {
            isOfflineLocal: true,
            offlineVideoId: offlineId,
            ...(offlineId
              ? {
                  onRehydrateOfflineBlob: async () => {
                    const blobs = await getOfflineVideoBlobs(offlineId);
                    if (!blobs?.video) return null;
                    return URL.createObjectURL(blobs.video);
                  },
                }
              : {}),
          }
        : {}),
    };
  }, [
    embeddedHighlights,
    isLocalOfflineMedia,
    post.id,
    post.isOfflineLocal,
    post.offlineVideoId,
    post.title,
    post.creatorName,
    activeStreamUrl,
    post.originalUrl,
    post.videoUrl,
    canonicalReferer,
    post.thumbnail,
    masterHlsUrl,
    qualities,
    post.source,
    post.youtubeId,
  ]);
  const highlights = usePlayerHighlights(universalVideoSource, {
    enabled: !watchPresentation && post.type !== 'gif' && showControls && isVideoReady && !isBuffering && !suspended,
    duration: videoRef.current?.duration || 0,
  });

  const watchReadyNotifiedRef = useRef(false);
  useEffect(() => {
    watchReadyNotifiedRef.current = false;
  }, [post.id, post.originalUrl, post.videoUrl]);
  const handleWatchPlaybackStateChange = useCallback(
    (state: { isVideoReady: boolean }) => {
      if (state.isVideoReady && !watchReadyNotifiedRef.current) {
        watchReadyNotifiedRef.current = true;
        onWatchVideoReady?.();
      }
    },
    [onWatchVideoReady]
  );

  const watchAspectRatio = decodedAspect?.identity === videoIdentity ? decodedAspect.ratio : '16/9';
  useEffect(() => {
    if (!hostMounted || !watchPresentation || post.type === 'gif' || !watchSlotEl) {
      return;
    }
    usePersistentPlayerStore.getState().setWatchSlot({
      element: watchSlotEl,
      source: universalVideoSource,
      initialHandoff: playbackHandoff
        ? {
            currentTime: playbackHandoff.currentTime,
            isMuted: playbackHandoff.isMuted,
            isPlaying: playbackHandoff.isPlaying,
            volume: playbackHandoff.volume,
            playbackRate: playbackHandoff.playbackRate,
            selectedQuality: playbackHandoff.selectedQuality ?? 'auto',
            masterHlsUrl: playbackHandoff.masterHlsUrl,
            qualities: playbackHandoff.qualities,
            sourceRect: playbackHandoff.sourceRect,
          }
        : null,
      posterUrl: post.thumbnail,
      aspectRatio: watchAspectRatio,
      autoPlayOnActive: playbackHandoff?.isPlaying ?? true,
      initialMuted: playbackHandoff?.isMuted ?? true,
      initialQuality: playbackHandoff?.selectedQuality ?? 'auto',
      suspended,
      isActive: !suspended,
      ambientGlowEnabled: true,
      isTheater,
      onToggleTheater,
      onPlaybackStateChange: handleWatchPlaybackStateChange,
      onMinimizeToMiniPlayer,
    });
    return () => {
      usePersistentPlayerStore.getState().setWatchSlot(null);
    };
  }, [
    hostMounted,
    watchPresentation,
    post.type,
    post.thumbnail,
    watchSlotEl,
    universalVideoSource,
    playbackHandoff,
    watchAspectRatio,
    suspended,
    isTheater,
    onToggleTheater,
    handleWatchPlaybackStateChange,
    onMinimizeToMiniPlayer,
  ]);

  const primaryArtist = post.artists?.[0];
  const openCreatorOrArtist = (trigger?: HTMLElement) => {
    if (primaryArtist?.url && onOpenEntity) {
      onOpenEntity(primaryArtist, sourcePlatform, trigger);
      return;
    }
    if (primaryArtist?.url && onOpenProfile) {
      onOpenProfile(primaryArtist.url, trigger);
      return;
    }
    onOpenProfile?.(post.creatorId, trigger);
  };
  const isSourceOnlyAttribution =
    post.creatorAttribution === 'source_only' ||
    (!post.sourcePage &&
      !post.creatorAvatar &&
      Boolean(sourceLabel) &&
      post.creatorName.trim().toLowerCase() === String(sourceLabel || '').trim().toLowerCase());
  const canOpenProfile = !isSourceOnlyAttribution && Boolean(onOpenProfile || (primaryArtist?.url && onOpenEntity));
  const effectiveSourceLabel = inPortalMode || isSourceOnlyAttribution ? undefined : sourceLabel;
  const hidePortalOnlyHeader = Boolean(inPortalMode && isSourceOnlyAttribution);
  const isCinemaCard = !watchPresentation && cardLayout === 'cinema';
  const rawDateLabel = formatTimelineDate(post, isEn ? 'en-US' : 'pt-BR');
  const displayDateLabel = rawDateLabel && rawDateLabel !== '—' && rawDateLabel !== '-' ? rawDateLabel : '';
  const algoReasonText =
    post.algoReason && post.algoReason.kind !== 'fresh'
      ? post.algoReason.label ||
        (post.algoReason.kind === 'creator'
          ? tlStrings.algoReasonCreator
          : post.algoReason.kind === 'related'
            ? tlStrings.algoReasonRelated
            : post.algoReason.kind === 'explore'
              ? tlStrings.algoReasonExplore
              : tlStrings.algoReasonTopic)
      : '';

  const renderOptionsButton = () => (
    <div className="relative shrink-0">
      <button
        ref={optionsTriggerRef}
        type="button"
        aria-expanded={showOptionsMenu}
        aria-controls={showOptionsMenu ? optionsMenuId : undefined}
        onClick={() => {
          setShowQualityMenu(false);
          setShowOptionsMenu((prev) => !prev);
        }}
        className="tl-post-action text-[var(--tl-text-muted)] hover:text-[var(--tl-text-primary)]"
        title={isEn ? 'Options' : 'Opções'}
        aria-label={isEn ? 'Options' : 'Opções'}
      >
        <MoreHorizontal className="w-5 h-5" />
      </button>
      {showOptionsMenu && (
        <div ref={optionsMenuRef} id={optionsMenuId} className="tl-post-menu absolute right-0 top-full mt-1 w-52 bg-[var(--tl-surface-elevated)] border border-[var(--tl-border-strong)] rounded-xl shadow-2xl p-1 z-30 flex flex-col gap-0.5 animate-in fade-in zoom-in-95 duration-150">
          {isCinemaCard && post.type === 'video' && sourceCaps.supportsNativePlayback && (
            <button
              type="button"
              onClick={() => {
                setShowOptionsMenu(false);
                playTimelineUiSound('save', true);
                handleSaveVideo();
              }}
              disabled={isSavingVideo}
              className="w-full text-left px-3 py-2 text-xs text-[var(--tl-text-primary)] hover:bg-[var(--tl-surface-hover)] rounded-lg flex items-center gap-2 transition-colors cursor-pointer"
            >
              <Save className="w-3.5 h-3.5 text-[var(--tl-accent-text)]" />
              <span>{savedVideo ? (isEn ? `Saved in ${savedVideo.folder}` : `Salvo em ${savedVideo.folder}`) : (isEn ? 'Save to video gallery' : 'Salvar na galeria de vídeos')}</span>
            </button>
          )}
          {isCinemaCard && post.type !== 'text' && sourceCaps.supportsPlaylists && (
            <button
              type="button"
              onClick={() => {
                setShowOptionsMenu(false);
                const item = normalizeTimelinePostToLibraryItem(post);
                if (item) openPlaylistModal(item);
              }}
              className="w-full text-left px-3 py-2 text-xs text-[var(--tl-text-primary)] hover:bg-[var(--tl-surface-hover)] rounded-lg flex items-center gap-2 transition-colors cursor-pointer"
            >
              <ListPlus className="w-3.5 h-3.5 text-[var(--tl-accent-text)]" />
              <span>{isEn ? 'Add to playlist' : 'Adicionar à playlist'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setShowOptionsMenu(false);
              handleShare();
            }}
            className="w-full text-left px-3 py-2 text-xs text-[var(--tl-text-primary)] hover:bg-[var(--tl-surface-hover)] rounded-lg flex items-center gap-2 transition-colors cursor-pointer"
          >
            <Share2 className="w-3.5 h-3.5 text-[var(--tl-accent-text)]" />
            <span>{isEn ? 'Copy post link' : 'Copiar link do post'}</span>
          </button>
          {(onOpenProfile || (primaryArtist?.url && onOpenEntity)) && (
            <button
              type="button"
              onClick={() => {
                setShowOptionsMenu(false);
                openCreatorOrArtist(optionsTriggerRef.current ?? undefined);
              }}
              className="w-full text-left px-3 py-2 text-xs text-[var(--tl-text-primary)] hover:bg-[var(--tl-surface-hover)] rounded-lg flex items-center gap-2 transition-colors cursor-pointer"
            >
              <UserPlus className="w-3.5 h-3.5 text-[var(--tl-accent-text)]" />
              <span>
                {primaryArtist
                  ? (isEn ? `View ${primaryArtist.name}` : `Ver perfil de ${primaryArtist.name}`)
                  : (isEn ? 'View creator profile' : 'Ver perfil do criador')}
              </span>
            </button>
          )}
          {post.originalUrl && (
            <a
              href={post.originalUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => setShowOptionsMenu(false)}
              className="w-full text-left px-3 py-2 text-xs text-[var(--tl-text-primary)] hover:bg-[var(--tl-surface-hover)] rounded-lg flex items-center gap-2 transition-colors cursor-pointer"
            >
              <Globe className="w-3.5 h-3.5 text-cyan-400" />
              <span>{isEn ? 'Open original source' : 'Abrir no site original'}</span>
            </a>
          )}
          {(onNotInterested || (!isSourceOnlyAttribution && onShowLessCreator)) && (
            <div className="my-0.5 h-px bg-[var(--tl-border)]" />
          )}
          {onNotInterested && (
            <button
              type="button"
              data-post-not-interested="true"
              onClick={() => {
                setShowOptionsMenu(false);
                onNotInterested(post);
              }}
              className="w-full text-left px-3 py-2 text-xs text-[var(--tl-text-secondary)] hover:bg-[var(--tl-surface-hover)] hover:text-[var(--tl-text-primary)] rounded-lg flex items-center gap-2 transition-colors cursor-pointer"
            >
              <X className="w-3.5 h-3.5 opacity-80" />
              <span>{tlStrings.notInterested}</span>
            </button>
          )}
          {!isSourceOnlyAttribution && onShowLessCreator && (
            <button
              type="button"
              data-post-less-creator="true"
              onClick={() => {
                setShowOptionsMenu(false);
                onShowLessCreator(post);
              }}
              className="w-full text-left px-3 py-2 text-xs text-[var(--tl-text-secondary)] hover:bg-[var(--tl-surface-hover)] hover:text-[var(--tl-text-primary)] rounded-lg flex items-center gap-2 transition-colors cursor-pointer"
            >
              <AlertCircle className="w-3.5 h-3.5 opacity-80" />
              <span>{tlStrings.showLessCreator}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );

  return (
    <article
      ref={articleRef}
      data-timeline-post-id={post.id}
      data-media-type={post.type}
      data-card-layout={isCinemaCard ? 'cinema' : 'stream'}
      data-timeline-source={sourcePlatform || 'generic'}
      data-archetype={sourceCaps.archetype}
      onMouseEnter={() => setIsCardHovered(true)}
      onMouseLeave={() => setIsCardHovered(false)}
      className={
        watchPresentation
          ? 'relative w-full max-w-full min-w-0 bg-black sm:rounded-2xl overflow-hidden'
          : `tl-post ${isCinemaCard ? 'tl-post--cinema group/cinema' : 'tl-post--stream'} tl-post--${sourcePlatform || 'generic'}`
      }
    >
      {!watchPresentation && !isCinemaCard && post.algoReason && post.algoReason.kind !== 'fresh' && algoReasonText && (
        <div
          data-algo-reason-chip={post.algoReason.kind}
          className="mb-1.5 inline-flex items-center gap-1.5 rounded-full border border-[var(--tl-border)] bg-[var(--tl-surface-elevated)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--tl-text-muted)]"
        >
          <span>{algoReasonText}</span>
        </div>
      )}
      {/* Topo do Card (Modo Stream / Social) */}
      {!watchPresentation && !isCinemaCard && hidePortalOnlyHeader && (
        <div className="tl-post-header justify-end py-1">
          {displayDateLabel && (
            <time dateTime={post.date || undefined} className="mr-auto text-[11px] text-[var(--tl-text-muted)]">
              {displayDateLabel}
            </time>
          )}
          {renderOptionsButton()}
        </div>
      )}
      {!watchPresentation && !isCinemaCard && !hidePortalOnlyHeader && (
        <div className="tl-post-header">
          <TimelinePostIdentity
            name={post.creatorName}
            handle={isSourceOnlyAttribution ? undefined : resolveCreatorHandle({handle: post.creatorHandle, name: post.creatorName})}
            platform={sourcePlatform}
            sourceLabel={effectiveSourceLabel}
            dateLabel={displayDateLabel || undefined}
            dateTime={post.date || undefined}
            creatorId={post.creatorId}
            profileLabel={isSourceOnlyAttribution ? undefined : (isEn ? `View ${post.creatorName}'s profile` : `Ver perfil de ${post.creatorName}`)}
            verifiedLabel={!isSourceOnlyAttribution && post.creatorVerified === true ? (isEn ? 'Verified creator' : 'Criador verificado') : undefined}
            onOpenProfile={canOpenProfile ? (event => openCreatorOrArtist(event.currentTarget)) : undefined}
            avatar={<SourceAvatar
              name={post.creatorName}
              src={hasValidAvatar ? post.creatorAvatar : null}
              profileUrl={isSourceOnlyAttribution ? undefined : creatorProfileUrl}
              referer={creatorProfileUrl || post.originalUrl}
              hydrate={!isSourceOnlyAttribution && !hasValidAvatar && Boolean(creatorProfileUrl)}
              alt=""
              className="h-full w-full object-cover"
            />}
          />
          {renderOptionsButton()}
        </div>
      )}
      {!watchPresentation && !isCinemaCard && (isSocial || Boolean(post.description && post.originalUrl?.includes('/post/'))) && <TimelineSocialBody
        key={post.id} text={socialText || post.description} relation={post.relation} isEn={isEn}
        onOpenReferencedMedia={(images, index, title) => onOpenLightbox(images, index, title)}
      />}
      {/* Mídia do Post */}
      {post.type === 'text' ? null : post.type === 'playlist' ? (
        <div className="tl-post-media">
          <div className="tl-post-frame relative aspect-video w-full overflow-hidden rounded-xl bg-black/80 group">
            {post.thumbnail ? (
              <img
                src={post.thumbnail}
                alt={post.title}
                loading="lazy"
                referrerPolicy="no-referrer"
                className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
              />
            ) : (
              <div className="flex h-full w-full items-center justify-center bg-white/5 text-xs text-[var(--tl-text-muted)]">
                {post.source === 'pinterest' ? (isEn ? 'Board' : 'Pasta') : 'Playlist'}
              </div>
            )}
            <div className="absolute inset-y-0 right-0 flex w-2/5 max-w-[180px] flex-col items-center justify-center gap-1.5 bg-black/75 backdrop-blur-md text-white px-3 text-center">
              <ListPlus className="h-6 w-6 text-rose-400" />
              <span className="text-sm font-bold">
                {post.videoCount ?? post.photoCount ?? '—'}{' '}
                {post.source === 'pinterest' ? 'pins' : (isEn ? 'videos' : 'vídeos')}
              </span>
              <span className="text-[11px] text-white/75">
                {post.source === 'pinterest'
                  ? (isEn ? 'Full board' : 'Pasta completa')
                  : (isEn ? 'Full playlist' : 'Playlist completa')}
              </span>
            </div>
            {onOpenPlaylist ? (
              <>
                <button
                  type="button"
                  data-playlist-open-inapp="true"
                  onClick={() => onOpenPlaylist(post)}
                  className="absolute inset-0 z-10 cursor-pointer bg-transparent"
                  aria-label={
                    post.source === 'pinterest'
                      ? (isEn ? `Open board ${post.title}` : `Abrir pasta ${post.title}`)
                      : (isEn ? `Open playlist ${post.title}` : `Abrir playlist ${post.title}`)
                  }
                />
                {post.originalUrl && (
                  <a
                    href={post.originalUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={e => e.stopPropagation()}
                    className="relative z-20 inline-flex items-center gap-1 m-2.5 rounded-full bg-black/75 px-2.5 py-1 text-[11px] font-semibold text-white/90 hover:text-white border border-white/15 backdrop-blur-md"
                    aria-label={isEn ? `Open on source: ${post.title}` : `Abrir na fonte: ${post.title}`}
                  >
                    <ExternalLink className="h-3 w-3" aria-hidden />
                    <span>{isEn ? 'Open on source' : 'Abrir na fonte'}</span>
                  </a>
                )}
              </>
            ) : (
              post.originalUrl && (
                <a
                  href={post.originalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="absolute inset-0 z-10"
                  aria-label={isEn ? `Open playlist ${post.title}` : `Abrir playlist ${post.title}`}
                />
              )
            )}
          </div>
        </div>
      ) : socialPhotos.length > 0 ? (
        <TimelineSocialCarousel key={post.id} images={socialPhotos} previews={socialPhotos.map(url => socialPreviews?.get(url) || url)} sourceUrl={post.originalUrl} isEn={isEn}
          onOpen={index => onOpenLightbox(socialPhotos, index, post.title, undefined, post.photoItems, post.photoCount)} />
      ) : isSocial && post.type === 'photo_grid' ? null : (post.type === 'photo_grid' || post.type === 'album' || (!sourceCaps.supportsNativePlayback && !isImageOnlyGif && !(post.type === 'video' && (post.videoUrl || post.masterHlsUrl || (post.qualities && post.qualities.length > 0))))) ? (
        effectiveAlbumPhotos.length > 0 ? (
        <div className={`tl-post-media relative grid ${effectiveAlbumPhotos.length > 1 ? 'grid-cols-2' : 'grid-cols-1'} gap-1`}>
          <button
            type="button"
            aria-label={canOpenGalleryView ? (isEn ? `Open gallery ${post.title}` : `Abrir galeria ${post.title}`) : (isEn ? 'Open album photo 1' : 'Abrir foto 1 do álbum')}
            className="tl-post-frame relative cursor-pointer overflow-hidden"
            onClick={() => openAlbumGalleryOrLightbox(0)}
          >
            <img
              src={albumGridUrls[0]}
              loading="lazy"
              alt={isEn ? 'Photo 1' : 'Foto 1'}
              referrerPolicy="no-referrer"
              className="h-full w-full object-cover"
              onError={(e) => {
                const imgEl = e.currentTarget as HTMLImageElement;
                const rawUrl = albumGridUrls[0];
                if (!imgEl.dataset.proxied && rawUrl.startsWith('http')) {
                  imgEl.dataset.proxied = '1';
                  imgEl.src = `/api/proxy-image?url=${encodeURIComponent(rawUrl)}&referer=${encodeURIComponent(
                    post.albumUrl || post.originalUrl || rawUrl
                  )}`;
                } else {
                  imgEl.style.visibility = 'hidden';
                }
              }}
            />
            {showAlbumCountBadge && (
              <span className="pointer-events-none absolute top-2 right-2 z-10 inline-flex items-center gap-1 rounded-full bg-black/75 px-2.5 py-0.5 font-mono text-[11px] font-bold text-white backdrop-blur-md">
                {totalAlbumPhotos}
              </span>
            )}
          </button>
          {effectiveAlbumPhotos.length > 1 && <button
            type="button"
            aria-label={canOpenGalleryView ? (isEn ? `Open gallery ${post.title}` : `Abrir galeria ${post.title}`) : (isEn ? 'Open album photo 2' : 'Abrir foto 2 do álbum')}
            className="tl-post-frame relative cursor-pointer overflow-hidden"
            onClick={() => openAlbumGalleryOrLightbox(1)}
          >
            <img
              src={albumGridUrls[1]}
              loading="lazy"
              alt={isEn ? 'Photo 2' : 'Foto 2'}
              referrerPolicy="no-referrer"
              className="h-full w-full object-cover"
              onError={(e) => {
                const imgEl = e.currentTarget as HTMLImageElement;
                const rawUrl = albumGridUrls[1];
                if (!imgEl.dataset.proxied && rawUrl.startsWith('http')) {
                  imgEl.dataset.proxied = '1';
                  imgEl.src = `/api/proxy-image?url=${encodeURIComponent(rawUrl)}&referer=${encodeURIComponent(
                    post.albumUrl || post.originalUrl || rawUrl
                  )}`;
                } else {
                  imgEl.style.visibility = 'hidden';
                }
              }}
            />
            {totalAlbumPhotos > 2 && (
              <div className="absolute bottom-2 right-2 rounded-md bg-black/75 px-2.5 py-1 font-bold text-white text-sm">
                +{totalAlbumPhotos - 2}
              </div>
            )}
          </button>}
        </div>
        ) : (
          <div className="tl-forum-thread-fallback mt-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--tl-accent-soft)] px-2.5 py-1 text-[11px] font-bold text-[var(--tl-accent-text-strong)]">
                {post.threadKind === 'video_release'
                  ? (isEn ? 'Video Release' : 'Lançamento de Vídeo')
                  : post.threadKind === 'download_pack'
                    ? (isEn ? 'Download Pack' : 'Pacote para Download')
                    : sourceCaps.supportsThreadReader
                      ? (isEn ? 'Thread Gallery' : 'Galeria de Tópico')
                      : (isEn ? 'Photo Album' : 'Álbum de Fotos')}
              </span>
              {typeof post.totalPages === 'number' && post.totalPages > 1 && (
                <span className="rounded-md border border-[var(--tl-border)] bg-[var(--tl-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--tl-text-secondary)]">
                  Pg 1/{post.totalPages}
                </span>
              )}
            </div>
            {Array.isArray(post.hosts) && post.hosts.length > 0 && (
              <div className="tl-tags-strip">
                {post.hosts.map((host) => (
                  <span key={host} className="tl-tag-chip font-mono">
                    {host}
                  </span>
                ))}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              {sourceCaps.supportsThreadReader && onOpenThread && (post.originalUrl || post.albumUrl) ? (
                <button
                  type="button"
                  data-open-thread-reader
                  className="min-h-11 rounded-xl bg-[var(--tl-accent)] px-3.5 py-2 text-xs font-bold text-[var(--tl-accent-contrast)] hover:bg-[var(--tl-accent-hover)]"
                  onClick={() => onOpenThread(post)}
                >
                  {isEn ? 'Open Thread' : 'Ler Tópico'}
                </button>
              ) : post.albumUrl || post.originalUrl ? (
                <button
                  type="button"
                  className="min-h-11 rounded-xl bg-[var(--tl-accent)] px-3.5 py-2 text-xs font-bold text-[var(--tl-accent-contrast)] hover:bg-[var(--tl-accent-hover)]"
                  onClick={() => openAlbumGalleryOrLightbox(0)}
                >
                  {isEn ? 'Load Gallery' : 'Carregar Galeria'}
                </button>
              ) : <span className="text-xs text-[var(--tl-text-muted)]">{isEn ? 'No photos available' : 'Nenhuma foto disponível'}</span>}
            </div>
          </div>
        )
      ) : isImageOnlyGif ? (
        <div className="tl-post-media relative">
          <button
            type="button"
            aria-label={isEn ? `Open GIF ${post.title}` : `Abrir GIF ${post.title}`}
            className="tl-post-frame relative w-full cursor-pointer overflow-hidden"
            onClick={() =>
              onOpenLightbox(
                [post.previewHdUrl || post.thumbnail || post.originalUrl || ''].filter(Boolean),
                0,
                post.title,
                post.albumUrl || post.originalUrl,
                post.photoItems,
                post.photoCount
              )
            }
          >
            {(post.thumbnail || post.originalUrl) ? (
              <img
                src={post.thumbnail || post.originalUrl}
                loading="lazy"
                alt={post.title}
                referrerPolicy="no-referrer"
                className="h-full w-full object-cover"
                onError={(e) => {
                  const imgEl = e.currentTarget as HTMLImageElement;
                  const rawUrl = post.thumbnail || post.originalUrl || '';
                  const refUrl = post.originalUrl || post.sourcePage || '';
                  if (!imgEl.dataset.proxied && rawUrl.startsWith('http')) {
                    imgEl.dataset.proxied = '1';
                    imgEl.src = resolveApiUrl(`/api/proxy-image?url=${encodeURIComponent(rawUrl)}${refUrl ? `&referer=${encodeURIComponent(refUrl)}` : ''}`);
                  } else {
                    imgEl.style.display = 'none';
                  }
                }}
              />
            ) : (
              <div className="h-full w-full bg-gradient-to-br from-slate-900 via-slate-800/90 to-slate-950" />
            )}
            <span className="pointer-events-none absolute top-2.5 right-2.5 z-10 rounded bg-black/75 px-2 py-0.5 font-mono text-[10px] font-bold text-white border border-white/10">
              GIF
            </span>
          </button>
        </div>
      ) : (
        <div
          ref={mediaContainerRef}
          data-video-container
          data-video-surface="true"
          data-density={watchPresentation ? 'cinema' : 'card'}
          tabIndex={0}
          aria-label={onOpenVideo && !watchPresentation ? (isEn ? `Open video ${post.title}` : `Abrir vídeo ${post.title}`) : (isEn ? `Play or pause ${post.title}` : `Reproduzir ou pausar ${post.title}`)}
          onKeyDown={event => {
            if (!watchPresentation && event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
              event.preventDefault(); handleVideoClick(event);
            }
          }}
          onClick={watchPresentation ? undefined : handleVideoClick}
          onMouseEnter={handleMouseEnterVideo}
          onMouseLeave={handleMouseLeaveVideo}
          style={watchPresentation ? {'--timeline-watch-aspect': decodedAspect?.identity === videoIdentity ? decodedAspect.ratio : '16 / 9'} as React.CSSProperties : { touchAction: 'pan-y' }}
          className={`relative overflow-hidden bg-black [&:fullscreen]:max-h-none [&:fullscreen]:w-screen [&:fullscreen]:h-screen [&:fullscreen]:aspect-auto ${watchPresentation ? (isTheater ? "border-y border-[var(--tl-border)] w-full aspect-[var(--timeline-watch-aspect)] max-h-[min(78dvh,720px)]" : "border-y border-[var(--tl-border)] w-full aspect-[var(--timeline-watch-aspect)] max-h-[60dvh]") : isCinemaCard ? "tl-post-media tl-cinema-media group/media aspect-video w-full cursor-pointer" : "tl-post-media group/media aspect-video w-full cursor-pointer"}`}
        >
          {watchPresentation && post.type !== 'gif' ? (
            hostMounted ? (
              <div ref={setWatchSlotEl} data-persistent-watch-slot="true" className="w-full h-full" />
            ) : (
              <UniversalVideoPlayer
                ref={uvpRef}
                source={universalVideoSource}
                density="cinema"
                posterUrl={post.thumbnail}
                aspectRatio={watchAspectRatio}
                autoPlayOnActive={playbackHandoff?.isPlaying ?? true}
                initialMuted={playbackHandoff?.isMuted ?? true}
                initialQuality={playbackHandoff?.selectedQuality ?? 'auto'}
                initialHandoff={
                  playbackHandoff
                    ? {
                        currentTime: playbackHandoff.currentTime,
                        isMuted: playbackHandoff.isMuted,
                        isPlaying: playbackHandoff.isPlaying,
                        volume: playbackHandoff.volume,
                        playbackRate: playbackHandoff.playbackRate,
                        selectedQuality: playbackHandoff.selectedQuality ?? 'auto',
                        masterHlsUrl: playbackHandoff.masterHlsUrl,
                        qualities: playbackHandoff.qualities,
                        sourceRect: playbackHandoff.sourceRect,
                      }
                    : null
                }
                suspended={suspended}
                isActive={!suspended}
                ambientGlowEnabled={true}
                isTheater={isTheater}
                onToggleTheater={onToggleTheater}
                onPlaybackStateChange={handleWatchPlaybackStateChange}
                onMinimizeToMiniPlayer={onMinimizeToMiniPlayer}
                className="w-full h-full"
              />
            )
          ) : (
          <div className="w-full h-full relative group">
            <video
              ref={videoRef}
              playsInline
              aria-hidden={!isPlaying}
              loop={post.type === 'gif'}
              preload={suspended ? "none" : "metadata"}
              muted={isMuted}
              poster={post.thumbnail || undefined}
              onTimeUpdate={handleTimeUpdate}
              onLoadedMetadata={event => {rememberDecodedDimensions(event.currentTarget); handleTimeUpdate();}}
              onLoadedData={() => {setIsVideoReady(true); setIsBuffering(false); handleTimeUpdate();}}
              onSeeked={() => {setIsVideoReady(true); setIsBuffering(false); handleTimeUpdate();}}
              onPlaying={event => {
                rememberDecodedDimensions(event.currentTarget);
                playbackDiagnosticRef.current = null;
                setPlaybackDiagnostic(null);
                setIsVideoReady(true);
                setIsBuffering(false);
              }}
              onWaiting={() => setIsBuffering(true)}
              onError={() => handleVideoError(fromMediaError(videoRef.current?.error, { isOfflineLocal: isLocalOfflineMedia }))}
              onClick={handleVideoClick}
              className={`w-full h-full ${watchPresentation ? 'object-contain' : 'object-cover'} cursor-pointer`}
            />

            {/* Poster e Badges Iniciais (exibidos quando pausado ou antes do primeiro frame) */}
            {(watchPresentation ? !isVideoReady : !isPlaying || !isVideoReady) && (!watchPresentation || post.thumbnail) && (
              <>
                {post.thumbnail ? (
                  <img
                    src={post.thumbnail}
                    alt={post.title}
                    loading="lazy"
                    decoding="async"
                    referrerPolicy="no-referrer"
                    onClick={handleVideoClick}
                    onError={(e) => {
                      const imgEl = e.currentTarget as HTMLImageElement;
                      const rawThumb = post.thumbnail || '';
                      const refUrl = post.originalUrl || post.sourcePage || '';
                      if (!imgEl.dataset.proxied && rawThumb.startsWith('http')) {
                        imgEl.dataset.proxied = '1';
                        imgEl.src = resolveApiUrl(`/api/proxy-image?url=${encodeURIComponent(rawThumb)}${refUrl ? `&referer=${encodeURIComponent(refUrl)}` : ''}`);
                      } else {
                        imgEl.style.display = 'none';
                      }
                    }}
                    className={`absolute inset-0 w-full h-full ${watchPresentation ? 'object-contain' : 'object-cover'} cursor-pointer`}
                  />
                ) : (
                  <div
                    onClick={handleVideoClick}
                    className="absolute inset-0 w-full h-full bg-gradient-to-br from-slate-900 via-slate-800/90 to-slate-950 cursor-pointer"
                  />
                )}
                {/* Tag de Visualização na Esquerda Superior (Stream apenas; em Cinema vive limpa abaixo da thumb) */}
                {!isCinemaCard && (post.views ? (
                  <div className="absolute top-2.5 left-2.5 flex items-center gap-1.5 pointer-events-none z-10">
                    {post.source === 'youtube' && (
                      <span className="bg-red-600/90 text-white text-[10px] font-bold px-1.5 py-0.5 rounded flex items-center gap-1 shadow-md">
                        <Youtube className="w-3 h-3 fill-white" />
                      </span>
                    )}
                    <span className="px-2 py-0.5 rounded bg-black/70 backdrop-blur-md text-gray-200 font-semibold text-[10px] shadow-sm">
                      {post.views}
                    </span>
                  </div>
                ) : post.source === 'youtube' ? (
                  <div className="absolute top-2.5 left-2.5 bg-red-600/90 text-white text-[10px] font-bold px-2 py-0.5 rounded flex items-center gap-1 shadow-md pointer-events-none z-10">
                    <Youtube className="w-3.5 h-3.5 fill-white" />
                    <span>YouTube</span>
                  </div>
                ) : null)}

                {/* Qualidade Máxima do Vídeo na Direita Superior (discreta no Cinema hover ou Stream) */}
                {(maxQualityLabel !== '—' || post.type === 'gif') && (
                  <div className={`absolute top-2.5 right-2.5 pointer-events-none z-10 transition-opacity duration-200 ${isCinemaCard ? 'opacity-0 group-hover/media:opacity-100' : ''}`}>
                    <span className="px-2 py-0.5 rounded bg-black/75 backdrop-blur-md text-white font-bold text-[10px] font-mono shadow-sm border border-white/10">
                      {maxQualityLabel !== '—' ? maxQualityLabel : 'GIF'}
                    </span>
                  </div>
                )}

                {/* Duração do Vídeo na Direita Inferior */}
                {post.duration && (
                  <div className="absolute bottom-2 right-2 pointer-events-none z-10">
                    <span className="px-1.5 py-0.5 rounded-md bg-black/80 backdrop-blur-md text-white font-semibold text-[11px] font-mono tabular-nums shadow-sm">
                      {post.duration}
                    </span>
                  </div>
                )}

                <button
                  type="button"
                  onClick={handleVideoClick}
                  className={`cute-press absolute inset-0 m-auto w-12 h-12 rounded-full ${
                    post.source === 'youtube'
                      ? 'bg-red-600 hover:bg-red-500'
                      : 'bg-[var(--tl-accent)] hover:bg-[var(--tl-accent-hover)]'
                  } text-white flex items-center justify-center shadow-2xl transition-opacity duration-200 ${
                    isPlaying
                      ? 'opacity-0 pointer-events-none scale-75'
                      : isCinemaCard
                        ? 'opacity-0 group-hover/media:opacity-100 focus-visible:opacity-100 scale-100'
                        : 'opacity-100 scale-100'
                  }`}
                  title={isEn ? (isPlaying ? 'Pause' : 'Play video') : (isPlaying ? 'Pausar' : 'Reproduzir vídeo')}
                  aria-label={isEn ? (isPlaying ? 'Pause' : 'Play video') : (isPlaying ? 'Pausar' : 'Reproduzir vídeo')}
                  tabIndex={isPlaying ? -1 : 0}
                >
                  <MorphingPlayPauseIcon isPlaying={isPlaying} size={26} />
                </button>
              </>
            )}

            {/* Indicador discreto durante Autoplay no Mudo (estilo YouTube: totalmente limpo sem nenhum timestamp sobreposto) */}
            {isPlaying && isAutoplayPreview && !showControls && isBuffering && (
              <div className="absolute bottom-2.5 right-2.5 flex items-center pointer-events-none">
                <Loader2 className="w-4 h-4 text-white animate-spin drop-shadow" />
              </div>
            )}

            {playbackError && (
              <div role="status" data-playback-error className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-black/80 p-4 text-center text-xs text-gray-200" onClick={event => event.stopPropagation()}>
                <span>{playbackDiagnosticMessage(playbackDiagnostic, isEn ? 'en-US' : 'pt-BR')}</span>
                <button type="button" onClick={handleRetryPlayback} className="rounded-lg bg-[var(--tl-accent)] px-3 py-2 font-semibold text-[var(--tl-accent-contrast)] hover:bg-[var(--tl-accent-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-hover)]">
                  {isEn ? 'Retry video' : 'Tentar vídeo novamente'}
                </button>
                {post.originalUrl && <a href={post.originalUrl} target="_blank" rel="noopener noreferrer" className="text-sky-300 underline">{isEn ? 'Open original source' : 'Abrir no site original'}</a>}
              </div>
            )}

            {/* Barra de Controles Inferior (APENAS quando o usuário clica no vídeo!) */}
              <div
                onClick={(e) => e.stopPropagation()}
                data-visible={showControls}
                data-motion-disabled={disableMotion}
                aria-hidden={!showControls}
                {...(!showControls ? { inert: '' } : {})}
                style={{ '--timeline-motion-duration': `${getSpeedMs(animationSpeed)}ms` } as React.CSSProperties}
                className="timeline-video-controls absolute bottom-0 inset-x-0 p-2.5 bg-gradient-to-t from-black/90 via-black/50 to-transparent flex flex-col gap-1.5 z-20"
              >
                <div className="relative flex items-center h-1">
                <input
                  type="range"
                  min="0"
                  max="100"
                  value={progress}
                  step="0.1"
                  aria-label={isEn ? 'Video progress' : 'Progresso do vídeo'}
                  onChange={handleScrubberChange}
                  style={{ accentColor: 'var(--tl-accent)' }}
                  className="w-full h-1 bg-gray-600 rounded-lg appearance-none cursor-pointer"
                />
                  {post.type !== 'gif' && (
                    <div className="absolute inset-0 pointer-events-none" aria-hidden="true">
                      <PlayerHighlightMarkers highlights={highlights} duration={videoRef.current?.duration || 0} />
                    </div>
                  )}
                </div>
                <div className="flex items-center justify-between text-[11px] text-gray-200">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleTogglePlayPauseButton}
                      className="p-1 hover:text-[var(--tl-accent-text)]"
                      title={isPlaying ? (isEn ? 'Pause' : 'Pausar') : isEn ? 'Play' : 'Reproduzir'}
                      aria-label={isPlaying ? (isEn ? 'Pause' : 'Pausar') : isEn ? 'Play' : 'Reproduzir'}
                    >
                      {isPlaying ? (
                        <Pause className="w-4 h-4 fill-white" />
                      ) : (
                        <Play className="w-4 h-4 fill-white" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={handleToggleMuteButton}
                      className="p-1 hover:text-[var(--tl-accent-text)]"
                      title={isMuted ? (isEn ? 'Unmute' : 'Ativar som') : isEn ? 'Mute' : 'Silenciar'}
                      aria-label={isMuted ? (isEn ? 'Unmute' : 'Ativar som') : isEn ? 'Mute' : 'Silenciar'}
                    >
                      {isMuted ? (
                        <VolumeX className="w-4 h-4" />
                      ) : (
                        <Volume2 className="w-4 h-4" />
                      )}
                    </button>
                    <span className="font-mono text-[10px] tabular-nums whitespace-nowrap">
                      {currentTime} / {post.duration || duration}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 relative">
                    {/* Seletor de Qualidades de Streaming */}
                    <button
                      ref={qualityTriggerRef}
                      type="button"
                      aria-expanded={showQualityMenu}
                      aria-controls={showQualityMenu ? qualityMenuId : undefined}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!hasFetchedQualities) {
                          void fetchFreshQualities(true);
                        }
                        setShowOptionsMenu(false);
                        setShowQualityMenu((prev) => !prev);
                      }}
                      className="px-1.5 py-0.5 rounded bg-white/10 hover:bg-[var(--tl-accent)] text-[10px] font-mono font-bold text-white flex items-center gap-1 transition-colors"
                      title={isEn ? 'Video quality' : 'Qualidade do vídeo'}
                      aria-label={isEn ? 'Video quality' : 'Qualidade do vídeo'}
                    >
                      <Settings className="w-3 h-3" />
                      <span>
                        {selectedQuality === 'auto'
                          ? `${isEn ? 'Auto' : 'Auto'} (${currentQualityLabel})`
                          : currentQualityLabel}
                      </span>
                    </button>

                      <div
                        ref={qualityMenuRef}
                        id={qualityMenuId}
                        data-visible={showQualityMenu && showControls}
                        aria-hidden={!showQualityMenu || !showControls}
                        {...(!showQualityMenu || !showControls ? { inert: '' } : {})}
                        onClick={(e) => e.stopPropagation()}
                        className="timeline-quality-menu absolute bottom-7 right-6 min-w-[130px] rounded-xl bg-[var(--tl-surface-glass)] border border-[var(--tl-border-strong)] shadow-2xl py-1 z-30 backdrop-blur-md"
                      >
                        <div className="px-2.5 py-1 text-[9px] font-bold uppercase tracking-wider text-[var(--tl-text-muted)] border-b border-[var(--tl-border)]">
                          {isEn ? 'Quality' : 'Qualidade'}
                        </div>
                        <button
                          type="button"
                          onClick={(e) => handleSelectQuality(e, 'auto')}
                          className="w-full px-2.5 py-1.5 text-left text-[11px] font-mono text-[var(--tl-text-primary)] hover:bg-[var(--tl-accent-soft)] flex items-center justify-between"
                        >
                          <span>{isEn ? 'Auto' : 'Automático'}</span>
                          {selectedQuality === 'auto' && (
                            <Check className="w-3.5 h-3.5 text-[var(--tl-accent-text)]" />
                          )}
                        </button>
                        {qualities.map((q) => (
                          <button
                            key={q.height}
                            type="button"
                            onClick={(e) => handleSelectQuality(e, q.height)}
                            className="w-full px-2.5 py-1.5 text-left text-[11px] font-mono text-[var(--tl-text-primary)] hover:bg-[var(--tl-accent-soft)] flex items-center justify-between"
                          >
                            <span>{q.label}</span>
                            {selectedQuality === q.height && (
                              <Check className="w-3.5 h-3.5 text-[var(--tl-accent-text)]" />
                            )}
                          </button>
                        ))}
                      </div>

                    <button
                      type="button"
                      onClick={handleFullscreen}
                      className="p-1 hover:text-[var(--tl-accent-text)]"
                      title={isFullscreen ? (isEn ? 'Exit fullscreen' : 'Sair da tela cheia') : (isEn ? 'Fullscreen' : 'Tela cheia')}
                      aria-label={isFullscreen ? (isEn ? 'Exit fullscreen' : 'Sair da tela cheia') : (isEn ? 'Fullscreen' : 'Tela cheia')}
                    >
                      {isFullscreen ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
              </div>
          </div>
          )}
        </div>
      )}

      {!watchPresentation && isCinemaCard && (
        <div className="tl-cinema-meta">
          <div className="flex items-start gap-2.5 pt-2.5">
            {canOpenProfile ? (
              <button
                type="button"
                data-post-creator-id={post.creatorId}
                onClick={(event) => openCreatorOrArtist(event.currentTarget)}
                aria-label={isEn ? `View ${post.creatorName}'s profile` : `Ver perfil de ${post.creatorName}`}
                className="h-9 w-9 shrink-0 rounded-full overflow-hidden bg-[var(--tl-surface-elevated)] hover:ring-2 hover:ring-[var(--tl-accent-ring)] transition-shadow cursor-pointer"
              >
                <SourceAvatar
                  name={post.creatorName}
                  src={hasValidAvatar ? post.creatorAvatar : null}
                  profileUrl={isSourceOnlyAttribution ? undefined : creatorProfileUrl}
                  referer={creatorProfileUrl || post.originalUrl}
                  hydrate={!isSourceOnlyAttribution && !hasValidAvatar && Boolean(creatorProfileUrl)}
                  alt=""
                  className="h-full w-full object-cover"
                />
              </button>
            ) : (
              <span className="h-9 w-9 shrink-0 rounded-full overflow-hidden bg-[var(--tl-surface-elevated)]">
                <SourceAvatar
                  name={post.creatorName}
                  src={hasValidAvatar ? post.creatorAvatar : null}
                  profileUrl={isSourceOnlyAttribution ? undefined : creatorProfileUrl}
                  referer={creatorProfileUrl || post.originalUrl}
                  hydrate={!isSourceOnlyAttribution && !hasValidAvatar && Boolean(creatorProfileUrl)}
                  alt=""
                  className="h-full w-full object-cover"
                />
              </span>
            )}
            <div className="min-w-0 flex-1">
              {onOpenGallery && sourceCaps.archetype === 'gallery_catalog' && (post.albumUrl || post.originalUrl) ? (
                <h4 className="tl-cinema-title font-semibold line-clamp-2">
                  <button
                    type="button"
                    onClick={() => onOpenGallery(post)}
                    className="text-left hover:text-[var(--tl-accent-text)] transition-colors cursor-pointer"
                  >
                    {post.title}
                  </button>
                </h4>
              ) : onOpenVideo && sourceCaps.supportsNativePlayback && post.type === 'video' ? (
                <h4 className="tl-cinema-title font-semibold line-clamp-2">
                  <button
                    type="button"
                    onClick={handleVideoClick}
                    className="text-left hover:text-[var(--tl-accent-text)] transition-colors cursor-pointer"
                  >
                    {post.title}
                  </button>
                </h4>
              ) : (
                <h4 className="tl-cinema-title font-semibold line-clamp-2">
                  {post.title}
                </h4>
              )}
              {!hidePortalOnlyHeader && <div className="tl-cinema-creator-row">
                <span className="truncate font-medium text-[var(--tl-text-secondary)]">{post.creatorName}</span>
              </div>}
              <div className="tl-cinema-subline">
                {post.views && (
                  <span className="shrink-0 tabular-nums">{post.views}</span>
                )}
                {post.views && displayDateLabel && <span aria-hidden="true">·</span>}
                {displayDateLabel && (
                  <span className="shrink-0">{displayDateLabel}</span>
                )}
                {effectiveSourceLabel && (
                  <>
                    {(post.views || displayDateLabel) && <span aria-hidden="true">·</span>}
                    <span className="truncate text-[11px] font-medium text-[var(--tl-text-muted)]">{sourceLabel}</span>
                  </>
                )}
              </div>
              {(post.type === 'text' || (isSocial && (socialText || post.description))) && (
                <p className="mt-1.5 text-xs text-[var(--tl-text-secondary)] line-clamp-3 leading-relaxed">
                  {socialText || post.description}
                </p>
              )}
            </div>
            {renderOptionsButton()}
          </div>
        </div>
      )}
      {!watchPresentation && !isCinemaCard && <>
      {/* Título Limpo */}
      {(!isSocial || (!socialText && !post.relation)) && (
        onOpenGallery && sourceCaps.archetype === 'gallery_catalog' && (post.albumUrl || post.originalUrl) ? (
          <h4 className="tl-post-copy font-semibold line-clamp-2">
            <button
              type="button"
              onClick={() => onOpenGallery(post)}
              className="text-left hover:text-[var(--tl-accent-text)] transition-colors cursor-pointer"
            >
              {post.title}
            </button>
          </h4>
        ) : (
          <h4 className="tl-post-copy font-semibold line-clamp-2">
            {post.title}
          </h4>
        )
      )}
      {((Array.isArray(post.artists) && post.artists.length > 0)
        || (Array.isArray(post.channels) && post.channels.length > 0)
        || (Array.isArray(post.releaseSpecs) && post.releaseSpecs.length > 0)) && (
        <div className="tl-tags-strip">
          {post.artists?.map((artist) => (
            <button
              key={`artist-${artist.url || artist.name}`}
              type="button"
              data-entity-chip="artist"
              onClick={(e) => {
                if (onOpenEntity) onOpenEntity(artist, sourcePlatform, e.currentTarget);
                else if (artist.url) onOpenProfile?.(artist.url, e.currentTarget);
              }}
              className="tl-entity-chip"
            >
              {artist.name}
            </button>
          ))}
          {post.channels?.map((channel) => (
            <button
              key={`channel-${channel.url || channel.name}`}
              type="button"
              data-entity-chip="channel"
              onClick={(e) => {
                if (onOpenEntity) onOpenEntity(channel, sourcePlatform, e.currentTarget);
                else if (channel.url) onOpenProfile?.(channel.url, e.currentTarget);
              }}
              className="tl-tag-chip hover:border-[var(--tl-accent-border)] hover:text-[var(--tl-text-primary)]"
            >
              {channel.name}
            </button>
          ))}
          {post.releaseSpecs?.slice(0, 4).map((spec) => (
            <span key={`spec-${spec}`} className="tl-tag-chip font-mono">
              {spec}
            </span>
          ))}
        </div>
      )}
      {Array.isArray(post.releaseLinks) && post.releaseLinks.length > 0 && (
        <div className="tl-tags-strip">
          {post.releaseLinks.slice(0, 6).map((link, idx) => (
            <a
              key={`${link.url}-${idx}`}
              href={link.url}
              target="_blank"
              rel="noopener noreferrer"
              className="tl-release-mirror-chip"
            >
              <ExternalLink className="h-3 w-3 shrink-0" aria-hidden />
              <span>{link.label || link.host || (isEn ? 'Mirror' : 'Link')}</span>
            </a>
          ))}
        </div>
      )}
      {sourceCaps.supportsThreadReader && onOpenThread && (post.originalUrl || post.albumUrl) && !(effectiveAlbumPhotos.length === 0 && !sourceCaps.supportsNativePlayback) && (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <button
            type="button"
            data-open-thread-reader
            onClick={() => onOpenThread(post)}
            className="tl-entity-chip"
          >
            {isEn ? 'Read full thread' : 'Ler tópico completo'}
          </button>
        </div>
      )}
      {Array.isArray(post.categories) && post.categories.length > 0 && (
        <div className="tl-tags-strip" data-category-strip>
          {post.categories.slice(0, 4).map((cat, idx) => (
            <button
              key={`cat-${cat.name}-${idx}`}
              type="button"
              data-category-chip={cat.name}
              onClick={() => {
                if (cat.url && onOpenEntity) {
                  onOpenEntity({ name: cat.name, url: cat.url, kind: 'category' });
                } else {
                  onSelectSubfilter?.(cat.name);
                }
              }}
              className="tl-category-chip"
            >
              {cat.name}
            </button>
          ))}
        </div>
      )}
      {Array.isArray(post.tags) && post.tags.length > 0 && (
        <div className="tl-tags-strip">
          {post.tags.slice(0, 6).map((rawTag, idx) => {
            const tagLabel = typeof rawTag === 'string'
              ? rawTag.trim()
              : String((rawTag as unknown as { name?: string })?.name || '').trim();
            if (!tagLabel) return null;
            const tagUrl = typeof rawTag === 'object' && rawTag !== null
              ? (rawTag as unknown as { url?: string }).url
              : post.tagEntities?.find((e) => e.name.toLowerCase() === tagLabel.toLowerCase())?.url;
            return (
              <button
                key={`${tagLabel}-${idx}`}
                type="button"
                onClick={() => {
                  if (tagUrl && onOpenEntity) {
                    onOpenEntity({ name: tagLabel, url: tagUrl, kind: 'tag' });
                  } else {
                    onSelectSubfilter?.(tagLabel);
                  }
                }}
                className="tl-tag-chip hover:border-[var(--tl-accent-border)] hover:text-[var(--tl-text-primary)]"
              >
                #{tagLabel}
              </button>
            );
          })}
        </div>
      )}
      {isSocial && <TimelineSocialMetricsRow
        metrics={{ likes: typeof post.likes === 'number' && Number.isSafeInteger(post.likes) && post.likes >= 0 ? post.likes : null, ...post.metrics }}
        isEn={isEn} />}

      {/* Barra de Ações Adaptativa por Plataforma (Híbrida Viva Minimalista Ghost) */}
      <div className={`tl-post-footer tl-post-actions-ghost tl-post-native-actions tl-post-footer--${sourcePlatform || 'generic'}`} data-footer-platform={sourcePlatform || 'generic'} data-tl-wave-host="true">
        <div className="tl-post-actions-primary flex items-center gap-1.5">
          {sourcePlatform === 'x' ? (
            <>
              {/* X: Responder / Comentários */}
              <span className="tl-slot-wrap">
              <button
                type="button"
                onClick={() => onOpenComments(post.id)}
                className="tl-action-btn tl-action-btn--reply tl-btn-3d text-[var(--tl-text-muted)] hover:text-sky-400"
                title={isEn ? 'View replies & comments' : 'Ver respostas e comentários'}
                aria-label={isEn ? 'View comments' : 'Ver comentários'}
              >
                <span className="tl-btn-shell"><span className="tl-btn-face-3d"><span className="tl-btn-icon-upright">
                <MessageSquare className="w-4 h-4" />
                </span>
                {post.metrics?.replies != null && (
                  <span className="text-[11px] font-mono">{post.metrics.replies}</span>
                )}
                </span></span>
              </button>
              </span>

              {/* X Exclusivo: Repost / Retweet */}
              <span className="tl-slot-wrap">
              {post.originalUrl ? (
                <a
                  href={post.originalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-x-repost-action
                  className="tl-action-btn tl-action-btn--repost tl-tier1 inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-lg px-2 text-[var(--tl-text-muted)] hover:bg-emerald-500/10 hover:text-emerald-400"
                  title={isEn ? 'Repost / Quote on X' : 'Republicar / Retweetar no X'}
                  aria-label={isEn ? 'Repost on X' : 'Republicar no X'}
                >
                  <Repeat2 className="w-4 h-4" />
                  {post.metrics?.reposts != null && (
                    <span className="text-[11px] font-mono">{post.metrics.reposts}</span>
                  )}
                </a>
              ) : (
                <button
                  type="button"
                  data-x-repost-action
                  onClick={handleShare}
                  className="tl-action-btn tl-action-btn--repost tl-btn-3d text-[var(--tl-text-muted)] hover:text-emerald-400"
                  title={isEn ? 'Copy link to repost' : 'Copiar link para republicar'}
                  aria-label={isEn ? 'Copy link to repost' : 'Copiar link para republicar'}
                >
                  <span className="tl-btn-shell"><span className="tl-btn-face-3d"><span className="tl-btn-icon-upright">
                  <Repeat2 className="w-4 h-4" />
                  </span>
                  {post.metrics?.reposts != null && (
                    <span className="text-[11px] font-mono">{post.metrics.reposts}</span>
                  )}
                  </span></span>
                </button>
              )}
              </span>

              {/* X: Curtir */}
              <span className="tl-slot-wrap">
              <button
                type="button"
                onClick={(e) => {
                  const nextLiked = !isLiked;
                  toggleLike(post.id, post);
                  playTimelineUiSound('heart', nextLiked);
                  if (nextLiked) {
                    spawnTimelineHeartHalo(e.currentTarget);
                    emitTimelineContagiousWave(e.currentTarget, 'love');
                  }
                }}
                className={`tl-action-btn tl-action-btn--like tl-btn-3d ${
                  isLiked ? 'text-rose-500 fill-rose-500' : 'text-[var(--tl-text-muted)] hover:text-rose-400'
                }`}
                title={isLiked ? (isEn ? 'Remove local like mark' : 'Remover marcação local de curtida') : isEn ? 'Mark as liked on this device' : 'Marcar curtida neste dispositivo'}
                aria-label={isLiked ? (isEn ? 'Remove local like mark' : 'Remover marcação local de curtida') : isEn ? 'Mark as liked on this device' : 'Marcar curtida neste dispositivo'}
                aria-pressed={isLiked}
              >
                <span className="tl-btn-shell"><span className="tl-btn-face-3d">
                  <span className="tl-btn-icon-upright">
                    <span className="tl-morph-box">
                      <span className="tl-morph-layer" data-on={!isLiked ? 'true' : 'false'}>
                        <Heart className="w-4 h-4" />
                      </span>
                      <span className="tl-morph-layer" data-on={isLiked ? 'true' : 'false'}>
                        <Heart className={`w-4 h-4 fill-rose-500 text-rose-500${disableMotion ? '' : ' heart-pop'}`} />
                      </span>
                    </span>
                  </span>
                  {(post.metrics?.likes != null || typeof post.likes === 'number') && (
                    <span className="text-[11px] font-mono">{post.metrics?.likes ?? post.likes}</span>
                  )}
                </span></span>
              </button>
              </span>

              {/* X: Visualizações */}
              {(post.metrics?.views != null || post.views) && (
                <span className="tl-x-views-pill hidden sm:inline-flex items-center gap-1 px-2 py-1 text-[11px] font-mono text-[var(--tl-text-muted)]" title={isEn ? 'Views on X' : 'Visualizações no X'}>
                  <BarChart2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{post.metrics?.views ?? post.views}</span>
                </span>
              )}
            </>
          ) : (
            <>
              {/* Curtir (Instagram / YouTube / Catálogos) */}
              <span className="tl-slot-wrap">
              <button
                type="button"
                onClick={(e) => {
                  const nextLiked = !isLiked;
                  toggleLike(post.id, post);
                  playTimelineUiSound('heart', nextLiked);
                  if (nextLiked) {
                    spawnTimelineHeartHalo(e.currentTarget);
                    emitTimelineContagiousWave(e.currentTarget, 'love');
                  }
                }}
                className={`tl-action-btn tl-action-btn--like tl-btn-3d ${
                  isLiked ? 'text-rose-500 fill-rose-500' : 'text-[var(--tl-text-muted)] hover:text-rose-400'
                }`}
                title={isLiked ? (isEn ? 'Remove local like mark' : 'Remover marcação local de curtida') : isEn ? 'Mark as liked on this device' : 'Marcar curtida neste dispositivo'}
                aria-label={isLiked ? (isEn ? 'Remove local like mark' : 'Remover marcação local de curtida') : isEn ? 'Mark as liked on this device' : 'Marcar curtida neste dispositivo'}
                aria-pressed={isLiked}
              >
                <span className="tl-btn-shell"><span className="tl-btn-face-3d">
                  <span className="tl-btn-icon-upright">
                    <span className="tl-morph-box">
                      <span className="tl-morph-layer" data-on={!isLiked ? 'true' : 'false'}>
                        <Heart className="w-4 h-4" />
                      </span>
                      <span className="tl-morph-layer" data-on={isLiked ? 'true' : 'false'}>
                        <Heart className={`w-4 h-4 fill-rose-500 text-rose-500${disableMotion ? '' : ' heart-pop'}`} />
                      </span>
                    </span>
                  </span>
                  {!isSocial && sourceCaps.supportsSourceLikes && <span data-source-like-count className="text-[11px] font-mono" title={sourceLikeCount == null ? engagementMessage || unknownCountLabel : undefined}>
                    {engagementLoading && sourceLikeCount == null
                      ? <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin motion-reduce:animate-none" />
                      : sourceLikeCount ?? '—'}
                  </span>}
                </span></span>
              </button>
              </span>

              {/* Comentários */}
              {sourceCaps.supportsComments && (
                <span className="tl-slot-wrap">
                <button
                  type="button"
                  onClick={() => onOpenComments(post.id)}
                  className="tl-action-btn tl-action-btn--comment tl-btn-3d text-[var(--tl-text-muted)] hover:text-[var(--tl-accent-text)] active:text-[var(--tl-accent-text-strong)]"
                  title={isEn ? 'View comments' : 'Ver comentários'}
                  aria-label={isEn ? 'View comments' : 'Ver comentários'}
                >
                  <span className="tl-btn-shell"><span className="tl-btn-face-3d"><span className="tl-btn-icon-upright">
                  <MessageSquare className="w-4 h-4" />
                  </span>
                  {!isSocial && <span data-source-comment-count className="text-[11px] font-mono" title={sourceCommentCount == null ? engagementMessage || unknownCountLabel : undefined}>
                    {engagementLoading && sourceCommentCount == null
                      ? <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin motion-reduce:animate-none" />
                      : sourceCommentCount ?? '—'}
                  </span>}
                  </span></span>
                </button>
                </span>
              )}

              {/* Instagram: Ícone de Compartilhar fica no grupo primário à esquerda */}
              {sourcePlatform === 'instagram' && (
                <span className="tl-slot-wrap">
                <button
                  type="button"
                  onClick={handleShare}
                  className="tl-action-btn tl-action-btn--share tl-btn-3d text-[var(--tl-text-muted)] hover:text-[var(--tl-text-primary)] active:text-[var(--tl-text-primary)]"
                  title={isEn ? 'Share post' : 'Compartilhar post'}
                  aria-label={isEn ? 'Share post' : 'Compartilhar post'}
                >
                  <span className="tl-btn-shell"><span className="tl-btn-face-3d"><span className="tl-btn-icon-upright">
                  <Share2 className="w-4 h-4" />
                  </span></span></span>
                </button>
                </span>
              )}
            </>
          )}
        </div>

        {/* Salvar, Favoritar e Compartilhar */}
        <div className="tl-post-actions-secondary flex items-center gap-1.5">
          {/* Favoritar */}
          <span className="tl-slot-wrap">
          <button
            type="button"
            onClick={(e) => {
              const nextFav = !isFav;
              toggleFavorite(post.id, post);
              playTimelineUiSound('save', nextFav);
              if (nextFav) emitTimelineContagiousWave(e.currentTarget, 'save');
            }}
            className={`tl-btn-3d ${
              isFav ? 'text-[var(--tl-accent-text)] fill-current' : 'text-[var(--tl-text-muted)] hover:text-[var(--tl-accent-text)]'
            }`}
            title={isEn ? 'Favorite post' : 'Favoritar post'}
            aria-label={isEn ? 'Favorite post' : 'Favoritar post'}
            aria-pressed={isFav}
          >
            <span className="tl-btn-shell"><span className="tl-btn-face-3d"><span className="tl-btn-icon-upright">
              <span className="tl-morph-box">
                <span className="tl-morph-layer" data-on={!isFav ? 'true' : 'false'}>
                  <Bookmark className="w-4 h-4" />
                </span>
                <span className="tl-morph-layer" data-on={isFav ? 'true' : 'false'}>
                  <Bookmark className={`w-4 h-4 fill-current${disableMotion ? '' : ' bookmark-boing'}`} />
                </span>
              </span>
            </span></span></span>
          </button>
          </span>

          {/* Salvar na Biblioteca */}
          {post.type === 'video' && sourceCaps.supportsNativePlayback && <span className="tl-slot-wrap"><button
            ref={saveButtonRef}
            type="button"
            onClick={() => {
              playTimelineUiSound('save', true);
              handleSaveVideo();
            }}
            disabled={isSavingVideo}
            className={`tl-btn-3d ${
              savedVideo ? 'text-blue-400 fill-blue-400' : 'text-[var(--tl-text-muted)] hover:text-blue-400'
            }`}
            title={isSavingVideo ? (isEn ? 'Saving video…' : 'Salvando vídeo…') : savedVideo ? (isEn ? `Saved in ${savedVideo.folder}` : `Salvo em ${savedVideo.folder}`) : (isEn ? 'Save to video gallery' : 'Salvar na galeria de vídeos')}
            aria-label={isSavingVideo ? (isEn ? 'Saving video…' : 'Salvando vídeo…') : savedVideo ? (isEn ? `Saved in ${savedVideo.folder}` : `Salvo em ${savedVideo.folder}`) : (isEn ? 'Save to video gallery' : 'Salvar na galeria de vídeos')}
            aria-busy={isSavingVideo}
          >
            <span className="tl-btn-shell"><span className="tl-btn-face-3d"><span className="tl-btn-icon-upright">
            <span className="timeline-save-icon" data-saved={Boolean(savedVideo)} data-animate={saveConfirmedMotion && !disableMotion}>
              <Save aria-hidden="true" className="timeline-save-disk w-4 h-4" />
              <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" onAnimationEnd={() => setSaveConfirmedMotion(false)} className={`timeline-save-happy w-4 h-4 ${saveConfirmedMotion && !disableMotion ? 'bookmark-boing' : ''}`}><path d="M3 6.5a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /><path d="M8 12.5h.01M15 12.5h.01M8.5 16c.9 1.4 4.1 1.4 5 0M16.5 9.5l1 1 2-2" /></svg>
            </span>
            </span></span></span>
          </button></span>}

          {/* Adicionar à Playlist */}
          {post.type !== 'text' && sourceCaps.supportsPlaylists && <span className="tl-slot-wrap"><button
            type="button"
            data-post-playlist
            onClick={() => {
              const item = normalizeTimelinePostToLibraryItem(post);
              if (item) openPlaylistModal(item);
            }}
            className="tl-btn-3d text-[var(--tl-text-muted)] hover:text-[var(--tl-accent-text)] active:text-[var(--tl-accent-text-strong)]"
            title={isEn ? 'Add to playlist' : 'Adicionar à playlist'}
            aria-label={isEn ? 'Add to playlist' : 'Adicionar à playlist'}
          >
            <span className="tl-btn-shell"><span className="tl-btn-face-3d"><span className="tl-btn-icon-upright">
            <ListPlus className="w-4 h-4" />
            </span></span></span>
          </button></span>}

          {/* Compartilhar (exceto quando já renderizado à esquerda no Instagram) */}
          {sourcePlatform !== 'instagram' && (
            <span className="tl-slot-wrap">
            <button
              type="button"
              onClick={handleShare}
              className="tl-btn-3d text-[var(--tl-text-muted)] hover:text-[var(--tl-text-primary)] active:text-[var(--tl-text-primary)]"
              title={isEn ? 'Share post' : 'Compartilhar post'}
              aria-label={isEn ? 'Share post' : 'Compartilhar post'}
            >
              <span className="tl-btn-shell"><span className="tl-btn-face-3d"><span className="tl-btn-icon-upright">
              <Share2 className="w-4 h-4" />
              </span></span></span>
            </button>
            </span>
          )}

          {/* Atalho Direto para o Post no X quando for fonte X */}
          {sourcePlatform === 'x' && post.originalUrl && (
            <a
              href={post.originalUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-9 items-center gap-1 rounded-lg px-2 text-[11px] font-semibold text-[var(--tl-text-secondary)] hover:bg-[var(--tl-surface-hover)] hover:text-[var(--tl-text-primary)]"
              title={isEn ? 'Open on X' : 'Abrir no X'}
            >
              <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">{isEn ? 'Open on X' : 'Abrir no X'}</span>
            </a>
          )}
        </div>
      </div>
      {saveFeedback && <div ref={saveFeedbackRef} role="status" aria-live="polite" aria-atomic="true" data-timeline-save-status={saveFeedback.kind} data-closing={closingSaveFeedback || undefined}
        className={`mt-2 flex items-center gap-2 rounded-xl px-3 py-2 text-xs ${disableMotion ? '' : 'watch-artist-chip-enter'} ${saveFeedback.kind === 'error' ? 'bg-rose-500/10 text-[var(--tl-text-primary)]' : 'bg-[var(--tl-accent-soft)] text-[var(--tl-accent-text)]'}`}>
        {saveFeedback.kind === 'error' ? <AlertCircle aria-hidden="true" className="h-4 w-4 shrink-0" /> : saveFeedback.kind === 'saving' ? <Save aria-hidden="true" className="h-4 w-4 shrink-0" /> : <Check aria-hidden="true" className="h-4 w-4 shrink-0" />}
        <span className="min-w-0 flex-1 break-words">{saveFeedback.kind === 'saving' ? (isEn ? 'Saving to video gallery…' : 'Salvando na galeria de vídeos…')
          : saveFeedback.kind === 'saved' ? (isEn ? `Saved in ${saveFeedback.folder}` : `Salvo em ${saveFeedback.folder}`)
          : saveFeedback.kind === 'already' ? (isEn ? `Already saved in ${saveFeedback.folder}` : `Já salvo em ${saveFeedback.folder}`)
          : saveFeedback.code === 'unsupported' ? (isEn ? 'Saving from this source is not supported yet.' : 'Ainda não é possível salvar desta fonte.')
          : saveFeedback.code === 'unresolved' ? (isEn ? 'Could not find a video stream with audio.' : 'Não foi possível obter uma transmissão com áudio.')
          : saveFeedback.code === 'missing_source' ? (isEn ? 'The original video or profile address is unavailable.' : 'O endereço original do vídeo ou perfil não está disponível.')
          : (isEn ? 'Could not confirm the save. Check your connection and try again.' : 'Não foi possível confirmar o salvamento. Verifique a conexão e tente novamente.')}</span>
        {saveFeedback.kind === 'error' && <button type="button" onClick={handleSaveVideo} className="shrink-0 font-semibold underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-hover)]">{isEn ? 'Retry' : 'Tentar novamente'}</button>}
        {saveFeedback.kind !== 'saving' && <button type="button" onClick={closeSaveFeedback} disabled={closingSaveFeedback} aria-label={isEn ? 'Dismiss save message' : 'Fechar mensagem de salvamento'} className="shrink-0 rounded p-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-hover)]"><X aria-hidden="true" className="h-3.5 w-3.5" /></button>}
      </div>}
      <div role="status" aria-live="polite" aria-atomic="true" data-source-count-status={engagementState.status} className={engagementState.status === 'error' ? 'flex flex-wrap items-center gap-2 text-[11px] text-[var(--tl-text-muted)]' : 'sr-only'}>
        <span>{engagementMessage}</span>
        {engagementState.status === 'error' && (
          <button type="button" onClick={engagementState.retry} className="rounded px-1.5 py-1 text-[var(--tl-accent-text)] hover:text-[var(--tl-accent-text-strong)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-hover)]">
            {isEn ? 'Retry counts' : 'Tentar contagens novamente'}
          </button>
        )}
      </div>
      </>}
      {!watchPresentation && isCinemaCard && (
        <div
          className={`tl-post-footer tl-post-actions-ghost tl-cinema-footer tl-post-footer--${sourcePlatform || 'generic'}`}
          data-footer-platform={sourcePlatform || 'generic'}
          data-tl-wave-host="true"
        >
          <div className="flex items-center gap-1">
            <span className="tl-slot-wrap">
              <button
                type="button"
                onClick={(e) => {
                  const nextLiked = !isLiked;
                  toggleLike(post.id, post);
                  playTimelineUiSound('heart', nextLiked);
                  if (nextLiked) {
                    spawnTimelineHeartHalo(e.currentTarget);
                    emitTimelineContagiousWave(e.currentTarget, 'love');
                  }
                }}
                className={`tl-action-btn tl-action-btn--like tl-btn-3d ${
                  isLiked ? 'text-rose-500 fill-rose-500' : 'text-[var(--tl-text-muted)] hover:text-rose-400'
                }`}
                title={isLiked ? (isEn ? 'Remove local like mark' : 'Remover marcação local de curtida') : isEn ? 'Mark as liked on this device' : 'Marcar curtida neste dispositivo'}
                aria-label={isLiked ? (isEn ? 'Remove local like mark' : 'Remover marcação local de curtida') : isEn ? 'Mark as liked on this device' : 'Marcar curtida neste dispositivo'}
                aria-pressed={isLiked}
              >
                <span className="tl-btn-shell"><span className="tl-btn-face-3d">
                  <span className="tl-btn-icon-upright">
                    <span className="tl-morph-box">
                      <span className="tl-morph-layer" data-on={!isLiked ? 'true' : 'false'}>
                        <Heart className="w-4 h-4" />
                      </span>
                      <span className="tl-morph-layer" data-on={isLiked ? 'true' : 'false'}>
                        <Heart className={`w-4 h-4 fill-rose-500 text-rose-500${disableMotion ? '' : ' heart-pop'}`} />
                      </span>
                    </span>
                  </span>
                </span></span>
              </button>
            </span>

            <span className="tl-slot-wrap">
              <button
                type="button"
                onClick={(e) => {
                  const nextFav = !isFav;
                  toggleFavorite(post.id, post);
                  playTimelineUiSound('save', nextFav);
                  if (nextFav) emitTimelineContagiousWave(e.currentTarget, 'save');
                }}
                className={`tl-btn-3d ${
                  isFav ? 'text-[var(--tl-accent-text)] fill-current' : 'text-[var(--tl-text-muted)] hover:text-[var(--tl-accent-text)]'
                }`}
                title={isEn ? 'Favorite post' : 'Favoritar post'}
                aria-label={isEn ? 'Favorite post' : 'Favoritar post'}
                aria-pressed={isFav}
              >
                <span className="tl-btn-shell"><span className="tl-btn-face-3d"><span className="tl-btn-icon-upright">
                  <span className="tl-morph-box">
                    <span className="tl-morph-layer" data-on={!isFav ? 'true' : 'false'}>
                      <Bookmark className="w-4 h-4" />
                    </span>
                    <span className="tl-morph-layer" data-on={isFav ? 'true' : 'false'}>
                      <Bookmark className={`w-4 h-4 fill-current${disableMotion ? '' : ' bookmark-boing'}`} />
                    </span>
                  </span>
                </span></span></span>
              </button>
            </span>

            {sourceCaps.supportsComments ? (
              <span className="tl-slot-wrap">
                <button
                  type="button"
                  onClick={() => onOpenComments(post.id)}
                  className="tl-action-btn tl-action-btn--comment tl-btn-3d text-[var(--tl-text-muted)] hover:text-[var(--tl-accent-text)]"
                  title={isEn ? 'View comments' : 'Ver comentários'}
                  aria-label={isEn ? 'View comments' : 'Ver comentários'}
                >
                  <span className="tl-btn-shell"><span className="tl-btn-face-3d"><span className="tl-btn-icon-upright">
                    <MessageSquare className="w-4 h-4" />
                  </span></span></span>
                </button>
              </span>
            ) : (
              <span className="tl-slot-wrap">
                <button
                  type="button"
                  onClick={handleShare}
                  className="tl-btn-3d text-[var(--tl-text-muted)] hover:text-[var(--tl-text-primary)]"
                  title={isEn ? 'Share post' : 'Compartilhar post'}
                  aria-label={isEn ? 'Share post' : 'Compartilhar post'}
                >
                  <span className="tl-btn-shell"><span className="tl-btn-face-3d"><span className="tl-btn-icon-upright">
                    <Share2 className="w-4 h-4" />
                  </span></span></span>
                </button>
              </span>
            )}
          </div>
          {post.algoReason && post.algoReason.kind !== 'fresh' && algoReasonText && (
            <span className="truncate text-[11px] font-medium text-[var(--tl-text-muted)] px-1.5">
              {algoReasonText}
            </span>
          )}
        </div>
      )}
      {!watchPresentation && <span ref={saveOutlineRef} aria-hidden="true" className="timeline-save-outline" />}
    </article>
  );
};
