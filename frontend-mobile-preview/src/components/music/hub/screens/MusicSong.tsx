import { MusicCollectionReader } from '../../../../services/musicCollectionReader';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronRight,
  Disc3,
  Download,
  Maximize2,
  MoreHorizontal,
  Radio,
  WifiOff,
} from 'lucide-react';
import { translations } from '../../../../i18n/translations';
import { findLocalRecordingIdForSong, getOfflineSongIds } from '../../../../services/musicActions';
import { shouldUseDeviceRefForOfflineSong } from '../../../../services/musicPlaybackIdentity';
import { getCoverUrl } from '../../../../services/musicApi';
import {
  getCatalogArtist,
  getCatalogRadio,
  getCatalogSong,
  MusicCatalogApiError,
} from '../../../../services/musicCatalogApi';
import {
  fetchStructuredLyricsApi,
  findActiveLyricIndex,
  lookupRemoteLyricsApi,
} from '../../../../services/musicLyricsService';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicPlayerStore } from '../../../../store/useMusicPlayerStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { useEffectiveMusicMarket } from '../../../../hooks/useMusicRegionProfile';
import { useMusicStore } from '../../../../store/useMusicStore';
import {
  refKey,
  type AlbumDetail,
  type ArtistDetail,
  type Item,
  type Ref,
  type Song,
} from '../../../../types/musicCatalog';
import type { MusicQueueContextSource, MusicRouteState } from '../../../../types/musicHub';
import { getPlaybackTimeSec, subscribePlaybackTime } from '../../player/MusicAudioEngine';
import { MusicActionButton, MusicDownloadButton, MusicLikeButton, MusicPlayButton } from '../parts/MusicActionButton';
import { MusicCoverMosaic } from '../parts/MusicCoverMosaic';
import { MusicHero } from '../parts/MusicHero';
import { MusicScreenState } from '../parts/MusicScreenState';
import { MusicShelf } from '../parts/MusicShelf';
import { MusicTrackList, type TrackListRow } from '../parts/MusicTrackList';

interface MusicSongProps {
  songRef: Song['ref'];
  initialSong?: Song;
  isOfflineShell: boolean;
  safeModeLocked: boolean;
  onNavigate: (next: MusicRouteState) => void;
  onBack: () => void;
  onPlaySong: (song: Song, queue?: Song[], source?: MusicQueueContextSource) => void;
  onToggleLikeSong: (song: Song) => void;
  onSaveSongOffline: (song: Song, origin?: Element | DOMRect | null) => void;
  onOpenLyrics?: () => void;
  onOpenSongMenu: (song: Song) => void;
  onAtmosphericColor: (hex: string | null) => void;
  onLanAuthRequired: () => void;
}

function mergeSongs(base?: Song, catalog?: Song, fallback?: Song): Song | undefined {
  if (base?.catalogOccurrence) return base;
  if (catalog && base) {
    const baseHasArtistRef = base.artists.some((a) => Boolean(a.artist));
    const catalogHasArtistRef = catalog.artists.some((a) => Boolean(a.artist));
    return {
      ...base,
      ...catalog,
      title: catalog.title || base.title,
      art: catalog.art ?? base.art,
      artists:
        catalogHasArtistRef || !baseHasArtistRef
          ? catalog.artists.length > 0
            ? catalog.artists
            : base.artists
          : base.artists,
      featuring: catalog.featuring.length > 0 ? catalog.featuring : base.featuring,
      version_tag: catalog.version_tag ?? base.version_tag,
      album: catalog.album ?? base.album,
      duration_ms: catalog.duration_ms ?? base.duration_ms,
      explicit: catalog.explicit ?? base.explicit,
      available: catalog.available || base.available,
      can_stream: catalog.can_stream || base.can_stream,
      can_save_offline: catalog.can_save_offline || base.can_save_offline,
      can_export: catalog.can_export || base.can_export,
    };
  }
  return catalog ?? base ?? fallback;
}

