/**
 * Quick Picks 3x4 (desktop) / 2x4 (tablet) / 85vw snap carousel of 4 stacked tracks (mobile).
 * Plan 3 §3.4 & §5.1 — zero fake stream counts!
 */

import React, { useMemo, useRef } from 'react';
import { ChevronLeft, ChevronRight, MoreHorizontal, Play, WifiOff } from 'lucide-react';
import type { Song } from '../../../../types/musicCatalog';
import { MusicTrackCover } from './MusicTrackCover';

export interface MusicQuickPicksGridProps {
  title: string;
  eyebrow?: string;
  songs: Song[];
  playAllLabel?: string;
  moreLabel?: string;
  offlineIds?: ReadonlySet<string>;
  onPlaySong: (song: Song, allSongs: Song[]) => void;
  onPlayAll: (allSongs: Song[]) => void;
  onOpenMenu?: (song: Song) => void;
}

export const MusicQuickPicksGrid: React.FC<MusicQuickPicksGridProps> = ({
  title,
  eyebrow,
  songs,
  playAllLabel = 'Play all',
  moreLabel = 'More options',
  offlineIds,
  onPlaySong,
  onPlayAll,
  onOpenMenu,
}) => {
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  const columns = useMemo(() => {
    const chunks: Song[][] = [];
    for (let i = 0; i < songs.length; i += 4) {
      chunks.push(songs.slice(i, i + 4));
    }
    return chunks;
  }, [songs]);

  if (!songs.length) return null;

  const scrollCols = (dir: -1 | 1) => {
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.max(260, el.clientWidth * 0.8), behavior: 'smooth' });
  };

  return (
    <section className="space-y-3" aria-label={title}>
      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0">
          {eyebrow && (
            <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
              {eyebrow}
            </p>
          )}
          <h2 className="text-lg sm:text-xl font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
            {title}
          </h2>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => onPlayAll(songs)}
            className="music-tier1 h-9 inline-flex items-center justify-center leading-tight px-3.5 rounded-full text-xs font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors"
          >
            {playAllLabel}
          </button>
          <div className="hidden md:flex items-center gap-1">
            <button
              type="button"
              onClick={() => scrollCols(-1)}
              aria-label="Scroll left"
              className="music-tier1 w-9 h-9 rounded-full inline-flex items-center justify-center border border-[var(--tl-border,rgba(148,163,184,0.18))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]"
            >
              <ChevronLeft size={16} />
            </button>
            <button
              type="button"
              onClick={() => scrollCols(1)}
              aria-label="Scroll right"
              className="music-tier1 w-9 h-9 rounded-full inline-flex items-center justify-center border border-[var(--tl-border,rgba(148,163,184,0.18))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]"
            >
              <ChevronRight size={16} />
            </button>
          </div>
        </div>
      </div>

      {/* Horizontal columns: 85vw snap on mobile (15% peek), 2 cols tablet, 3 cols desktop */}
      <div
        ref={scrollerRef}
        data-preserve-vertical-wheel="true"
        className="music-quick-picks-scroller flex gap-3 overflow-x-auto snap-x snap-mandatory pb-1 no-scrollbar"
      >
        {columns.map((col, colIdx) => (
          <div
            key={`qp-col-${colIdx}`}
            className="music-quick-picks-col snap-start shrink-0 space-y-1.5"
          >
            {col.map((song) => {
              const artistLine = [
                song.artists.map((a) => a.name).join(', '),
                song.version_tag,
              ]
                .filter(Boolean)
                .join(' · ');
              const isOff = Boolean(offlineIds?.has(song.ref.id));
              return (
                <div
                  key={`${song.ref.provider}:${song.ref.id}`}
                  className="group flex items-center gap-2.5 p-1.5 rounded-xl hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors"
                >
                  <button
                    type="button"
                    disabled={!song.available}
                    onClick={() => onPlaySong(song, songs)}
                    className="relative w-12 h-12 rounded-lg overflow-hidden shrink-0 disabled:opacity-50"
                    aria-label={song.title}
                  >
                    <MusicTrackCover
                      song={song}
                      sizeClass="w-12 h-12"
                      roundedClass="rounded-lg"
                      iconSize={18}
                      priority="high"
                    />
                    <span className="absolute inset-0 bg-black/45 opacity-0 group-hover:opacity-100 flex items-center justify-center text-white transition-opacity">
                      <Play size={16} fill="currentColor" className="translate-x-[1px]" />
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={!song.available}
                    onClick={() => onPlaySong(song, songs)}
                    className="flex-1 min-w-0 text-left disabled:opacity-50"
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <p className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                        {song.title}
                      </p>
                      {song.explicit === true && (
                        <span className="shrink-0 w-4 h-4 rounded text-[10px] font-bold flex items-center justify-center bg-[var(--tl-surface-elevated,#1e293b)] text-[var(--tl-text-secondary,#94a3b8)]">
                          E
                        </span>
                      )}
                      {isOff && <WifiOff size={12} className="shrink-0 text-emerald-400" />}
                    </div>
                    <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                      {artistLine}
                    </p>
                  </button>

                  {onOpenMenu && (
                    <button
                      type="button"
                      onClick={() => onOpenMenu(song)}
                      aria-label={`${moreLabel}: ${song.title}`}
                      className="min-w-[40px] min-h-[40px] rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]"
                    >
                      <MoreHorizontal size={16} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </section>
  );
};
