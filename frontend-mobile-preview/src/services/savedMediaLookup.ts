import type { Album, VideoItem } from '../types';
import { unwrapMediaSource } from '../utils/mediaClassification';

type Fingerprint = (title?: string, url?: string, height?: number) => string;
export interface SavedMediaQuery {
  url?: string;
  pageUrl?: string;
  title?: string;
  height?: number;
  width?: number;
  candidateId?: string;
  mediaType?: 'photo' | 'video' | 'album' | string;
  includeAlbums?: boolean;
}
export interface SavedMediaStatus {
  isSaved: boolean;
  isExactDuplicate: boolean;
  hasAlternativeResolution: boolean;
  savedFolder: string;
  folder: string;
  targetId: string;
  targetView: 'videos' | 'gallery';
  qualityLabel?: string;
}

const unsaved: SavedMediaStatus = {
  isSaved: false,
  isExactDuplicate: false,
  hasAlternativeResolution: false,
  savedFolder: '',
  folder: '',
  targetId: '',
  targetView: 'videos',
};

const EPHEMERAL_QUERY_PARAMS = new Set([
  'token', 'auth', 'sig', 'signature', 'expires', 'expire', 'exp',
  'policy', 'key-pair-id', 'hash', 'hdnea', 'hmac', 'oh', 'oe', 'efg',
  '_nc_ht', '_nc_cat', '_nc_ohc', '_nc_gid', '_nc_sid', '_nc_eui2', '_nc_oc', '_nc_zt', 'ccb',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'referer', 'referrer', 'fbclid', 'gclid', 'igsh', 'si',
  't', 'ts', 'timestamp', 'rnd', 'cb', 'w', 'h', 'dl', 'download', 'filename',
]);

const GENERIC_MEDIA_TITLES = new Set([
  'video', 'videos', 'video extraido', 'video remoto', 'video salvo',
  'untitled', 'sem titulo', 'media', 'midia', 'clip', 'movie',
  'download', 'downloaded', 'extracted', 'extraido', 'extraidos',
  'image', 'imagem', 'photo', 'foto', 'gif', 'stream', 'unknown',
]);

