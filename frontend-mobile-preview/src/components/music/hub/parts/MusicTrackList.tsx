/**
 * High-performance Tracklist with automatic virtualization for > 80 rows (Plan 3 §5.5).
 *
 * - Density: `comfortable` (60px desktop / 72px measured mobile) or `compact` (48px desktop).
 * - GPU-only 3-bar now-playing indicator (reduces to static Volume2 icon under reduced motion).
 * - Preserves focused row & menu-open row via `pinnedKeys` in `useMusicVirtualList`.
 * - "Jump to current track" floating chip when active track is off-screen.
 * - Lateral A-Z jump strip when sorted by title/artist and rows.length > 80.
 * - Right-click (desktop) + 420ms long-press (mobile) open `MusicTrackMenu`.
 */

import { MusicLikeButton } from './MusicActionButton';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CloudOff,
  Clock,
  Loader2,
  MoreHorizontal,
  Play,
  Volume2,
  WifiOff,
} from 'lucide-react';
import type { Song } from '../../../../types/musicCatalog';
import { useMusicVirtualList } from '../../../../hooks/useMusicVirtualList';
import { useMusicStore } from '../../../../store/useMusicStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../../../store/useContentSafetyStore';
import {
  resolveSongArtistCredits,
  type ArtistCreditItem,
} from '../../../../services/musicArtistLinks';
import { MusicTrackCover } from './MusicTrackCover';
import { MusicTrackSwipeRow } from './MusicTrackSwipeRow';
import { MusicArtistLinks } from './MusicArtistLinks';
import { MusicArtistPickerSheet } from './MusicArtistPickerSheet';

export interface TrackListRow {
  entryId: string;
  catalogEntryId?: string;
  position: number;
  discNumber?: number | null;
  trackNumber?: number | null;
  song: Song;
  albumTitle?: string | null;
  addedByName?: string | null;
  addedAt?: number | null;
  downloadStatus?: string;
}

export interface MusicTrackListProps {
  rows: TrackListRow[];
  onVisiblePending?: (ids: string[]) => void;
  waitingId?: string | null;
  onPrepareRow?: (id: string) => void;
  density?: 'comfortable' | 'compact';
  showAlbumColumn?: boolean;
  showCover?: boolean;
  activeSongId?: string | null;
  activeExternalId?: string | null;
  entityAliases?: Record<string, { local_id: string; external_id: string }>;
  isPlaying?: boolean;
  offlineIds?: ReadonlySet<string>;
  likedIds?: ReadonlySet<string>;
  offlineOnlyMode?: boolean;
  sortMode?: 'custom' | 'title' | 'artist' | 'recent' | 'album' | 'duration' | 'most_played';
  disableAnimations?: boolean;
  useCanvasOnTouch?: boolean;
  labels: {
    index: string;
    title: string;
    album: string;
    duration: string;
    jumpToActive: string;
    moreOptions: string;
    like: string;
    unlike: string;
    albumAudioUnavailable?: string;
    audioChecking?: string;
    playlistAudioUnconfirmed?: string;
    unavailable?: string;
  };
  onPlayRow: (row: TrackListRow, allRows: TrackListRow[]) => void;
  onToggleLike?: (song: Song) => void;
  onOpenMenu?: (song: Song) => void;
  onOpenArtist?: (credit: ArtistCreditItem, song: Song) => void;
  swipeLeftActionKind?: 'like' | 'remove' | 'playlist';
  onSwipeRightRow?: (row: TrackListRow) => void;
  onSwipeLeftRow?: (row: TrackListRow) => void;
}

