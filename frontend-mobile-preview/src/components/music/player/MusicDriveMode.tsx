/**
 * Mobile High-Contrast Drive Mode (Phase 8 / U4 — Plan 3 §6).
 *
 * Closed high-contrast button layout:
 *   `[♡ 56px] [⏮ 60px] [▶/⏸ 72px] [⏭ 60px] [Fila 56px]`
 * Plus `"A seguir: [Título]"`, top Exit button, and optional `navigator.wakeLock`.
 */

import { MusicPlayButton, MusicLikeButton } from '../hub/parts/MusicActionButton';
import { MusicSafeImage } from '../hub/parts/MusicSafeImage';
import React, { useEffect, useRef } from 'react';
import { Disc3, ListMusic, SkipBack, SkipForward, X } from 'lucide-react';
import { useAppStore } from '../../../store/useAppStore';
import { useContentSafetyStore } from '../../../store/useContentSafetyStore';
import { useMusicPlayerStore } from '../../../store/useMusicPlayerStore';
import { useMusicStore } from '../../../store/useMusicStore';
import { translations } from '../../../i18n/translations';
import { toIdbCoverUri } from '../../../services/musicCoverArt';
import { getPlaybackTimeSec } from './MusicAudioEngine';

export const MusicDriveMode: React.FC = () => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const safeModeEnabled = useContentSafetyStore((s) => s.enabled);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const pt = t.player;

  const open = useMusicPlayerStore((s) => s.driveModeOpen);
  const setDriveModeOpen = useMusicPlayerStore((s) => s.setDriveModeOpen);
  const setNowPlayingOpen = useMusicPlayerStore((s) => s.setNowPlayingOpen);
  const status = useMusicPlayerStore((s) => s.status);
  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const userQueue = useMusicPlayerStore((s) => s.userQueue);
  const contextQueue = useMusicPlayerStore((s) => s.contextQueue);
  const setPlaying = useMusicPlayerStore((s) => s.setPlaying);
  const nextTrack = useMusicPlayerStore((s) => s.nextTrack);
  const previousTrack = useMusicPlayerStore((s) => s.previousTrack);

  const likedTracks = useMusicStore((s) => s.likedTracks);
  const recordings = useMusicStore((s) => s.recordings);
  const toggleLike = useMusicStore((s) => s.toggleLike);

  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);

  useEffect(() => {
    if (!open || safeModeEnabled) return;
    let active = true;
    const nav = typeof navigator !== 'undefined'
      ? (navigator as Navigator & { wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> } })
      : null;
    if (nav?.wakeLock) {
      void nav.wakeLock
        .request('screen')
        .then((sentinel) => {
          if (active) wakeLockRef.current = sentinel;
          else void sentinel.release();
        })
        .catch(() => undefined);
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDriveModeOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      active = false;
      window.removeEventListener('keydown', onKey);
      if (wakeLockRef.current) {
        void wakeLockRef.current.release().catch(() => undefined);
        wakeLockRef.current = null;
      }
    };
  }, [open, safeModeEnabled, setDriveModeOpen]);

  if (!open || safeModeEnabled || !currentEntry) return null;

  const isPlaying = status === 'playing';
  const recId = currentEntry.recording_id;
  const isLiked = Boolean(recId && likedTracks[recId]);
  const nextUp = userQueue[0] || contextQueue[0] || null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={pt.driveMode}
      className="music-player fixed inset-0 z-50 h-[100dvh] bg-black text-white flex flex-col justify-between p-6 select-none"
      style={{
        paddingTop: 'max(1.5rem, env(safe-area-inset-top, 0px))',
        paddingBottom: 'max(1.5rem, env(safe-area-inset-bottom, 0px))',
      }}
    >
      {/* Top Exit Bar */}
      <div className="flex items-center justify-between">
        <span className="text-xs font-bold uppercase tracking-widest text-slate-400">{pt.driveMode}</span>
        <button
          type="button"
          onClick={() => setDriveModeOpen(false)}
          className="music-tier1 h-12 px-5 rounded-full bg-white/15 hover:bg-white/25 text-sm font-bold inline-flex items-center gap-2"
        >
          <X size={18} />
          {pt.exitDriveMode}
        </button>
      </div>

      {/* High-Contrast Track Info */}
      <div className="text-center space-y-3 my-auto px-2">
        <div className="w-28 h-28 mx-auto rounded-2xl overflow-hidden bg-slate-900 border border-white/15 flex items-center justify-center">
          <MusicSafeImage
            src={currentEntry.art?.path ? currentEntry.art.path : null}
            fallbackSrc={toIdbCoverUri(currentEntry.cover_blob_key)}
            alt={currentEntry.title}
            className="w-full h-full object-cover"
            fallback={(
              <Disc3 size={48} className="text-slate-400" />
            )}
          />
        </div>
        <h2 className="text-2xl sm:text-3xl font-extrabold leading-tight line-clamp-2">
          {currentEntry.title}
        </h2>
        <p className="text-lg text-slate-300 truncate">{currentEntry.artist_display}</p>
        {nextUp && (
          <p className="text-sm text-slate-400 truncate pt-1">
            {pt.upNextPrefix}: <span className="text-white font-semibold">{nextUp.title}</span>
          </p>
        )}
      </div>

      {/* Closed Drive Mode Button Layout: [♡ 56px] [⏮ 60px] [▶/⏸ 72px] [⏭ 60px] [Fila 56px] */}
      <div
        data-music-wave-host="drive-mode"
        className="relative rounded-3xl px-2 py-4 -mx-6 flex items-center justify-center gap-[3px] min-[360px]:gap-3 min-[400px]:mx-0 sm:gap-5"
      >
        <span className="music-slot-wrap relative z-10">
          <MusicLikeButton
            onClick={() => {
              if (!recId) return;
              const rec = recordings[recId];
              if (rec) void toggleLike(rec, currentEntry.release_id);
            }}
            aria-pressed={isLiked}
            aria-label={isLiked ? t.discovery.menu.unlike : t.discovery.menu.like}
            iconSize={26}
            className="w-[56px] h-[56px]"
            shellClassName={isLiked ? 'bg-white/15 text-rose-400' : 'bg-white/15 text-white'}
          />
        </span>

        <span className="music-slot-wrap relative z-10">
          <button
            type="button"
            onClick={() => previousTrack(getPlaybackTimeSec())}
            aria-label={pt.previous}
            className="music-tier1 border border-transparent w-[60px] h-[60px] rounded-full inline-flex items-center justify-center bg-white/15 text-white"
          >
            <SkipBack size={28} />
          </button>
        </span>

        <span className="music-slot-wrap relative z-10">
          <MusicPlayButton
            onClick={() => setPlaying(!isPlaying)}
            aria-label={isPlaying ? pt.pause : pt.play}
            className="w-[72px] h-[72px]"
            iconSize={34}
            aria-pressed={isPlaying}
          />
        </span>

        <span className="music-slot-wrap relative z-10">
          <button
            type="button"
            onClick={() => nextTrack(false)}
            aria-label={pt.next}
            className="music-tier1 border border-transparent w-[60px] h-[60px] rounded-full inline-flex items-center justify-center bg-white/15 text-white"
          >
            <SkipForward size={28} />
          </button>
        </span>

        <span className="music-slot-wrap relative z-10">
          <button
            type="button"
            onClick={() => {
              setDriveModeOpen(false);
              setNowPlayingOpen(true);
            }}
            aria-label={pt.tabQueue}
            className="music-tier1 border border-transparent w-[56px] h-[56px] rounded-full inline-flex items-center justify-center bg-white/15 text-white"
          >
            <ListMusic size={26} />
          </button>
        </span>
      </div>
    </div>
  );
};