function formatDurationMs(ms: number | null): string | null {
  if (ms === null || ms <= 0) return null;
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export const MusicSong: React.FC<MusicSongProps> = ({
  songRef,
  initialSong: openedSong,
  isOfflineShell,
  safeModeLocked,
  onNavigate,
  onBack,
  onPlaySong,
  onToggleLikeSong,
  onSaveSongOffline,
  onOpenLyrics,
  onOpenSongMenu,
  onAtmosphericColor,
  onLanAuthRequired,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const disableAnimations = useAppStore((s) => s.settings.disableAllAnimations);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const dt = t.discovery;
  const sd = t.songDetail;
  const market = useEffectiveMusicMarket(language);
  const { id, provider } = songRef;

  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const density = useMusicPreferencesStore((s) => s.tracklistDensity);
  const offlineOnly = isOfflineShell || offlineModeManual;

  const hydrating = useMusicStore((s) => s.hydrating);
  const recordings = useMusicStore((s) => s.recordings);
  const releases = useMusicStore((s) => s.releases);
  const aliases = useMusicStore((s) => s.entityAliases);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const offlineJobs = useMusicStore((s) => s.offlineJobs);
  const likedTracks = useMusicStore((s) => s.likedTracks);
  const lyricsCache = useMusicStore((s) => s.lyricsCache);
  const cacheLyrics = useMusicStore((s) => s.cacheLyrics);
  const currentRecordingId = useMusicStore((s) => s.currentRecordingId);

  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const status = useMusicPlayerStore((s) => s.status);
  const setPlaying = useMusicPlayerStore((s) => s.setPlaying);
  const requestSeek = useMusicPlayerStore((s) => s.requestSeek);

  // Keep the exact queue snapshot available if radio has no entry for this recording.
  const [playingSong] = useState<Song | undefined>(() => {
    const entry = currentEntry;
    if (safeModeLocked || entry?.kind !== 'song') return;
    const matches = entry.ref?.kind === 'song' && entry.ref.id === id && entry.ref.provider === provider;
    if (!matches && !(provider === 'device' && entry.recording_id === id)) return;
    return {
      ref: songRef, title: entry.title, version_tag: entry.version_tag,
      artists: entry.artist_display ? [{ name: entry.artist_display, artist: null }] : [],
      featuring: [], album: entry.album_ref ?? null, art: entry.art ?? entry.album_art ?? null,
      duration_ms: entry.duration_ms, explicit: entry.explicit, catalogOccurrence: entry.catalogOccurrence,
      artOwner: entry.artOwner, available: true, can_stream: true, can_save_offline: Boolean(entry.catalogOccurrence),
      can_export: false,
    };
  });
  const initialSong = playingSong?.catalogOccurrence ? playingSong : openedSong ?? playingSong;

  const [catalogSong, setCatalogSong] = useState<Song>();
  const [requestError, setRequestError] = useState<'not_found' | 'error'>();
  const [retry, setRetry] = useState(0);

  const [radioSongs, setRadioSongs] = useState<Song[]>([]);
  const [albumDetail, setAlbumDetail] = useState<AlbumDetail | null>(null);
  const [artistDetail, setArtistDetail] = useState<ArtistDetail | null>(null);

  const [lyricsExpanded, setLyricsExpanded] = useState(false);
  const [recommendedExpanded, setRecommendedExpanded] = useState(false);
  const [popularExpanded, setPopularExpanded] = useState(false);
  const [playbackTimeSec, setPlaybackTimeSec] = useState(() => getPlaybackTimeSec());

  const lyricsAttemptedRef = useRef<Set<string>>(new Set());

  const needsEnrichment = Boolean(
    !initialSong || !initialSong.album || !initialSong.artists.some((a) => a.artist),
  );
  const fetchCatalogSong = Boolean(
    id && provider !== 'device' && !initialSong?.catalogOccurrence && !safeModeLocked && !offlineOnly && needsEnrichment,
  );

  useEffect(() => {
    if (!fetchCatalogSong) return;
    const controller = new AbortController();
    void getCatalogSong(provider, id, {
      locale: language,
      market,
      signal: controller.signal,
    })
      .then(({ data }) => {
        if (controller.signal.aborted) return;
        if (data?.ref?.kind === 'song' && data.ref.id === id && data.ref.provider === provider) {
          setCatalogSong(data);
        } else if (!initialSong) {
          setRequestError('not_found');
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof MusicCatalogApiError) {
          if (error.requiresLanPairing) onLanAuthRequired();
          if (!initialSong && (error.status === 404 || error.status === 409)) {
            setRequestError('not_found');
            return;
          }
        }
        if (!initialSong) setRequestError('error');
      });
    return () => controller.abort();
  }, [fetchCatalogSong, id, initialSong, language, market, onLanAuthRequired, provider, retry]);

  const localRecordingId = useMemo(
    () =>
      findLocalRecordingIdForSong({ ref: songRef }, recordings, aliases) ??
      (provider === 'device' ? id : `rec:${provider}:${id}`),
    [aliases, id, provider, recordings, songRef],
  );
  const localRecording = recordings[localRecordingId];
  const downloaded = offlineIndex[localRecordingId];

  const deviceSong = useMemo<Song | undefined>(() => {
    if (!localRecording) return undefined;
    const playable = Boolean(downloaded || localRecording.track_id || localRecording.source_ref?.external_id);
    const useDeviceRef = shouldUseDeviceRefForOfflineSong(localRecording, downloaded, false);
    return {
      ref: useDeviceRef
        ? { provider: 'device', kind: 'song', id: localRecordingId }
        : { provider, kind: 'song', id },
      title: localRecording.title,
      art: localRecording.cover_url
        ? { path: localRecording.cover_url, role: 'cover', width: 544, height: 544 }
        : null,
      artists: localRecording.track_artists.map((name) => ({ name, artist: null })),
      featuring: localRecording.featuring_artists.map((name) => ({ name, artist: null })),
      version_tag: localRecording.version_tag,
      album: null,
      duration_ms: localRecording.duration_ms,
      explicit: null,
      available: playable,
      can_stream: playable,
      can_save_offline: playable && !downloaded,
      can_export: Boolean(localRecording.track_id),
    };
  }, [downloaded, id, localRecording, localRecordingId, provider]);

  const song = safeModeLocked ? undefined : mergeSongs(initialSong, catalogSong, deviceSong);

  const resolvedRecordingId = useMemo(
    () => (song ? findLocalRecordingIdForSong(song, recordings, aliases) : null),
    [aliases, recordings, song],
  );

  // Resolve matching local release when available
  const localAlbumRelease = useMemo(() => {
    if (!song) return null;
    if (song.album?.id) {
      const direct =
        releases[song.album.id] || releases[`catalog:${song.album.provider}:${song.album.id}`];
      if (direct || song.catalogOccurrence) return direct ?? null;
    }
    const targetRec = resolvedRecordingId || localRecordingId;
    return (
      Object.values(releases).find((rel) =>
        rel.tracks.some((rt) => rt.recording_id === targetRec || rt.recording_id === song.ref.id),
      ) ?? null
    );
  }, [localRecordingId, releases, resolvedRecordingId, song]);

  // Fetch radio / recommended songs
  useEffect(() => {
    if (!song || song.ref.provider === 'device' || offlineOnly || safeModeLocked) {
      setRadioSongs([]);
      return;
    }
    const ctrl = new AbortController();
    void getCatalogRadio(song.ref.provider, song.ref.id, {
      locale: language,
      market,
      limit: 16,
      signal: ctrl.signal,
    })
      .then((res) => {
        if (ctrl.signal.aborted) return;
        const seen = new Set<string>([refKey(song.ref)]);
        const next: Song[] = [];
        for (const item of res.data.items) {
          const k = refKey(item.ref);
          if (seen.has(k)) continue;
          seen.add(k);
          next.push(item);
        }
        setRadioSongs(next);
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
          onLanAuthRequired();
        }
      });
    return () => ctrl.abort();
  }, [language, market, offlineOnly, onLanAuthRequired, safeModeLocked, song?.ref.id, song?.ref.provider]);

  // Fetch remote album detail
  const songAlbumProvider = song?.album?.provider;
  const songAlbumId = song?.album?.id;
  useEffect(() => {
    if (!songAlbumProvider || !songAlbumId || songAlbumProvider === 'device' || offlineOnly || safeModeLocked) {
      setAlbumDetail(null);
      return;
    }
    const ctrl = new AbortController();
    setAlbumDetail(null);
    void MusicCollectionReader.open('album', {
      provider: songAlbumProvider, id: songAlbumId, locale: language, market,
    }, ctrl.signal)
      .then(async reader => {
        if (ctrl.signal.aborted) return;
        const publish = () => { if (!ctrl.signal.aborted) setAlbumDetail(reader.current().detail); };
        reader.subscribe(publish);
        publish();
        await reader.awaitSettled();
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
          onLanAuthRequired();
        }
      });
    return () => ctrl.abort();
  }, [language, market, offlineOnly, onLanAuthRequired, safeModeLocked, songAlbumId, songAlbumProvider]);

  // Resolve primary artist ref from song or album credits
  const primaryArtistRef = useMemo<Ref<'artist'> | null>(() => {
    if (!song) return null;
    const direct = song.artists.find((a) => a.artist)?.artist;
    if (direct) return direct;
    return albumDetail?.album.artists.find((a) => a.artist)?.artist ?? null;
  }, [albumDetail, song]);

  const primaryArtistName = useMemo(() => {
    if (!song) return '';
    return song.artists[0]?.name || albumDetail?.album.artists[0]?.name || '';
  }, [albumDetail, song]);

  // Fetch remote artist detail (portrait, top songs, discography)
  const artistProvider = primaryArtistRef?.provider;
  const artistId = primaryArtistRef?.id;
  useEffect(() => {
    if (!artistProvider || !artistId || artistProvider === 'device' || offlineOnly || safeModeLocked) {
      setArtistDetail(null);
      return;
    }
    const ctrl = new AbortController();
    void getCatalogArtist(artistProvider, artistId, {
      locale: language,
      market,
      signal: ctrl.signal,
    })
      .then((res) => {
        if (!ctrl.signal.aborted) setArtistDetail(res.data);
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
          onLanAuthRequired();
        }
      });
    return () => ctrl.abort();
  }, [artistId, artistProvider, language, market, onLanAuthRequired, safeModeLocked]);

  // Lyrics lookup & cache
  const lyricsKey = resolvedRecordingId || localRecordingId || song?.ref.id || '';
  const cachedLyrics = lyricsKey ? lyricsCache[lyricsKey] : undefined;
  const songTitleForLyrics = song?.title || '';
  const songDurationSec = song?.duration_ms ? song.duration_ms / 1000 : null;
  const localTrackId = localRecording?.track_id || null;

  useEffect(() => {
    if (!songTitleForLyrics || !lyricsKey || cachedLyrics || safeModeLocked) return;
    if (offlineOnly && !localTrackId) return;
    if (lyricsAttemptedRef.current.has(lyricsKey)) return;
    lyricsAttemptedRef.current.add(lyricsKey);
    let cancelled = false;

    const promise = localTrackId
      ? fetchStructuredLyricsApi(localTrackId, lyricsKey).then((res) =>
          res ??
          (!offlineOnly
            ? lookupRemoteLyricsApi(songTitleForLyrics, primaryArtistName, songDurationSec, lyricsKey)
            : null),
        )
      : lookupRemoteLyricsApi(songTitleForLyrics, primaryArtistName, songDurationSec, lyricsKey);

    void promise.then((res) => {
      if (!cancelled && res && (res.lines.length > 0 || res.plain_text.trim())) {
        void cacheLyrics(res);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    cacheLyrics,
    cachedLyrics,
    localTrackId,
    lyricsKey,
    offlineOnly,
    primaryArtistName,
    safeModeLocked,
    songDurationSec,
    songTitleForLyrics,
  ]);

  const isCurrent =
    currentEntry?.kind === 'song' &&
    Boolean(
      song &&
        ((currentEntry.ref && refKey(currentEntry.ref) === refKey(song.ref)) ||
          (resolvedRecordingId && resolvedRecordingId === currentEntry.recording_id)),
    );

  useEffect(() => {
    if (!isCurrent || !cachedLyrics?.synced) return;
    return subscribePlaybackTime(setPlaybackTimeSec);
  }, [cachedLyrics?.synced, isCurrent]);

  const likedIds = useMemo(() => {
    const ids = new Set(Object.keys(likedTracks));
    for (const key of ids) {
      const ext = recordings[key]?.source_ref?.external_id;
      if (ext) ids.add(ext);
    }
    for (const alias of Object.values(aliases)) {
      if (likedTracks[alias.local_id]) ids.add(alias.external_id);
    }
    return ids;
  }, [aliases, likedTracks, recordings]);

  const offlineIds = useMemo(
    () => getOfflineSongIds(offlineIndex, recordings, aliases),
    [aliases, offlineIndex, recordings],
  );

  // Local offline fallback for recommended songs when offline or on device
  const effectiveRecommended = useMemo<Song[]>(() => {
    if (radioSongs.length > 0) return radioSongs;
    if (!song || (!offlineOnly && song.ref.provider !== 'device')) return [];
    const targetArtist = primaryArtistName.trim().toLowerCase();
    if (!targetArtist) return [];
    const currentIds = new Set(
      [song.ref.id, resolvedRecordingId, localRecordingId].filter(Boolean) as string[],
    );
    const out: Song[] = [];
    for (const rec of Object.values(recordings)) {
      if (currentIds.has(rec.recording_id)) continue;
      if (rec.source_ref?.external_id && currentIds.has(rec.source_ref.external_id)) continue;
      const matchesArtist = rec.track_artists.some(
        (name) => name.trim().toLowerCase() === targetArtist,
      );
      if (!matchesArtist) continue;
      const isOff = Boolean(offlineIndex[rec.recording_id]);
      if (offlineOnly && !isOff) continue;
      const playable = Boolean(isOff || rec.track_id || rec.source_ref?.external_id);
      out.push({
        ref: { provider: 'device', kind: 'song', id: rec.recording_id },
        title: rec.title,
        art: rec.cover_url
          ? { path: rec.cover_url, role: 'cover', width: 544, height: 544 }
          : null,
        artists: rec.track_artists.map((name) => ({ name, artist: null })),
        featuring: rec.featuring_artists.map((name) => ({ name, artist: null })),
        version_tag: rec.version_tag,
        album: null,
        duration_ms: rec.duration_ms,
        explicit: null,
        available: playable,
        can_stream: playable,
        can_save_offline: false,
        can_export: Boolean(rec.track_id),
      });
      if (out.length >= 10) break;
    }
    return out;
  }, [localRecordingId, offlineIndex, offlineOnly, primaryArtistName, radioSongs, recordings, resolvedRecordingId, song]);

  const albumTracks = useMemo<TrackListRow[]>(() => {
    if (albumDetail?.tracks.items.length) {
      return albumDetail.tracks.items.map((row, idx) => ({
        entryId: `album:${row.song.ref.provider}:${row.song.ref.id}:${row.disc_number ?? 1}:${row.track_number ?? idx + 1}`,
        position: idx + 1,
        discNumber: row.disc_number,
        trackNumber: row.track_number,
        song: row.song,
        albumTitle: albumDetail.album.title,
      }));
    }
    if (localAlbumRelease?.tracks.length) {
      const coverArt = localAlbumRelease.cover_art
        ? {
            path: getCoverUrl(localAlbumRelease.cover_art.cover_id),
            role: 'cover' as const,
            width: localAlbumRelease.cover_art.width,
            height: localAlbumRelease.cover_art.height,
          }
        : null;
      return localAlbumRelease.tracks.map((rt, idx) => {
        const rec = rt.recording || recordings[rt.recording_id];
        const trackSong: Song = {
          ref: { provider: 'device', kind: 'song', id: rt.recording_id },
          title: rec?.title || rt.recording_id,
          art: coverArt,
          artists: (rec?.track_artists?.length
            ? rec.track_artists
            : [localAlbumRelease.album_artist]
          ).map((name) => ({ name, artist: null })),
          featuring: (rec?.featuring_artists || []).map((name) => ({ name, artist: null })),
          version_tag: rec?.version_tag ?? null,
          album: { provider: 'device', kind: 'album', id: localAlbumRelease.release_id },
          duration_ms: rec?.duration_ms ?? null,
          explicit: null,
          available: true,
          can_stream: true,
          can_save_offline: !offlineIndex[rt.recording_id],
          can_export: Boolean(rec?.track_id),
        };
        return {
          entryId: `local-album:${rt.recording_id}:${idx}`,
          position: idx + 1,
          discNumber: rt.disc_number,
          trackNumber: rt.track_number,
          song: trackSong,
          albumTitle: localAlbumRelease.album_title,
        };
      });
    }
    return [];
  }, [albumDetail, localAlbumRelease, offlineIndex, recordings]);

  const artistTopSongs = useMemo(() => {
    return artistDetail?.top_songs.items ?? [];
  }, [artistDetail]);

  const artistReleases = useMemo<Item[]>(() => {
    if (!artistDetail) return [];
    const seen = new Set<string>();
    const combined: Item[] = [];
    for (const item of [...artistDetail.albums.items, ...artistDetail.singles_eps.items]) {
      const key = refKey(item.ref);
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push(item);
      if (combined.length >= 12) break;
    }
    return combined;
  }, [artistDetail]);

  if (!song) {
    if ((fetchCatalogSong && !requestError) || (!safeModeLocked && hydrating)) {
      return <MusicScreenState variant="loading" title={t.loading} />;
    }
    const variant = requestError || (offlineOnly ? 'offline' : 'not_found');
    const [title, description] = {
      error: [t.states.errorTitle, t.states.errorDesc],
      offline: [t.states.offlineTitle, t.states.offlineDesc],
      not_found: [t.states.notFoundTitle, t.states.notFoundDesc],
    }[variant];
    return (
      <MusicScreenState
        variant={variant}
        title={title}
        description={description}
        actionLabel={variant === 'error' ? t.retry : t.back}
        onAction={
          variant === 'error'
            ? () => {
                setRequestError(undefined);
                setRetry((value) => value + 1);
              }
            : onBack
        }
        secondaryActionLabel={variant === 'error' ? t.back : undefined}
        onSecondaryAction={onBack}
      />
    );
  }

  const isDownloaded = Boolean(
    (resolvedRecordingId && offlineIndex[resolvedRecordingId]) ||
      offlineIndex[localRecordingId] ||
      offlineIds.has(song.ref.id),
  );
  const isPlaying = isCurrent && status === 'playing';
  const canPlay =
    song.available &&
    (offlineOnly ? isDownloaded : song.can_stream);
  const handlePlay = () => {
    if (isCurrent && (status === 'playing' || status === 'paused')) setPlaying(!isPlaying);
    else if (effectiveRecommended.length > 0) {
      onPlaySong(song, [song, ...effectiveRecommended], {
        kind: 'radio',
        scope: song.ref.provider === 'device' ? 'device' : 'remote',
        id: song.ref.id,
        title: song.title,
      });
    } else {
      onPlaySong(song);
    }
  };

  const title = song.version_tag ? `${song.title} (${song.version_tag})` : song.title;
  const duration = formatDurationMs(song.duration_ms);
  const trackRecKey = resolvedRecordingId || localRecordingId;
  const isLiked = Boolean(
    likedIds.has(song.ref.id) ||
      (resolvedRecordingId && likedTracks[resolvedRecordingId]) ||
      likedTracks[localRecordingId],
  );
  const offlineJobState = offlineJobs[trackRecKey]?.state;
  const isDownloading =
    offlineJobState === 'queued' ||
    offlineJobState === 'downloading' ||
    offlineJobState === 'persisting_client';

  const albumTitle = albumDetail?.album.title || localAlbumRelease?.album_title || null;
  const albumYear = albumDetail?.album.year || localAlbumRelease?.release_year || null;
  const albumCover =
    albumDetail?.album.art?.path ||
    (localAlbumRelease?.cover_art ? getCoverUrl(localAlbumRelease.cover_art.cover_id) : null) ||
    song.art?.path ||
    null;
  const canOpenAlbum = Boolean(song.album || localAlbumRelease);

  const openAlbum = () => {
    if (song.album) {
      onNavigate({
        screen: 'album',
        scope: song.album.provider === 'device' ? 'device' : 'remote',
        provider: song.album.provider === 'device' ? undefined : song.album.provider,
        id: song.album.id,
      });
    } else if (localAlbumRelease) {
      onNavigate({
        screen: 'album',
        scope: 'device',
        id: localAlbumRelease.release_id,
      });
    }
  };

  const openArtistCredit = (name: string, directRef?: Ref<'artist'> | null) => {
    const matchedFromAlbum =
      albumDetail?.album.artists.find(
        (a) => a.artist && a.name.trim().toLowerCase() === name.trim().toLowerCase(),
      )?.artist ?? null;
    const targetRef = directRef || matchedFromAlbum || (name === primaryArtistName ? primaryArtistRef : null);
    if (targetRef) {
      onNavigate({
        screen: 'artist',
        scope: targetRef.provider === 'device' ? 'device' : 'remote',
        provider: targetRef.provider === 'device' ? undefined : targetRef.provider,
        id: targetRef.id,
      });
    } else if (!offlineOnly && !safeModeLocked && name.trim()) {
      onNavigate({ screen: 'search', q: name.trim(), filter: 'artists' });
    }
  };

  const allCredits = [...song.artists, ...song.featuring];
  const activeSongId = currentEntry?.ref?.id || currentRecordingId || null;

  const trackListLabels = {
    ...dt.tableHeaders,
    jumpToActive: dt.jumpToActive,
    moreOptions: t.moreOptions,
    like: dt.menu.like,
    unlike: dt.menu.unlike,
  };

  const lyricLines =
    cachedLyrics?.lines.filter((l) => l.text.trim()) ??
    (cachedLyrics?.plain_text
      ? cachedLyrics.plain_text
          .split('\n')
          .map((text) => ({ start_ms: null, text: text.trim() }))
          .filter((l) => l.text)
      : []);
  const hasLyrics = lyricLines.length > 0;
  const visibleLyricLines = lyricsExpanded ? lyricLines : lyricLines.slice(0, 10);
  const activeLyricIdx =
    isCurrent && cachedLyrics?.synced
      ? findActiveLyricIndex(lyricLines, playbackTimeSec * 1000)
      : -1;

  const recommendedRows: TrackListRow[] = (
    recommendedExpanded ? effectiveRecommended.slice(0, 15) : effectiveRecommended.slice(0, 5)
  ).map((item, idx) => ({
    entryId: `rec-row:${refKey(item.ref)}:${idx}`,
    position: idx + 1,
    song: item,
  }));

  const popularRows: TrackListRow[] = (
    popularExpanded ? artistTopSongs.slice(0, 10) : artistTopSongs.slice(0, 5)
  ).map((item, idx) => ({
    entryId: `pop-row:${refKey(item.ref)}:${idx}`,
    position: idx + 1,
    song: item,
  }));

  const visibleAlbumRows = albumTracks.slice(0, 6);
  const showSpotlight = Boolean(primaryArtistName || canOpenAlbum);

  const artistPortrait = artistDetail?.artist.art?.path || song.art?.path || null;

  return (
    <div className="music-collection-screen space-y-7 pb-8">
      <MusicHero
        eyebrow={dt.kindLabels.song}
        title={title}
        subtitle={
          allCredits.length > 0 && (
            <div className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-1 sm:justify-start">
              {allCredits.map(({ name, artist }, index) => {
                const clickable = Boolean(artist || primaryArtistRef || (!offlineOnly && !safeModeLocked));
                return (
                  <React.Fragment key={`${name}:${index}`}>
                    {index > 0 && (
                      <span className="text-[var(--tl-text-muted,#64748b)]" aria-hidden="true">
                        ·
                      </span>
                    )}
                    {clickable ? (
                      <button
                        type="button"
                        onClick={() => openArtistCredit(name, artist)}
                        className="font-bold text-[var(--tl-text-primary,#f1f5f9)] hover:underline"
                      >
                        {name}
                      </button>
                    ) : (
                      <span className="font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{name}</span>
                    )}
                  </React.Fragment>
                );
              })}
            </div>
          )
        }
        metaLine={
          (song.explicit === true || albumTitle || albumYear || duration || isDownloaded) && (
            <span className="inline-flex flex-wrap items-center justify-center gap-x-2 gap-y-1 sm:justify-start">
              {song.explicit === true && (
                <span
                  title={sd.explicitBadge}
                  aria-label={sd.explicitBadge}
                  className="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider bg-[var(--tl-surface-hover,rgba(148,163,184,0.18))] text-[var(--tl-text-primary,#f1f5f9)]"
                >
                  E
                </span>
              )}
              {albumTitle && canOpenAlbum && (
                <button
                  type="button"
                  onClick={openAlbum}
                  className="font-medium text-[var(--tl-text-primary,#f1f5f9)] hover:underline truncate max-w-[240px]"
                >
                  {albumTitle}
                </button>
              )}
              {albumYear && <span>· {albumYear}</span>}
              {duration && <span className="font-mono tabular-nums">{albumTitle || albumYear ? `· ${duration}` : duration}</span>}
              {isDownloaded && (
                <span className="inline-flex items-center gap-1 text-emerald-400 font-medium">
                  · <WifiOff size={12} aria-hidden="true" /> {sd.savedOffline}
                </span>
              )}
            </span>
          )
        }
        covers={song.art?.path ? [song.art.path] : []}
        playLabel={dt.menu.playNow}
        pauseLabel={t.player.pause}
        isPlaying={isPlaying}
        backLabel={t.back}
        onBack={onBack}
        onPlay={canPlay ? handlePlay : undefined}
        onAtmosphericColor={onAtmosphericColor}
        actions={
          <div data-music-wave-host className="flex flex-wrap items-center gap-2.5">
            <span className="music-slot-wrap">
              <MusicPlayButton
                onClick={handlePlay}
                disabled={!canPlay}
                aria-label={isPlaying ? t.player.pause : dt.menu.playNow}
                aria-pressed={isPlaying}
                className="w-11 h-11 disabled:opacity-45"
                iconSize={22}
              />
            </span>
            <span className="music-slot-wrap">
              <MusicLikeButton
                onClick={() => onToggleLikeSong(song)}
                aria-pressed={isLiked}
                aria-label={isLiked ? dt.menu.unlike : dt.menu.like}
                title={isLiked ? dt.menu.unlike : dt.menu.like}
                className="w-11 h-11"
                iconSize={18}
              />
            </span>
            <span className="music-slot-wrap">
              {(() => {
                const isError = !isDownloaded && !isDownloading && offlineJobState === 'error';
                const dlState = isDownloading
                  ? 'downloading'
                  : isDownloaded
                    ? 'complete'
                    : isError
                      ? 'error'
                      : 'idle';
                const retryLabel = language === 'pt-BR' ? 'Falha ao baixar — tentar novamente' : 'Download failed — retry';
                const dlLabel = isDownloaded ? sd.savedOffline : isError ? retryLabel : dt.saveOffline;
                return (
                  <MusicDownloadButton
                    state={dlState}
                    iconSize={18}
                    disabled={(!song.can_save_offline && !isDownloaded) || offlineOnly}
                    aria-label={dlLabel}
                    title={dlLabel}
                    onClick={(e) => {
                      if (!isDownloaded && !isDownloading) onSaveSongOffline(song, e.currentTarget);
                    }}
                    className="w-11 h-11 disabled:opacity-45"
                  />
                );
              })()}
            </span>
            <span className="music-slot-wrap">
              <button
                type="button"
                onClick={() => onOpenSongMenu(song)}
                aria-label={t.moreOptions}
                title={t.moreOptions}
                className="music-tier1 w-11 h-11 inline-flex items-center justify-center rounded-full border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)]"
              >
                <MoreHorizontal size={20} />
              </button>
            </span>
          </div>
        }
      />

      {/* Lyrics & Artist / Album Spotlight (Spotify / YouTube Music layout) */}
      {(hasLyrics || showSpotlight) && (
        <section
          className={
            hasLyrics && showSpotlight
              ? 'grid grid-cols-1 lg:grid-cols-12 gap-5 items-start'
              : 'space-y-4'
          }
        >
          {hasLyrics && (
            <div
              className={`${
                showSpotlight ? 'lg:col-span-7' : ''
              } rounded-2xl p-5 bg-[var(--tl-surface,#111827)]/70 border border-[var(--tl-border,rgba(148,163,184,0.14))] space-y-3`}
            >
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-lg font-bold text-[var(--tl-text-primary,#f1f5f9)]">
                  {t.player.tabLyrics}
                </h2>
                {isCurrent && onOpenLyrics && (
                  <button
                    type="button"
                    onClick={onOpenLyrics}
                    className="music-tier1 h-9 inline-flex items-center justify-center gap-1.5 px-3 rounded-full text-xs font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] leading-tight"
                  >
                    <Maximize2 size={13} aria-hidden="true" />
                    {sd.openImmersiveLyrics}
                  </button>
                )}
              </div>

              <div className="space-y-1.5 text-sm leading-relaxed">
                {visibleLyricLines.map((line, idx) => {
                  const isLineActive = idx === activeLyricIdx;
                  const canSeekLine = isCurrent && cachedLyrics?.synced && line.start_ms !== null;
                  return canSeekLine ? (
                    <button
                      key={`lyric:${idx}`}
                      type="button"
                      onClick={() => requestSeek((line.start_ms ?? 0) / 1000)}
                      className={`block w-full text-left rounded-lg px-2 py-1 -mx-2 transition-colors hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] ${
                        isLineActive
                          ? 'text-[var(--tl-text-primary,#f1f5f9)] font-semibold'
                          : 'text-[var(--tl-text-secondary,#94a3b8)]'
                      }`}
                    >
                      {line.text}
                    </button>
                  ) : (
                    <p
                      key={`lyric:${idx}`}
                      className={
                        isLineActive
                          ? 'text-[var(--tl-text-primary,#f1f5f9)] font-semibold'
                          : 'text-[var(--tl-text-secondary,#94a3b8)]'
                      }
                    >
                      {line.text}
                    </p>
                  );
                })}
              </div>

              {lyricLines.length > 10 && (
                <button
                  type="button"
                  onClick={() => setLyricsExpanded((v) => !v)}
                  className="music-tier1 h-9 inline-flex items-center justify-center px-3.5 rounded-full text-xs font-semibold border border-[var(--tl-border,rgba(148,163,184,0.2))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] leading-tight"
                >
                  {lyricsExpanded ? sd.showLess : sd.showMore}
                </button>
              )}
            </div>
          )}

          {showSpotlight && (
            <div
              className={
                hasLyrics
                  ? 'lg:col-span-5 space-y-3'
                  : 'grid grid-cols-1 sm:grid-cols-2 gap-3'
              }
            >
              {primaryArtistName && (
                <button
                  type="button"
                  onClick={() => openArtistCredit(primaryArtistName, primaryArtistRef)}
                  disabled={!primaryArtistRef && (offlineOnly || safeModeLocked)}
                  className="music-card-lift w-full flex items-center gap-3.5 p-3 rounded-2xl bg-[var(--tl-surface,#111827)]/70 hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] border border-[var(--tl-border,rgba(148,163,184,0.14))] text-left transition-colors disabled:opacity-60"
                >
                  <MusicCoverMosaic
                    covers={artistPortrait ? [artistPortrait] : []}
                    alt={primaryArtistName}
                    sizeClass="w-14 h-14"
                    roundedClass="rounded-full"
                    iconSize={22}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
                      {sd.artistRole}
                    </p>
                    <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                      {primaryArtistName}
                    </p>
                  </div>
                  <ChevronRight
                    size={16}
                    className="shrink-0 text-[var(--tl-text-muted,#64748b)]"
                    aria-hidden="true"
                  />
                </button>
              )}

              {canOpenAlbum && (
                <button
                  type="button"
                  onClick={openAlbum}
                  className="music-card-lift w-full flex items-center gap-3.5 p-3 rounded-2xl bg-[var(--tl-surface,#111827)]/70 hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] border border-[var(--tl-border,rgba(148,163,184,0.14))] text-left transition-colors"
                >
                  <MusicCoverMosaic
                    covers={albumCover ? [albumCover] : []}
                    alt={albumTitle || title}
                    sizeClass="w-14 h-14"
                    roundedClass="rounded-xl"
                    iconSize={22}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
                      {sd.fromAlbum}
                    </p>
                    <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                      {albumTitle || dt.kindLabels.album}
                    </p>
                    {(albumYear || albumTracks.length > 0) && (
                      <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                        {[
                          albumYear ? String(albumYear) : null,
                          albumTracks.length > 0
                            ? sd.tracksCount.replace('{count}', String(albumTracks.length))
                            : null,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </p>
                    )}
                  </div>
                  <ChevronRight
                    size={16}
                    className="shrink-0 text-[var(--tl-text-muted,#64748b)]"
                    aria-hidden="true"
                  />
                </button>
              )}
            </div>
          )}
        </section>
      )}

      {/* Recommended / Similar Songs (Spotify "Recommended" / YTM Radio) */}
      {recommendedRows.length > 0 && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
                {sd.recommendedSub}
              </p>
              <h2 className="text-lg sm:text-xl font-bold text-[var(--tl-text-primary,#f1f5f9)]">
                {sd.recommendedTitle}
              </h2>
            </div>
            <button
              type="button"
              onClick={() =>
                onPlaySong(song, [song, ...effectiveRecommended], {
                  kind: 'radio',
                  scope: song.ref.provider === 'device' ? 'device' : 'remote',
                  id: song.ref.id,
                  title: song.title,
                })
              }
              disabled={!canPlay}
              className="music-tier1 h-9 inline-flex items-center justify-center gap-1.5 px-3.5 rounded-full text-xs font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] disabled:opacity-45 leading-tight"
            >
              <Radio size={14} aria-hidden="true" />
              {dt.startRadio}
            </button>
          </div>

          <MusicTrackList
            rows={recommendedRows}
            density={density}
            showCover
            activeSongId={activeSongId}
            isPlaying={status === 'playing'}
            offlineIds={offlineIds}
            likedIds={likedIds}
            offlineOnlyMode={offlineOnly}
            disableAnimations={disableAnimations}
            labels={trackListLabels}
            onPlayRow={(row, all) =>
              onPlaySong(
                row.song,
                all.map((r) => r.song),
                {
                  kind: 'radio',
                  scope: row.song.ref.provider === 'device' ? 'device' : 'remote',
                  id: song.ref.id,
                  title: song.title,
                },
              )
            }
            onToggleLike={onToggleLikeSong}
            onOpenMenu={onOpenSongMenu}
          />

          {effectiveRecommended.length > 5 && (
            <button
              type="button"
              onClick={() => setRecommendedExpanded((v) => !v)}
              className="music-tier1 h-9 inline-flex items-center justify-center px-4 rounded-full text-xs font-semibold border border-[var(--tl-border,rgba(148,163,184,0.2))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] leading-tight"
            >
              {recommendedExpanded ? sd.showLess : sd.showMore}
            </button>
          )}
        </section>
      )}

      {/* Popular Tracks by Artist */}
      {popularRows.length > 0 && primaryArtistName && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <h2 className="text-lg sm:text-xl font-bold text-[var(--tl-text-primary,#f1f5f9)]">
              {sd.popularByArtist.replace('{artist}', primaryArtistName)}
            </h2>
            {primaryArtistRef && (
              <button
                type="button"
                onClick={() => openArtistCredit(primaryArtistName, primaryArtistRef)}
                className="music-tier1 h-9 inline-flex items-center justify-center px-3.5 rounded-full text-xs font-semibold border border-[var(--tl-border,rgba(148,163,184,0.2))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] leading-tight"
              >
                {sd.viewArtist}
              </button>
            )}
          </div>

          <MusicTrackList
            rows={popularRows}
            density={density}
            showCover
            activeSongId={activeSongId}
            isPlaying={status === 'playing'}
            offlineIds={offlineIds}
            likedIds={likedIds}
            offlineOnlyMode={offlineOnly}
            disableAnimations={disableAnimations}
            labels={trackListLabels}
            onPlayRow={(row, all) =>
              onPlaySong(
                row.song,
                all.map((r) => r.song),
                primaryArtistRef
                  ? {
                      kind: 'artist',
                      scope: primaryArtistRef.provider === 'device' ? 'device' : 'remote',
                      id: primaryArtistRef.id,
                      title: primaryArtistName,
                    }
                  : undefined,
              )
            }
            onToggleLike={onToggleLikeSong}
            onOpenMenu={onOpenSongMenu}
          />

          {artistTopSongs.length > 5 && (
            <button
              type="button"
              onClick={() => setPopularExpanded((v) => !v)}
              className="music-tier1 h-9 inline-flex items-center justify-center px-4 rounded-full text-xs font-semibold border border-[var(--tl-border,rgba(148,163,184,0.2))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] leading-tight"
            >
              {popularExpanded ? sd.showLess : sd.showMore}
            </button>
          )}
        </section>
      )}

      {/* From the Album Tracklist */}
      {albumTracks.length > 1 && albumTitle && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="min-w-0 flex items-center gap-3">
              <button
                type="button"
                onClick={openAlbum}
                className="shrink-0 rounded-xl focus-visible:outline-2 focus-visible:outline-[var(--border-focus,#38bdf8)]"
              >
                <MusicCoverMosaic
                  covers={albumCover ? [albumCover] : []}
                  alt={albumTitle}
                  sizeClass="w-11 h-11"
                  roundedClass="rounded-xl"
                  iconSize={18}
                />
              </button>
              <div className="min-w-0">
                <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
                  {sd.fromAlbum}
                </p>
                <button
                  type="button"
                  onClick={openAlbum}
                  className="text-base sm:text-lg font-bold text-[var(--tl-text-primary,#f1f5f9)] hover:underline truncate block max-w-full text-left"
                >
                  {albumTitle}
                </button>
              </div>
            </div>

            {albumTracks.length > 6 && (
              <button
                type="button"
                onClick={openAlbum}
                className="music-tier1 h-9 inline-flex items-center justify-center gap-1.5 px-3.5 rounded-full text-xs font-semibold border border-[var(--tl-border,rgba(148,163,184,0.2))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] leading-tight"
              >
                <Disc3 size={14} aria-hidden="true" />
                {sd.viewFullAlbum}
              </button>
            )}
          </div>

          <MusicTrackList
            rows={visibleAlbumRows}
            density={density}
            showCover={false}
            activeSongId={activeSongId}
            isPlaying={status === 'playing'}
            offlineIds={offlineIds}
            likedIds={likedIds}
            offlineOnlyMode={offlineOnly}
            disableAnimations={disableAnimations}
            labels={trackListLabels}
            onPlayRow={(row) =>
              onPlaySong(
                row.song,
                albumTracks.map((r) => r.song),
                song.album || localAlbumRelease
                  ? {
                      kind: 'album',
                      scope: song.album && song.album.provider !== 'device' ? 'remote' : 'device',
                      id: song.album?.id || localAlbumRelease?.release_id || '',
                      title: albumTitle,
                    }
                  : undefined,
              )
            }
            onToggleLike={onToggleLikeSong}
            onOpenMenu={onOpenSongMenu}
          />
        </section>
      )}

      {/* More Releases by Artist */}
      {artistReleases.length > 0 && primaryArtistName && (
        <MusicShelf
          id={`song-artist-releases-${song.ref.id}`}
          title={sd.moreByArtist.replace('{artist}', primaryArtistName)}
          items={artistReleases}
          playLabel={dt.menu.playNow}
          onOpenItem={(item) => {
            if (item.ref.kind === 'album') {
              onNavigate({
                screen: 'album',
                scope: item.ref.provider === 'device' ? 'device' : 'remote',
                provider: item.ref.provider === 'device' ? undefined : item.ref.provider,
                id: item.ref.id,
              });
            }
          }}
        />
      )}
    </div>
  );
};
