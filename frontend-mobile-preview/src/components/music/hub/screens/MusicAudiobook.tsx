/**
 * Audiobooks (`.m4b`) Screen (`screen=audiobook` — Phase 11 / U7 — Plan 3 §5.7).
 *
 * Displays `.m4b` chapters from `GET /api/music/tracks/{id}/chapters`, per-book speed
 * (`0.75x - 2.5x`), Sleep Timer shortcut, and local timestamped bookmarks.
 */

import { MusicSafeImage } from '../parts/MusicSafeImage';
import { MusicPlayButton } from '../parts/MusicActionButton';
import React, { useEffect, useState } from 'react';
import {
  Bookmark,
  BookOpen,
  Gauge,
  Plus,
  Trash2,
} from 'lucide-react';
import type { AudiobookRecord, MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPlayerStore, withFreshEntryId } from '../../../../store/useMusicPlayerStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { translations } from '../../../../i18n/translations';
import { fetchTrackChaptersApi } from '../../../../services/musicLyricsService';
import { getPlaybackTimeSec } from '../../player/MusicAudioEngine';
import { MusicScreenState } from '../parts/MusicScreenState';

export interface MusicAudiobookProps {
  audiobookId?: string;
  onNavigate: (next: MusicRouteState) => void;
}

const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5];

