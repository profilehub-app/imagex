/**
 * Album / Edition detail screen (`screen=album`) — Plan 3 §5.5.
 *
 * - Full-Width Horizontal Hero (`MusicHero`) + sticky compact header
 * - Actions: Play 56/52px, Shuffle, Save to library, Save offline (with MB confirmation for batch > 1),
 *   quick search filter, "Downloaded only" chip, "Other editions" selector (`alternate_editions`),
 *   and List (60px) vs Compact (48px) density toggle.
 * - Full-width virtualized `MusicTrackList`.
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Download,
  List,
  Play,
  Plus,
  Search,
  Shuffle,
  WifiOff,
} from 'lucide-react';
import type { Album, AlbumDetail, Song } from '../../../../types/musicCatalog';
import type { MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { translations } from '../../../../i18n/translations';
import { getCatalogAlbum, MusicCatalogApiError } from '../../../../services/musicCatalogApi';
import { getCoverUrl } from '../../../../services/musicApi';
import { MusicHero } from '../parts/MusicHero';
import { MusicTrackList, type TrackListRow } from '../parts/MusicTrackList';
import { MusicScreenState } from '../parts/MusicScreenState';
import { MusicBottomSheet } from '../parts/MusicBottomSheet';

export interface MusicReleaseProps {
  provider?: string;
  scope?: 'remote' | 'device';
  albumId: string;
  isOfflineShell?: boolean;
  onNavigate: (next: MusicRouteState) => void;
  onBack: () => void;
  onPlaySong: (song: Song, queue?: Song[]) => void;
  onToggleLikeSong: (song: Song) => void;
  onOpenSongMenu: (song: Song) => void;
  onSaveSongsOffline?: (songs: Song[], releaseId: string) => void;
  onAtmosphericColor?: (hex: string | null) => void;
  onLanAuthRequired?: () => void;
}

export const MusicRelease: React.FC<MusicReleaseProps> = ({
  provider = 'youtube_music',
  scope = 'remote',
  albumId,
  isOfflineShell = false,
  onNavigate,
  onBack,
  onPlaySong,
  onToggleLikeSong,
  onOpenSongMenu,
  onSaveSongsOffline,
  onAtmosphericColor,
  onLanAuthRequired,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const disableAnimations = useAppStore((s) => s.settings.disableAllAnimations);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const dt = t.discovery;

  const releases = useMusicStore((s) => s.releases);
  const recordings = useMusicStore((s) => s.recordings);
  const likedTracks = useMusicStore((s) => s.likedTracks);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const savedAlbums = useMusicStore((s) => s.savedAlbums);
  const currentRecordingId = useMusicStore((s) => s.currentRecordingId);
  const isPlaying = useMusicStore((s) => s.isPlaying);
  const toggleSaveAlbum = useMusicStore((s) => s.toggleSaveAlbum);

  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const density = useMusicPreferencesStore((s) => s.tracklistDensity);
  const setDensity = useMusicPreferencesStore((s) => s.setTracklistDensity);
  const offlineOnly = isOfflineShell || offlineModeManual;

  const [remoteDetail, setRemoteDetail] = useState<AlbumDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [filterText, setFilterText] = useState('');
  const [onlyDownloaded, setOnlyDownloaded] = useState(false);
  const [confirmBatchOpen, setConfirmBatchOpen] = useState(false);

  const localRelease = releases[albumId] || null;

  useEffect(() => {
    if (scope === 'device' || offlineOnly || (localRelease && !provider)) {
      setRemoteDetail(null);
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    void (async () => {
      try {
        const res = await getCatalogAlbum(provider, albumId, {
          locale: language,
          market: language === 'pt-BR' ? 'BR' : 'US',
          limit: 50,
          signal: ctrl.signal,
        });
        setRemoteDetail(res.data);
      } catch (err) {
        if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
          onLanAuthRequired?.();
        }
        setRemoteDetail(null);
      } finally {
        setLoading(false);
      }
    })();
    return () => ctrl.abort();
  }, [provider, scope, albumId, language, offlineOnly, localRelease, onLanAuthRequired]);

  const likedIds = useMemo(() => new Set(Object.keys(likedTracks)), [likedTracks]);
  const offlineIds = useMemo(() => new Set(Object.keys(offlineIndex)), [offlineIndex]);

  // Unified AlbumDetail projection (remote or local SQLite/IDB release)
  const detail = useMemo<AlbumDetail | null>(() => {
    if (remoteDetail) return remoteDetail;
    if (!localRelease) return null;
    const coverArt = localRelease.cover_art
      ? {
          path: getCoverUrl(localRelease.cover_art.cover_id),
          role: 'cover' as const,
          width: localRelease.cover_art.width,
          height: localRelease.cover_art.height,
        }
      : null;
    const album: Album = {
      ref: { provider: 'device', kind: 'album', id: localRelease.release_id },
      title: localRelease.album_title,
      art: coverArt,
      artists: [{ name: localRelease.album_artist, artist: null }],
      release_type: 'album',
      edition_label: localRelease.edition_label,
      year: localRelease.release_year,
      track_count: localRelease.total_tracks ?? localRelease.tracks.length,
      explicit: null,
    };
    const tracks = localRelease.tracks.map((rt) => {
      const rec = rt.recording || recordings[rt.recording_id];
      const song: Song = {
        ref: { provider: 'device', kind: 'song', id: rt.recording_id },
        title: rec?.title || rt.recording_id,
        art: coverArt,
        artists: (rec?.track_artists?.length ? rec.track_artists : [localRelease.album_artist]).map(
          (name) => ({ name, artist: null }),
        ),
        featuring: (rec?.featuring_artists || []).map((name) => ({ name, artist: null })),
        version_tag: rec?.version_tag ?? null,
        album: album.ref,
        duration_ms: rec?.duration_ms ?? null,
        explicit: null,
        available: true,
        can_stream: true,
        can_save_offline: !offlineIndex[rt.recording_id],
        can_export: Boolean(rec?.track_id),
      };
      return {
        song,
        disc_number: rt.disc_number,
        track_number: rt.track_number,
      };
    });
    return {
      album,
      release_date: localRelease.release_date,
      total_discs: localRelease.total_discs || 1,
      alternate_editions: [],
      tracks: { items: tracks, next_cursor: null },
    };
  }, [remoteDetail, localRelease, recordings, offlineIndex]);

  const allRows = useMemo<TrackListRow[]>(() => {
    if (!detail) return [];
    return detail.tracks.items.map((row, idx) => ({
      entryId: `${row.song.ref.provider}:${row.song.ref.id}:${row.disc_number ?? 1}:${row.track_number ?? idx + 1}`,
      position: idx + 1,
      discNumber: row.disc_number,
      trackNumber: row.track_number,
      song: row.song,
      albumTitle: detail.album.title,
    }));
  }, [detail]);

  const visibleRows = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return allRows.filter((row) => {
      if (onlyDownloaded && !offlineIds.has(row.song.ref.id)) return false;
      if (!q) return true;
      const hay = `${row.song.title} ${row.song.version_tag || ''} ${row.song.artists.map((a) => a.name).join(' ')}`.toLowerCase();
      return hay.includes(q);
    });
  }, [allRows, filterText, onlyDownloaded, offlineIds]);

  const downloadCandidates = useMemo(
    () => allRows.map((r) => r.song).filter((s) => s.available && s.can_save_offline && !offlineIds.has(s.ref.id)),
    [allRows, offlineIds],
  );
  const estimatedMb = Math.max(1, Math.round(downloadCandidates.length * 6.5));

  if (loading && !detail) {
    return <MusicScreenState variant="loading" title={t.loading} />;
  }

  if (!detail) {
    return (
      <MusicScreenState
        variant="not_found"
        title={t.states.notFoundTitle}
        description={t.states.notFoundDesc}
        actionLabel={t.back}
        onAction={onBack}
      />
    );
  }

  const albumKey = `${detail.album.ref.provider}:${detail.album.ref.id}`;
  const isSaved = Boolean(savedAlbums[albumKey]);
  const totalDurationMs = allRows.reduce((sum, r) => sum + (r.song.duration_ms || 0), 0);
  const totalMin = totalDurationMs > 0 ? Math.round(totalDurationMs / 60000) : null;

  const handlePlayAll = () => {
    const playable = visibleRows.map((r) => r.song).filter((s) => s.available);
    if (playable[0]) onPlaySong(playable[0], playable);
  };

  const handleShuffle = () => {
    const playable = visibleRows.map((r) => r.song).filter((s) => s.available);
    if (!playable.length) return;
    const shuffled = [...playable].sort(() => Math.random() - 0.5);
    onPlaySong(shuffled[0], shuffled);
  };

  return (
    <div className="space-y-5 pb-6">
      <MusicHero
        eyebrow={
          detail.album.edition_label
            ? `${dt.kindLabels[detail.album.release_type]} · ${detail.album.edition_label}`
            : dt.kindLabels[detail.album.release_type]
        }
        title={detail.album.title}
        subtitle={
          <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2">
            {detail.album.artists.map((credit, idx) => (
              <button
                key={`${credit.name}-${idx}`}
                type="button"
                onClick={() =>
                  onNavigate({
                    screen: 'artist',
                    scope: credit.artist ? 'remote' : 'device',
                    provider: credit.artist?.provider,
                    id: credit.artist?.id || credit.name,
                  })
                }
                className="font-bold text-[var(--tl-text-primary,#f1f5f9)] hover:underline"
              >
                {credit.name}
              </button>
            ))}
          </div>
        }
        metaLine={
          <>
            {detail.album.year && <span>{detail.album.year}</span>}
            {detail.album.year && <span>·</span>}
            <span>{t.rail.tracksCount.replace('{count}', String(detail.album.track_count ?? allRows.length))}</span>
            {totalMin !== null && (
              <>
                <span>·</span>
                <span className="font-mono tabular-nums">{totalMin} min</span>
              </>
            )}
          </>
        }
        covers={detail.album.art?.path ? [detail.album.art.path] : []}
        playLabel={dt.menu.playNow}
        backLabel={t.back}
        onBack={onBack}
        onPlay={handlePlayAll}
        onAtmosphericColor={onAtmosphericColor}
        actions={
          <>
            {/* Left primary controls */}
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={handlePlayAll}
                disabled={visibleRows.length === 0}
                aria-label={dt.menu.playNow}
                className="w-13 h-13 sm:w-14 sm:h-14 rounded-full flex items-center justify-center bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] shadow-lg disabled:opacity-45 active:scale-95 transition-transform"
              >
                <Play size={22} fill="currentColor" className="ml-0.5" />
              </button>

              <button
                type="button"
                onClick={handleShuffle}
                disabled={visibleRows.length === 0}
                aria-label={dt.shuffle}
                className="min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
              >
                <Shuffle size={18} />
              </button>

              <button
                type="button"
                aria-pressed={isSaved}
                aria-label={isSaved ? dt.savedInLibrary : dt.saveToLibrary}
                onClick={() =>
                  void toggleSaveAlbum({
                    album_key: albumKey,
                    ref: detail.album.ref.provider === 'device' ? null : detail.album.ref,
                    release_id: localRelease?.release_id ?? null,
                    title: detail.album.title,
                    artist_display: detail.album.artists.map((a) => a.name).join(', '),
                    year: detail.album.year,
                    art: detail.album.art,
                    cover_blob_key: null,
                    saved_at: Date.now(),
                  })
                }
                className={`min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center border transition-colors ${
                  isSaved
                    ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.2))] border-[var(--tl-accent-border,rgba(56,189,248,0.45))] text-[var(--music-accent-strong)]'
                    : 'border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)]'
                }`}
              >
                {isSaved ? <Check size={18} /> : <Plus size={18} />}
              </button>

              {onSaveSongsOffline && downloadCandidates.length > 0 && !offlineOnly && (
                <button
                  type="button"
                  onClick={() => {
                    if (downloadCandidates.length > 1) setConfirmBatchOpen(true);
                    else onSaveSongsOffline(downloadCandidates, detail.album.ref.id);
                  }}
                  className="min-h-[44px] px-3.5 rounded-full text-xs font-bold border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1.5 hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
                >
                  <Download size={15} />
                  <span>{dt.saveAllOffline}</span>
                </button>
              )}
            </div>

            {/* Right controls: filter, downloaded-only, alternate editions, density */}
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5 h-9 px-2.5 rounded-full bg-[var(--tl-bg,#0b0f19)]/70 border border-[var(--tl-border,rgba(148,163,184,0.2))]">
                <Search size={13} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                <input
                  type="search"
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  placeholder={dt.filterInList}
                  className="w-32 sm:w-40 bg-transparent text-xs text-[var(--tl-text-primary,#f1f5f9)] placeholder:text-[var(--tl-text-secondary,#94a3b8)] focus:outline-none"
                />
              </div>

              <button
                type="button"
                aria-pressed={onlyDownloaded}
                onClick={() => setOnlyDownloaded((v) => !v)}
                className={`min-h-[36px] px-3 rounded-full text-xs font-semibold inline-flex items-center gap-1.5 border transition-colors ${
                  onlyDownloaded
                    ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-300'
                    : 'border-[var(--tl-border,rgba(148,163,184,0.2))] text-[var(--tl-text-secondary,#94a3b8)]'
                }`}
              >
                <WifiOff size={12} />
                {dt.onlyDownloaded}
              </button>

              {detail.alternate_editions.length > 0 && (
                <select
                  aria-label={dt.otherVersions}
                  value={detail.album.ref.id}
                  onChange={(e) =>
                    onNavigate({
                      screen: 'album',
                      provider: detail.album.ref.provider,
                      id: e.target.value,
                    })
                  }
                  className="h-9 px-3 rounded-full text-xs font-semibold bg-[var(--tl-surface-elevated,#1e293b)] border border-[var(--tl-border-strong,rgba(148,163,184,0.25))] text-[var(--tl-text-primary,#f1f5f9)]"
                >
                  <option value={detail.album.ref.id}>
                    {detail.album.edition_label || detail.album.title}
                  </option>
                  {detail.alternate_editions.map((ed) => (
                    <option key={ed.ref.id} value={ed.ref.id}>
                      {ed.edition_label || `${ed.title} (${ed.track_count ?? '?'})`}
                    </option>
                  ))}
                </select>
              )}

              <button
                type="button"
                onClick={() => setDensity(density === 'comfortable' ? 'compact' : 'comfortable')}
                className="hidden sm:inline-flex min-h-[36px] px-3 rounded-full text-xs font-semibold items-center gap-1.5 border border-[var(--tl-border,rgba(148,163,184,0.2))] text-[var(--tl-text-secondary,#cbd5e1)] hover:text-[var(--tl-text-primary,#f1f5f9)]"
              >
                <List size={13} />
                {density === 'comfortable' ? dt.densityComfortable : dt.densityCompact}
              </button>
            </div>
          </>
        }
      />

      {offlineOnly && (
        <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{dt.offlineUnavailableTracks}</p>
      )}

      {/* Full-Width Tracklist */}
      <MusicTrackList
        rows={visibleRows}
        density={density}
        showCover={false}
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

      {/* Batch Offline Confirmation Sheet (§5.5) */}
      <MusicBottomSheet
        open={confirmBatchOpen}
        onClose={() => setConfirmBatchOpen(false)}
        title={dt.saveAllOffline}
        closeLabel={t.close}
        dragHandleLabel={t.sheet.dragHandle}
      >
        <div className="space-y-4">
          <p className="text-sm text-[var(--tl-text-secondary,#cbd5e1)]">
            {dt.offlineEstimateConfirm
              .replace('{mb}', String(estimatedMb))
              .replace('{count}', String(downloadCandidates.length))}
          </p>
          <div className="flex flex-col sm:flex-row gap-2">
            <button
              type="button"
              onClick={() => {
                setConfirmBatchOpen(false);
                onSaveSongsOffline?.(downloadCandidates, detail.album.ref.id);
              }}
              className="flex-1 min-h-[44px] rounded-full text-sm font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]"
            >
              {dt.confirmDownload}
            </button>
            <button
              type="button"
              onClick={() => setConfirmBatchOpen(false)}
              className="flex-1 min-h-[44px] rounded-full text-sm font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.25))] text-[var(--tl-text-primary,#f1f5f9)]"
            >
              {dt.cancel}
            </button>
          </div>
        </div>
      </MusicBottomSheet>
    </div>
  );
};
