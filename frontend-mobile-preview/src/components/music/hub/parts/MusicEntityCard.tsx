/**
 * Generic Catalog v1 entity card (Song, Album, Artist, Playlist, Mood, Podcast, Episode).
 * Plan 3 §2.1, §2.2, §5.1:
 * - Artist portrait circular; Album/Playlist/Song square 1:1 without cropping.
 * - Play button is a SIBLING button (never nested inside a clickable button).
 * - Strictly honest badges only (E when explicit === true, Offline when committed in IDB).
 */

import React from 'react';
import { Play, Radio, WifiOff } from 'lucide-react';
import {
  isAlbum,
  isArtist,
  isEpisode,
  isMood,
  isPlaylist,
  isPodcast,
  isSong,
  type Item,
} from '../../../../types/musicCatalog';
import { MusicCoverMosaic } from './MusicCoverMosaic';

export interface MusicEntityCardProps {
  item: Item;
  isOffline?: boolean;
  isRadioStyle?: boolean;
  kindLabel?: string;
  radioBadgeLabel?: string;
  playLabel?: string;
  onOpen: (item: Item) => void;
  onPlay?: (item: Item) => void;
}

export const MusicEntityCard: React.FC<MusicEntityCardProps> = ({
  item,
  isOffline = false,
  isRadioStyle = false,
  kindLabel,
  radioBadgeLabel = 'RADIO',
  playLabel = 'Play',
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
  const canPlayCard = Boolean(onPlay) && !isMood(item) && (!isSong(item) || item.available);

  return (
    <article className="music-entity-card group relative flex flex-col rounded-2xl p-2.5 bg-[var(--tl-surface,#111827)]/70 hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] border border-transparent hover:border-[var(--tl-border,rgba(148,163,184,0.16))] transition-colors">
      <div className="relative mb-2.5">
        <button
          type="button"
          onClick={() => onOpen(item)}
          className="block w-full text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--border-focus,#38bdf8)] rounded-xl"
        >
          {isRadioStyle && (
            <div className="absolute top-2 left-2 z-10 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]">
              <Radio size={10} />
              {radioBadgeLabel}
            </div>
          )}
          <MusicCoverMosaic
            covers={covers}
            alt={item.title}
            roundedClass={artist ? 'rounded-full' : 'rounded-xl'}
            iconSize={28}
          />
        </button>

        {canPlayCard && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onPlay?.(item);
            }}
            aria-label={`${playLabel}: ${item.title}`}
            className="music-card-play-btn absolute bottom-2 right-2 w-11 h-11 rounded-full flex items-center justify-center bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] shadow-lg opacity-100 md:opacity-0 md:translate-y-2 md:group-hover:opacity-100 md:group-hover:translate-y-0 md:focus-visible:opacity-100 md:focus-visible:translate-y-0 transition-[transform,opacity] duration-200 active:scale-95"
          >
            <Play size={18} fill="currentColor" className="ml-0.5" />
          </button>
        )}
      </div>

      <button
        type="button"
        onClick={() => onOpen(item)}
        className="text-left min-w-0 space-y-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--border-focus,#38bdf8)] rounded-md"
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <p className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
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