function formatMs(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

export const MusicAudiobook: React.FC<MusicAudiobookProps> = ({ audiobookId, onNavigate }) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const at = t.audiobooks;

  const audiobooks = useMusicStore((s) => s.audiobooks);
  const audiobookBookmarks = useMusicStore((s) => s.audiobookBookmarks);
  const saveAudiobook = useMusicStore((s) => s.saveAudiobook);
  const addAudiobookBookmark = useMusicStore((s) => s.addAudiobookBookmark);
  const removeAudiobookBookmark = useMusicStore((s) => s.removeAudiobookBookmark);

  const playEntries = useMusicPlayerStore((s) => s.playEntries);
  const requestSeek = useMusicPlayerStore((s) => s.requestSeek);
  const playerStatus = useMusicPlayerStore((s) => s.status);
  const setPlaying = useMusicPlayerStore((s) => s.setPlaying);
  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);

  const spokenSpeedByEntity = useMusicPreferencesStore((s) => s.spokenSpeedByEntity);
  const setSpokenSpeed = useMusicPreferencesStore((s) => s.setSpokenSpeed);

  const bookList = Object.values(audiobooks);
  const book: AudiobookRecord | undefined =
    (audiobookId ? audiobooks[audiobookId] : undefined) || bookList[0];

  const [bookmarkNote, setBookmarkNote] = useState('');

  useEffect(() => {
    if (!book || book.chapters.length > 0 || !book.track_id) return;
    void fetchTrackChaptersApi(book.track_id).then((chapters) => {
      if (chapters.length > 0) {
        void saveAudiobook({ ...book, chapters, updated_at: Date.now() });
      }
    });
  }, [book, saveAudiobook]);

  if (!book) {
    return (
      <MusicScreenState
        variant="empty"
        title={at.emptyTitle}
        description={at.emptyDesc}
        actionLabel={t.nav.imports}
        onAction={() => onNavigate({ screen: 'imports' })}
      />
    );
  }

  const speed = spokenSpeedByEntity[book.audiobook_id] ?? 1;
  const isCurrentBook = currentEntry?.ref?.id === book.audiobook_id;
  const isBookPlaying = isCurrentBook && playerStatus === 'playing';
  const bookBookmarks = audiobookBookmarks.filter((b) => b.audiobook_id === book.audiobook_id);

  const playAtMs = (startMs: number) => {
    const isSameBook = currentEntry?.ref?.id === book.audiobook_id;
    if (isSameBook) {
      requestSeek(startMs / 1000);
      return;
    }
    const entry = withFreshEntryId({
      kind: 'chapter',
      ref: { provider: 'device', kind: 'episode', id: book.audiobook_id },
      recording_id: book.track_id,
      release_id: null,
      title: book.title,
      version_tag: null,
      artist_display: book.author,
      album_title: book.title,
      art: book.art,
      duration_ms: book.duration_ms,
      explicit: null,
    });
    playEntries([entry], 0, { kind: 'podcast', scope: 'device', id: book.audiobook_id, title: book.title });
    if (startMs > 0) {
      window.setTimeout(() => requestSeek(startMs / 1000), 250);
    }
  };

  const handleAddBookmark = async (e: React.FormEvent) => {
    e.preventDefault();
    const posMs =
      currentEntry?.ref?.id === book.audiobook_id
        ? Math.round(getPlaybackTimeSec() * 1000)
        : book.last_position_ms;
    await addAudiobookBookmark(book.audiobook_id, posMs, bookmarkNote || at.defaultBookmarkNote);
    setBookmarkNote('');
  };

  return (
    <div className="space-y-6 pb-8">
      {/* Hero */}
      <section className="rounded-2xl p-5 sm:p-6 bg-gradient-to-b from-amber-500/15 to-[var(--tl-surface,#111827)] border border-[var(--tl-border,rgba(148,163,184,0.16))] flex flex-col sm:flex-row gap-5 items-center sm:items-end">
        <div className="w-36 h-36 sm:w-44 sm:h-44 rounded-2xl bg-[var(--tl-surface-elevated,#1e293b)] border border-[var(--tl-border,rgba(148,163,184,0.2))] flex items-center justify-center shrink-0 overflow-hidden">
          <MusicSafeImage
            src={book.art?.path ? book.art.path : null}
            alt={book.title}
            className="w-full h-full object-cover"
            fallback={(
              <BookOpen size={52} className="text-amber-300" />
            )}
          />
        </div>
        <div className="flex-1 min-w-0 text-center sm:text-left space-y-2.5">
          <p className="text-[11px] font-bold uppercase tracking-wider text-amber-300">
            {t.screens.audiobooksTitle} · .M4B
          </p>
          <h1 className="text-2xl sm:text-3xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)]">
            {book.title}
          </h1>
          <p className="text-sm text-[var(--tl-text-secondary,#94a3b8)]">
            {book.author}
            {book.duration_ms ? ` · ${formatMs(book.duration_ms)}` : ''}
          </p>
          <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2 pt-1">
            <MusicPlayButton
              aria-pressed={isBookPlaying}
              onClick={() => {
                if (isCurrentBook && (playerStatus === 'playing' || playerStatus === 'paused')) setPlaying(!isBookPlaying);
                else playAtMs(book.last_position_ms || 0);
              }}
              label={isBookPlaying ? t.player.pause : book.last_position_ms > 0 ? at.resumeBook : at.startBook}
              iconSize={15}
              className="h-11 text-xs font-extrabold"
              shellClassName="px-5"
            />
            <button
              type="button"
              onClick={() => {
                const idx = SPEEDS.findIndex((v) => Math.abs(v - speed) < 0.01);
                setSpokenSpeed(book.audiobook_id, SPEEDS[(idx + 1) % SPEEDS.length]);
              }}
              className="music-tier1 h-11 px-4 rounded-full border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-xs font-mono font-bold text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center justify-center leading-tight gap-1.5"
            >
              <Gauge size={14} />
              {speed}×
            </button>
          </div>
        </div>
      </section>

      {/* Chapters */}
      <section className="space-y-3">
        <h2 className="text-base font-bold text-[var(--tl-text-primary,#f1f5f9)]">
          {at.chaptersTitle} ({book.chapters.length})
        </h2>
        {book.chapters.length === 0 ? (
          <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{at.noChapters}</p>
        ) : (
          <div className="space-y-1.5">
            {book.chapters.map((ch) => (
              <button
                key={ch.chapter_id}
                type="button"
                onClick={() => playAtMs(ch.start_ms)}
                className="w-full p-3 rounded-xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.14))] hover:border-[var(--tl-accent,#38bdf8)] flex items-center justify-between gap-3 text-left"
              >
                <div className="min-w-0 flex items-center gap-3">
                  <span className="text-xs font-mono font-bold text-[var(--tl-text-secondary,#94a3b8)] w-6">
                    {ch.index}
                  </span>
                  <span className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                    {ch.title}
                  </span>
                </div>
                <span className="text-xs font-mono tabular-nums text-[var(--music-accent-strong)] shrink-0">
                  {formatMs(ch.start_ms)}
                </span>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Timestamped Bookmarks */}
      <section className="space-y-3">
        <h2 className="text-base font-bold text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-2">
          <Bookmark size={16} className="text-[var(--music-accent-strong)]" />
          {at.bookmarksTitle}
        </h2>
        <form onSubmit={(e) => void handleAddBookmark(e)} className="flex gap-2">
          <input
            type="text"
            maxLength={120}
            value={bookmarkNote}
            onChange={(e) => setBookmarkNote(e.target.value)}
            placeholder={at.bookmarkPlaceholder}
            className="flex-1 min-h-[42px] px-3.5 rounded-xl text-sm bg-[var(--tl-surface,#111827)] border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] text-[var(--tl-text-primary,#f1f5f9)]"
          />
          <button
            type="submit"
            className="music-tier1 h-11 px-4 rounded-xl text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] inline-flex items-center gap-1.5"
          >
            <Plus size={14} />
            {at.addBookmarkBtn}
          </button>
        </form>

        {bookBookmarks.length > 0 && (
          <div className="space-y-1.5">
            {bookBookmarks.map((bm) => (
              <div
                key={bm.bookmark_id}
                className="p-2.5 rounded-xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.5))] border border-[var(--tl-border,rgba(148,163,184,0.14))] flex items-center justify-between gap-3"
              >
                <button
                  type="button"
                  onClick={() => playAtMs(bm.position_ms)}
                  className="flex-1 min-w-0 text-left flex items-center gap-2.5"
                >
                  <span className="px-2 py-0.5 rounded-md bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))] text-[var(--music-accent-strong)] text-xs font-mono font-bold">
                    {formatMs(bm.position_ms)}
                  </span>
                  <span className="text-sm text-[var(--tl-text-primary,#f1f5f9)] truncate">{bm.note}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void removeAudiobookBookmark(bm.bookmark_id)}
                  aria-label={t.library.removeSelected}
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-rose-400 hover:bg-rose-500/10"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
