/**
 * Canonical artist credit resolution, route building & cross-view navigation helper.
 *
 * Single source of truth reused by:
 * - MusicNowPlaying (hero artist line, Related "About the artist" card & rows)
 * - MusicQueue ("Now Playing", user/context/autoplay queues & session history)
 * - MusicPlayerBar (desktop floating dock)
 * - MusicLyricsView (Credits card & immersive lyrics header)
 * - MusicContextPanel (right context rail)
 * - MusicTrackList & MusicTrackMenu
 * - MusicArtist (re-exports `findTrustedSavedRemoteArtistId`)
 * - NotificationMusicCard & MusicPopoutMiniPlayer
 */

import type { Credit, Ref } from '../types/musicCatalog';
import type { MusicQueueEntry, MusicRouteState, SavedArtistRecord } from '../types/musicHub';
import type { MusicRecording } from '../types/musicLab';
import { useAppStore } from '../store/useAppStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../store/useContentSafetyStore';
import { useMusicPlayerStore } from '../store/useMusicPlayerStore';
import { navigateMusicRoute } from './musicNavigation';
import { triggerHaptic } from './haptics';

export type ArtistCreditRole = 'main' | 'featuring';

export interface ArtistCreditItem {
  name: string;
  artist: Ref<'artist'> | null;
  role: ArtistCreditRole;
}

const OPAQUE_YT_ARTIST_ID_RE = /^UC[A-Za-z0-9_-]{4,}$/;

const NON_NAVIGABLE_ARTIST_NAMES = new Set([
  'unknown artist',
  'artista desconhecido',
  'unknown',
  'desconhecido',
  'varios artistas',
  'vários artistas',
  'various artists',
  'nenhuma faixa ativa',
  'no active track',
  'aguardando estado do dispositivo...',
  'waiting for device status...',
]);

const FEAT_MARKER_RE = /\s+(?:feat\.?|ft\.?|part\.?)\s+/i;

export function isOpaqueRemoteArtistId(id: string | null | undefined): boolean {
  if (!id) return false;
  return OPAQUE_YT_ARTIST_ID_RE.test(id.trim());
}

export function normalizeArtistMatchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function isNavigableArtistName(name: string | null | undefined): boolean {
  if (!name) return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed === '—' || trimmed === '-') return false;
  const norm = normalizeArtistMatchText(trimmed);
  if (!norm) return false;
  if (NON_NAVIGABLE_ARTIST_NAMES.has(norm)) return false;
  return true;
}

/**
 * Matches an artist query against locally saved/followed artists ONLY when there is
 * a single unambiguous opaque `UC...` remote ID for the requested provider.
 */
export function findTrustedSavedRemoteArtistId(
  savedArtists: Record<string, Pick<SavedArtistRecord, 'artist_key' | 'name'>>,
  provider: string,
  query: string,
): string | null {
  const target = normalizeArtistMatchText(query);
  if (!target) return null;
  const keyPrefix = `${provider}:`;
  const matchedIds = new Set<string>();
  for (const entry of Object.values(savedArtists || {})) {
    if (!entry?.artist_key?.startsWith(keyPrefix)) continue;
    const rawId = entry.artist_key.slice(keyPrefix.length).trim();
    if (!isOpaqueRemoteArtistId(rawId)) continue;
    if (normalizeArtistMatchText(entry.name || '') === target) {
      matchedIds.add(rawId);
    }
  }
  return matchedIds.size === 1 ? Array.from(matchedIds)[0] : null;
}

/**
 * Finds a matching saved artist record (for avatar/follow state) prioritizing exact remote key.
 */