function formatDurationMs(ms: number | null): string {
  if (!ms || ms <= 0) return '—';
  const sec = Math.round(ms / 1000);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export const MusicTrackList: React.FC<MusicTrackListProps> = ({
  rows,
  onVisiblePending,
  waitingId,
  onPrepareRow,
  density = 'comfortable',
  showAlbumColumn = false,
  showCover = true,
  activeSongId = null,
  activeExternalId = null,
  entityAliases,
  isPlaying = false,
  offlineIds,
  likedIds,
  offlineOnlyMode = false,
  sortMode = 'custom',
  disableAnimations = false,
  useCanvasOnTouch = false,
  labels,
  onPlayRow,
  onToggleLike,
  onOpenMenu,
  onOpenArtist,
  swipeLeftActionKind = 'like',
  onSwipeRightRow,
  onSwipeLeftRow,
}) => {
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const savedArtists = useMusicStore((s) => s.savedArtists);
  const safeModeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);
  const [focusedEntryId, setFocusedEntryId] = useState<string | null>(null);
  const [menuEntryId, setMenuEntryId] = useState<string | null>(null);
  const [pickerState, setPickerState] = useState<{ credits: ArtistCreditItem[]; song: Song } | null>(null);

  useEffect(() => {
    if (safeModeLocked) setPickerState(null);
  }, [safeModeLocked]);
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 640 : false,
  );
  const [isCoarsePointer, setIsCoarsePointer] = useState(() =>
    useCanvasOnTouch && typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches,
  );
  const longPressTimerRef = useRef<number | null>(null);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setIsMobileViewport(window.innerWidth < 640);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    if (!useCanvasOnTouch) return;
    const pointer = window.matchMedia('(pointer: coarse)');
    const sync = () => setIsCoarsePointer(pointer.matches);
    sync();
    pointer.addEventListener('change', sync);
    return () => pointer.removeEventListener('change', sync);
  }, [useCanvasOnTouch]);

  const shouldVirtualize = rows.length > 80;
  const scrollWithCanvas = useCanvasOnTouch && (isMobileViewport || isCoarsePointer);
  const estimateSize = isMobileViewport ? 72 : density === 'compact' ? 48 : 60;

  const pinnedKeys = useMemo(() => {
    const s = new Set<string>();
    if (focusedEntryId) s.add(focusedEntryId);
    if (menuEntryId) s.add(menuEntryId);
    return s;
  }, [focusedEntryId, menuEntryId]);

  const getItemKey = useCallback((idx: number) => rows[idx]?.entryId ?? `row-${idx}`, [rows]);

  const virtualizer = useMusicVirtualList({
    count: rows.length,
    getItemKey,
    estimateSize,
    dynamicHeight: isMobileViewport,
    enabled: shouldVirtualize,
    pinnedKeys,
    scrollElementRef: listScrollRef,
    scrollAncestor: scrollWithCanvas ? '.music-hub-canvas' : undefined,
  });

  const tableRef = useRef<HTMLDivElement>(null);
  const visibleCallback = useRef(onVisiblePending);
  visibleCallback.current = onVisiblePending;
  const observePending = Boolean(onVisiblePending);
  const mountedKeys = shouldVirtualize ? virtualizer.virtualItems.map(item => item.index).join(',') : '';
  useEffect(() => {
    if (!observePending || !tableRef.current || typeof IntersectionObserver === 'undefined') return;
    const elements = Array.from(tableRef.current.querySelectorAll<HTMLElement>('[data-pending-slot]'));
    const visible = new Set<Element>();
    let active = true;
    const observer = new IntersectionObserver(entries => {
      if (!active) return;
      for (const entry of entries) {
        if (entry.isIntersecting) visible.add(entry.target);
        else visible.delete(entry.target);
      }
      visibleCallback.current?.(elements.filter(el => visible.has(el)).map(el => el.dataset.pendingSlot!));
    });
    elements.forEach(el => observer.observe(el));
    return () => {
      active = false;
      observer.disconnect();
      visibleCallback.current?.([]);
    };
  }, [observePending, rows, mountedKeys]);

  const isActiveSong = useCallback(({ ref }: Song) => {
    if (
      activeSongId &&
      (activeSongId === ref.id ||
        (ref.provider !== 'device' && activeSongId === `rec:${ref.provider}:${ref.id}`))
    ) {
      return true;
    }
    if (activeExternalId && activeExternalId === ref.id) {
      return true;
    }
    if (entityAliases && (activeSongId || activeExternalId)) {
      const alias = entityAliases[`${ref.provider}:${ref.kind}:${ref.id}`];
      if (
        alias &&
        ((activeSongId && alias.local_id === activeSongId) ||
          (activeExternalId && alias.external_id === activeExternalId))
      ) {
        return true;
      }
    }
    return false;
  }, [activeSongId, activeExternalId, entityAliases]);
  const activeIndex = useMemo(
    () => (activeSongId || activeExternalId) ? rows.findIndex(({ song }) => isActiveSong(song)) : -1,
    [rows, activeSongId, activeExternalId, isActiveSong],
  );
  const showJumpChip = shouldVirtualize && activeIndex >= 0 && !virtualizer.isIndexVisible(activeIndex);

  // Lateral A-Z index when sorted by title/artist and > 80 rows (§5.5)
  const azIndexMap = useMemo(() => {
    if (rows.length <= 80 || (sortMode !== 'title' && sortMode !== 'artist')) return null;
    const map = new Map<string, number>();
    rows.forEach((row, idx) => {
      const raw =
        sortMode === 'artist'
          ? row.song.artists[0]?.name || row.song.title
          : row.song.title;
      const ch = (raw.trim()[0] || '#').toUpperCase();
      const letter = /[A-Z]/.test(ch) ? ch : '#';
      if (!map.has(letter)) map.set(letter, idx);
    });
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [rows, sortMode]);

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressOriginRef.current = null;
  };

  const renderRow = (row: TrackListRow, style?: React.CSSProperties, measureRef?: (el: HTMLDivElement | null) => void) => {
    const { song } = row;
    const isActive = isActiveSong(song);
    const isOff = Boolean(offlineIds?.has(song.ref.id));
    const isLiked = Boolean(likedIds?.has(song.ref.id) || (song.ref.provider !== 'device' && likedIds?.has(`rec:${song.ref.provider}:${song.ref.id}`)));
    const pending = song.unavailable_reason === 'audio_pending';
    const waiting = row.entryId === waitingId;
    const prepare = pending && onPrepareRow && !offlineOnlyMode
      ? (event: React.PointerEvent<HTMLButtonElement>) => {
          if (event.isPrimary && event.button === 0) onPrepareRow(row.catalogEntryId ?? row.entryId);
        }
      : undefined;
    const playable = (song.available || pending) && (!offlineOnlyMode || isOff);
    const displayTitle = song.version_tag ? `${song.title} (${song.version_tag})` : song.title;
    const artistsText = [
      song.artists.map((a) => a.name).join(', '),
      song.featuring.length > 0 ? `feat. ${song.featuring.map((f) => f.name).join(', ')}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const numLabel = row.trackNumber ?? row.position;

    return (
      <div
        key={row.entryId}
        ref={measureRef}
        style={style}
        role="row"
        data-pending-slot={pending ? row.catalogEntryId ?? row.entryId : undefined}
        data-music-wave-host="track-row"
        data-current-track={isActive || undefined}
        onFocus={() => setFocusedEntryId(row.entryId)}
        onBlur={() => setFocusedEntryId((cur) => (cur === row.entryId ? null : cur))}
        onContextMenu={(e) => {
          if (!onOpenMenu) return;
          e.preventDefault();
          setMenuEntryId(row.entryId);
          onOpenMenu(song);
        }}
        onTouchStart={(e) => {
          if (!onOpenMenu || e.touches.length !== 1) return;
          const touch = e.touches[0];
          longPressOriginRef.current = { x: touch.clientX, y: touch.clientY };
          longPressTimerRef.current = window.setTimeout(() => {
            setMenuEntryId(row.entryId);
            onOpenMenu(song);
            clearLongPress();
          }, 420);
        }}
        onTouchMove={(e) => {
          if (!longPressOriginRef.current || e.touches.length !== 1) return;
          const t = e.touches[0];
          if (
            Math.hypot(
              t.clientX - longPressOriginRef.current.x,
              t.clientY - longPressOriginRef.current.y,
            ) > 10
          ) {
            clearLongPress();
          }
        }}
        onTouchEnd={clearLongPress}
        onTouchCancel={clearLongPress}
        className={`group relative flex items-center px-2.5 sm:px-3 rounded-xl border transition-colors ${
          scrollWithCanvas ? 'music-collection-track-row min-h-14 gap-2 py-1' : density === 'compact' && !isMobileViewport ? 'h-12 gap-3' : 'min-h-[60px] gap-3 py-1.5'
        } ${
          scrollWithCanvas ? 'border-transparent' : isActive
            ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.14))] border-[var(--tl-accent-border,rgba(56,189,248,0.35))]'
            : 'hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.1))] border-transparent'
        }`}
      >
        {/* Column 1: Track Number / Now Playing GPU indicator */}
        <button
          type="button"
          disabled={!playable}
          aria-disabled={!playable || undefined}
          aria-busy={waiting || undefined}
          onPointerDown={prepare}
          onClick={() => onPlayRow(row, rows)}
          aria-label={displayTitle}
          className={`relative z-10 w-8 shrink-0 flex items-center justify-center rounded-lg text-xs font-mono tabular-nums text-[var(--tl-text-secondary,#94a3b8)] disabled:cursor-not-allowed ${scrollWithCanvas ? 'h-11' : 'h-8'} ${!playable ? 'opacity-55' : ''}`}
        >
          {waiting ? (
            <Loader2 aria-hidden="true" size={14} className="music-action-spinner music-busy-spinner" />
          ) : isActive ? (
            disableAnimations ? (
              <Volume2 size={14} className="text-[var(--music-accent-strong)]" />
            ) : (
              <span className="music-eq-bars" data-paused={!isPlaying ? 'true' : 'false'} aria-hidden="true">
                <span className="music-eq-bar" />
                <span className="music-eq-bar" />
                <span className="music-eq-bar" />
              </span>
            )
          ) : (
            <>
              <span className={scrollWithCanvas ? 'music-collection-track-number' : 'group-hover:hidden'}>{numLabel}</span>
              <Play size={14} fill="currentColor" className={`hidden text-[var(--tl-text-primary,#f1f5f9)] ${scrollWithCanvas ? 'music-collection-track-preview-icon' : 'group-hover:block'}`} />
            </>
          )}
        </button>

        {/* Optional Cover */}
        {showCover && (
          <div className={`relative z-10 shrink-0 ${!playable ? 'opacity-55' : ''}`}>
            <MusicTrackCover
              song={song}
              localOnly={offlineOnlyMode}
              sizeClass={density === 'compact' && !isMobileViewport ? 'w-9 h-9' : 'w-11 h-11'}
              roundedClass="rounded-lg"
              iconSize={16}
            />
          </div>
        )}

        {/* Column 2: Title & Artists */}
        {(() => {
          const unavailableDescId = !song.available && !pending
            ? `track-unavail-${row.entryId.replace(/[^a-zA-Z0-9_-]/g, '_')}`
            : undefined;
          const rowArtistCredits = resolveSongArtistCredits(
            song.artists,
            song.featuring,
            savedArtists,
            song.ref.provider !== 'device' ? song.ref.provider : 'youtube_music',
          ).all;
          const showArtistLine = !(density === 'compact' && !isMobileViewport) && Boolean(artistsText);
          return (
            <div className="relative z-10 flex-1 min-w-0 text-left">
              <button
                type="button"
                disabled={!playable}
                aria-disabled={!playable || undefined}
                aria-describedby={unavailableDescId}
                aria-busy={waiting || undefined}
                onPointerDown={prepare}
                onClick={() => onPlayRow(row, rows)}
                className="block w-full text-left disabled:cursor-not-allowed"
              >
                <div className={!playable ? 'opacity-45' : undefined}>
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className={`text-sm font-semibold ${
                        isMobileViewport ? 'line-clamp-2' : 'truncate'
                      } ${isActive ? 'text-[var(--music-accent-strong)]' : 'text-[var(--tl-text-primary,#f1f5f9)]'}`}
                    >
                      {displayTitle}
                    </span>
                    {song.explicit === true && (
                      <span className="shrink-0 w-4 h-4 rounded text-[10px] font-bold flex items-center justify-center bg-[var(--tl-surface-elevated,#1e293b)] text-[var(--tl-text-secondary,#94a3b8)]">
                        E
                      </span>
                    )}
                    {isOff ? (
                      <WifiOff size={12} className="shrink-0 text-emerald-400" aria-hidden="true" />
                    ) : null}
                  </div>
                </div>
              </button>
              {showArtistLine && (
                <div className={!playable ? 'opacity-65' : undefined}>
                  <MusicArtistLinks
                    credits={rowArtistCredits}
                    fallbackText={artistsText}
                    mode="compact-row"
                    disabled={safeModeLocked}
                    defaultProvider={song.ref.provider !== 'device' ? song.ref.provider : 'youtube_music'}
                    className="text-xs text-[var(--tl-text-secondary,#94a3b8)]"
                    onOpenPicker={(credits) => setPickerState({ credits, song })}
                    onNavigateArtist={onOpenArtist ? (credit) => onOpenArtist(credit, song) : undefined}
                  />
                </div>
              )}
              {!song.available && !pending && (
                <span
                  id={unavailableDescId}
                  className="mt-0.5 inline-flex items-center gap-1.5 text-[11px] font-medium text-amber-400"
                >
                  <AlertCircle size={14} className="shrink-0" aria-hidden="true" />
                  <span className="truncate">
                    {song.unavailable_reason === 'playlist_audio_unconfirmed'
                      ? labels.playlistAudioUnconfirmed || labels.unavailable
                      : song.unavailable_reason === 'album_audio_unavailable_only_music_video'
                      ? labels.albumAudioUnavailable || labels.unavailable
                      : labels.unavailable || labels.albumAudioUnavailable}
                  </span>
                </span>
              )}
              {row.downloadStatus && (
                <span className="block truncate text-[11px] font-semibold text-slate-300">{row.downloadStatus}</span>
              )}
            </div>
          );
        })()}

        {/* Column 3: Optional Album / Collaborator */}
        {showAlbumColumn && (
          <div className="relative z-10 hidden lg:block w-44 min-w-0 text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
            {row.addedByName || row.albumTitle || ''}
          </div>
        )}

        {/* Column 4: Like + Duration + Context Menu */}
        <div className="relative z-10 flex items-center gap-1 shrink-0">
          {onToggleLike && (
            <span className="music-slot-wrap">
              <MusicLikeButton
                onClick={() => onToggleLike(song)}
                aria-pressed={isLiked}
                aria-label={isLiked ? labels.unlike : labels.like}
                iconSize={15}
                className={scrollWithCanvas ? 'music-collection-track-like w-11 h-11' : 'w-10 h-10'}
                shellClassName={isLiked ? 'text-rose-400' : 'text-[var(--tl-text-secondary,#94a3b8)]'}
              />
            </span>
          )}

          <span className="hidden sm:inline-block w-11 text-right text-xs font-mono tabular-nums text-[var(--tl-text-secondary,#94a3b8)]">
            {formatDurationMs(song.duration_ms)}
          </span>

          {onOpenMenu && (
            <span className="music-slot-wrap">
              <button
                type="button"
                onClick={() => {
                  setMenuEntryId(row.entryId);
                  onOpenMenu(song);
                }}
                aria-label={`${labels.moreOptions}: ${displayTitle}`}
                className={`music-tier1 rounded-full inline-flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] ${scrollWithCanvas ? 'w-11 h-11' : 'w-10 h-10'}`}
              >
                <span className="music-action-menu-face pointer-events-none inline-flex h-full w-full items-center justify-center rounded-full">
                  <MoreHorizontal size={16} />
                </span>
              </button>
            </span>
          )}
        </div>
      </div>
    );
  };

  return (
    <div ref={tableRef} className="relative w-full" role="table">
      {/* Sticky Column Header (Desktop) */}
      <div
        role="row"
        className="hidden sm:flex items-center gap-3 px-3 py-2 text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)] border-b border-[var(--tl-border,rgba(148,163,184,0.14))] mb-1"
      >
        <span className="w-8 text-center">{labels.index}</span>
        {showCover && <span className="w-11 shrink-0" aria-hidden="true" />}
        <span className="flex-1">{labels.title}</span>
        {showAlbumColumn && <span className="hidden lg:block w-44">{labels.album}</span>}
        <span className="w-24 flex justify-end pr-10" aria-label={labels.duration}>
          <Clock size={13} />
        </span>
      </div>

      {/* Jump to Active Track Chip (§5.5) */}
      {showJumpChip && (
        <div className={scrollWithCanvas
          ? 'music-track-jump-anchor sticky z-10 h-0 flex justify-center items-start pointer-events-none'
          : 'sticky top-2 z-10 flex justify-center pointer-events-none mb-2'}>
          <button
            type="button"
            onClick={() => virtualizer.scrollToIndex(
              activeIndex,
              disableAnimations || window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
            )}
            className="pointer-events-auto px-3.5 py-1.5 rounded-full text-xs font-semibold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] shadow-lg"
          >
            {labels.jumpToActive}
          </button>
        </div>
      )}

      {/* Virtualized (> 80 rows) vs Standard list */}
      {shouldVirtualize ? (
        <div className="relative flex gap-2">
          <div
            ref={listScrollRef}
            className={scrollWithCanvas ? 'flex-1 min-w-0' : 'flex-1 min-w-0 max-h-[68vh] overflow-y-auto pr-1'}
          >
            <div style={{ height: `${virtualizer.totalSize}px`, position: 'relative' }}>
              {virtualizer.virtualItems.map((vi) => {
                const row = rows[vi.index];
                if (!row) return null;
                return renderRow(
                  row,
                  {
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${vi.start}px)`,
                  },
                  (el) => virtualizer.measureElement(vi.index, el),
                );
              })}
            </div>
          </div>

          {azIndexMap && (
            <div
              className="hidden sm:flex flex-col items-center justify-center gap-0.5 py-1 text-[10px] font-mono text-[var(--tl-text-secondary,#94a3b8)]"
              aria-label="A-Z index"
            >
              {azIndexMap.map(([letter, idx]) => (
                <button
                  key={letter}
                  type="button"
                  onClick={() => virtualizer.scrollToIndex(idx, 'smooth')}
                  className="w-5 h-4 rounded hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.16))] hover:text-[var(--tl-text-primary,#f1f5f9)]"
                >
                  {letter}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-0.5">{rows.map((row) => renderRow(row))}</div>
      )}

      <MusicArtistPickerSheet
        artists={safeModeLocked ? null : pickerState?.credits ?? null}
        defaultProvider={
          pickerState?.song.ref.provider && pickerState.song.ref.provider !== 'device'
            ? pickerState.song.ref.provider
            : 'youtube_music'
        }
        onClose={() => setPickerState(null)}
        onNavigateArtist={
          onOpenArtist && pickerState
            ? (credit) => onOpenArtist(credit, pickerState.song)
            : undefined
        }
      />
    </div>
  );
};
