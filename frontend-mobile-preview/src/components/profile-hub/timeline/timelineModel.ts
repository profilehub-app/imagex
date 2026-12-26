import { getDuplicateSourceKey } from '../../../utils/duplicateSource';
import { resolveApiUrl } from '../../../services/apiBase';

import {
  getDynamicSourceLabel,
  getDynamicUrlHints,
  getSourceCapabilities,
  isDynamicCatalogCdnUrl,
  resolveDynamicSourceFromUrl,
} from './timelineSourceCapabilities';

export type TimelinePlatform =
  | 'youtube'
  | 'x'
  | 'pinterest'
  | 'imgur'
  | 'generic'
  | (string & {});

export interface TimelineVideoQuality {
  height: number;
  label: string;
  streamUrl: string;
  bitrate?: number;
  format_id?: string;
  ext?: string;
  vcodec?: string | null;
  codec_rank?: number;
}

export interface TimelineComment {
  author: string;
  handle?: string;
  avatar: string;
  time: string;
  likes: string;
  text: string;
  isAuthor?: boolean;
  hidden?: boolean;
  replies?: TimelineComment[];
}

export interface TimelineCreatorStats {
  videos?: number;
  posts?: number;
  albums?: number;
  gifs?: number;
  shorts?: number;
  likes?: string;
  subscribers?: string;
  followers?: string;
  views?: string;
  rating?: string;
  verified?: boolean;
}

export interface VideoPortalInfo {
  country?: string;
  languages?: string;
  joinedAt?: string;
  lastActive?: string;
  profileHits?: string;
  website?: string;
  ratingPercent?: string;
  ratingVotes?: number;
  totalPublicVideos?: number;
  totalPremiumVideos?: number;
  totalShorts?: number;
  hasShorts?: boolean;
  ajaxBaseUrl?: string;
  [key: string]: unknown;
}

export interface TimelinePlaylist {
  id: string;
  title: string;
  url: string;
  thumbnailUrl?: string;
  videoCount?: number;
  updatedAt?: string;
  videos?: TimelinePost[];
}

export type TimelineEntityKind = 'creator' | 'channel' | 'tag' | 'category' | 'subforum' | 'thread';

export interface TimelineEntityRef {
  name: string;
  url?: string;
  kind?: TimelineEntityKind | 'artist';
  count?: number;
  thumbnailUrl?: string;
  gender?: string;
}

export interface TimelineReleaseMirrorLink {
  host?: string;
  url: string;
  label?: string;
}

export type TimelineThreadKind = 'inline_album' | 'video_release' | 'download_pack' | 'artist_collection' | (string & {});

export interface TimelineCreator {
  id: string;
  name: string;
  handle: string;
  avatar: string;
  banner?: string;
  site?: TimelinePlatform | string;
  entityKind?: TimelineEntityKind;
  profileUrl: string;
  verified: boolean;
  stats: TimelineCreatorStats;
  bio?: string;
  playlists?: TimelinePlaylist[];
  relatedEntities?: TimelineEntityRef[];
  portalInfo?: VideoPortalInfo;
  featuredPerformers?: TimelineEntityRef[];
  affiliatedChannels?: TimelineEntityRef[];
  interests?: TimelineEntityRef[];
  supportsSort?: string[];
  activeSort?: string;
  profilePage?: number;
  profileHasMore?: boolean;
  profileNextPage?: number | null;
  profileNextPageUrl?: string | null;
}

export interface TimelinePhotoItem {
  id?: string;
  url: string;
  thumbnailUrl?: string;
  pageUrl?: string;
  sourcePage?: string;
  width?: number;
  height?: number;
  fileSizeBytes?: number;
  format?: string;
  isResolvedOriginal?: boolean;
  requiresProxy?: boolean;
  isAnimated?: boolean;
}

export interface TimelineReferencedPost {
  text?: string;
  creatorName?: string;
  creatorHandle?: string;
  originalUrl?: string;
  photos?: string[];
  thumbnailUrl?: string;
}

export interface TimelinePostRelation {
  kind: 'quote' | 'repost' | 'reply';
  post?: TimelineReferencedPost;
}

export interface TimelineSocialMetrics {
  likes?: number | null;
  replies?: number | null;
  reposts?: number | null;
  quotes?: number | null;
  views?: number | null;
  bookmarks?: number | null;
}

export interface TimelinePost {
  id: string;
  creatorId: string;
  creatorName: string;
  creatorHandle: string;
  creatorAvatar: string;
  creatorAttribution?: 'verified' | 'source_only';
  creatorVerified?: boolean;
  type: 'video' | 'photo_grid' | 'album' | 'gif' | 'playlist' | 'text';
  text?: string;
  relation?: TimelinePostRelation;
  metrics?: TimelineSocialMetrics;
  source?: string;
  sourcePage?: string;
  sourceAssociation?: 'profile_uploads' | 'profile_videos';
  streamResolverUrl?: string;
  youtubeId?: string;
  isShort?: boolean;
  description?: string;
  videoUrl?: string;
  originalUrl?: string;
  albumUrl?: string;
  playlistUrl?: string;
  playlistVideos?: TimelinePost[];
  videoCount?: number;
  masterHlsUrl?: string;
  previewVideoUrl?: string;
  qualities?: TimelineVideoQuality[];
  isOfflineLocal?: boolean;
  offlineVideoId?: string;
  thumbnail?: string;
  title: string;
  caption?: string;
  duration?: string;
  views?: string;
  resolution?: string;
  rating?: string;
  photos?: string[];
  photoItems?: TimelinePhotoItem[];
  photoCount?: number;
  tags?: string[];
  tagEntities?: TimelineEntityRef[];
  categories?: TimelineEntityRef[];
  hosts?: string[];
  artists?: TimelineEntityRef[];
  channels?: TimelineEntityRef[];
  releaseLinks?: TimelineReleaseMirrorLink[];
  releaseSpecs?: string[];
  threadKind?: TimelineThreadKind;
  boardName?: string;
  boardUrl?: string;
  needsEnrichment?: boolean;
  totalPages?: number;
  replyCount?: number;
  mediaType?: string;
  previewHdUrl?: string;
  comments: TimelineComment[];
  likes: number | null;
  liked?: boolean;
  favorited?: boolean;
  saved?: boolean;
  algoScore?: number;
  algoReason?: { kind: 'creator' | 'topic' | 'related' | 'explore' | 'fresh'; label?: string };
  date: string;
  // When a source-relative label was actually observed. It is not an upload date.
  dateObservedAt?: string;
  publicationDateRaw?: string;
  publicationDatePrecision?: 'day' | 'exact' | 'approx_relative';
  // Client-side immutable discovery timestamp (ms) used only for ranking, never shown as upload date.
  firstSeenAt?: number;
  // True only when discovered as a new item during a subsequent default recent refresh.
  isIncrementalDiscovery?: boolean;
  // 0-based ordinal position within its media section on the creator's source page.
  sourceOrdinal?: number;
}

export interface TimelineDataPayload {
  creators: TimelineCreator[];
  posts: TimelinePost[];
  comments?: Record<string, TimelineComment[]>;
}

/** Legacy saved media contributes identity only, never visible social content. */
export type TimelineSourceIdentityHint = Pick<TimelinePost, 'id' | 'creatorId' | 'type' | 'originalUrl' | 'albumUrl'>;

/** Validate saved JSON at the boundary before components can search/render it. */
export function isTimelineDataPayload(value: unknown): value is TimelineDataPayload {
  const record = (item: unknown): item is Record<string, unknown> =>
    !!item && typeof item === 'object' && !Array.isArray(item);
  const strings = (item: Record<string, unknown>, keys: string[]) =>
    keys.every(key => item[key] === undefined || typeof item[key] === 'string');
  const requiredStrings = (item: Record<string, unknown>, keys: string[]) =>
    keys.every(key => typeof item[key] === 'string');
  const isComment = (comment: unknown, depth = 0): boolean => depth < 6 && record(comment)
    && requiredStrings(comment, ['text'])
    && strings(comment, ['author', 'authorName', 'handle', 'avatar', 'time'])
    && (comment.likes === undefined || typeof comment.likes === 'string' || (typeof comment.likes === 'number' && Number.isFinite(comment.likes)))
    && (comment.isAuthor === undefined || typeof comment.isAuthor === 'boolean')
    && (comment.hidden === undefined || typeof comment.hidden === 'boolean')
    && (comment.replies === undefined || (Array.isArray(comment.replies) && comment.replies.every(reply => isComment(reply, depth + 1))));
  const isQuality = (q: unknown): boolean => record(q)
    && typeof q.height === 'number' && Number.isFinite(q.height)
    && typeof q.label === 'string' && typeof q.streamUrl === 'string'
    && strings(q, ['format_id', 'ext'])
    && (q.vcodec === undefined || q.vcodec === null || typeof q.vcodec === 'string')
    && (q.codec_rank === undefined || (typeof q.codec_rank === 'number' && Number.isFinite(q.codec_rank)))
    && (q.bitrate === undefined || (typeof q.bitrate === 'number' && Number.isFinite(q.bitrate)));
  const isRelation = (rel: unknown) => record(rel)
    && (rel.kind === 'quote' || rel.kind === 'repost' || rel.kind === 'reply')
    && (rel.post === undefined || (record(rel.post)
      && strings(rel.post, ['text', 'creatorName', 'creatorHandle', 'originalUrl', 'thumbnailUrl'])
      && (rel.post.photos === undefined || (Array.isArray(rel.post.photos) && rel.post.photos.every(url => typeof url === 'string')))));
  const isMetric = (value: unknown) => value === undefined || value === null
    || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
  const isMetrics = (value: unknown) => record(value)
    && ['likes', 'replies', 'reposts', 'quotes', 'views'].every(key => isMetric(value[key]));
  const postTypes: ReadonlySet<string> = new Set(['video', 'photo_grid', 'album', 'gif', 'playlist', 'text']);
  const isPost = (item: unknown, depth = 0): boolean => depth < 4 && record(item)
    && requiredStrings(item, ['id', 'creatorId', 'creatorName', 'creatorHandle', 'creatorAvatar', 'title', 'type'])
    && typeof item.type === 'string' && postTypes.has(item.type)
    && strings(item, [
      'caption', 'text', 'source', 'sourcePage', 'streamResolverUrl', 'youtubeId',
      'videoUrl', 'originalUrl', 'albumUrl', 'playlistUrl', 'masterHlsUrl',
      'previewVideoUrl', 'thumbnail', 'duration', 'views', 'resolution',
      'date', 'dateObservedAt', 'publicationDateRaw',
    ])
    && (item.relation === undefined || isRelation(item.relation))
    && (item.metrics === undefined || isMetrics(item.metrics))
    && (item.publicationDatePrecision === undefined || item.publicationDatePrecision === 'day' || item.publicationDatePrecision === 'exact' || item.publicationDatePrecision === 'approx_relative')
    && (item.firstSeenAt === undefined || (typeof item.firstSeenAt === 'number' && Number.isFinite(item.firstSeenAt)))
    && (item.isIncrementalDiscovery === undefined || typeof item.isIncrementalDiscovery === 'boolean')
    && (item.sourceOrdinal === undefined || (typeof item.sourceOrdinal === 'number' && Number.isFinite(item.sourceOrdinal) && item.sourceOrdinal >= 0))
    && (item.qualities === undefined || (Array.isArray(item.qualities) && item.qualities.every(isQuality)))
    && (item.playlistVideos === undefined || (Array.isArray(item.playlistVideos) && item.playlistVideos.every(sub => isPost(sub, depth + 1))))
    && (item.comments === undefined || (Array.isArray(item.comments) && item.comments.every(comment => isComment(comment))))
    && (item.photos === undefined || (Array.isArray(item.photos) && item.photos.every(url => typeof url === 'string')))
    && (item.photoItems === undefined || (Array.isArray(item.photoItems) && item.photoItems.every(photo => record(photo)
      && requiredStrings(photo, ['url']) && strings(photo, ['thumbnailUrl', 'pageUrl', 'sourcePage']))));
  const playlists = (items: unknown) => items === undefined || (Array.isArray(items) && items.every(item =>
    record(item) && requiredStrings(item, ['id', 'title', 'url'])
    && strings(item, ['thumbnailUrl', 'updatedAt'])
    && (item.videos === undefined || (Array.isArray(item.videos) && item.videos.every(video => isPost(video))))));
  if (!record(value) || !Array.isArray(value.creators) || !Array.isArray(value.posts)) return false;
  return value.creators.every(item => record(item)
    && requiredStrings(item, ['id', 'name', 'handle', 'avatar', 'profileUrl'])
    && strings(item, ['bio', 'site']) && playlists(item.playlists))
    && value.posts.every(post => isPost(post));
}

