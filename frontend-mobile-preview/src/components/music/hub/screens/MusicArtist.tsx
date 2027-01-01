import { getLikedSongIds, getOfflineSongIds } from '../../../../services/musicActions';
/**
 * Artist detail screen (`screen=artist`) — Plan 3 §5.4.
 *
 * - Atmospheric Hero (circular portrait, optional banner)
 * - Actions: Play, Shuffle, Start Radio, Follow/Following, Release Bell
 * - "Liked Songs by [Artist]" card shown ONLY when local likes >= 1
 * - Sections: Top Songs (top 5), Albums (release_type='album'), Singles & EPs, Related Artists
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Bell, BellOff, Check, Heart, Plus, Radio, Shuffle } from 'lucide-react';
import {
  isArtist,
  type Album,
  type Artist,
  type ArtistDetail,
  type Item,
  type Song,
} from '../../../../types/musicCatalog';
import type { MusicQueueContextSource, MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPlayerStore } from '../../../../store/useMusicPlayerStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { useEffectiveMusicMarket } from '../../../../hooks/useMusicRegionProfile';
import { translations } from '../../../../i18n/translations';
import {
  getCatalogArtist,
  MusicCatalogApiError,
  searchCatalog,
} from '../../../../services/musicCatalogApi';
import {
  findReleaseForRecording,
  pickArtworkFromCandidates,
  resolveRecordingCoverCandidates,
  resolveReleaseCoverCandidates,
} from '../../../../services/musicCoverArt';
import {
  findTrustedSavedRemoteArtistId,
  isOpaqueRemoteArtistId,
  normalizeArtistMatchText,
} from '../../../../services/musicArtistLinks';
import { MusicHero } from '../parts/MusicHero';
import { MusicActionButton, MusicPlayButton } from '../parts/MusicActionButton';
import { MusicActionMenu, MusicActionMenuItem } from '../parts/MusicActionMenu';
import { MusicShelf } from '../parts/MusicShelf';
import { MusicTrackList, type TrackListRow } from '../parts/MusicTrackList';
import { MusicScreenState } from '../parts/MusicScreenState';

export interface MusicArtistProps {
  provider?: string;
  scope?: 'remote' | 'device';
  artistId: string;
  isOfflineShell?: boolean;
  onNavigate: (next: MusicRouteState) => void;
  onBack: () => void;
  onPlaySong: (song: Song, queue?: Song[], source?: MusicQueueContextSource) => void;
  onToggleLikeSong: (song: Song) => void;
  onOpenSongMenu: (song: Song) => void;
  onAtmosphericColor?: (hex: string | null) => void;
  onLanAuthRequired?: () => void;
}

export { findTrustedSavedRemoteArtistId };

function normalizeMatchText(value: string): string {
  return normalizeArtistMatchText(value);
}

function normalizeAlbumRefId(id: string): string {
  return id.replace(/^catalog:[^:]+:/i, '').trim();
}

function albumTitleYearKey(album: Album): string {
  const normTitle = normalizeMatchText(album.title);
  const yearPart = album.year != null ? String(album.year) : '';
  return `${normTitle}|${yearPart}`;
}

export function pickBestRemoteArtistId(items: Item[], query: string): string | null {
  const target = normalizeMatchText(query);
  if (!target) return null;
  const candidates = items.filter(
    (item): item is Artist => isArtist(item) && isOpaqueRemoteArtistId(item.ref.id),
  );
  if (candidates.length === 0) return null;
  const uniqueExactIds = Array.from(
    new Set(
      candidates
        .filter((c) => normalizeMatchText(c.title) === target)
        .map((c) => c.ref.id),
    ),
  );
  return uniqueExactIds.length === 1 ? uniqueExactIds[0] : null;
}

function hasAmbiguousRemoteArtistMatch(items: Item[], query: string): boolean {
  const target = normalizeMatchText(query);
  if (!target) return false;
  const exactIds = new Set(
    items
      .filter((item): item is Artist => isArtist(item) && isOpaqueRemoteArtistId(item.ref.id))
      .filter((c) => normalizeMatchText(c.title) === target)
      .map((c) => c.ref.id),
  );
  return exactIds.size > 1;
}

export function mergeArtistDetail(prev: ArtistDetail | null, next: ArtistDetail): ArtistDetail {
  if (!prev) return next;
  if (prev.artist.ref.id && next.artist.ref.id && prev.artist.ref.id !== next.artist.ref.id) {
    return prev;
  }
  return {
    artist: {
      ...prev.artist,
      ...next.artist,
      title: next.artist.title || prev.artist.title,
      art: next.artist.art ?? prev.artist.art,
    },
    banner: next.banner ?? prev.banner,
    top_songs: next.top_songs.items.length >= prev.top_songs.items.length ? next.top_songs : prev.top_songs,
    albums: next.albums.items.length >= prev.albums.items.length ? next.albums : prev.albums,
    singles_eps: next.singles_eps.items.length >= prev.singles_eps.items.length ? next.singles_eps : prev.singles_eps,
    related_artists: next.related_artists.items.length >= prev.related_artists.items.length ? next.related_artists : prev.related_artists,
  };
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export const MusicArtist: React.FC<MusicArtistProps> = ({
  provider = 'youtube_music',
  scope = 'remote',
  artistId,
  isOfflineShell = false,
  onNavigate,
  onBack,
  onPlaySong,
  onToggleLikeSong,
  onOpenSongMenu,
  onAtmosphericColor,
  onLanAuthRequired,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const market = useEffectiveMusicMarket(language);
  const disableAnimations = useAppStore((s) => s.settings.disableAllAnimations);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const dt = t.discovery;

  const recordings = useMusicStore((s) => s.recordings);
  const releases = useMusicStore((s) => s.releases);
  const likedTracks = useMusicStore((s) => s.likedTracks);
  const entityAliases = useMusicStore((s) => s.entityAliases);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const savedAlbums = useMusicStore((s) => s.savedAlbums);
  const listeningHistory = useMusicStore((s) => s.listeningHistory);
  const savedArtists = useMusicStore((s) => s.savedArtists);
  const currentRecordingId = useMusicStore((s) => s.currentRecordingId);
  const isPlaying = useMusicStore((s) => s.isPlaying);
  const toggleFollowArtist = useMusicStore((s) => s.toggleFollowArtist);
  const toggleArtistNotifications = useMusicStore((s) => s.toggleArtistNotifications);
  const queueSource = useMusicPlayerStore((s) => s.contextSource);
  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const playerStatus = useMusicPlayerStore((s) => s.status);
  const setPlaying = useMusicPlayerStore((s) => s.setPlaying);

  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const density = useMusicPreferencesStore((s) => s.tracklistDensity);
  const offlineOnly = isOfflineShell || offlineModeManual;

  const [remoteDetail, setRemoteDetail] = useState<ArtistDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [resolutionIssue, setResolutionIssue] = useState<'none' | 'ambiguous' | 'not_found'>('none');
  const requestSeqRef = useRef(0);
  const onLanAuthRequiredRef = useRef(onLanAuthRequired);
  onLanAuthRequiredRef.current = onLanAuthRequired;
  const savedArtistsRef = useRef(savedArtists);
  savedArtistsRef.current = savedArtists;

  useEffect(() => {
    const reqSeq = ++requestSeqRef.current;
    setRemoteDetail(null);
    setResolutionIssue('none');

    if (offlineOnly || !artistId.trim()) {
      setLoading(false);
      return;
    }

    const ctrl = new AbortController();
    const isStale = () => ctrl.signal.aborted || requestSeqRef.current !== reqSeq;
    setLoading(true);

    void (async () => {
      try {
        const trustedSavedId =
          scope === 'device' || !isOpaqueRemoteArtistId(artistId)
            ? findTrustedSavedRemoteArtistId(savedArtistsRef.current, provider, artistId)
            : null;
        const needsResolution = !trustedSavedId && (scope === 'device' || !isOpaqueRemoteArtistId(artistId));
        let resolvedArtistId: string | null = trustedSavedId ?? (needsResolution ? null : artistId);

        if (needsResolution) {
          for (let attempt = 0; attempt < 2 && !resolvedArtistId; attempt++) {
            if (isStale()) return;
            let shouldRetry = false;
            try {
              const searchRes = await searchCatalog(provider, artistId, 'artists', {
                locale: language,
                market,
                limit: 5,
                signal: ctrl.signal,
                bypassCache: attempt > 0,
              });
              if (isStale()) return;
              resolvedArtistId = pickBestRemoteArtistId(searchRes.data.items, artistId);
              if (!resolvedArtistId && hasAmbiguousRemoteArtistMatch(searchRes.data.items, artistId)) {
                setResolutionIssue('ambiguous');
                break;
              }
              const hasRetryableIssue = Boolean(searchRes.issues?.some((issue) => issue.retryable));
              if (!resolvedArtistId && (searchRes.partial || hasRetryableIssue)) {
                shouldRetry = true;
              }
            } catch (err) {
              if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
                onLanAuthRequiredRef.current?.();
                return;
              }
              if (ctrl.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
                return;
              }
              shouldRetry = true;
            }

            if (!resolvedArtistId && shouldRetry && attempt === 0) {
              const ok = await waitAbortable(700, ctrl.signal);
              if (!ok || isStale()) return;
            } else {
              break;
            }
          }

        }

        if (!resolvedArtistId || isStale()) {
          if (!isStale()) {
            setResolutionIssue((prev) => (prev === 'ambiguous' ? prev : 'not_found'));
          }
          return;
        }
        const firstRes = await getCatalogArtist(provider, resolvedArtistId, {
          locale: language,
          market,
          signal: ctrl.signal,
        });
        if (isStale()) return;
        setRemoteDetail((prev) => mergeArtistDetail(prev, firstRes.data));
        setLoading(false);

        const isIncomplete =
          firstRes.partial === true || Boolean(firstRes.issues?.some((issue) => issue.retryable));
        if (isIncomplete) {
          const ok = await waitAbortable(900, ctrl.signal);
          if (!ok || isStale()) return;
          try {
            const retryRes = await getCatalogArtist(provider, resolvedArtistId, {
              locale: language,
              market,
              bypassCache: true,
              signal: ctrl.signal,
            });
            if (isStale()) return;
            if (!retryRes.data?.artist?.ref?.id || retryRes.data.artist.ref.id === resolvedArtistId) {
              setRemoteDetail((prev) => mergeArtistDetail(prev, retryRes.data));
            }
          } catch (retryErr) {
            if (retryErr instanceof MusicCatalogApiError && retryErr.requiresLanPairing) {
              onLanAuthRequiredRef.current?.();
            }
          }
        }
      } catch (err) {
        if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
          onLanAuthRequiredRef.current?.();
        }
        if (!isStale()) {
          setRemoteDetail(null);
        }
      } finally {
        if (!isStale()) {
          setLoading(false);
        }
      }
    })();

    return () => {
      ctrl.abort();
    };
  }, [provider, scope, artistId, language, market, offlineOnly]);

  const artistName = remoteDetail?.artist.title || artistId;
  const artistNameNorm = normalizeMatchText(artistName);
  const artistIdNorm = normalizeMatchText(artistId);
  const remoteArtistRef = remoteDetail?.artist.ref ?? null;
  const remoteArtistKey = remoteArtistRef
    ? `${remoteArtistRef.provider}:${remoteArtistRef.id}`
    : null;
  const localArtistKey = `device:${artistId}`;
  const fallbackArtistKey = `${scope === 'device' ? 'device' : provider}:${artistId}`;
  const artistKey = remoteArtistKey ?? fallbackArtistKey;
  const savedArtist =
    (remoteArtistKey ? savedArtists[remoteArtistKey] : undefined) ??
    savedArtists[fallbackArtistKey] ??
    savedArtists[localArtistKey] ??
    (remoteDetail?.artist.title ? savedArtists[`device:${remoteDetail.artist.title}`] : undefined);

  // Local confirmed releases & liked songs for this artist
  const localAlbums = useMemo<Album[]>(() => {
    const matchesArtist = (name: string) => {
      const norm = normalizeMatchText(name);
      return norm === artistNameNorm || (scope === 'device' && norm === artistIdNorm);
    };
    return Object.values(releases)
      .filter((r) => matchesArtist(r.album_artist))
      .map((rel) => ({
        ref: { provider: 'device', kind: 'album' as const, id: rel.release_id },
        title: rel.album_title,
        art: pickArtworkFromCandidates(
          resolveReleaseCoverCandidates(rel, {
            savedAlbums,
            recordings,
            offlineIndex,
            listeningHistory,
          }),
          rel.cover_art ?? undefined,
        ),
        artists: [{ name: rel.album_artist, artist: null }],
        release_type: 'album' as const,
        edition_label: rel.edition_label,
        year: rel.release_year,
        track_count: rel.total_tracks ?? rel.tracks.length,
        explicit: null,
      }));
  }, [releases, savedAlbums, recordings, offlineIndex, listeningHistory, artistNameNorm, artistIdNorm, scope]);

  const likedByArtistCount = useMemo(() => {
    return Object.keys(likedTracks).filter((recId) => {
      const rec = recordings[recId];
      return rec?.track_artists.some((a) => {
        const norm = normalizeMatchText(a);
        return norm === artistNameNorm || (scope === 'device' && norm === artistIdNorm);
      });
    }).length;
  }, [likedTracks, recordings, artistNameNorm, artistIdNorm, scope]);

  const topSongs: Song[] = useMemo(() => {
    if (remoteDetail?.top_songs.items.length) return remoteDetail.top_songs.items;
    return Object.values(recordings)
      .filter((r) =>
        r.track_artists.some((a) => {
          const norm = normalizeMatchText(a);
          return norm === artistNameNorm || (scope === 'device' && norm === artistIdNorm);
        }),
      )
      .slice(0, 10)
      .map((r) => {
        const off = offlineIndex[r.recording_id];
        const rel = findReleaseForRecording(r.recording_id, releases, off);
        return {
          ref: { provider: 'device', kind: 'song', id: r.recording_id },
          title: r.title,
          art: pickArtworkFromCandidates(
            resolveRecordingCoverCandidates(r, {
              release: rel,
              offline: off,
              savedAlbums,
              listeningHistory,
            }),
            rel?.cover_art ?? undefined,
          ),
          artists: r.track_artists.map((name) => ({ name, artist: null })),
          featuring: r.featuring_artists.map((name) => ({ name, artist: null })),
          version_tag: r.version_tag,
          album: rel ? { provider: 'device', kind: 'album', id: rel.release_id } : null,
          duration_ms: r.duration_ms,
          explicit: null,
          available: true,
          can_stream: true,
          can_save_offline: !off,
          can_export: Boolean(r.track_id),
        };
      });
  }, [remoteDetail, recordings, releases, savedAlbums, listeningHistory, artistNameNorm, artistIdNorm, scope, offlineIndex]);

  const topRows = useMemo<TrackListRow[]>(
    () =>
      topSongs.slice(0, 5).map((song, idx) => ({
        entryId: `top:${song.ref.provider}:${song.ref.id}:${idx}`,
        position: idx + 1,
        song,
      })),
    [topSongs],
  );

  const albumsList = useMemo<Album[]>(() => {
    const remoteAlbums = remoteDetail?.albums.items ?? [];
    if (remoteAlbums.length === 0) return localAlbums;
    if (localAlbums.length === 0) return remoteAlbums;

    const seenIds = new Set<string>();
    const seenTitleYear = new Set<string>();
    const merged: Album[] = [];

    for (const item of remoteAlbums) {
      const normId = normalizeAlbumRefId(item.ref.id);
      if (normId) seenIds.add(normId);
      seenTitleYear.add(albumTitleYearKey(item));
      merged.push(item);
    }

    for (const item of localAlbums) {
      const normId = normalizeAlbumRefId(item.ref.id);
      const titleYear = albumTitleYearKey(item);
      if ((normId && seenIds.has(normId)) || seenTitleYear.has(titleYear)) {
        continue;
      }
      if (normId) seenIds.add(normId);
      seenTitleYear.add(titleYear);
      merged.push(item);
    }

    return merged;
  }, [remoteDetail, localAlbums]);

  const singlesList = remoteDetail?.singles_eps.items || [];
  const relatedList = remoteDetail?.related_artists.items || [];

  const likedIds = useMemo(() => getLikedSongIds(likedTracks, recordings, entityAliases), [likedTracks, recordings, entityAliases]);
  const offlineIds = useMemo(() => getOfflineSongIds(offlineIndex, recordings, entityAliases), [offlineIndex, recordings, entityAliases]);

  if (loading && !remoteDetail && localAlbums.length === 0 && topSongs.length === 0) {
    return <MusicScreenState variant="loading" title={t.loading} />;
  }

  if (!remoteDetail && localAlbums.length === 0 && topSongs.length === 0) {
    if (offlineOnly) {
      return (
        <MusicScreenState
          variant="offline"
          title={t.states.offlineTitle}
          description={t.states.offlineDesc}
          actionLabel={t.back}
          onAction={onBack}
        />
      );
    }
    const searchQuery = artistId.trim();
    return (
      <MusicScreenState
        variant="not_found"
        title={t.states.notFoundTitle}
        description={
          resolutionIssue === 'ambiguous'
            ? t.player.artistAmbiguousHint
            : t.states.notFoundDesc
        }
        actionLabel={searchQuery ? t.player.searchArtistFallback : t.back}
        onAction={
          searchQuery
            ? () => onNavigate({ screen: 'search', q: searchQuery, filter: 'artists' })
            : onBack
        }
        secondaryActionLabel={searchQuery ? t.back : undefined}
        onSecondaryAction={searchQuery ? onBack : undefined}
      />
    );
  }

  const handleShuffle = () => {
    if (!topSongs.length) return;
    const shuffled = [...topSongs].sort(() => Math.random() - 0.5);
    onPlaySong(shuffled[0], shuffled, playbackSource);
  };

  const handleOpenEntity = (item: Item) => {
    const isDev = item.ref.provider === 'device';
    if (item.ref.kind === 'album') {
      onNavigate({ screen: 'album', scope: isDev ? 'device' : 'remote', provider: isDev ? undefined : item.ref.provider, id: item.ref.id });
    } else if (item.ref.kind === 'artist') {
      onNavigate({ screen: 'artist', scope: isDev ? 'device' : 'remote', provider: isDev ? undefined : item.ref.provider, id: item.ref.id });
    }
  };

  const playbackSource: MusicQueueContextSource = {
    kind: 'artist',
    scope,
    id: artistId,
    title: artistName,
    selectionKey: JSON.stringify([scope, scope === 'remote' ? provider : null, artistId, topSongs.map(({ ref }) => [ref.provider, ref.id])]),
  };
  const artistTrackIsCurrent = queueSource?.kind === playbackSource.kind
    && queueSource.selectionKey === playbackSource.selectionKey
    && topSongs.some(({ ref }) => ref.provider === currentEntry?.ref?.provider && ref.id === currentEntry?.ref?.id);
  const isArtistPlaying = artistTrackIsCurrent && playerStatus === 'playing';
  const artistRecord = {
    artist_key: artistKey,
    ref: remoteDetail?.artist.ref ?? null,
    name: artistName,
    art: remoteDetail?.artist.art ?? null,
    notify_releases: savedArtist?.notify_releases ?? false,
    followed_at: savedArtist?.followed_at ?? Date.now(),
  };
  const handlePlayArtist = () => {
    if (artistTrackIsCurrent && (playerStatus === 'playing' || playerStatus === 'paused')) {
      setPlaying(!isArtistPlaying);
    } else if (topSongs[0]) onPlaySong(topSongs[0], topSongs, playbackSource);
  };

  return (
    <div className="space-y-6 pb-6">
      <MusicHero
        eyebrow={dt.kindLabels.artist}
        title={artistName}
        covers={remoteDetail?.artist.art?.path ? [remoteDetail.artist.art.path] : []}
        bannerUrl={remoteDetail?.banner?.path ?? null}
        circularArt
        playLabel={dt.menu.playNow}
        pauseLabel={t.player.pause}
        isPlaying={isArtistPlaying}
        backLabel={t.back}
        onBack={onBack}
        onPlay={topSongs.length ? handlePlayArtist : undefined}
        onAtmosphericColor={onAtmosphericColor}
        actions={
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="music-slot-wrap">
              <MusicPlayButton
                disabled={topSongs.length === 0}
                onClick={handlePlayArtist}
                className="w-11 h-11 disabled:opacity-45"
                aria-label={isArtistPlaying ? t.player.pause : dt.menu.playNow}
                aria-pressed={isArtistPlaying}
                iconSize={22}
              />
            </span>
            <span className="music-slot-wrap">
              <MusicActionButton
                aria-pressed={Boolean(savedArtist)}
                sound="follow"
                icon={<Plus size={16} />}
                activeIcon={<Check size={16} />}
                iconSize={16}
                label={savedArtist ? dt.following : dt.follow}
                onClick={() =>
                  void toggleFollowArtist(
                    savedArtist && savedArtist.artist_key !== artistKey ? savedArtist : artistRecord,
                  )
                }
                className="h-11 text-xs font-bold"
                shellClassName={`px-4 ${
                  savedArtist
                    ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.18))] border-[var(--tl-accent-border,rgba(56,189,248,0.45))] text-[var(--music-accent-strong)]'
                    : 'border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)]'
                }`}
              />
            </span>
            <span className="music-slot-wrap">
              <MusicActionButton
                sound="bell"
                aria-pressed={Boolean(savedArtist?.notify_releases)}
                aria-label={t.topBar.notifications}
                title={t.topBar.notifications}
                onClick={() =>
                  void toggleArtistNotifications(
                    savedArtist && savedArtist.artist_key !== artistKey
                      ? { ...artistRecord, artist_key: savedArtist.artist_key }
                      : artistRecord,
                  )
                }
                icon={<BellOff size={18} />}
                activeIcon={<Bell size={18} />}
                iconSize={18}
                className="w-11 h-11 disabled:opacity-45"
                shellClassName={
                  savedArtist?.notify_releases
                    ? 'bg-amber-500/15 border-amber-400/55 text-amber-300'
                    : 'border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]'
                }
              />
            </span>
            <MusicActionMenu label={t.moreOptions} closeLabel={t.close} dragHandleLabel={t.sheet.dragHandle}>
              {(close) => (
                <>
                  <MusicActionMenuItem disabled={!topSongs.length} onClick={() => { close(); handleShuffle(); }}>
                    <Shuffle size={16} /> {dt.shuffle}
                  </MusicActionMenuItem>
                  <MusicActionMenuItem disabled={!topSongs.length} onClick={() => { close(); if (topSongs[0]) onPlaySong(topSongs[0], topSongs); }}>
                    <Radio size={16} /> {dt.startRadio}
                  </MusicActionMenuItem>
                </>
              )}
            </MusicActionMenu>
          </div>
        }
      />

      {/* "Liked Songs by [Artist]" card — shown ONLY when >= 1 local like (§5.4) */}
      {likedByArtistCount >= 1 && (
        <button
          type="button"
          onClick={() => onNavigate({ screen: 'library', tab: 'liked' })}
          className="w-full max-w-md flex items-center gap-3.5 p-3 rounded-2xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.72))] border border-[var(--tl-border,rgba(148,163,184,0.16))] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] text-left transition-colors"
        >
          <div className="w-12 h-12 rounded-full bg-gradient-to-br from-brand-500 to-purple-600 flex items-center justify-center text-white shrink-0">
            <Heart size={20} fill="currentColor" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
              {dt.artistLikedCardTitle}
            </p>
            <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
              {dt.artistLikedCardSub
                .replace('{count}', String(likedByArtistCount))
                .replace('{artist}', artistName)}
            </p>
          </div>
        </button>
      )}

      {/* Top Songs */}
      {topRows.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-lg sm:text-xl font-bold text-[var(--tl-text-primary,#f1f5f9)]">
            {dt.topSongs}
          </h2>
          <MusicTrackList
            rows={topRows}
            density={density}
            activeSongId={currentRecordingId}
            isPlaying={isPlaying}
            offlineIds={offlineIds}
            likedIds={likedIds}
            offlineOnlyMode={offlineOnly}
            disableAnimations={disableAnimations}
            labels={{
              ...dt.tableHeaders,
              jumpToActive: dt.jumpToActive,
              moreOptions: t.moreOptions,
              like: dt.menu.like,
              unlike: dt.menu.unlike,
            }}
            onPlayRow={(row, all) => onPlaySong(row.song, all.map((r) => r.song))}
            onToggleLike={onToggleLikeSong}
            onOpenMenu={onOpenSongMenu}
          />
        </section>
      )}

      {/* Albums (release_type='album' strictly) */}
      {albumsList.length > 0 && (
        <MusicShelf
          id={`artist-albums-${artistId}`}
          title={dt.albums}
          items={albumsList}
          playLabel={dt.menu.playNow}
          onOpenItem={handleOpenEntity}
        />
      )}

      {/* Singles & EPs */}
      {singlesList.length > 0 && (
        <MusicShelf
          id={`artist-singles-${artistId}`}
          title={dt.singlesEps}
          items={singlesList}
          playLabel={dt.menu.playNow}
          onOpenItem={handleOpenEntity}
        />
      )}

      {/* Related Artists */}
      {relatedList.length > 0 && (
        <MusicShelf
          id={`artist-related-${artistId}`}
          title={dt.relatedArtists}
          items={relatedList}
          playLabel={dt.menu.playNow}
          onOpenItem={handleOpenEntity}
        />
      )}
    </div>
  );
};
