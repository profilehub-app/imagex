/**
 * Generic Catalog v1 entity card (Song, Album, Artist, Playlist, Mood, Podcast, Episode).
 * Plan 3 §2.1, §2.2, §5.1:
 * - Artist portrait circular; Album/Playlist/Song square 1:1 without cropping.
 * - Play button is a SIBLING button (never nested inside a clickable button).
 * - Strictly honest badges only (E when explicit === true, Offline when committed in IDB,
 *   optional chart rank #1..#N and unavailable-audio status badge when provided).
 */

import React from 'react';
import { Film, Radio, VolumeX, WifiOff } from 'lucide-react';
import {
  isAlbum,
  isArtist,
  isEpisode,
  isMood,
  isPlaylist,
  isPodcast,
  isSong,
  type Album,
  type Item,
  type Playlist,
} from '../../../../types/musicCatalog';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicCoverNetworkAllowed } from '../../../../hooks/useMusicEditionCover';
import {
  dedupeCoverCandidates,
  exactEditionCoverCandidates,
  normalizeEditionCoverRef,
  orderEditionCoverUrls,
  resolvePlaylistCoverDisplay,
} from '../../../../services/musicCoverArt';
import { MusicPlayButton } from './MusicActionButton';
import { MusicCoverMosaic } from './MusicCoverMosaic';
import { MusicTrackCover } from './MusicTrackCover';

const MusicAlbumCardCover = React.memo(function MusicAlbumCardCover({
  album,
  roundedClass,
  iconSize,
  priority,
}: {
  album: Album;
  roundedClass: string;
  iconSize: number;
  priority: 'high' | 'auto';
}) {
  const releases = useMusicStore((s) => s.releases);
  const savedAlbums = useMusicStore((s) => s.savedAlbums);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const allowCoverNetwork = useMusicCoverNetworkAllowed();
  const edition = normalizeEditionCoverRef(album.ref);
  const editionCandidates = exactEditionCoverCandidates(edition, {
    releases,
    savedAlbums,
    offlineIndex,
  });
  const covers = orderEditionCoverUrls(
    dedupeCoverCandidates([...editionCandidates, album.art?.path]),
    allowCoverNetwork,
  );
  return (
    <MusicCoverMosaic
      covers={covers}
      alt={album.title}
      roundedClass={roundedClass}
      iconSize={iconSize}
      singleCover
      priority={priority}
    />
  );
});

const MusicPlaylistCardCover = React.memo(function MusicPlaylistCardCover({
  playlist,
  roundedClass,
  iconSize,
  priority,
}: {
  playlist: Playlist;
  roundedClass: string;
  iconSize: number;
  priority: 'high' | 'auto';
}) {
  const playlists = useMusicStore((s) => s.playlists);
  const recordings = useMusicStore((s) => s.recordings);
  const releases = useMusicStore((s) => s.releases);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const savedAlbums = useMusicStore((s) => s.savedAlbums);
  const listeningHistory = useMusicStore((s) => s.listeningHistory);
  const allowCoverNetwork = useMusicCoverNetworkAllowed();
  const devicePlaylist = playlist.ref.provider === 'device'
    ? playlists.find((pl) => pl.playlist_id === playlist.ref.id)
    : undefined;
  if (devicePlaylist) {
    const display = resolvePlaylistCoverDisplay(devicePlaylist, {
      recordings,
      releases,
      offlineIndex,
      savedAlbums,
      listeningHistory,
    });
    const primary = orderEditionCoverUrls(
      display.covers.slice(0, display.primaryCoverCount),
      allowCoverNetwork,
    );
    const secondary = orderEditionCoverUrls(
      display.covers.slice(display.primaryCoverCount),
      allowCoverNetwork,
    );
    const ordered = dedupeCoverCandidates([...primary, ...secondary]);
    const primaryCount = primary.length;
    return (
      <MusicCoverMosaic
        covers={ordered}
        primaryCoverCount={primaryCount}
        alt={playlist.title}
        roundedClass={roundedClass}
        iconSize={iconSize}
        priority={priority}
      />
    );
  }
  const covers = orderEditionCoverUrls(playlist.art?.path ? [playlist.art.path] : [], allowCoverNetwork);
  return (
    <MusicCoverMosaic
      covers={covers}
      alt={playlist.title}
      roundedClass={roundedClass}
      iconSize={iconSize}
      priority={priority}
    />
  );
});