export interface TimelineLightboxState {
  isOpen: boolean;
  images: string[];
  items?: TimelinePhotoItem[];
  currentIndex: number;
  title: string;
  albumUrl?: string;
  isLoadingAlbum?: boolean;
  albumPage?: number;
  albumTotalPages?: number;
  albumHasMore?: boolean;
  albumNextPageUrl?: string | null;
  isLoadingMoreAlbumPages?: boolean;
}

export interface TimelineAutoplayState {
  isPlaying: boolean;
  isAutoplayPreview: boolean;
  hasUserClickedVideo: boolean;
  showControls: boolean;
  isMuted: boolean;
}

export type TimelineAutoplayEvent =
  | 'hover_enter'
  | 'hover_leave'
  | 'viewport_enter'
  | 'viewport_leave'
  | 'video_click'
  | 'toggle_mute'
  | 'pause_external';

export function createInitialAutoplayState(): TimelineAutoplayState {
  return {
    isPlaying: false,
    isAutoplayPreview: false,
    hasUserClickedVideo: false,
    showControls: false,
    isMuted: true,
  };
}

export function computeAutoplayTransition(
  state: TimelineAutoplayState,
  event: TimelineAutoplayEvent
): TimelineAutoplayState {
  switch (event) {
    case 'hover_enter': {
      if (state.hasUserClickedVideo) {
        return state;
      }
      return {
        ...state,
        isPlaying: true,
        isAutoplayPreview: true,
        showControls: false,
        isMuted: true,
      };
    }
    case 'hover_leave': {
      if (state.hasUserClickedVideo) {
        return state;
      }
      return {
        ...state,
        isPlaying: false,
        isAutoplayPreview: false,
        showControls: false,
      };
    }
    case 'viewport_enter': {
      if (state.hasUserClickedVideo && state.isPlaying) {
        return state;
      }
      return {
        ...state,
        isPlaying: true,
        isAutoplayPreview: !state.hasUserClickedVideo,
        showControls: state.hasUserClickedVideo ? state.showControls : false,
        isMuted: state.hasUserClickedVideo ? state.isMuted : true,
      };
    }
    case 'viewport_leave': {
      return {
        isPlaying: false,
        isAutoplayPreview: false,
        hasUserClickedVideo: false,
        showControls: false,
        isMuted: true,
      };
    }
    case 'video_click': {
      // First click on video (either from idle or while autoplaying on hover/scroll):
      // reveals player controls, ensures video is playing, and keeps muted until user clicks volume
      if (!state.hasUserClickedVideo || !state.showControls) {
        return {
          ...state,
          isPlaying: true,
          isAutoplayPreview: false,
          hasUserClickedVideo: true,
          showControls: true,
        };
      }
      // Subsequent clicks on video when controls are already open: toggle play/pause
      return {
        ...state,
        isPlaying: !state.isPlaying,
        isAutoplayPreview: false,
        hasUserClickedVideo: true,
        showControls: true,
      };
    }
    case 'toggle_mute': {
      return {
        ...state,
        isMuted: !state.isMuted,
      };
    }
    case 'pause_external': {
      return {
        ...state,
        isPlaying: false,
        isAutoplayPreview: false,
      };
    }
    default:
      return state;
  }
}

export function unwrapProxiedVideoUrl(rawUrl?: string): {
  innerUrl: string;
  referer?: string;
  height?: number;
} {
  if (!rawUrl) return { innerUrl: '' };
  let current = rawUrl.trim();
  let foundReferer: string | undefined;
  let foundHeight: number | undefined;
  let depth = 0;

  while (current.includes('/api/proxy-video-stream') && current.includes('url=') && depth < 5) {
    depth += 1;
    try {
      const qIndex = current.indexOf('?');
      if (qIndex === -1) break;
      const params = new URLSearchParams(current.slice(qIndex + 1));
      const nextUrl = params.get('url');
      const ref = params.get('referer');
      const h = params.get('height');
      if (ref && !foundReferer) foundReferer = ref;
      if (h && !foundHeight) {
        const parsedH = parseInt(h, 10);
        if (!Number.isNaN(parsedH) && parsedH > 0) foundHeight = parsedH;
      }
      if (!nextUrl) break;
      current = nextUrl;
    } catch {
      break;
    }
  }

  return {
    innerUrl: current,
    referer: foundReferer,
    height: foundHeight,
  };
}

/** Same-origin source-renewal endpoint, not a persisted CDN media URL. */
export function isTimelineGifStreamUrl(url?: string): boolean {
  return Boolean(url?.startsWith('/api/profile-hub/gif-stream?url='));
}

export function buildTimelineStreamUrl(
  rawUrl?: string,
  referer?: string,
  height?: number,
  youtubeId?: string
): string {
  // This application endpoint renews a GIF from its stable page, then delegates
  // Range/media transport to the existing proxy. Do not proxy the resolver itself.
  if (isTimelineGifStreamUrl(rawUrl)) return rawUrl!;
  const { innerUrl, referer: innerReferer, height: innerHeight } = unwrapProxiedVideoUrl(rawUrl);
  const canonicalYt = youtubeId ? `https://www.youtube.com/watch?v=${youtubeId}` : undefined;
  const targetUrl = innerUrl || canonicalYt || referer || '';
  if (!targetUrl) return '';

  if (targetUrl.startsWith('blob:') || targetUrl.startsWith('data:')) {
    return targetUrl;
  }

  const effectiveReferer = referer || innerReferer || canonicalYt || (targetUrl.startsWith('http') ? targetUrl : undefined);
  const effectiveHeight = height || innerHeight;

  let built = resolveApiUrl(`/api/proxy-video-stream?url=${encodeURIComponent(targetUrl)}${effectiveReferer ? `&referer=${encodeURIComponent(effectiveReferer)}` : ''}${effectiveHeight && effectiveHeight > 0 ? `&height=${effectiveHeight}` : ''}`);
  return built;
}

export function isHlsStreamUrl(streamUrl?: string, masterHlsUrl?: string): boolean {
  if (masterHlsUrl) return true;
  if (!streamUrl) return false;
  const { innerUrl } = unwrapProxiedVideoUrl(streamUrl);
  const checkTarget = (innerUrl || streamUrl).toLowerCase();
  const pathPart = checkTarget.split('?')[0];
  if (pathPart.endsWith('.ts') || pathPart.endsWith('.mp4') || pathPart.endsWith('.webm')) {
    return false;
  }
  return (
    checkTarget.includes('.m3u8') ||
    checkTarget.includes('/hls/') ||
    checkTarget.includes('/hls_variant/') ||
    checkTarget.includes('/hls_playlist/')
  );
}

export function isWatchPageOnlyUrl(url?: string): boolean {
  if (!url) return true;
  const { innerUrl } = unwrapProxiedVideoUrl(url);
  const clean = (innerUrl || url).toLowerCase();
  return (
    clean.includes('youtube.com/watch') ||
    clean.includes('youtu.be/') ||
    clean.includes('youtube.com/shorts/')
  );
}