export function findSavedArtistForCredit(
  savedArtists: Record<string, SavedArtistRecord>,
  credit: Pick<ArtistCreditItem, 'name' | 'artist'>,
  provider = 'youtube_music',
): SavedArtistRecord | undefined {
  if (credit.artist) {
    const key = `${credit.artist.provider}:${credit.artist.id}`;
    if (savedArtists[key]) return savedArtists[key];
  }
  const targetNorm = normalizeArtistMatchText(credit.name);
  if (!targetNorm) return undefined;
  const trustedId = findTrustedSavedRemoteArtistId(savedArtists, provider, credit.name);
  if (trustedId && savedArtists[`${provider}:${trustedId}`]) {
    return savedArtists[`${provider}:${trustedId}`];
  }
  const deviceKey = `device:${credit.name}`;
  if (savedArtists[deviceKey]) return savedArtists[deviceKey];
  const deviceLowerKey = `device:${credit.name.toLowerCase()}`;
  if (savedArtists[deviceLowerKey]) return savedArtists[deviceLowerKey];
  return Object.values(savedArtists).find(
    (entry) => normalizeArtistMatchText(entry?.name || '') === targetNorm,
  );
}

function splitArtistSegment(segment: string): string[] {
  return segment
    .split(/,\s*/)
    .map((part) => part.trim())
    .filter(isNavigableArtistName);
}

function dedupeCredits(items: ArtistCreditItem[]): ArtistCreditItem[] {
  const seen = new Set<string>();
  const out: ArtistCreditItem[] = [];
  for (const item of items) {
    const name = item.name.trim();
    if (!isNavigableArtistName(name)) continue;
    const key = normalizeArtistMatchText(name);
    if (seen.has(key)) {
      const existingIdx = out.findIndex((x) => normalizeArtistMatchText(x.name) === key);
      if (existingIdx >= 0 && !out[existingIdx].artist && item.artist) {
        out[existingIdx] = { ...out[existingIdx], artist: item.artist };
      }
      continue;
    }
    seen.add(key);
    out.push({ ...item, name });
  }
  return out;
}

/**
 * Defensive fallback parser for legacy queue entries or remote Connect state
 * where structured `artists[]` / `featuring[]` arrays are absent.
 */
export function parseArtistDisplayFallback(display: string | null | undefined): {
  main: ArtistCreditItem[];
  featuring: ArtistCreditItem[];
  all: ArtistCreditItem[];
} {
  if (!display || typeof display !== 'string') {
    return { main: [], featuring: [], all: [] };
  }
  // Strip trailing collaborator suffix (` · AddedBy`) if caller leaked it into display string.
  const cleaned = display.split(/\s+·\s+/)[0]?.trim() || '';
  if (!cleaned || !isNavigableArtistName(cleaned)) {
    return { main: [], featuring: [], all: [] };
  }

  const featSplit = cleaned.split(FEAT_MARKER_RE);
  const mainRaw = featSplit[0] || '';
  const featRaw = featSplit.slice(1).join(', ');

  const main = dedupeCredits(
    splitArtistSegment(mainRaw).map((name) => ({ name, artist: null, role: 'main' as const })),
  );
  const mainKeys = new Set(main.map((m) => normalizeArtistMatchText(m.name)));
  const featuring = dedupeCredits(
    splitArtistSegment(featRaw)
      .filter((name) => !mainKeys.has(normalizeArtistMatchText(name)))
      .map((name) => ({ name, artist: null, role: 'featuring' as const })),
  );
  return { main, featuring, all: [...main, ...featuring] };
}

function enrichCreditsWithSavedArtists(
  items: ArtistCreditItem[],
  savedArtists?: Record<string, Pick<SavedArtistRecord, 'artist_key' | 'name'>>,
  provider = 'youtube_music',
): ArtistCreditItem[] {
  if (!savedArtists) return items;
  return items.map((item) => {
    if (item.artist && item.artist.provider !== 'device' && isOpaqueRemoteArtistId(item.artist.id)) {
      return item;
    }
    const trustedId = findTrustedSavedRemoteArtistId(savedArtists, provider, item.name);
    if (trustedId) {
      return {
        ...item,
        artist: { provider, kind: 'artist', id: trustedId },
      };
    }
    return item;
  });
}

/**
 * Resolves clickable artist credits from a `Song` credit pair (preserving exact refs & names with commas).
 */