export interface MusicEntityCardProps {
  item: Item;
  isOffline?: boolean;
  isRadioStyle?: boolean;
  rank?: number | null;
  unavailableLabel?: string | null;
  kindLabel?: string;
  radioBadgeLabel?: string;
  videoBadgeLabel?: string;
  playLabel?: string;
  coverPriority?: 'high' | 'auto';
  onOpen: (item: Item) => void;
  onPlay?: (item: Item) => void;
}

export const MusicEntityCard: React.FC<MusicEntityCardProps> = ({
  item,
  isOffline = false,
  isRadioStyle = false,
  rank = null,
  unavailableLabel = null,
  kindLabel,
  radioBadgeLabel = 'RADIO',
  videoBadgeLabel = 'Music video',
  playLabel = 'Play',
  coverPriority = 'auto',
  onOpen,
  onPlay,
}) => {
  const artist = isArtist(item);
  const explicit =
    (isSong(item) && item.explicit === true) ||
    (isAlbum(item) && item.explicit === true) ||
    (isEpisode(item) && item.explicit === true);

  let subtitle = kindLabel || '';
  if (isSong(item)) {
    const names = item.artists.map((a) => a.name).join(', ');
    subtitle = item.version_tag ? `${names} · ${item.version_tag}` : names || kindLabel || '';
  } else if (isAlbum(item)) {
    const names = item.artists.map((a) => a.name).join(', ');
    const parts = [kindLabel, item.year ? String(item.year) : null, names].filter(Boolean);
    subtitle = parts.join(' · ');
  } else if (isPlaylist(item)) {
    const parts = [item.owner_name, item.track_count !== null ? `${item.track_count}` : null].filter(
      Boolean,
    );
    subtitle = parts.join(' · ') || kindLabel || '';
  } else if (isPodcast(item)) {
    subtitle = item.publisher || kindLabel || '';
  } else if (isEpisode(item)) {
    subtitle = item.published_at ? item.published_at.slice(0, 10) : kindLabel || '';
  } else if (isMood(item)) {
    subtitle = kindLabel || '';
  }

  const covers = item.art?.path ? [item.art.path] : [];
  const isUnavailableSong = isSong(item) && !item.available;
  const isPlayableMusicVideo = isSong(item) && item.available && item.media_kind === 'music_video';
  const canPlayCard = Boolean(onPlay) && !isMood(item) && !isUnavailableSong;
  const showRankBadge = typeof rank === 'number' && Number.isFinite(rank) && rank > 0;
  const resolvedUnavailableLabel = isUnavailableSong ? unavailableLabel || null : null;

  const handleOpenCard = () => {
    if (isUnavailableSong) return;
    onOpen(item);
  };

  return (
    <article
      className={`music-entity-card ${
        isUnavailableSong
          ? 'cursor-default'
          : 'music-card-lift hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] hover:border-[var(--tl-border,rgba(148,163,184,0.16))]'
      } group relative flex flex-col rounded-2xl p-2.5 bg-[var(--tl-surface,#111827)]/70 border border-transparent`}
    >
      <div className="relative mb-2.5">
        <button
          type="button"
          onClick={handleOpenCard}
          disabled={isUnavailableSong}
          aria-disabled={isUnavailableSong || undefined}
          title={resolvedUnavailableLabel || undefined}
          className="block w-full text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--border-focus,#38bdf8)] rounded-xl disabled:cursor-default"
        >
          {isRadioStyle && (
            <div className="absolute top-2 left-2 z-10 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]">
              <Radio size={10} />
              {radioBadgeLabel}
            </div>
          )}
          {showRankBadge && (
            <span
              aria-label={`#${rank}`}
              className={`absolute top-2 ${isRadioStyle ? 'right-2' : 'left-2'} z-10 inline-flex items-center justify-center min-w-[28px] h-6 px-1.5 rounded-md text-[11px] font-bold tabular-nums tracking-tight bg-[var(--music-surface-glass,rgba(11,15,25,0.88))] text-[var(--tl-text-primary,#f8fafc)] border border-[var(--tl-border-strong,rgba(148,163,184,0.32))] backdrop-blur-md shadow-sm pointer-events-none`}
            >
              #{rank}
            </span>
          )}
          <div className={isUnavailableSong ? 'opacity-80' : undefined}>
            {isSong(item) ? (
              <MusicTrackCover song={item} roundedClass="rounded-xl" iconSize={28} priority={coverPriority} />
            ) : isAlbum(item) ? (
              <MusicAlbumCardCover album={item} roundedClass="rounded-xl" iconSize={28} priority={coverPriority} />
            ) : isPlaylist(item) ? (
              <MusicPlaylistCardCover playlist={item} roundedClass="rounded-xl" iconSize={28} priority={coverPriority} />
            ) : (
              <MusicCoverMosaic
                covers={covers}
                alt={item.title}
                roundedClass={artist ? 'rounded-full' : 'rounded-xl'}
                iconSize={28}
                priority={coverPriority}
              />
            )}
          </div>
          {resolvedUnavailableLabel && (
            <span
              role="note"
              className="absolute bottom-2 left-2 right-2 z-10 inline-flex items-center gap-1 w-fit max-w-[calc(100%-1rem)] px-2 py-0.5 rounded-md text-[10px] font-semibold leading-tight tracking-tight bg-[var(--music-surface-glass,rgba(11,15,25,0.9))] text-[var(--tl-text-primary,#f1f5f9)] border border-[var(--tl-border-strong,rgba(148,163,184,0.32))] backdrop-blur-md shadow-sm pointer-events-none"
            >
              <VolumeX size={10} aria-hidden="true" className="shrink-0 text-[var(--tl-text-secondary,#94a3b8)]" />
              <span className="truncate">{resolvedUnavailableLabel}</span>
            </span>
          )}
          {!resolvedUnavailableLabel && isPlayableMusicVideo && (
            <span
              className="absolute bottom-2 left-2 z-10 inline-flex items-center gap-1 max-w-[calc(100%-4rem)] px-2 py-0.5 rounded-md text-[10px] font-semibold leading-tight tracking-tight bg-[var(--music-surface-glass,rgba(11,15,25,0.88))] text-[var(--tl-text-primary,#f1f5f9)] border border-[var(--tl-border-strong,rgba(148,163,184,0.32))] backdrop-blur-md shadow-sm pointer-events-none"
            >
              <Film size={10} aria-hidden="true" className="shrink-0 text-[var(--music-accent-strong)]" />
              <span className="truncate">{videoBadgeLabel}</span>
            </span>
          )}
        </button>

        {canPlayCard && (
          <span className="music-card-play-btn absolute bottom-2 right-2 z-20 inline-flex opacity-100 md:opacity-0 md:translate-y-2 md:group-hover:opacity-100 md:group-hover:translate-y-0 md:focus-within:opacity-100 md:focus-within:translate-y-0 transition-[transform,opacity] duration-200">
            <MusicPlayButton
              onClick={(e) => {
                e.stopPropagation();
                onPlay?.(item);
              }}
              aria-label={`${playLabel}: ${item.title}`}
              className="w-11 h-11"
              iconSize={18}
            />
          </span>
        )}
      </div>

      <button
        type="button"
        onClick={handleOpenCard}
        disabled={isUnavailableSong}
        aria-disabled={isUnavailableSong || undefined}
        title={resolvedUnavailableLabel || undefined}
        className="text-left min-w-0 space-y-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--border-focus,#38bdf8)] rounded-md disabled:cursor-default"
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <p
            className={`text-sm font-semibold truncate ${
              isUnavailableSong
                ? 'text-[var(--tl-text-secondary,#cbd5e1)]'
                : 'text-[var(--tl-text-primary,#f1f5f9)]'
            }`}
          >
            {item.title}
          </p>
          {explicit && (
            <span
              className="shrink-0 w-4 h-4 rounded text-[10px] font-bold flex items-center justify-center bg-[var(--tl-surface-elevated,#1e293b)] text-[var(--tl-text-secondary,#94a3b8)] border border-[var(--tl-border,rgba(148,163,184,0.2))]"
              title="Explicit"
            >
              E
            </span>
          )}
          {isOffline && (
            <span className="shrink-0 text-emerald-400" title="Offline">
              <WifiOff size={12} />
            </span>
          )}
        </div>
        {subtitle && (
          <p className="text-xs font-medium text-[var(--tl-text-secondary,#94a3b8)] line-clamp-2">
            {subtitle}
          </p>
        )}
      </button>
    </article>
  );
};