export function isUnresolvedPageUrl(stream?: string, page?: string): boolean {
  if (!stream) return true;
  const target = unwrapProxiedVideoUrl(stream).innerUrl || stream;
  if (/^(?:blob:|data:)/i.test(target.trim())) return false;
  if (isWatchPageOnlyUrl(stream)) return true;
  if (!page) return false;
  try {
    const media = new URL(target);
    if (media.protocol === 'blob:' || media.protocol === 'data:') return false;
    const source = new URL(page);
    media.hash = '';
    source.hash = '';
    return media.href === source.href && !/\.(?:mp4|webm|m3u8|mov|m4v)(?:$|[?#])/i.test(media.pathname);
  } catch {
    return false;
  }
}

export function normalizeTimelineQualities(
  qualities?: TimelineVideoQuality[],
  referer?: string
): TimelineVideoQuality[] {
  if (!Array.isArray(qualities) || qualities.length === 0) return [];
  const byHeight = new Map<number, TimelineVideoQuality>();

  for (const q of qualities) {
    if (!q || typeof q.height !== 'number' || q.height <= 0 || !q.streamUrl) continue;
    // Skip placeholder YouTube watch page URLs masquerading as direct streams
    if (isWatchPageOnlyUrl(q.streamUrl)) continue;

    const label =
      q.label ||
      (q.height >= 2160
        ? '4K 2160p'
        : q.height >= 1440
          ? '2K 1440p'
          : q.height >= 720
            ? `${q.height}p HD`
            : `${q.height}p`);

    const proxied = buildTimelineStreamUrl(q.streamUrl, referer, q.height);
    if (!proxied) continue;

    const nextItem: TimelineVideoQuality = {
      ...q,
      label,
      streamUrl: proxied,
    };
    const existing = byHeight.get(q.height);
    if (!existing) {
      byHeight.set(q.height, nextItem);
    } else if (getStreamCodecCompatibilityRank(nextItem) > getStreamCodecCompatibilityRank(existing)) {
      byHeight.set(q.height, nextItem);
    }
  }

  return Array.from(byHeight.values()).sort((a, b) => b.height - a.height);
}

export function isAnimatedMediaUrl(url?: string): boolean {
  if (!url) return false;
  const { innerUrl } = unwrapProxiedVideoUrl(url);
  const clean = (innerUrl || url).split('?')[0].toLowerCase();
  return clean.endsWith('.gif') || clean.endsWith('.webm') || clean.endsWith('.mp4') || clean.endsWith('.gifv');
}

export function upgradePhotoUrlFast(url?: string): string {
  if (!url) return '';
  let upgraded = url.trim();
  // Generic CDN gallery thumbnail dimension suffix: _296x1000.jpg or _880x660.jpg -> .jpg
  if (/static-[^/]+-cdn\.[^/]+\/gallery\//i.test(upgraded)) {
    upgraded = upgraded.replace(/_\d+x\d+\.(jpe?g|png|webp|gif)(\?.*)?$/i, '.$1$2');
  }
  // Visual gallery catalog 300px/460px thumbnails -> 1280px originals
  if (/\/(?:300|460)\//i.test(upgraded) && (isDynamicCatalogCdnUrl(upgraded) || /^https?:\/\/cdni\.[^/]+\/(?:300|460)\//i.test(upgraded))) {
    upgraded = upgraded.replace(/\/(?:300|460)\//i, '/1280/');
  }
  return upgraded;
}

export function doesPostMatchCreator(post: TimelinePost, creator: TimelineCreator): boolean {
  if (!post || !creator) return false;
  if (post.creatorId === creator.id) return true;
  const cIdNorm = (creator.id || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const pIdNorm = (post.creatorId || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const cNameNorm = (creator.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const pNameNorm = (post.creatorName || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const cHandleNorm = (creator.handle || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const pHandleNorm = (post.creatorHandle || '').toLowerCase().replace(/[^a-z0-9]/g, '');

  if (cIdNorm && pIdNorm && cIdNorm === pIdNorm) return true;
  if (cNameNorm && pNameNorm && cNameNorm === pNameNorm) return true;
  if (cHandleNorm && pHandleNorm && cHandleNorm === pHandleNorm) return true;
  if (cIdNorm === 'asmongoldtv' && pIdNorm === 'asmontv') return true;
  return false;
}

export function extractPlaylistsFromScan(
  creator: TimelineCreator,
  scan: {
    canonical_playlists?: Array<any>;
    playlist_videos_map?: Record<string, Array<any>>;
  }
): TimelinePlaylist[] {
  if (!scan || !Array.isArray(scan.canonical_playlists) || scan.canonical_playlists.length === 0) {
    return creator.playlists || [];
  }
  const result: TimelinePlaylist[] = [];
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();

  // 1. Preserve existing creator playlists first (sanitizing any script artifacts)
  const indexByUrl = new Map<string, number>();
  for (const existingPl of creator.playlists || []) {
    const titleDirty = hasScriptArtifactText(existingPl.title);
    const thumbDirty = hasScriptArtifactText(existingPl.thumbnailUrl);
    const cleanedExisting = (titleDirty || thumbDirty)
      ? {
          ...existingPl,
          title: titleDirty ? (humanizeTitleFromUrl(existingPl.url) || `${creator.name} Playlist`) : existingPl.title,
          thumbnailUrl: thumbDirty
            ? (extractEmbeddedThumbUrl(existingPl.thumbnailUrl) || extractEmbeddedThumbUrl(existingPl.title) || creator.avatar)
            : (existingPl.thumbnailUrl || extractEmbeddedThumbUrl(existingPl.title) || creator.avatar),
        }
      : existingPl;
    if (cleanedExisting.url) indexByUrl.set(cleanedExisting.url.toLowerCase(), result.length);
    result.push(cleanedExisting);
    seenIds.add(cleanedExisting.id);
    if (cleanedExisting.url) seenUrls.add(cleanedExisting.url.toLowerCase());
  }

  // 2. Merge newly scanned playlists without duplicating existing ones, repairing stale/corrupted metadata
  for (const pl of scan.canonical_playlists) {
    const plUrl = (pl.url || '').toLowerCase();
    if (plUrl && seenUrls.has(plUrl)) {
      const idx = indexByUrl.get(plUrl);
      if (idx !== undefined) {
        const cur = result[idx];
        const freshTitle = pl.title && !hasScriptArtifactText(pl.title) ? pl.title : '';
        const freshThumb = pl.thumbnailUrl && !hasScriptArtifactText(pl.thumbnailUrl) ? pl.thumbnailUrl : '';
        const needsTitleRepair = !cur.title || hasScriptArtifactText(cur.title) || cur.title === `${creator.name} Playlist`;
        const needsThumbRepair = isBrokenOrEmptyThumb(cur.thumbnailUrl) || cur.thumbnailUrl === creator.avatar;
        if ((freshTitle && needsTitleRepair) || (freshThumb && needsThumbRepair)) {
          result[idx] = {
            ...cur,
            title: freshTitle && needsTitleRepair ? freshTitle : cur.title,
            thumbnailUrl: freshThumb && needsThumbRepair ? freshThumb : cur.thumbnailUrl,
          };
        }
      }
      continue;
    }
    const id = pl.id || `pl-${creator.id}-${result.length + 1}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    if (plUrl) seenUrls.add(plUrl);

    const title = pl.title || `${creator.name} Playlist`;
    const url = pl.url || '';
    const thumbnailUrl = pl.thumbnailUrl || creator.avatar;
    const count = typeof pl.videoCount === 'number' ? pl.videoCount : undefined;
    const updatedAt = pl.updatedAt || pl.lastAddedDate || '';

    const rawVideos = (scan.playlist_videos_map && scan.playlist_videos_map[id]) || pl.videos || [];
    const mappedVideos: TimelinePost[] = Array.isArray(rawVideos)
      ? rawVideos.map((v: any, vIdx: number) => {
          const vUrl = (v.originalUrl || v.pageUrl || v.url || '').trim();
          let ytId: string | undefined;
          if (vUrl.includes('youtube.com/watch') || vUrl.includes('youtu.be/')) {
            const m = vUrl.match(/[?&]v=([A-Za-z0-9_-]{11})/) || vUrl.match(/youtu\.be\/([A-Za-z0-9_-]{11})/);
            if (m) ytId = m[1];
          }
          const stream = buildTimelineStreamUrl(v.streamUrl || vUrl, vUrl, undefined, ytId);
          return {
            id: `pl-vid-${id}-${v.id || vIdx}`,
            creatorId: creator.id,
            creatorName: creator.name,
            creatorHandle: resolveCreatorHandle({
              handle: creator.handle,
              name: creator.name,
              profileUrl: creator.profileUrl,
            }),
            creatorAvatar: creator.avatar,
            creatorVerified: creator.verified,
            type: 'video' as const,
            source: creator.site || 'generic',
            youtubeId: ytId,
            videoUrl: stream,
            originalUrl: vUrl || undefined,
            previewVideoUrl: v.previewVideoUrl || v.previewClip || undefined,
            thumbnail: v.thumbnailUrl || creator.avatar,
            title: v.title || `${title} · ${vIdx + 1}`,
            duration: v.duration || undefined,
            views: v.views || v.subtitle || undefined,
            resolution: v.resolution || undefined,
            rating: v.rating || undefined,
            comments: [],
            likes: typeof v.likes === 'number' ? v.likes : null,
            date: v.timeAgo || v.uploadedAt || '',
          };
        })
      : [];

    result.push({
      id,
      title,
      url,
      thumbnailUrl,
      videoCount: count,
      updatedAt,
      videos: mappedVideos.length > 0 ? mappedVideos : undefined,
    });
  }

  return result;
}


const SCRIPT_ARTIFACT_RE = /(?:document\.write|xv\.thumbs|replaceThumbUrl|sfwthumb=|<img\b|<script\b|<picture\b)/i;
const EMBEDDED_THUMB_URL_RE = /(?:data-src|src|sfwthumb)\s*=\s*(?:\\?['"])((?:https?:)?\/\/[^'"\\\s<>]+?)(?:\\?['"])/gi;

export function hasScriptArtifactText(value?: string | null): boolean {
  if (!value) return false;
  return SCRIPT_ARTIFACT_RE.test(value);
}

export function extractEmbeddedThumbUrl(raw?: string | null): string {
  if (!raw) return '';
  EMBEDDED_THUMB_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EMBEDDED_THUMB_URL_RE.exec(raw)) !== null) {
    let url = (match[1] || '').trim();
    if (!url) continue;
    if (url.startsWith('//')) url = `https:${url}`;
    const low = url.toLowerCase();
    if (low.startsWith('data:image/gif') || low.includes('loading.gif') || low.includes('blank.gif') || low.includes('spacer.gif')) {
      continue;
    }
    return url;
  }
  return '';
}

export function humanizeTitleFromUrl(url?: string | null): string {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split('/').filter(Boolean);
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      const seg = decodeURIComponent(segments[i] || '').trim();
      if (!seg) continue;
      if (/^(?:video\.?[a-z0-9]+|\d+|watch|view_video\.php|videos|albums|playlists|photos)$/i.test(seg)) continue;
      const cleaned = seg.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (cleaned.length >= 3) {
        return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
      }
    }
  } catch { /* ignore malformed URL */ }
  return '';
}

function isBrokenOrEmptyThumb(thumb?: string | null): boolean {
  const val = (thumb || '').trim();
  if (!val) return true;
  if (hasScriptArtifactText(val)) return true;
  if (val.startsWith('data:image/gif')) return true;
  return false;
}

export function sanitizeTimelinePost(post: TimelinePost): TimelinePost {
  const rawTitle = post.title || '';
  const rawThumb = post.thumbnail || '';
  const titleCorrupted = hasScriptArtifactText(rawTitle);
  const thumbCorrupted = hasScriptArtifactText(rawThumb);
  if (!titleCorrupted && !thumbCorrupted) return post;

  let nextThumb = thumbCorrupted ? extractEmbeddedThumbUrl(rawThumb) : rawThumb;
  if (isBrokenOrEmptyThumb(nextThumb) && titleCorrupted) {
    const rescued = extractEmbeddedThumbUrl(rawTitle);
    if (rescued) nextThumb = rescued;
  }
  const nextTitle = titleCorrupted
    ? (humanizeTitleFromUrl(post.originalUrl || post.albumUrl) || post.creatorName || 'Video')
    : rawTitle;
  return {
    ...post,
    title: nextTitle,
    thumbnail: nextThumb,
  };
}

/** Stable source identity used by discovery and explicit offline imports. */
export function timelinePostSourceKey(url: string): string {
  let comparable = url.trim();
  try {
    const parts = new URL(comparable);
    if (/^(?:www\.|mobile\.)?(?:x\.com|twitter\.com)$/i.test(parts.hostname) && /^\/[^/]+\/status\/\d+(?:\/|$)/.test(parts.pathname)) {
      const id = parts.pathname.match(/\/status\/(\d+)/)?.[1];
      if (id) comparable = `https://x.com/i/status/${id}`;
    }
  } catch { /* keep the existing comparison for malformed or local strings */ }
  return getDuplicateSourceKey(comparable) || '';
}

export function mapScanResponseToTimelinePosts(
  creator: TimelineCreator,
  scan: {
    canonical_posts?: unknown[];
    canonical_videos?: Array<any>;
    canonical_albums?: Array<any>;
    canonical_gifs?: Array<any>;
    canonical_playlists?: Array<any>;
    playlist_videos_map?: Record<string, Array<any>>;
    source_checked_at?: string;
  },
  existingPosts: TimelinePost[] = [],
  identityHints: TimelineSourceIdentityHint[] = []
): TimelinePost[] {
  const creatorExisting = existingPosts.filter((p) => doesPostMatchCreator(p, creator));
  // Keep source order, preserve existing objects/IDs and retain older items
  // absent from a partial page. A repeated title does not identify a video.
  const result: TimelinePost[] = [];
  const seenUrls = new Set<string>();
  const retained = new Set<TimelinePost>();
  const existingByUrl = new Map<string, TimelinePost>();
  const sourceKey = timelinePostSourceKey;
  const hintedIds = new Map<string,string>();
  for (const hint of identityHints.filter(hint => hint.creatorId === creator.id)) {
    for (const url of [hint.originalUrl,hint.albumUrl]) {
      if (url) hintedIds.set(sourceKey(url),hint.id);
    }
  }
  const hintedId = (url: string, aliases: string[] = []) => [url,...aliases].map(sourceKey).map(key => hintedIds.get(key)).find(Boolean);
  for (const post of creatorExisting) {
    for (const url of [post.originalUrl, post.albumUrl]) {
      const key = url && sourceKey(url);
      if (key && !existingByUrl.has(key)) existingByUrl.set(key, post);
    }
  }
  const resolvedHandle = resolveCreatorHandle({
    handle: creator.handle,
    name: creator.name,
    profileUrl: creator.profileUrl,
  });
  const claimSource = (url: string, date = '', publicationDateRaw?: string, publicationDatePrecision?: 'day' | 'exact' | 'approx_relative', aliases: string[] = [], streamResolverUrl?: string, sectionOrdinal?: number, freshMeta?: { title?: string; thumbnail?: string; duration?: string; views?: string; resolution?: string }) => {
    const key = sourceKey(url);
    // Without source identity, discovery cannot safely add or deduplicate it.
    if (!key || seenUrls.has(key)) return false;
    seenUrls.add(key);
    // Alias equivalence comes from the source adapter, never generic URL edits.
    const existing = existingByUrl.get(key) || aliases.map(sourceKey).map(alias => existingByUrl.get(alias)).find(Boolean);
    if (existing) {
      const upgradeDay = publicationDatePrecision === 'day' &&
        (existing.publicationDatePrecision !== 'day' || existing.date !== date ||
         !existing.dateObservedAt || !Number.isFinite(Date.parse(existing.dateObservedAt)));
      const isExactIso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(date.trim());
      const upgradeExact = isExactIso &&
        (existing.date !== date || !existing.dateObservedAt || !Number.isFinite(Date.parse(existing.dateObservedAt)));
      let updated = (!existing.date || upgradeDay || upgradeExact) && date && scan.source_checked_at
        ? {...existing, date, dateObservedAt:scan.source_checked_at, publicationDateRaw, publicationDatePrecision} : existing;
      if (streamResolverUrl && (!existing.streamResolverUrl || existing.photos?.some(url => url !== streamResolverUrl)
          || existing.photoItems?.some(item => item.url !== streamResolverUrl))) {
        // Repair missing cached transport without interrupting a usable player.
        updated = {...updated,streamResolverUrl,videoUrl:existing.videoUrl || streamResolverUrl,
          photos:[streamResolverUrl],photoItems:existing.photoItems?.map(item => ({...item,url:streamResolverUrl}))};
      }
      const nextName = creator.name || updated.creatorName;
      const nextAvatar = creator.avatar || updated.creatorAvatar;
      const nextHandle = resolvedHandle || sanitizeCreatorHandle(updated.creatorHandle);
      if (
        (nextHandle && updated.creatorHandle !== nextHandle) ||
        (!sanitizeCreatorHandle(updated.creatorHandle) && updated.creatorHandle !== nextHandle) ||
        (nextName && updated.creatorName !== nextName) ||
        (nextAvatar && updated.creatorAvatar !== nextAvatar)
      ) {
        updated = { ...updated, creatorHandle: nextHandle, creatorName: nextName, creatorAvatar: nextAvatar };
      }
      if (typeof sectionOrdinal === 'number' && Number.isFinite(sectionOrdinal) && updated.sourceOrdinal !== sectionOrdinal) {
        updated = { ...updated, sourceOrdinal: sectionOrdinal };
      }
      // Auto-heal cached posts whose title or thumbnail was previously corrupted or empty
      const existingWasDirty = hasScriptArtifactText(updated.title) || hasScriptArtifactText(updated.thumbnail);
      updated = sanitizeTimelinePost(updated);
      if (freshMeta) {
        const freshTitle = (freshMeta.title || '').trim();
        const freshThumb = (freshMeta.thumbnail || '').trim();
        const canRepairTitle = Boolean(freshTitle && !hasScriptArtifactText(freshTitle)) && (
          existingWasDirty || !updated.title?.trim() || updated.title === creator.name || updated.title === humanizeTitleFromUrl(updated.originalUrl || updated.albumUrl)
        );
        const canRepairThumb = Boolean(freshThumb && !isBrokenOrEmptyThumb(freshThumb) && freshThumb !== creator.avatar) && (
          existingWasDirty || isBrokenOrEmptyThumb(updated.thumbnail) || updated.thumbnail === creator.avatar
        );
        if (canRepairTitle || canRepairThumb || (!updated.duration && freshMeta.duration) || (!updated.views && freshMeta.views) || (!updated.resolution && freshMeta.resolution)) {
          updated = {
            ...updated,
            title: canRepairTitle ? freshTitle : updated.title,
            thumbnail: canRepairThumb ? freshThumb : updated.thumbnail,
            duration: updated.duration || freshMeta.duration,
            views: updated.views || freshMeta.views,
            resolution: updated.resolution || freshMeta.resolution,
          };
        }
      }
      if (!retained.has(existing)) result.push(updated);
      retained.add(existing);
      return false;
    }
    return true;
  };

  const platform = (creator.site || 'generic') as string;

  // Optional frontend contract: adapters may supply normalized social posts.
  // Without it, existing media catalogs are unchanged; nothing is fabricated.
  const socialTypes = new Set<TimelinePost['type']>(['text', 'photo_grid', 'video', 'gif']);
  let socialSectionOrdinal = 0;
  if (Array.isArray(scan.canonical_posts)) {
    for (const candidate of scan.canonical_posts) {
      const payload = { creators: [], posts: [candidate] };
      if (!isTimelineDataPayload(payload)) continue;
      const post = payload.posts[0];
      if (!socialTypes.has(post.type) || !post.id.trim() || !post.originalUrl) continue;
      try {
        const url = new URL(post.originalUrl);
        if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) continue;
      } catch { continue; }
      const key = sourceKey(post.originalUrl);
      if (!key || seenUrls.has(key)) continue;
      seenUrls.add(key);
      const existing = existingByUrl.get(key);
      if (existing) retained.add(existing);
      const legacyLikeCount = typeof post.likes === 'number' && Number.isSafeInteger(post.likes) && post.likes >= 0 ? post.likes : null;
      const sourceLikeCount = post.metrics?.likes !== undefined ? post.metrics.likes : legacyLikeCount;
      result.push({
        ...existing,
        ...post,
        sourceOrdinal: socialSectionOrdinal++,
        firstSeenAt: existing?.firstSeenAt,
        isIncrementalDiscovery: existing?.isIncrementalDiscovery,
        // Preserve local flags across refresh. The wrapper identity and nested
        // referenced author are separate, and may legitimately be different.
        id: existing?.id || hintedId(post.originalUrl) || `disc-social-${creator.id}-${encodeURIComponent(key)}`,
        creatorId: creator.id,
        creatorName: post.creatorName || creator.name,
        creatorHandle: post.creatorHandle || resolvedHandle,
        creatorAvatar: post.creatorAvatar || creator.avatar,
        source: resolveTimelinePlatform(post.originalUrl, post.source) || post.source || platform,
        date: post.date || existing?.date || '',
        dateObservedAt: post.dateObservedAt || existing?.dateObservedAt,
        comments: Array.isArray(post.comments) ? post.comments : existing?.comments || [],
        likes: sourceLikeCount,
        liked: existing?.liked,
        favorited: existing?.favorited,
        saved: existing?.saved,
      });
    }
  }

  // 1. Map canonical_videos + canonical_shorts
  const rawScanVideos: Array<{ item: any; forceShort: boolean }> = [
    ...((scan.canonical_videos || []).map((item) => ({ item, forceShort: false }))),
    ...((((scan as unknown as Record<string, any>).canonical_shorts as any[]) || []).map((item) => ({ item, forceShort: true }))),
  ];
  let videoSectionOrdinal = 0;
  for (const { item: v, forceShort } of rawScanVideos) {
    const origUrl = (v.originalUrl || v.pageUrl || v.url || '').trim();
    const currentVideoOrdinal = videoSectionOrdinal++;
    const resolvedVideoDate =
      v.publicationDatePrecision === 'exact'
        ? (v.publishedAt || v.timeAgo || v.uploadedAt || '')
        : (v.timeAgo || v.uploadedAt || '');
    if (!claimSource(origUrl, resolvedVideoDate, v.publicationDateRaw, v.publicationDatePrecision, [], undefined, currentVideoOrdinal, { title: v.title, thumbnail: v.thumbnailUrl, duration: v.duration, views: v.views || v.subtitle, resolution: v.resolution })) continue;

    let ytId: string | undefined;
    if (origUrl.includes('youtube.com/watch') || origUrl.includes('youtu.be/') || origUrl.includes('youtube.com/shorts/')) {
      const m =
        origUrl.match(/[?&]v=([A-Za-z0-9_-]{11})/) ||
        origUrl.match(/youtu\.be\/([A-Za-z0-9_-]{11})/) ||
        origUrl.match(/youtube\.com\/shorts\/([A-Za-z0-9_-]{8,16})/);
      if (m) ytId = m[1];
    }
    const isShort =
      forceShort
      || Boolean((v as Record<string, unknown>).isShort)
      || /\/shorts\//i.test(origUrl)
      || String(v.duration || '').trim().toLowerCase() === 'shorts';

    const streamUrl = buildTimelineStreamUrl(v.streamUrl || origUrl, origUrl, undefined, ytId);
    result.push(sanitizeTimelinePost({
      id: hintedId(origUrl) || `disc-vid-${creator.id}-${v.id || encodeURIComponent(origUrl)}`,
      creatorId: creator.id,
      creatorName: creator.name,
      creatorHandle: resolvedHandle,
      creatorAvatar: creator.avatar,
      creatorVerified: creator.verified,
      type: 'video',
      source: platform,
      youtubeId: ytId,
      isShort: isShort || undefined,
      videoUrl: streamUrl,
      originalUrl: origUrl || undefined,
      previewVideoUrl: v.previewVideoUrl || v.previewClip || undefined,
      thumbnail: v.thumbnailUrl || creator.avatar,
      title: v.title || creator.name,
      duration: v.duration || undefined,
      views: v.views || v.subtitle || undefined,
      resolution: v.resolution || undefined,
      rating: v.rating || undefined,
      comments: [],
      likes: typeof v.likes === 'number' ? v.likes : null,
      liked: false,
      favorited: false,
      saved: false,
      date: resolvedVideoDate,
      dateObservedAt: scan.source_checked_at,
      publicationDateRaw: v.publicationDateRaw,
      publicationDatePrecision: v.publicationDatePrecision,
      sourceOrdinal: currentVideoOrdinal,
    }));
  }

  // 2. Map canonical_albums
  let albumSectionOrdinal = 0;
  for (const a of scan.canonical_albums || []) {
    const albUrl = (a.url || a.source_url || '').trim();
    const aliases = Array.isArray(a.source_aliases) ? a.source_aliases.filter((url: unknown): url is string => typeof url === 'string') : [];
    const currentAlbumOrdinal = albumSectionOrdinal++;
    if (!claimSource(albUrl, a.updatedAt || a.lastAddedDate || '', undefined, undefined,
      aliases, undefined, currentAlbumOrdinal)) continue;

    // A grid cover stays small. The lightbox resolves originals on demand;
    // a creator avatar is not an album photograph.
    const cover = a.thumbnailUrl || a.cover_url || '';
    const count = typeof a.photoCount === 'number' && a.photoCount >= 0 ? a.photoCount : typeof a.reportedCount === 'number' && a.reportedCount >= 0 ? a.reportedCount : undefined;

    const rawAlbumPhotos = Array.isArray(a.photos) && a.photos.length > 0
      ? a.photos
      : Array.isArray(a.previewImages) && a.previewImages.length > 0
        ? a.previewImages
        : [];
    const albumPhotos = rawAlbumPhotos.filter((p: unknown): p is string => typeof p === 'string' && Boolean(p));
    const rawPhotoItems = Array.isArray(a.photoItems)
      ? (a.photoItems as Array<Record<string, unknown>>)
          .filter((it) => it && typeof it.url === 'string' && Boolean((it.url as string).trim()))
          .map((it, idx) => ({
            id: typeof it.id === 'string' ? it.id : `alb-item-${idx}`,
            url: String(it.url),
            thumbnailUrl: typeof it.thumbnailUrl === 'string' && it.thumbnailUrl.trim() ? it.thumbnailUrl : String(it.url),
            pageUrl: typeof it.pageUrl === 'string' ? it.pageUrl : albUrl || undefined,
            sourcePage: typeof it.sourcePage === 'string' ? it.sourcePage : albUrl || undefined,
            isResolvedOriginal: typeof it.isResolvedOriginal === 'boolean' ? it.isResolvedOriginal : undefined,
          }))
      : undefined;

    result.push({
      id: hintedId(albUrl,aliases) || `disc-alb-${creator.id}-${a.id || encodeURIComponent(albUrl)}`,
      creatorId: creator.id,
      creatorName: creator.name,
      creatorHandle: resolvedHandle,
      creatorAvatar: creator.avatar,
      creatorVerified: creator.verified,
      type: a.mediaType === 'video_release' || a.threadKind === 'video_release' ? 'video' : 'photo_grid',
      mediaType: typeof a.mediaType === 'string' ? a.mediaType : undefined,
      threadKind: typeof a.threadKind === 'string' ? (a.threadKind as TimelineThreadKind) : undefined,
      releaseSpecs: Array.isArray(a.releaseSpecs) ? a.releaseSpecs.filter((s: unknown): s is string => typeof s === 'string') : undefined,
      releaseLinks: normalizeReleaseLinks(a.releaseLinks),
      source: platform,
      sourcePage: a.sourcePage,
      sourceAssociation: a.sourceAssociation === 'profile_uploads' || a.sourceAssociation === 'profile_videos' ? a.sourceAssociation : undefined,
      originalUrl: albUrl || undefined,
      albumUrl: albUrl || undefined,
      thumbnail: cover,
      photos: albumPhotos.length > 0 ? albumPhotos : (cover ? [cover] : []),
      photoItems: rawPhotoItems && rawPhotoItems.length > 0 ? rawPhotoItems : undefined,
      photoCount: count,
      artists: normalizeEntityRefs(a.artists),
      channels: normalizeEntityRefs(a.channels),
      tags: Array.isArray(a.tags) ? a.tags.filter((t: unknown): t is string => typeof t === 'string') : undefined,
      tagEntities: normalizeEntityRefs(a.tagEntities),
      needsEnrichment: typeof a.needsEnrichment === 'boolean' ? a.needsEnrichment : undefined,
      title: a.title || creator.name,
      description: typeof a.description === 'string' && a.description.trim() ? a.description.trim() : undefined,
      views: a.views || undefined,
      comments: [],
      likes: typeof a.likes === 'number' ? a.likes : null,
      liked: false,
      favorited: false,
      saved: false,
      date: a.updatedAt || a.lastAddedDate || '',
      dateObservedAt: scan.source_checked_at,
      sourceOrdinal: currentAlbumOrdinal,
    });
  }

  // 3. Map canonical_gifs
  let gifSectionOrdinal = 0;
  for (const g of scan.canonical_gifs || []) {
    const origUrl = (g.originalUrl || g.previewVideoUrl || g.url || '').trim();
    const streamResolverUrl = typeof g.streamResolverUrl === 'string' && isTimelineGifStreamUrl(g.streamResolverUrl) ? g.streamResolverUrl : undefined;
    const currentGifOrdinal = gifSectionOrdinal++;
    if (!claimSource((g.url || g.pageUrl || origUrl).trim(), g.timeAgo || '',undefined,undefined,[],streamResolverUrl,currentGifOrdinal)) continue;

    const mediaPath = origUrl.split(/[?#]/,1)[0].toLowerCase();
    const isVideoClip = mediaPath.endsWith('.webm') || mediaPath.endsWith('.mp4');
    const pageUrl = (g.url || g.pageUrl || origUrl).trim();

    result.push({
      id: hintedId(pageUrl) || `disc-gif-${creator.id}-${g.id || encodeURIComponent(origUrl)}`,
      creatorId: creator.id,
      creatorName: creator.name,
      creatorHandle: resolvedHandle,
      creatorAvatar: creator.avatar,
      creatorVerified: creator.verified,
      type: 'gif',
      source: platform,
      sourcePage: g.sourcePage,
      sourceAssociation: g.sourceAssociation === 'profile_uploads' || g.sourceAssociation === 'profile_videos' ? g.sourceAssociation : undefined,
      videoUrl: streamResolverUrl || (isVideoClip ? buildTimelineStreamUrl(origUrl, pageUrl) : undefined),
      streamResolverUrl,
      originalUrl: pageUrl || origUrl,
      previewVideoUrl: g.previewVideoUrl || g.previewClip || (isVideoClip ? origUrl : undefined),
      thumbnail: g.thumbnailUrl || '',
      photos: [streamResolverUrl || origUrl || g.thumbnailUrl || creator.avatar],
      photoItems: [
        {
          id: g.id,
          url: streamResolverUrl || origUrl || g.thumbnailUrl || creator.avatar,
          thumbnailUrl: g.thumbnailUrl || undefined,
          pageUrl: pageUrl,
          sourcePage: g.sourcePage || creator.profileUrl,
          format: g.format || (isVideoClip ? 'webm' : 'gif'),
          isAnimated: true,
          isResolvedOriginal: g.isResolvedOriginal === true,
        },
      ],
      photoCount: 1,
      title: g.title || `${creator.name} GIF`,
      resolution: g.resolution || 'GIF',
      comments: [],
      likes: typeof g.likes === 'number' ? g.likes : null,
      liked: false,
      favorited: false,
      saved: false,
      date: g.timeAgo || '',
      dateObservedAt: scan.source_checked_at,
      sourceOrdinal: currentGifOrdinal,
    });
  }

  const maxActiveOrdinal = Math.max(
    socialSectionOrdinal,
    videoSectionOrdinal,
    albumSectionOrdinal,
    gifSectionOrdinal,
  );
  const offPageExisting = creatorExisting
    .filter((post) => !retained.has(post))
    .map((post, idx) => ({
      ...post,
      sourceOrdinal: maxActiveOrdinal + idx,
    }));

  return [...result, ...offPageExisting];
}

const publicationTimeCache = new WeakMap<TimelinePost, number | null>();
const tieBreakTimeCache = new WeakMap<TimelinePost, number | null>();
const postPlatformCache = new WeakMap<TimelinePost, TimelinePlatform | undefined>();

export function resolveCachedPostPlatform(post: TimelinePost, creatorSite?: TimelinePlatform): TimelinePlatform {
  if (postPlatformCache.has(post)) {
    const cached = postPlatformCache.get(post);
    if (cached && cached !== 'generic') return cached;
  }
  const site = resolveTimelinePlatform(post.originalUrl || post.sourcePage || post.videoUrl, post.source);
  postPlatformCache.set(post, site);
  return site && site !== 'generic' ? site : creatorSite || 'generic';
}

/** An ordering estimate from source labels; never exposed as an exact upload date. */
export function timelinePublicationTime(post: TimelinePost): number | null {
  if (publicationTimeCache.has(post)) {
    return publicationTimeCache.get(post) ?? null;
  }
  const computed = computeTimelinePublicationTime(post);
  publicationTimeCache.set(post, computed);
  return computed;
}

function computeTimelinePublicationTime(post: TimelinePost): number | null {
  const DAYS_PER_WEEK = 7; // Calendar unit conversion, not a recency window.
  const raw = post.date?.trim();
  if (!raw) return null;
  const lowerRaw = raw.toLowerCase();
  if (lowerRaw === 'today' || lowerRaw === 'hoje' || lowerRaw === 'yesterday' || lowerRaw === 'ontem') {
    if (!post.dateObservedAt) return null;
    const date = new Date(post.dateObservedAt);
    if (!Number.isFinite(date.getTime())) return null;
    if (lowerRaw === 'yesterday' || lowerRaw === 'ontem') {
      date.setUTCDate(date.getUTCDate() - 1);
    }
    return Number.isFinite(date.getTime()) ? date.getTime() : null;
  }
  const relative =
    raw.match(/^(\d+)\s*(s|sec|second|m|min|minute|h|hr|hour|d|day|w|wk|week|mo|month|y|yr|year)s?\s+ago$/i) ||
    raw.match(/^h[aá]\s+(\d+)\s+(segundo|minuto|hora|dia|semana|m[eê]s|meses|ano)s?$/i);
  if (relative) {
    if (!post.dateObservedAt) return null;
    const date = new Date(post.dateObservedAt);
    if (!Number.isFinite(date.getTime())) return null;
    const count = Number(relative[1]);
    if (!Number.isSafeInteger(count)) return null;
    const unit = relative[2].toLowerCase();
    if (unit === 's' || unit === 'sec' || unit === 'second' || unit === 'segundo') date.setUTCSeconds(date.getUTCSeconds() - count);
    else if (unit === 'm' || unit === 'min' || unit === 'minute' || unit === 'minuto') date.setUTCMinutes(date.getUTCMinutes() - count);
    else if (unit === 'h' || unit === 'hr' || unit === 'hour' || unit === 'hora') date.setUTCHours(date.getUTCHours() - count);
    else if (unit === 'd' || unit === 'day' || unit === 'dia') date.setUTCDate(date.getUTCDate() - count);
    else if (unit === 'w' || unit === 'wk' || unit === 'week' || unit === 'semana') date.setUTCDate(date.getUTCDate() - count * DAYS_PER_WEEK);
    else if (unit === 'mo' || unit === 'month' || unit === 'mes' || unit === 'mês' || unit === 'meses') date.setUTCMonth(date.getUTCMonth() - count);
    else if (unit === 'y' || unit === 'yr' || unit === 'year' || unit === 'ano') date.setUTCFullYear(date.getUTCFullYear() - count);
    return Number.isFinite(date.getTime()) ? date.getTime() : null;
  }
  // Source date-only ISO and timezone-qualified ISO timestamps. Arbitrary labels
  // or browser-specific Date.parse formats cannot establish chronology.
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(raw)) return null;
  const date = new Date(raw);
  const calendar = raw.slice(0,10);
  const calendarDate = new Date(`${calendar}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || !Number.isFinite(calendarDate.getTime()) || calendarDate.toISOString().slice(0,10) !== calendar) return null;
  const observed = post.dateObservedAt ? Date.parse(post.dateObservedAt) : NaN;
  if (Number.isFinite(observed) && date.getTime() > observed + 24 * 60 * 60 * 1000) return null;
  return date.getTime();
}

/** Minimum staleness interval before automatic social-style timeline sync reruns. */
export const TIMELINE_AUTO_REFRESH_STALE_MS = 2 * 60 * 1000;
/** Periodic background refresh interval while user views the main Timeline feed. */
export const TIMELINE_BACKGROUND_POLL_MS = 5 * 60 * 1000;

/** Internal chronological tie-breaker from verified raw timestamps; never exposed as a clock label. */
export function publicationTieBreakTime(post: TimelinePost): number | null {
  if (tieBreakTimeCache.has(post)) {
    return tieBreakTimeCache.get(post) ?? null;
  }
  const raw = post.publicationDateRaw?.trim();
  if (!raw) {
    tieBreakTimeCache.set(post, null);
    return null;
  }
  const full = raw.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/);
  if (!full) {
    tieBreakTimeCache.set(post, null);
    return null;
  }
  const normalized = /[TZ+-]\d*$/.test(raw) && raw.includes('T')
    ? raw.replace(' ', 'T')
    : `${full[1]}T${full[2]}Z`;
  const parsed = Date.parse(normalized);
  const result = Number.isFinite(parsed) ? parsed : null;
  tieBreakTimeCache.set(post, result);
  return result;
}

export function sortTimelinePostsByPublication(posts: TimelinePost[]): TimelinePost[] {
  return [...posts].sort((a, b) => {
    const left = timelinePublicationTime(a), right = timelinePublicationTime(b);
    if (left == null) return right == null ? 0 : 1;
    if (right == null) return -1;
    if (right !== left) return right - left;
    const leftTie = publicationTieBreakTime(a), rightTie = publicationTieBreakTime(b);
    if (leftTie != null && rightTie != null && rightTie !== leftTie) return rightTie - leftTie;
    return 0;
  });
}

export function hasKnownExactPublicationDate(post: TimelinePost): boolean {
  if (post.type !== 'video' || !post.originalUrl) return false;
  if (!post.dateObservedAt || !Number.isFinite(Date.parse(post.dateObservedAt))) return false;
  if (timelinePublicationTime(post) === null) return false;
  if (post.publicationDatePrecision === 'day') return true;
  return /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))$/.test((post.date || '').trim());
}

export function findUndiscoveredCreatorIds(
  creators: Array<{ id: string }>,
  creatorRefreshedAt: Record<string, number | undefined>,
  isDiscoveringCreator: Record<string, boolean | undefined>,
  creatorRefreshErrors: Record<string, boolean | undefined>
): string[] {
  return creators
    .filter(c => !creatorRefreshedAt[c.id] && !isDiscoveringCreator[c.id] && !creatorRefreshErrors[c.id])
    .map(c => c.id);
}

export function shouldAutoRefreshTimeline(params: {
  active: boolean;
  inCreatorProfile: boolean;
  inWatchSession: boolean;
  isRefreshing: boolean;
  lastRefreshAt: number | null;
  now: number;
  staleMs?: number;
}): boolean {
  const { active, inCreatorProfile, inWatchSession, isRefreshing, lastRefreshAt, now, staleMs = TIMELINE_AUTO_REFRESH_STALE_MS } = params;
  if (!active || inCreatorProfile || inWatchSession || isRefreshing) return false;
  if (lastRefreshAt === null) return true;
  return now - lastRefreshAt >= staleMs;
}

/** Merge current state, retaining source order even when cards have no dates.
 * Other creators keep their slots; source-ordered posts reuse their objects/IDs.
 * Publication ordering is applied afterward and unknowns never gain fake dates.
 */
export interface MergeRefreshedPostsOptions {
  /** Only true on a default recent refresh of an already-initialized creator (never pagination or sort switch). */
  markIncremental?: boolean;
  observedAt?: number;
}

export function mergeRefreshedTimelinePosts(
  current: TimelinePost[],
  refreshed: TimelinePost[],
  options: MergeRefreshedPostsOptions = {},
): TimelinePost[] {
  const observedAt =
    typeof options.observedAt === 'number' && Number.isFinite(options.observedAt)
      ? options.observedAt
      : Date.now();
  const markIncremental = Boolean(options.markIncremental);
  const currentById = new Map(current.map((post) => [post.id, post]));
  const refreshedById = new Map<string, TimelinePost>();

  for (const post of refreshed) {
    const prev = currentById.get(post.id);
    if (prev) {
      const prevFirst = typeof prev.firstSeenAt === 'number' && Number.isFinite(prev.firstSeenAt) ? prev.firstSeenAt : undefined;
      const nextFirst = typeof post.firstSeenAt === 'number' && Number.isFinite(post.firstSeenAt) ? post.firstSeenAt : undefined;
      const immutableFirstSeen =
        prevFirst !== undefined && nextFirst !== undefined
          ? Math.min(prevFirst, nextFirst)
          : prevFirst ?? nextFirst;
      refreshedById.set(post.id, {
        ...post,
        firstSeenAt: immutableFirstSeen,
        isIncrementalDiscovery: prev.isIncrementalDiscovery ?? post.isIncrementalDiscovery,
      });
    } else {
      refreshedById.set(post.id, {
        ...post,
        firstSeenAt: typeof post.firstSeenAt === 'number' && Number.isFinite(post.firstSeenAt) ? post.firstSeenAt : observedAt,
        isIncrementalDiscovery:
          post.isIncrementalDiscovery !== undefined ? post.isIncrementalDiscovery : markIncremental,
      });
    }
  }

  const newItems = refreshed
    .filter((post) => !currentById.has(post.id))
    .map((post) => refreshedById.get(post.id)!);

  const retained = current.map((post) => refreshedById.get(post.id) || post);
  return sortTimelinePostsByPublication([...newItems, ...retained]);
}

const UNNAMED_CREATOR_LABELS = new Set([
  'unknown',
  'unknown creator',
  'criador desconhecido',
  'desconhecido',
  'user',
  'usuario',
  'usuário',
]);

const PROFILE_COLLECTION_SEGMENTS = new Set([
  'videos',
  'video',
  'photos',
  'photo',
  'albums',
  'album',
  'gifs',
  'gif',
  'playlists',
  'playlist',
  'shorts',
  'streams',
  'featured',
  'about',
  'community',
  'posts',
]);

const PROFILE_PREFIX_SEGMENTS = new Set([
  'pornstar',
  'pornstars',
  'model',
  'models',
  'users',
  'user',
  'channels',
  'channel',
  'creator',
  'creators',
  'c',
]);

export function sanitizeCreatorHandle(handle?: string | null): string {
  const raw = (handle || '').trim();
  if (!raw) return '';
  const body = raw.replace(/^@+/, '').trim();
  if (!body) return '';
  const lower = body.toLowerCase();
  if (
    lower.startsWith('profile|') ||
    lower.startsWith('site|') ||
    lower.startsWith('demo:') ||
    lower.includes('://') ||
    lower.startsWith('http:') ||
    lower.startsWith('https:') ||
    /[|/<>\s]/.test(body)
  ) {
    return '';
  }
  return `@${body}`;
}

function slugifyCreatorName(name?: string | null): string {
  const raw = (name || '').trim();
  if (!raw || UNNAMED_CREATOR_LABELS.has(raw.toLowerCase())) return '';
  const normalized = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '');
  if (!normalized || normalized.startsWith('profile')) return '';
  return `@${normalized}`;
}

function deriveHandleFromProfileUrl(profileUrl?: string | null): { handle: string; opaqueChannelId: boolean } {
  const raw = (profileUrl || '').trim();
  if (!raw || raw.startsWith('demo:') || !/^https?:\/\//i.test(raw)) {
    return { handle: '', opaqueChannelId: false };
  }
  try {
    const parsed = new URL(raw);
    const segments = parsed.pathname
      .split('/')
      .map((part) => {
        try {
          return decodeURIComponent(part).trim();
        } catch {
          return part.trim();
        }
      })
      .filter(Boolean);
    if (segments.length === 0) return { handle: '', opaqueChannelId: false };

    const atSegment = segments.find((seg) => seg.startsWith('@') && seg.length > 1);
    if (atSegment) {
      return { handle: sanitizeCreatorHandle(atSegment), opaqueChannelId: false };
    }

    const working = [...segments];
    while (working.length > 1 && PROFILE_COLLECTION_SEGMENTS.has(working[working.length - 1].toLowerCase())) {
      working.pop();
    }

    const isOpaqueYouTubeChannel =
      working.length >= 2 &&
      working[0].toLowerCase() === 'channel' &&
      /^UC[A-Za-z0-9_-]{18,}$/.test(working[1]);

    let candidate = '';
    for (let i = 0; i < working.length - 1; i++) {
      if (PROFILE_PREFIX_SEGMENTS.has(working[i].toLowerCase())) {
        candidate = working[i + 1];
        break;
      }
    }
    if (!candidate) {
      candidate = working[working.length - 1];
    }

    return {
      handle: sanitizeCreatorHandle(candidate),
      opaqueChannelId: isOpaqueYouTubeChannel,
    };
  } catch {
    return { handle: '', opaqueChannelId: false };
  }
}

export function resolveCreatorHandle(input: {
  handle?: string | null;
  name?: string | null;
  profileUrl?: string | null;
}): string {
  const cleanHandle = sanitizeCreatorHandle(input.handle);
  if (cleanHandle) return cleanHandle;

  const fromUrl = deriveHandleFromProfileUrl(input.profileUrl);
  const fromName = slugifyCreatorName(input.name);
  if (fromUrl.opaqueChannelId && fromName) return fromName;
  if (fromUrl.handle) return fromUrl.handle;
  return fromName;
}

export interface WatchFollowTargetInput {
  creatorUrl: string | null | undefined;
  creatorName: string | null | undefined;
  creatorAvatar: string | null | undefined;
  audienceCountText?: string | null;
  audienceKind?: 'subscribers' | 'followers' | null;
  normalizedIdentity?: string | null;
  existingCreators?: TimelineCreator[];
}

function normalizeComparableProfileUrl(rawUrl: string | null | undefined): string {
  return String(rawUrl || '').trim().replace(/\/+$/, '').toLowerCase();
}

export function buildWatchFollowTarget(input: WatchFollowTargetInput): TimelineCreator | null {
  const cleanUrl = String(input.creatorUrl || '').trim();
  if (!cleanUrl) return null;

  const targetNorm = normalizeComparableProfileUrl(cleanUrl);
  const existing = (input.existingCreators || []).find(
    (c) => normalizeComparableProfileUrl(c.profileUrl) === targetNorm
  );
  const cleanName = String(input.creatorName || '').trim() || existing?.name || 'Creator';
  const audienceStats = input.audienceCountText
    ? input.audienceKind === 'followers'
      ? { followers: input.audienceCountText }
      : { subscribers: input.audienceCountText }
    : {};

  if (existing) {
    return {
      ...existing,
      name: existing.name || cleanName,
      avatar: existing.avatar || String(input.creatorAvatar || '').trim(),
      handle: existing.handle || resolveCreatorHandle({ name: cleanName, profileUrl: cleanUrl }),
      stats: { ...audienceStats, ...existing.stats },
    };
  }

  return {
    id: String(input.normalizedIdentity || '').trim() || cleanUrl,
    name: cleanName,
    handle: resolveCreatorHandle({ name: cleanName, profileUrl: cleanUrl }),
    avatar: String(input.creatorAvatar || '').trim(),
    profileUrl: cleanUrl,
    verified: false,
    stats: audienceStats,
  };
}

export type PlayErrorAction = 'ignore' | 'autoplay_blocked' | 'fatal';

/**
 * Classifies an HTMLVideoElement.play() rejection so mobile/autoplay policy blocks
 * pause cleanly with controls rather than wiping the stream into a fatal error screen.
 */
export function classifyPlayError(error: unknown): PlayErrorAction {
  const name =
    typeof error === 'object' && error !== null && 'name' in error
      ? String((error as { name?: unknown }).name || '')
      : error instanceof Error
        ? error.name
        : '';
  if (name === 'AbortError') return 'ignore';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'autoplay_blocked';
  const msg = (error instanceof Error ? error.message : String(error ?? '')).toLowerCase();
  if (!name && (msg.includes('notallowed') || msg.includes("didn't interact") || msg.includes('user gesture'))) {
    return 'autoplay_blocked';
  }
  return 'fatal';
}

/**
 * Returns true once when a watch metadata/related request fails with a transient
 * transport or server status (408/429/5xx) and has not yet retried.
 */
export function shouldRetryTransientWatchFetch(error: unknown, alreadyRetried: boolean): boolean {
  if (alreadyRetried) return false;
  const name =
    typeof error === 'object' && error !== null && 'name' in error
      ? String((error as { name?: unknown }).name || '')
      : error instanceof Error
        ? error.name
        : '';
  if (name === 'AbortError') return false;
  const msg = error instanceof Error ? error.message : String(error ?? '');
  if (/Invalid (watch|related|comments) source|source mismatch/i.test(msg)) return false;
  const httpMatch = msg.match(/\bHTTP\s+(\d{3})\b/i);
  if (httpMatch) {
    const code = Number(httpMatch[1]);
    return code === 408 || code === 429 || (code >= 500 && code < 600);
  }
  return /failed to fetch|networkerror|load failed|timed out|timeout|econn/i.test(msg);
}

export interface StreamFallbackCandidate {
  streamUrl: string;
  masterHls?: string;
}

export interface StreamCodecInspectable {
  vcodec?: string | null;
  codec_rank?: number;
  format_id?: string;
  streamUrl?: string;
  ext?: string;
  height?: number;
}

/**
 * Ranks stream codec compatibility for mobile/iOS and universal playback:
 * 3 = explicit H.264/AVC, 2 = unknown/standard MP4/HLS, 1 = VP9/HEVC/WebM, 0 = AV1.
 */
export function getStreamCodecCompatibilityRank(
  candidate?: StreamCodecInspectable | null
): number {
  if (!candidate) return 2;
  const vcodec = String(candidate.vcodec || '').toLowerCase();
  const formatId = String(candidate.format_id || '').toLowerCase();
  const rawUrl = candidate.streamUrl
    ? unwrapProxiedVideoUrl(candidate.streamUrl).innerUrl || candidate.streamUrl
    : '';
  const urlLower = rawUrl.toLowerCase();

  const isAv1 =
    vcodec.includes('av01') ||
    vcodec.includes('av1') ||
    /(?:^|[-_./])av0?1(?:[-_./]|$)/.test(formatId) ||
    /(?:[-_./])av0?1(?:[-_./?]|$)/.test(urlLower);
  if (isAv1) return 0;

  const isH264 =
    vcodec.includes('avc1') ||
    vcodec.includes('h264') ||
    vcodec.includes('h.264') ||
    /(?:^|[-_./])(?:h264|avc1?)(?:[-_./]|$)/.test(formatId) ||
    /(?:[-_./])(?:h264|avc1)(?:[-_./?]|$)/.test(urlLower);

  const isVp9OrHevc =
    vcodec.includes('vp9') ||
    vcodec.includes('vp09') ||
    vcodec.includes('hev1') ||
    vcodec.includes('hvc1') ||
    vcodec.includes('hevc') ||
    vcodec.includes('h265') ||
    vcodec.includes('h.265') ||
    /(?:^|[-_./])(?:vp0?9|hevc|h265|hev1|hvc1)(?:[-_./]|$)/.test(formatId) ||
    /(?:[-_./])(?:vp0?9|hevc|h265|hev1|hvc1)(?:[-_./?]|$)/.test(urlLower);

  if (isVp9OrHevc && !isH264) return 1;
  if (isH264) return 3;

  if (typeof candidate.codec_rank === 'number' && Number.isFinite(candidate.codec_rank)) {
    return candidate.codec_rank;
  }

  const ext = String(candidate.ext || '').toLowerCase();
  const pathPart = urlLower.split('?')[0];
  if (ext === 'webm' || pathPart.endsWith('.webm')) {
    return 1;
  }

  return 2;
}

function resolutionTier(height?: number): number {
  const h = typeof height === 'number' && Number.isFinite(height) ? height : 0;
  if (h > 0 && h <= 720) return 0;
  if (h <= 1080) return 1;
  return 2;
}

function compareSafeCandidates(
  a: { height?: number } & StreamCodecInspectable,
  b: { height?: number } & StreamCodecInspectable,
  prioritizeCodecOverResolution: boolean
): number {
  const rankDiff = getStreamCodecCompatibilityRank(b) - getStreamCodecCompatibilityRank(a);
  if (prioritizeCodecOverResolution && rankDiff !== 0) {
    return rankDiff;
  }
  const tierDiff = resolutionTier(a.height) - resolutionTier(b.height);
  if (tierDiff !== 0) {
    return tierDiff;
  }
  const heightDiff = (b.height || 0) - (a.height || 0);
  if (heightDiff !== 0) {
    return heightDiff;
  }
  return rankDiff;
}

/**
 * Selects the best initial quality candidate from qualities[].
 * On iOS WebKit (or when preferSafeCodec / preferProgressive is set), avoids AV1/VP9/HEVC
 * whenever an H.264 or standard MP4 candidate is available.
 */
export function pickInitialStreamCandidate<
  T extends { streamUrl: string; height?: number } & StreamCodecInspectable
>(
  qualities: readonly T[],
  options?: {
    isIosWebKit?: boolean;
    preferSafeCodec?: boolean;
    preferProgressive?: boolean;
    failedUrls?: ReadonlySet<string>;
  }
): T | null {
  if (!Array.isArray(qualities) || qualities.length === 0) return null;
  const failed = options?.failedUrls;
  const available = qualities.filter((q) => Boolean(q?.streamUrl) && !(failed && failed.has(q.streamUrl)));
  if (available.length === 0) return null;

  const preferSafeCodec = Boolean(options?.isIosWebKit || options?.preferSafeCodec);
  const preferProgressive = Boolean(options?.preferProgressive);

  if (!preferSafeCodec && !preferProgressive) {
    return available.find((q) => q.height === 720) || available[0] || null;
  }

  const progressiveSafe: T[] = [];
  const hlsSafe: T[] = [];
  const progressiveUnsafe: T[] = [];
  const hlsUnsafe: T[] = [];

  for (const q of available) {
    const rank = getStreamCodecCompatibilityRank(q);
    const hls = isHlsStreamUrl(q.streamUrl);
    const isSafe = rank >= 2;
    if (isSafe && !hls) progressiveSafe.push(q);
    else if (isSafe && hls) hlsSafe.push(q);
    else if (!hls) progressiveUnsafe.push(q);
    else hlsUnsafe.push(q);
  }

  const sortBucket = (bucket: T[]) =>
    bucket.sort((a, b) => compareSafeCandidates(a, b, false));

  sortBucket(progressiveSafe);
  sortBucket(hlsSafe);
  sortBucket(progressiveUnsafe);
  sortBucket(hlsUnsafe);

  const ordered = preferProgressive
    ? [...progressiveSafe, ...hlsSafe, ...progressiveUnsafe, ...hlsUnsafe]
    : [...progressiveSafe, ...hlsSafe, ...progressiveUnsafe, ...hlsUnsafe];

  return ordered[0] || null;
}

/**
 * Selects the next untried playable candidate when the active stream fails on a device
 * (e.g. AV1/HEVC decode error on iOS Safari or mobile Chrome, broken CDN node, or failing HLS manifest).
 */
export function pickFallbackStreamCandidate(options: {
  activeStreamUrl?: string;
  qualities: TimelineVideoQuality[];
  masterHlsUrl?: string;
  selectedQuality: number | 'auto';
  failedUrls: Set<string>;
  isIosWebKit?: boolean;
  failureReason?: string;
}): StreamFallbackCandidate | null {
  const {
    activeStreamUrl,
    qualities,
    masterHlsUrl,
    selectedQuality,
    failedUrls,
    isIosWebKit = false,
    failureReason,
  } = options;
  const seen = new Set<string>(failedUrls);
  if (activeStreamUrl) seen.add(activeStreamUrl);

  const isCodecFailure = failureReason === 'decode_error' || failureReason === 'unsupported';
  const failedWasHls = isHlsStreamUrl(activeStreamUrl);
  const isIosHlsPlaybackFailure =
    Boolean(isIosWebKit && failedWasHls) &&
    (failureReason === undefined ||
      failureReason === 'unknown' ||
      failureReason === 'hls_error' ||
      isCodecFailure);
  const preferSafeCodec = Boolean(isIosWebKit || isCodecFailure);

  const toCandidate = (q: TimelineVideoQuality): StreamFallbackCandidate => ({
    streamUrl: q.streamUrl,
    masterHls: isHlsStreamUrl(q.streamUrl) ? q.streamUrl : undefined,
  });

  if (preferSafeCodec) {
    const progressiveSafe: TimelineVideoQuality[] = [];
    const hlsSafe: TimelineVideoQuality[] = [];
    const progressiveUnsafe: TimelineVideoQuality[] = [];
    const hlsUnsafe: TimelineVideoQuality[] = [];

    for (const q of qualities) {
      if (!q?.streamUrl || seen.has(q.streamUrl)) continue;
      const rank = getStreamCodecCompatibilityRank(q);
      const hls = isHlsStreamUrl(q.streamUrl);
      if (rank >= 2 && !hls) progressiveSafe.push(q);
      else if (rank >= 2 && hls) hlsSafe.push(q);
      else if (!hls) progressiveUnsafe.push(q);
      else hlsUnsafe.push(q);
    }

    const sortBucket = (bucket: TimelineVideoQuality[]) =>
      bucket.sort((a, b) => compareSafeCandidates(a, b, isCodecFailure || isIosHlsPlaybackFailure));

    sortBucket(progressiveSafe);
    sortBucket(hlsSafe);
    sortBucket(progressiveUnsafe);
    sortBucket(hlsUnsafe);

    const canUseMasterHls = Boolean(masterHlsUrl && !seen.has(masterHlsUrl));

    // When HLS itself failed with decode_error/unsupported (or an opaque/HLS error on iOS Safari),
    // prefer progressive MP4s before any HLS.
    if ((isCodecFailure || isIosHlsPlaybackFailure) && failedWasHls) {
      const ordered = [...progressiveSafe, ...hlsSafe, ...progressiveUnsafe, ...hlsUnsafe];
      if (ordered.length > 0) return toCandidate(ordered[0]);
      if (canUseMasterHls) return { streamUrl: masterHlsUrl!, masterHls: masterHlsUrl };
      return null;
    }

    // When a progressive MP4 failed with decode_error/unsupported, try safe progressive MP4s (e.g. H.264)
    // first, then masterHlsUrl (if untried), then remaining safe/unsafe candidates.
    if (isCodecFailure && !failedWasHls) {
      if (progressiveSafe.length > 0) return toCandidate(progressiveSafe[0]);
      if (canUseMasterHls) return { streamUrl: masterHlsUrl!, masterHls: masterHlsUrl };
      const remaining = [...hlsSafe, ...progressiveUnsafe, ...hlsUnsafe];
      if (remaining.length > 0) return toCandidate(remaining[0]);
      return null;
    }

    // Non-codec failure on iOS WebKit: keep masterHls preference on auto, then safe codecs first.
    if (selectedQuality === 'auto' && canUseMasterHls) {
      return { streamUrl: masterHlsUrl!, masterHls: masterHlsUrl };
    }
    const ordered = [...progressiveSafe, ...hlsSafe, ...progressiveUnsafe, ...hlsUnsafe];
    if (ordered.length > 0) return toCandidate(ordered[0]);
    if (canUseMasterHls) return { streamUrl: masterHlsUrl!, masterHls: masterHlsUrl };
    return null;
  }

  const ordered: TimelineVideoQuality[] = [];
  const cap720: TimelineVideoQuality[] = [];
  const higher: TimelineVideoQuality[] = [];
  for (const q of qualities) {
    if (!q?.streamUrl || seen.has(q.streamUrl)) continue;
    if (q.height <= 720) cap720.push(q);
    else higher.push(q);
  }
  const sortStandard = (a: TimelineVideoQuality, b: TimelineVideoQuality) => {
    const heightDiff = b.height - a.height;
    if (heightDiff !== 0) return heightDiff;
    return getStreamCodecCompatibilityRank(b) - getStreamCodecCompatibilityRank(a);
  };
  cap720.sort(sortStandard);
  higher.sort(sortStandard);

  if (selectedQuality === 'auto' && masterHlsUrl && !seen.has(masterHlsUrl)) {
    return { streamUrl: masterHlsUrl, masterHls: masterHlsUrl };
  }
  ordered.push(...cap720, ...higher);
  for (const candidate of ordered) {
    if (!seen.has(candidate.streamUrl)) {
      return toCandidate(candidate);
    }
  }
  if (masterHlsUrl && !seen.has(masterHlsUrl)) {
    return { streamUrl: masterHlsUrl, masterHls: masterHlsUrl };
  }
  return null;
}

const KNOWN_TIMELINE_PLATFORMS: ReadonlySet<TimelinePlatform> = new Set([
  'youtube',
  'x',
  'pinterest',
  'imgur',
]);

export function resolveTimelinePlatform(
  profileUrl?: string,
  explicitSite?: string
): TimelinePlatform | undefined {
  const requestedSite = (explicitSite || '').trim().toLowerCase();
  if (requestedSite === 'twitter') return 'x';
  if (requestedSite && requestedSite !== 'generic' && requestedSite !== 'all' && requestedSite !== 'unknown') {
    if (KNOWN_TIMELINE_PLATFORMS.has(requestedSite as TimelinePlatform)) {
      return requestedSite as TimelinePlatform;
    }
    if (/^[a-z0-9][a-z0-9_-]{1,31}$/.test(requestedSite)) {
      return requestedSite as TimelinePlatform;
    }
  }
  if (profileUrl) {
    const dynamicMatch = resolveDynamicSourceFromUrl(profileUrl);
    if (dynamicMatch) return dynamicMatch as TimelinePlatform;
    try {
      const normalizedProfUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(profileUrl.trim())
        ? profileUrl.trim()
        : `https://${profileUrl.trim().replace(/^\/+/, '')}`;
      const host = new URL(normalizedProfUrl).hostname.toLowerCase();
      if (host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com')) return 'x';
      if (host === 'youtu.be' || /(?:^|\.)youtube\./.test(host)) return 'youtube';
      if (host === 'pin.it' || /(?:^|\.)pinterest\./.test(host)) return 'pinterest';
      if (/(?:^|\.)imgur\./.test(host)) return 'imgur';
    } catch {
      // Malformed profile URLs keep fallback resolution below.
    }
  }
  if (requestedSite === 'generic') return 'generic';
  return undefined;
}

function normalizeEntityRefs(raw: unknown): TimelineEntityRef[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const result: TimelineEntityRef[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const name = String((entry as Record<string, unknown>).name || '').trim();
    if (!name) continue;
    const url = typeof (entry as Record<string, unknown>).url === 'string'
      ? String((entry as Record<string, unknown>).url).trim() || undefined
      : undefined;
    const kindRaw = (entry as Record<string, unknown>).kind;
    const kind = typeof kindRaw === 'string' && kindRaw.trim()
      ? (kindRaw.trim() as TimelineEntityRef['kind'])
      : undefined;
    const countRaw = (entry as Record<string, unknown>).count;
    const count = typeof countRaw === 'number' && Number.isFinite(countRaw) ? countRaw : undefined;
    result.push({ name, url, kind, count });
  }
  return result.length > 0 ? result : undefined;
}

function normalizeReleaseLinks(raw: unknown): TimelineReleaseMirrorLink[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const result: TimelineReleaseMirrorLink[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const url = String((entry as Record<string, unknown>).url || '').trim();
    if (!url) continue;
    const host = typeof (entry as Record<string, unknown>).host === 'string'
      ? String((entry as Record<string, unknown>).host).trim() || undefined
      : undefined;
    const label = typeof (entry as Record<string, unknown>).label === 'string'
      ? String((entry as Record<string, unknown>).label).trim() || undefined
      : undefined;
    result.push({ host, url, label });
  }
  return result.length > 0 ? result : undefined;
}

export function mapBrowseItemToTimelinePost(
  item: Record<string, any>,
  fallbackSource: TimelinePlatform = 'generic'
): TimelinePost {
  const originalUrl = String(item.originalUrl || item.url || item.albumUrl || '').trim();
  const source = resolveTimelinePlatform(originalUrl, String(item.source || item.sourceSite || fallbackSource)) || fallbackSource;
  const albumUrl = String(item.albumUrl || originalUrl || '').trim() || undefined;
  const thumb = String(item.thumbnail || item.thumbnailUrl || '').trim();
  const photos = Array.isArray(item.photos)
    ? item.photos.filter((u): u is string => typeof u === 'string' && Boolean(u.trim()))
    : (thumb ? [thumb] : []);
  const previewHdUrl = typeof item.previewHdUrl === 'string' && item.previewHdUrl ? item.previewHdUrl : undefined;
  const rawType = String(item.type || item.mediaType || 'album').toLowerCase();
  const type: TimelinePost['type'] = rawType === 'gif'
    ? 'gif'
    : rawType === 'photo_grid'
      ? 'photo_grid'
      : rawType === 'text' || rawType === 'post'
        ? 'text'
        : rawType === 'video'
          ? 'video'
          : rawType === 'playlist'
            ? 'playlist'
            : 'album';

  const photoItems: TimelinePhotoItem[] | undefined = photos.length > 0
    ? photos.map((pUrl, idx) => ({
        id: `${item.id || 'browse'}-${idx}`,
        url: idx === 0 && previewHdUrl ? previewHdUrl : pUrl,
        thumbnailUrl: pUrl,
        pageUrl: albumUrl,
        sourcePage: albumUrl,
      }))
    : undefined;

  const artists = normalizeEntityRefs(item.artists);
  const channels = normalizeEntityRefs(item.channels);
  const tagEntities = normalizeEntityRefs(item.tagEntities);
  const categories = normalizeEntityRefs(item.categories);
  const previewVideoUrl = typeof item.previewVideoUrl === 'string' && item.previewVideoUrl.trim()
    ? item.previewVideoUrl.trim()
    : undefined;
  const resolvedVideoUrl = typeof item.videoUrl === 'string' && item.videoUrl.trim()
    ? item.videoUrl.trim()
    : (type === 'video' && originalUrl ? resolveApiUrl(`/api/proxy-video-stream?url=${encodeURIComponent(originalUrl)}`) : undefined);
  const releaseLinks = normalizeReleaseLinks(item.releaseLinks);
  const releaseSpecs = Array.isArray(item.releaseSpecs)
    ? item.releaseSpecs.filter((s): s is string => typeof s === 'string' && Boolean(s.trim()))
    : undefined;
  const threadKind = typeof item.threadKind === 'string' && item.threadKind.trim()
    ? (item.threadKind.trim() as TimelineThreadKind)
    : undefined;
  const defaultLabel = TIMELINE_DEFAULT_LABEL(source);
  const primaryArtistName = artists?.[0]?.name;
  const rawCreatorName = String(item.creatorName || item.authorName || '').trim();
  const creatorName = rawCreatorName || primaryArtistName || defaultLabel;

  return {
    id: String(item.id || `${source}-${Math.random().toString(36).slice(2, 10)}`),
    creatorId: String(item.creatorId || item.sourcePage || `${source}:discover`),
    creatorName,
    creatorHandle: String(item.creatorHandle || `@${source}`),
    creatorAvatar: String(item.creatorAvatar || ''),
    creatorVerified: Boolean(item.creatorVerified),
    type,
    mediaType: typeof item.mediaType === 'string' ? item.mediaType : (type === 'gif' ? 'gif' : (type === 'video' ? 'video' : 'album')),
    source,
    sourcePage: typeof item.sourcePage === 'string' ? item.sourcePage : (artists?.[0]?.url || undefined),
    originalUrl: originalUrl || undefined,
    albumUrl,
    playlistUrl: type === 'playlist' ? (originalUrl || undefined) : undefined,
    videoUrl: resolvedVideoUrl,
    previewVideoUrl,
    youtubeId: typeof item.youtubeId === 'string' ? item.youtubeId : undefined,
    isShort: typeof item.isShort === 'boolean' ? item.isShort : undefined,
    duration: typeof item.duration === 'string' && item.duration.trim() ? item.duration.trim() : undefined,
    views: typeof item.views === 'string' && item.views.trim() ? item.views.trim() : undefined,
    resolution: typeof item.resolution === 'string' && item.resolution.trim() ? item.resolution.trim() : undefined,
    rating: typeof item.rating === 'string' && item.rating.trim() ? item.rating.trim() : undefined,
    videoCount: typeof item.videoCount === 'number' ? item.videoCount : undefined,
    thumbnail: thumb || undefined,
    previewHdUrl,
    title: String(item.title || '').trim() || defaultLabel,
    photos,
    photoItems,
    photoCount: typeof item.photoCount === 'number' ? item.photoCount : undefined,
    tags: Array.isArray(item.tags) ? item.tags.filter((t): t is string => typeof t === 'string') : undefined,
    tagEntities,
    categories,
    hosts: Array.isArray(item.hosts) ? item.hosts.filter((h): h is string => typeof h === 'string') : undefined,
    artists,
    channels,
    releaseLinks,
    releaseSpecs,
    threadKind,
    boardName: typeof item.boardName === 'string' && item.boardName.trim() ? item.boardName.trim() : undefined,
    boardUrl: typeof item.boardUrl === 'string' && item.boardUrl.trim() ? item.boardUrl.trim() : undefined,
    needsEnrichment: typeof item.needsEnrichment === 'boolean' ? item.needsEnrichment : undefined,
    totalPages: typeof item.totalPages === 'number' ? item.totalPages : undefined,
    replyCount: typeof item.replyCount === 'number' ? item.replyCount : undefined,
    date: String(item.date || item.timeAgo || '').trim(),
    likes: typeof item.likes === 'number' ? item.likes : null,
    comments: Array.isArray(item.comments) ? item.comments : [],
  };
}

export interface TimelineDirectUrlClassification {
  kind: 'video' | 'playlist' | 'entity' | 'thread';
  source: TimelinePlatform;
  url: string;
}

const DIRECT_URL_SEARCH_PARAMS = new Set(['k', 'q', 'query', 'search', 'search_query']);

export function classifyTimelineDirectUrl(rawInput: string): TimelineDirectUrlClassification | null {
  const trimmed = String(rawInput || '').trim();
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname || '/';
  const pathLower = path.toLowerCase();
  for (const key of DIRECT_URL_SEARCH_PARAMS) {
    if (parsed.searchParams.has(key)) return null;
  }
  if (pathLower === '/' || pathLower === '/search' || pathLower.startsWith('/search/')) {
    return null;
  }

  // Built-in sources
  if (host === 'youtu.be' || /(?:^|\.)youtube\./.test(host)) {
    if (host === 'youtu.be' || pathLower === '/watch' || pathLower.startsWith('/shorts/') || pathLower.startsWith('/live/')) {
      return { kind: 'video', source: 'youtube', url: trimmed };
    }
    if (pathLower === '/playlist' && parsed.searchParams.has('list')) {
      return { kind: 'playlist', source: 'youtube', url: trimmed };
    }
    if (/^\/(?:@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)/i.test(path)) {
      return { kind: 'entity', source: 'youtube', url: trimmed };
    }
    return null;
  }
  if (host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com')) {
    if (/^\/[^/]+\/status\/\d+/i.test(path)) {
      return { kind: 'video', source: 'x', url: trimmed };
    }
    if (/^\/[A-Za-z0-9_]{1,32}\/?$/.test(path) && !['/explore', '/home', '/notifications', '/messages', '/i', '/settings'].includes(pathLower.replace(/\/$/, ''))) {
      return { kind: 'entity', source: 'x', url: trimmed };
    }
    return null;
  }
  if (host === 'instagram.com' || host.endsWith('.instagram.com')) {
    if (/^\/(?:p|reel|tv)\/[^/]+/i.test(path)) {
      return { kind: 'video', source: 'instagram', url: trimmed };
    }
    if (/^\/[A-Za-z0-9_.-]{1,64}\/?$/.test(path)) {
      return { kind: 'entity', source: 'instagram', url: trimmed };
    }
    return null;
  }

  // Dynamic connector sources driven solely by backend urlHints + capabilities
  const dynSource = resolveDynamicSourceFromUrl(trimmed);
  if (!dynSource) return null;
  const hints = getDynamicUrlHints(dynSource);
  const caps = getSourceCapabilities(dynSource);

  if (hints?.videoPathRegex) {
    try {
      if (new RegExp(hints.videoPathRegex, 'i').test(path)) {
        return { kind: 'video', source: dynSource, url: trimmed };
      }
    } catch { /* ignore invalid pattern */ }
  }
  if (hints?.playlistPathRegex) {
    try {
      if (new RegExp(hints.playlistPathRegex, 'i').test(path)) {
        return { kind: 'playlist', source: dynSource, url: trimmed };
      }
    } catch { /* ignore invalid pattern */ }
  }
  if (caps.archetype === 'forum_board' && pathLower.includes('/threads/')) {
    return { kind: 'thread', source: dynSource, url: trimmed };
  }
  if (Array.isArray(hints?.entityPrefixes) && hints!.entityPrefixes.some((p) => p && pathLower.startsWith(p.toLowerCase()))) {
    return { kind: 'entity', source: dynSource, url: trimmed };
  }
  if (path !== '/' && path.length > 1) {
    return { kind: 'entity', source: dynSource, url: trimmed };
  }
  return null;
}

function TIMELINE_DEFAULT_LABEL(source: TimelinePlatform): string {
  return getDynamicSourceLabel(source) || String(source).toUpperCase();
}

function readStatCount(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      return Number(trimmed);
    }
  }
  return undefined;
}

function readStatText(value: unknown): string | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? String(value) : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
  return undefined;
}

function lookupBioStat(
  bioDetails: Record<string, string> | null | undefined,
  candidates: readonly string[]
): string | undefined {
  if (!bioDetails || typeof bioDetails !== 'object') return undefined;
  for (const [rawKey, rawValue] of Object.entries(bioDetails)) {
    const key = rawKey.trim().toLowerCase();
    if (candidates.includes(key)) {
      const text = readStatText(rawValue);
      if (text !== undefined) return text;
    }
  }
  return undefined;
}

/** Format large numbers, locale-grouped counts, or compact strings into clean display metrics (e.g. 4.2B, 791.5K). */
export function formatPortalMetric(
  raw: string | number | null | undefined,
  locale = 'en-US'
): string | null {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).replace(/\s+/g, ' ').trim();
  if (!text) return null;
  if (/%$/.test(text)) return text;
  if (/^\d+(?:[.,]\d+)?\s*[kmbt]$/i.test(text)) {
    return text.replace(/\s+/g, '').toUpperCase();
  }
  let num: number | null = null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    num = raw;
  } else {
    const cleanNum = text.replace(/[^\d.,]/g, '');
    if (/^\d{1,3}(?:[.,]\d{3})+$/.test(cleanNum)) {
      num = Number(cleanNum.replace(/[.,]/g, ''));
    } else if (/^\d+$/.test(cleanNum)) {
      num = Number(cleanNum);
    }
  }
  if (num === null || !Number.isFinite(num)) return text;
  if (num >= 1_000_000_000) {
    return `${(num / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`;
  }
  if (num >= 1_000_000) {
    return `${(num / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (num >= 1_000) {
    return `${(num / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  }
  return num.toLocaleString(locale);
}

/**
 * Merges real source-reported hero statistics onto previous creator stats
 * without fabricating missing values or letting unknown nulls erase known totals.
 */
export function mergeTimelineCreatorStats(
  previous?: TimelineCreatorStats | null,
  incoming?: Record<string, unknown> | null,
  bioDetails?: Record<string, string> | null
): TimelineCreatorStats {
  const next: TimelineCreatorStats = previous ? { ...previous } : {};
  const source = incoming && typeof incoming === 'object' ? incoming : null;

  for (const key of ['videos', 'posts', 'albums', 'gifs', 'shorts'] as const) {
    const parsed = source ? readStatCount(source[key]) : undefined;
    if (parsed !== undefined) {
      next[key] = parsed;
    }
  }

  for (const key of ['likes', 'subscribers', 'followers', 'views', 'rating'] as const) {
    const parsed = source ? readStatText(source[key]) : undefined;
    if (parsed !== undefined) {
      next[key] = parsed;
    }
  }

  if (next.subscribers === undefined) {
    const bioSubscribers = lookupBioStat(bioDetails, ['subscribers', 'subscriber', 'inscritos']);
    if (bioSubscribers !== undefined) next.subscribers = bioSubscribers;
  }
  if (next.followers === undefined) {
    const bioFollowers = lookupBioStat(bioDetails, ['followers', 'follower', 'seguidores']);
    if (bioFollowers !== undefined) next.followers = bioFollowers;
  }
  if (next.views === undefined) {
    const bioViews = lookupBioStat(bioDetails, ['video views', 'views', 'visualizações', 'visualizacoes']);
    if (bioViews !== undefined) next.views = bioViews;
  }
  if (next.likes === undefined) {
    const bioLikes = lookupBioStat(bioDetails, ['likes', 'curtidas']);
    if (bioLikes !== undefined) next.likes = bioLikes;
  }

  return next;
}

export interface PlaylistVideoEntry {
  id?: string;
  title?: string;
  originalUrl?: string;
  pageUrl?: string;
  url?: string;
  streamUrl?: string;
  previewVideoUrl?: string;
  thumbnailUrl?: string;
  duration?: string;
  views?: string;
  resolution?: string;
  rating?: string;
  timeAgo?: string;
  uploadedAt?: string;
}

export function mapPlaylistVideosToTimelinePosts(
  playlist: { id: string; title: string; url?: string },
  creator: Pick<TimelineCreator, 'id' | 'name' | 'handle' | 'avatar' | 'site'>,
  videos: readonly PlaylistVideoEntry[],
  isEn: boolean,
): TimelinePost[] {
  return videos.map((v, vIdx) => {
    const vUrl = (v.originalUrl || v.pageUrl || v.url || '').trim();
    let ytId: string | undefined;
    if (vUrl.includes('youtube.com/watch') || vUrl.includes('youtu.be/') || vUrl.includes('/shorts/')) {
      const m =
        vUrl.match(/[?&]v=([A-Za-z0-9_-]{11})/) ||
        vUrl.match(/youtu\.be\/([A-Za-z0-9_-]{11})/) ||
        vUrl.match(/\/shorts\/([A-Za-z0-9_-]{11})/);
      if (m) ytId = m[1];
    }
    const stream = buildTimelineStreamUrl(v.streamUrl || vUrl, vUrl, undefined, ytId);
    const detectedSite = vUrl ? resolveTimelinePlatform(vUrl) : undefined;
    const postSource = detectedSite && detectedSite !== 'generic' ? detectedSite : (creator.site || 'generic');
    const post: TimelinePost = {
      id: `pl-vid-${playlist.id}-${v.id || vIdx}`,
      creatorId: creator.id,
      creatorName: creator.name,
      creatorHandle: creator.handle,
      creatorAvatar: creator.avatar,
      type: 'video',
      source: postSource,
      youtubeId: ytId,
      videoUrl: stream,
      originalUrl: vUrl || undefined,
      previewVideoUrl: v.previewVideoUrl || undefined,
      thumbnail: v.thumbnailUrl || creator.avatar,
      title: v.title || `${playlist.title} - ${isEn ? 'Video' : 'Vídeo'} ${vIdx + 1}`,
      duration: v.duration || undefined,
      views: v.views || undefined,
      resolution: v.resolution || undefined,
      comments: [],
      likes: null,
      date: v.timeAgo || v.uploadedAt || '',
    };
    return post;
  });
}