export const cleanMediaTitle = (title?: string): string => {
  let cleaned = (title || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
  cleaned = cleaned.replace(/\.(mp4|m4v|mkv|webm|avi|mov)$/i, '');
  cleaned = cleaned.replace(/[_\s-]\d{9,12}(\s|$)/g, '$1');
  cleaned = cleaned.replace(/\d{9,12}$/g, '');
  cleaned = cleaned.replace(
    /[_\s-]*(?:4k|2160p|1440p|1080p(?:\s*fhd|\s*hd)?|720p(?:\s*hd)?|480p|360p|240p|uhd|fhd)(\s|$)/gi,
    '$1'
  );
  cleaned = cleaned.replace(/\s*[-–|•]\s*(?:watch online.*|[a-z0-9_-]+\s+video\s+search|[a-z0-9_-]+\.[a-z]{2,}).*$/i, '');
  return cleaned
    .replace(/[_\-\.\,\:\;\|\(\)\[\]\/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
};

export const isSpecificMediaTitle = (cleanedTitle: string): boolean => {
  if (!cleanedTitle || cleanedTitle.length < 8) return false;
  if (/^\d+$/.test(cleanedTitle)) return false;
  return !GENERIC_MEDIA_TITLES.has(cleanedTitle);
};

const isSafeTitleContainment = (a: string, b: string): boolean => {
  if (!isSpecificMediaTitle(a) || !isSpecificMediaTitle(b)) return false;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  const wordCount = shorter.split(' ').filter(Boolean).length;
  if (shorter.length < 18 || wordCount < 2) return false;
  if (shorter.length < Math.ceil(longer.length * 0.55)) return false;
  return (` ${longer} `).includes(` ${shorter} `);
};

const isInternalOrEphemeralUrl = (url: string): boolean => {
  const lower = url.toLowerCase();
  return (
    lower.includes('/api/videos/') ||
    lower.includes('/api/trash/') ||
    lower.startsWith('/api/proxy-') ||
    lower.startsWith('blob:') ||
    lower.startsWith('data:')
  );
};

export const normalizeMediaUrlForMatch = (source?: string): string => {
  const unwrapped = unwrapMediaSource(source).trim();
  if (!unwrapped || isInternalOrEphemeralUrl(unwrapped)) return '';

  const isRelative = unwrapped.startsWith('/') && !unwrapped.startsWith('//');
  if (isRelative) {
    const cleanPath = unwrapped.split('#')[0].split('?')[0].toLowerCase().replace(/\/+$/, '');
    if (!cleanPath || cleanPath === '/stream' || cleanPath.startsWith('/api/')) return '';
    return `relative:${cleanPath}`;
  }

  const hasScheme = /^(https?:)?\/\//i.test(unwrapped);
  const looksLikeHost = /^[a-z0-9.-]+\.[a-z]{2,}(?:[/:?]|$)/i.test(unwrapped);
  if (!hasScheme && !looksLikeHost) return '';

  try {
    const withScheme = unwrapped.startsWith('//')
      ? `https:${unwrapped}`
      : hasScheme
      ? unwrapped
      : `https://${unwrapped}`;
    const parsed = new URL(withScheme);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const pathname = parsed.pathname.toLowerCase().replace(/\/+$/, '');
    const keptParams: Array<[string, string]> = [];
    parsed.searchParams.forEach((value, key) => {
      if (!EPHEMERAL_QUERY_PARAMS.has(key.toLowerCase())) {
        keptParams.push([key.toLowerCase(), value]);
      }
    });
    keptParams.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    const search = new URLSearchParams(keptParams).toString();
    if (!host) return '';
    if (!pathname && !search) return '';
    if (pathname.endsWith('/stream') && !search) return '';
    return `${host}${pathname}${search ? `?${search}` : ''}`;
  } catch {
    return '';
  }
};

const sourceKey = (source?: string): string => {
  const unwrapped = unwrapMediaSource(source).trim();
  if (!unwrapped || isInternalOrEphemeralUrl(unwrapped)) return '';

  const normalized = normalizeMediaUrlForMatch(unwrapped);
  if (!normalized) return '';
  const hostPrefix = normalized.split(/[/?]/)[0];

  const viewKeyMatch = unwrapped.match(/viewkey=([a-zA-Z0-9]+)/i);
  if (viewKeyMatch) return `${hostPrefix}:viewkey:${viewKeyMatch[1].toLowerCase()}`;
  const videoSlugMatch = unwrapped.match(/video-([a-zA-Z0-9]{6,})/i);
  if (videoSlugMatch) return `${hostPrefix}:video-${videoSlugMatch[1].toLowerCase()}`;
  const pathVidMatch = unwrapped.match(/\/videos\/(-?\d+\/\d+\/[a-zA-Z0-9_]+)/i);
  if (pathVidMatch) return `${hostPrefix}:videos:${pathVidMatch[1].toLowerCase()}`;

  return normalized;
};

/** Computes a resolution-aware canonical key for duplicate and saved-state detection. */
export const getCanonicalMediaFingerprint = (title?: string, url?: string, height?: number): string => {
  const cleanTitle = cleanMediaTitle(title);
  const canonicalKey = sourceKey(url);
  const resBucket = height ? Math.round(height / 100) * 100 : 'any';

  if (canonicalKey) {
    return `${canonicalKey}::${resBucket}`;
  }
  if (!cleanTitle) return '';
  return `${cleanTitle}::${resBucket}`;
};

const getVideoHeight = (video: VideoItem): number => {
  if (video.height) return video.height;
  const res = (video as VideoItem & { resolution?: string }).resolution;
  if (!res) return 0;
  const parts = String(res).split('x');
  return parseInt(parts[1] || String(res), 10) || 0;
};

const collectVideoUrls = (video: VideoItem): string[] => {
  const candidates = [
    video.sourceUrl,
    video.url,
    unwrapMediaSource(video.streamUrl),
    video.cloudUrl,
  ];
  return candidates.map(u => (u || '').trim()).filter(Boolean);
};

/** Indexes are immutable snapshots. Exact URL/source matches always take precedence over title fallback. */
export function createSavedMediaLookup(videos: VideoItem[], albums: Album[], fingerprint: Fingerprint = getCanonicalMediaFingerprint) {
  const videoSources = new Map<string, number>();
  const videoUrlResFingerprints = new Map<string, number>();
  const videoUrlBaseFingerprints = new Map<string, number>();
  const videoTitleResIndex = new Map<string, number>();
  const videoTitleIndex = new Map<string, number>();
  const videoCleanTitles = videos.map(video => cleanMediaTitle(video.title));

  const albumSources = new Map<string, number>();
  const albumUrlBaseFingerprints = new Map<string, number>();
  const albumTitles = new Map<string, number>();

  const first = (map: Map<string, number>, key: string, index: number) => {
    if (key && !map.has(key)) map.set(key, index);
  };

  videos.forEach((video, index) => {
    const height = getVideoHeight(video);
    for (const addr of collectVideoUrls(video)) {
      const sKey = sourceKey(addr);
      if (sKey) {
        first(videoSources, sKey, index);
        first(videoUrlBaseFingerprints, sKey, index);
      }
      const fpWithRes = height ? fingerprint(video.title, addr, height) : '';
      if (fpWithRes) first(videoUrlResFingerprints, fpWithRes, index);
      const fpBase = fingerprint(video.title, addr);
      if (fpBase && sourceKey(addr)) first(videoUrlBaseFingerprints, fpBase, index);
    }

    const cleanTitle = videoCleanTitles[index];
    if (isSpecificMediaTitle(cleanTitle)) {
      const resBucket = height ? Math.round(height / 100) * 100 : 'any';
      first(videoTitleResIndex, `${cleanTitle}::${resBucket}`, index);
      first(videoTitleIndex, cleanTitle, index);
    }
  });

  albums.forEach((album, index) => {
    const sKey = sourceKey(album.sourceUrl);
    if (sKey) {
      first(albumSources, sKey, index);
      first(albumUrlBaseFingerprints, sKey, index);
    }
    const fp = album.sourceUrl ? fingerprint(album.title, album.sourceUrl) : '';
    if (fp && sKey) first(albumUrlBaseFingerprints, fp, index);
    const cleanTitle = cleanMediaTitle(album.title);
    if (isSpecificMediaTitle(cleanTitle)) {
      first(albumTitles, cleanTitle, index);
    }
  });

  const cache = new Map<string, SavedMediaStatus>();

  return (query: SavedMediaQuery): SavedMediaStatus => {
    const includeAlbums = query.includeAlbums !== false;
    const cacheKey = JSON.stringify([
      query.url || '',
      query.pageUrl || '',
      query.title || '',
      query.height || 0,
      query.mediaType || '',
      includeAlbums,
    ]);
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    const queryUrls = [query.url, query.pageUrl].map(u => (u || '').trim()).filter(Boolean);
    const cleanTitle = cleanMediaTitle(query.title);
    const titleIsSpecific = isSpecificMediaTitle(cleanTitle);
    const queryResBucket = query.height ? Math.round(query.height / 100) * 100 : undefined;

    let result = unsaved;

    if (query.mediaType !== 'album') {
      let videoIndex = Infinity;

      // 1. Exact URL + resolution match first (prevents 720p shadowing saved 1080p)
      if (queryResBucket !== undefined) {
        for (const qUrl of queryUrls) {
          if (!sourceKey(qUrl)) continue;
          const fp = fingerprint(query.title, qUrl, query.height);
          const idx = fp ? videoUrlResFingerprints.get(fp) : undefined;
          if (idx !== undefined) {
            videoIndex = Math.min(videoIndex, idx);
          }
        }
      }

      // 2. Exact URL / sourceKey match (any resolution)
      if (videoIndex === Infinity) {
        for (const qUrl of queryUrls) {
          const sKey = sourceKey(qUrl);
          if (!sKey) continue;
          const fpBase = fingerprint(query.title, qUrl);
          const idx = Math.min(
            videoSources.get(sKey) ?? Infinity,
            videoUrlBaseFingerprints.get(sKey) ?? Infinity,
            fpBase ? (videoUrlBaseFingerprints.get(fpBase) ?? Infinity) : Infinity
          );
          if (idx !== Infinity) {
            videoIndex = idx;
            break;
          }
        }
      }

      // 3. Exact clean-title fallback (only when URL lookup found nothing)
      if (videoIndex === Infinity && titleIsSpecific) {
        if (queryResBucket !== undefined) {
          const idxRes = videoTitleResIndex.get(`${cleanTitle}::${queryResBucket}`);
          if (idxRes !== undefined) videoIndex = idxRes;
        }
        if (videoIndex === Infinity) {
          const idxTitle = videoTitleIndex.get(cleanTitle);
          if (idxTitle !== undefined) videoIndex = idxTitle;
        }
      }

      // 4. Conservative long-title word-boundary fallback (only if still unmatched)
      if (videoIndex === Infinity && titleIsSpecific) {
        for (let i = 0; i < videos.length; i++) {
          if (isSafeTitleContainment(cleanTitle, videoCleanTitles[i])) {
            videoIndex = i;
            break;
          }
        }
      }

      if (videoIndex !== Infinity) {
        const video = videos[videoIndex];
        const height = getVideoHeight(video);
        const alternative = Boolean(query.height && height && Math.abs(query.height - height) > 50);
        const folder = video.folder || 'Extraídos';
        result = {
          isSaved: true,
          isExactDuplicate: !alternative,
          hasAlternativeResolution: alternative,
          savedFolder: folder,
          folder,
          targetId: video.id,
          targetView: 'videos',
          ...(alternative ? { qualityLabel: height >= 1080 ? '1080p HD' : height >= 720 ? '720p HD' : `${height}p` } : {}),
        };
      }
    }

    if (!result.isSaved && includeAlbums) {
      let albumIndex = Infinity;
      for (const qUrl of queryUrls) {
        const sKey = sourceKey(qUrl);
        if (!sKey) continue;
        const fpBase = fingerprint(query.title, qUrl);
        const idx = Math.min(
          albumSources.get(sKey) ?? Infinity,
          albumUrlBaseFingerprints.get(sKey) ?? Infinity,
          fpBase ? (albumUrlBaseFingerprints.get(fpBase) ?? Infinity) : Infinity
        );
        if (idx !== Infinity) {
          albumIndex = idx;
          break;
        }
      }

      if (albumIndex === Infinity && titleIsSpecific) {
        albumIndex = albumTitles.get(cleanTitle) ?? Infinity;
      }

      if (albumIndex !== Infinity) {
        const album = albums[albumIndex];
        const folder = album.folder || 'Geral';
        result = {
          isSaved: true,
          isExactDuplicate: true,
          hasAlternativeResolution: false,
          savedFolder: folder,
          folder,
          targetId: album.id,
          targetView: 'gallery',
        };
      }
    }

    if (cache.size >= 4096) cache.delete(cache.keys().next().value!);
    cache.set(cacheKey, result);
    return result;
  };
}