export function resolveSongArtistCredits(
  artists: readonly Credit[] | null | undefined,
  featuring: readonly Credit[] | null | undefined,
  savedArtists?: Record<string, Pick<SavedArtistRecord, 'artist_key' | 'name'>>,
  provider = 'youtube_music',
): { main: ArtistCreditItem[]; featuring: ArtistCreditItem[]; all: ArtistCreditItem[] } {
  const main = dedupeCredits(
    (artists || [])
      .filter((c) => c && isNavigableArtistName(c.name))
      .map((c) => ({ name: c.name.trim(), artist: c.artist ?? null, role: 'main' as const })),
  );
  const mainKeys = new Set(main.map((m) => normalizeArtistMatchText(m.name)));
  const feat = dedupeCredits(
    (featuring || [])
      .filter((c) => c && isNavigableArtistName(c.name) && !mainKeys.has(normalizeArtistMatchText(c.name)))
      .map((c) => ({ name: c.name.trim(), artist: c.artist ?? null, role: 'featuring' as const })),
  );
  const enrichedMain = enrichCreditsWithSavedArtists(main, savedArtists, provider);
  const enrichedFeat = enrichCreditsWithSavedArtists(feat, savedArtists, provider);
  return { main: enrichedMain, featuring: enrichedFeat, all: [...enrichedMain, ...enrichedFeat] };
}

/**
 * Resolves artist credits for a `MusicQueueEntry` in strict priority order:
 * 1. Structured `entry.artists` / `entry.featuring` (exact refs, comma-safe)
 * 2. Local `recordings[entry.recording_id]` `track_artists` / `featuring_artists`
 * 3. Safe fallback parse of `entry.artist_display`
 * 4. Opportunistic enrichment with unambiguous `UC...` IDs from `savedArtists`
 *
 * Returns empty lists for spoken items (`episode` / `chapter`).
 */
export function resolveEntryArtistCredits(
  entry: MusicQueueEntry | null | undefined,
  recordings?: Record<string, Pick<MusicRecording, 'track_artists' | 'featuring_artists'>>,
  savedArtists?: Record<string, Pick<SavedArtistRecord, 'artist_key' | 'name'>>,
  defaultProvider = 'youtube_music',
): { main: ArtistCreditItem[]; featuring: ArtistCreditItem[]; all: ArtistCreditItem[] } {
  if (!entry || entry.kind !== 'song') {
    return { main: [], featuring: [], all: [] };
  }

  const provider =
    entry.ref?.provider && entry.ref.provider !== 'device' ? entry.ref.provider : defaultProvider;

  if ((entry.artists && entry.artists.length > 0) || (entry.featuring && entry.featuring.length > 0)) {
    return resolveSongArtistCredits(entry.artists, entry.featuring, savedArtists, provider);
  }

  const rec = entry.recording_id ? recordings?.[entry.recording_id] : undefined;
  if (rec && ((rec.track_artists && rec.track_artists.length > 0) || (rec.featuring_artists && rec.featuring_artists.length > 0))) {
    const main = dedupeCredits(
      (rec.track_artists || [])
        .filter(isNavigableArtistName)
        .map((name) => ({ name: name.trim(), artist: null, role: 'main' as const })),
    );
    const mainKeys = new Set(main.map((m) => normalizeArtistMatchText(m.name)));
    const feat = dedupeCredits(
      (rec.featuring_artists || [])
        .filter((name) => isNavigableArtistName(name) && !mainKeys.has(normalizeArtistMatchText(name)))
        .map((name) => ({ name: name.trim(), artist: null, role: 'featuring' as const })),
    );
    const enrichedMain = enrichCreditsWithSavedArtists(main, savedArtists, provider);
    const enrichedFeat = enrichCreditsWithSavedArtists(feat, savedArtists, provider);
    return { main: enrichedMain, featuring: enrichedFeat, all: [...enrichedMain, ...enrichedFeat] };
  }

  const parsed = parseArtistDisplayFallback(entry.artist_display);
  const enrichedMain = enrichCreditsWithSavedArtists(parsed.main, savedArtists, provider);
  const enrichedFeat = enrichCreditsWithSavedArtists(parsed.featuring, savedArtists, provider);
  return { main: enrichedMain, featuring: enrichedFeat, all: [...enrichedMain, ...enrichedFeat] };
}

/**
 * Formats a human-readable `artist_display` string from structured credits.
 */
export function formatArtistDisplayFromCredits(
  artists: readonly Pick<Credit, 'name'>[] | null | undefined,
  featuring?: readonly Pick<Credit, 'name'>[] | null | undefined,
): string {
  const main = (artists || []).map((a) => a.name.trim()).filter(Boolean);
  const feat = (featuring || []).map((a) => a.name.trim()).filter(Boolean);
  return [
    main.join(', '),
    feat.length > 0 ? `feat. ${feat.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * Builds the canonical `MusicRouteState` for an artist credit.
 * - Uses opaque `UC...` remote ID directly when available.
 * - Checks `savedArtists` for an unambiguous remote ID before falling back to `scope: 'device'`.
 * - Prefers human-readable `credit.name` over unreliable non-`UC` slugs so remote search matches accents/spaces.
 */
export function buildArtistRouteFromCredit(
  credit: Pick<ArtistCreditItem, 'name' | 'artist'>,
  opts?: {
    savedArtists?: Record<string, Pick<SavedArtistRecord, 'artist_key' | 'name'>>;
    defaultProvider?: string;
  },
): MusicRouteState | null {
  const name = credit.name?.trim() || '';
  const ref = credit.artist ?? null;
  const provider =
    ref?.provider && ref.provider !== 'device'
      ? ref.provider
      : opts?.defaultProvider || 'youtube_music';

  if (ref && ref.provider !== 'device' && isOpaqueRemoteArtistId(ref.id)) {
    return {
      screen: 'artist',
      scope: 'remote',
      provider: ref.provider,
      id: ref.id.trim(),
    };
  }

  if (name && opts?.savedArtists) {
    const trustedId = findTrustedSavedRemoteArtistId(opts.savedArtists, provider, name);
    if (trustedId) {
      return {
        screen: 'artist',
        scope: 'remote',
        provider,
        id: trustedId,
      };
    }
  }

  if (name && isNavigableArtistName(name)) {
    return {
      screen: 'artist',
      scope: 'device',
      id: name,
    };
  }

  if (ref?.id?.trim()) {
    return {
      screen: 'artist',
      scope: ref.provider === 'device' ? 'device' : 'remote',
      provider: ref.provider === 'device' ? undefined : ref.provider,
      id: ref.id.trim(),
    };
  }

  return null;
}

export interface NavigateToMusicArtistOptions {
  savedArtists?: Record<string, Pick<SavedArtistRecord, 'artist_key' | 'name'>>;
  defaultProvider?: string;
  closeOverlays?: boolean;
  onBeforeNavigate?: () => void;
  onNavigate?: (route: MusicRouteState) => void;
}

/**
 * Navigates cleanly to an artist profile from ANY app view or overlay (Now Playing,
 * Queue, Lyrics, Dock, TrackList, Notification Drawer) without cutting audio playback.
 *
 * CRITICAL ORDERING: updates `#/music-lab?screen=artist...` via `navigateMusicRoute`
 * BEFORE switching `currentView` to `'music-lab'` so `App.tsx` never clobbers the query string.
 */
export function navigateToMusicArtist(
  credit: Pick<ArtistCreditItem, 'name' | 'artist'>,
  opts?: NavigateToMusicArtistOptions,
): boolean {
  if (selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) {
    return false;
  }

  const route = buildArtistRouteFromCredit(credit, {
    savedArtists: opts?.savedArtists,
    defaultProvider: opts?.defaultProvider,
  });
  if (!route) return false;

  triggerHaptic('tick');
  opts?.onBeforeNavigate?.();

  if (opts?.closeOverlays !== false) {
    const player = useMusicPlayerStore.getState();
    if (player.nowPlayingOpen) player.setNowPlayingOpen(false);
    if (player.driveModeOpen) player.setDriveModeOpen(false);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('imagex:music-close-immersive-lyrics'));
    }
  }

  if (opts?.onNavigate) {
    opts.onNavigate(route);
    return true;
  }

  // Update hash query string FIRST so App.tsx preserves `?screen=artist...` when switching views.
  navigateMusicRoute(route);

  const app = useAppStore.getState();
  if (app.currentView !== 'music-lab') {
    app.navigateToView('music-lab');
  }
  return true;
}
