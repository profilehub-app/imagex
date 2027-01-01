/**
 * Desktop Document Picture-in-Picture Pop-out Mini-Player (Phase 8 / U4 — Plan 3 §6).
 *
 * - Compact `340x140` / Expanded `340x380` modes
 * - Copies `document.styleSheets` into the PiP window & attaches a `MutationObserver` on
 *   `document.documentElement` so theme/attribute updates sync live
 * - Zero audio interruption (audio remains driven by the main window's `MusicAudioEngine`)
 * - Closes automatically on Safe Mode teardown (`registerMusicSafetyCleanup`)
 */

import { MusicPlayButton, MusicLikeButton } from '../hub/parts/MusicActionButton';
import { MusicSafeImage } from '../hub/parts/MusicSafeImage';
import { MusicArtistLinks } from '../hub/parts/MusicArtistLinks';
import {
  parseArtistDisplayFallback,
  resolveEntryArtistCredits,
} from '../../../services/musicArtistLinks';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Disc3,
  Laptop2,
  SkipBack,
  SkipForward,
} from 'lucide-react';
import { useAppStore } from '../../../store/useAppStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../../store/useContentSafetyStore';
import { useMusicPlayerStore } from '../../../store/useMusicPlayerStore';
import { useMusicStore } from '../../../store/useMusicStore';
import { translations } from '../../../i18n/translations';
import { registerMusicSafetyCleanup } from '../../../services/musicSafetySession';
import { useMusicPlayerCover } from '../../../hooks/useMusicEditionCover';
import { getPlaybackTimeSec, subscribePlaybackTime } from './MusicAudioEngine';
import { musicConnectClient, type ConnectUiState } from '../../../services/musicDeviceHandoff';
import {
  getRemoteControlledDevice,
  musicTransport,
  resolveRemoteProgressSec,
} from '../../../services/musicTransportController';

interface DocumentPictureInPictureApi {
  requestWindow: (opts?: { width?: number; height?: number }) => Promise<Window>;
}

function syncStylesToPipWindow(pipWin: Window): () => void {
  const pipDoc = pipWin.document;
  pipDoc.documentElement.className = document.documentElement.className;
  for (const attr of Array.from(document.documentElement.attributes)) {
    pipDoc.documentElement.setAttribute(attr.name, attr.value);
  }
  // Copy stylesheets (inline rules or link hrefs)
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      const rules = Array.from(sheet.cssRules)
        .map((r) => r.cssText)
        .join('\n');
      const style = pipDoc.createElement('style');
      style.textContent = rules;
      pipDoc.head.appendChild(style);
    } catch {
      if (sheet.href) {
        const link = pipDoc.createElement('link');
        link.rel = 'stylesheet';
        link.href = sheet.href;
        pipDoc.head.appendChild(link);
      }
    }
  }
  // Keep theme/class mutations live via MutationObserver
  const observer = new MutationObserver(() => {
    pipDoc.documentElement.className = document.documentElement.className;
    for (const attr of Array.from(document.documentElement.attributes)) {
      pipDoc.documentElement.setAttribute(attr.name, attr.value);
    }
  });
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'data-theme', 'style'],
  });
  return () => observer.disconnect();
}

export const MusicPopoutMiniPlayer: React.FC = () => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const disableAnimations = useAppStore((s) => s.settings.disableAllAnimations);
  const safeModeEnabled = useContentSafetyStore(selectIsMusicLockedBySafeMode);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const pt = t.player;

  const popoutOpen = useMusicPlayerStore((s) => s.popoutOpen);
  const setPopoutOpen = useMusicPlayerStore((s) => s.setPopoutOpen);
  const status = useMusicPlayerStore((s) => s.status);
  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const userQueue = useMusicPlayerStore((s) => s.userQueue);
  const contextQueue = useMusicPlayerStore((s) => s.contextQueue);
  const durationSec = useMusicPlayerStore((s) => s.durationSec);
  const connectMode = useMusicPlayerStore((s) => s.connectMode);
  const remoteDeviceId = useMusicPlayerStore((s) => s.remoteDeviceId);
  const remoteDeviceName = useMusicPlayerStore((s) => s.remoteDeviceName);

  const likedTracks = useMusicStore((s) => s.likedTracks);
  const recordings = useMusicStore((s) => s.recordings);
  const savedArtists = useMusicStore((s) => s.savedArtists);
  const toggleLike = useMusicStore((s) => s.toggleLike);

  const [pipContainer, setPipContainer] = useState<HTMLElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [currentTimeSec, setCurrentTimeSec] = useState(() => getPlaybackTimeSec());
  const [remoteNowMs, setRemoteNowMs] = useState(() => Date.now());
  const [connectUi, setConnectUi] = useState<ConnectUiState>(() => musicConnectClient.getState());
  const pipWindowRef = useRef<Window | null>(null);

  const isRemote = connectMode === 'remote_controlling' && Boolean(remoteDeviceId);
  const controlledDevice = isRemote ? getRemoteControlledDevice(connectUi, remoteDeviceId) : null;

  useEffect(() => subscribePlaybackTime(setCurrentTimeSec), []);
  useEffect(() => musicConnectClient.subscribe(setConnectUi), []);

  useEffect(() => {
    if (!popoutOpen || !isRemote || !controlledDevice?.is_playing) return;
    setRemoteNowMs(Date.now());
    const id = window.setInterval(() => setRemoteNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [popoutOpen, isRemote, controlledDevice?.is_playing, controlledDevice?.received_at_ms]);

  useEffect(() => {
    return registerMusicSafetyCleanup(() => {
      try {
        pipWindowRef.current?.close();
      } catch {
        // Ignore
      }
      pipWindowRef.current = null;
      setPipContainer(null);
      setPopoutOpen(false);
    });
  }, [setPopoutOpen]);

  useEffect(() => {
    if (!popoutOpen || safeModeEnabled) {
      if (pipWindowRef.current) {
        try {
          pipWindowRef.current.close();
        } catch {
          // Ignore
        }
        pipWindowRef.current = null;
      }
      setPipContainer(null);
      return;
    }

    const docPip = (window as unknown as { documentPictureInPicture?: DocumentPictureInPictureApi })
      .documentPictureInPicture;
    if (!docPip || typeof docPip.requestWindow !== 'function') {
      setPopoutOpen(false);
      return;
    }

    let cancelled = false;
    let disconnectObserver: (() => void) | null = null;

    void docPip
      .requestWindow({ width: 340, height: expanded ? 380 : 140 })
      .then((pipWin) => {
        if (cancelled) {
          pipWin.close();
          return;
        }
        pipWindowRef.current = pipWin;
        disconnectObserver = syncStylesToPipWindow(pipWin);
        pipWin.document.body.style.margin = '0';
        pipWin.document.body.style.background = 'var(--tl-bg, #0b0f19)';
        const root = pipWin.document.createElement('div');
        root.className = 'music-player h-full w-full';
        pipWin.document.body.appendChild(root);
        setPipContainer(root);

        pipWin.addEventListener('pagehide', () => {
          disconnectObserver?.();
          pipWindowRef.current = null;
          setPipContainer(null);
          setPopoutOpen(false);
        });
      })
      .catch(() => {
        setPopoutOpen(false);
      });

    return () => {
      cancelled = true;
      disconnectObserver?.();
    };
  }, [popoutOpen, safeModeEnabled]);

  const handleToggleExpand = () => {
    const next = !expanded;
    setExpanded(next);
    try {
      pipWindowRef.current?.resizeTo(340, next ? 380 : 140);
    } catch {
      // Ignore browser resize restriction
    }
  };

  const localCover = useMusicPlayerCover(pipContainer && !isRemote ? currentEntry : null, language);
  if (!pipContainer || (!currentEntry && !isRemote)) return null;

  const isPlaying = isRemote ? Boolean(controlledDevice?.is_playing) : status === 'playing';
  const playPending = !isRemote && (status === 'resolving' || status === 'buffering');
  const recId = !isRemote ? currentEntry?.recording_id : null;
  const isLiked = Boolean(recId && likedTracks[recId]);
  const upcoming = isRemote ? [] : [...userQueue, ...contextQueue].slice(0, 4);
  const remoteLabel = controlledDevice?.label || remoteDeviceName || t.connect.title;
  const displayTitle = isRemote
    ? controlledDevice?.current_title || remoteLabel
    : currentEntry!.title;
  const displayArtist = isRemote
    ? controlledDevice?.current_artist || remoteLabel
    : currentEntry!.artist_display;
  const isSpoken = !isRemote && Boolean(currentEntry && (currentEntry.kind === 'episode' || currentEntry.kind === 'chapter'));
  const pipArtistCredits = isRemote
    ? (controlledDevice?.current_title && controlledDevice.current_artist
        ? parseArtistDisplayFallback(controlledDevice.current_artist).all
        : [])
    : resolveEntryArtistCredits(currentEntry, recordings, savedArtists).all;
  const pipArtistDisabled = safeModeEnabled || isSpoken || (isRemote && !controlledDevice?.current_title);
  const effectiveDurationSec = isRemote ? (controlledDevice?.duration_sec ?? null) : durationSec;
  const effectiveTimeSec = isRemote
    ? resolveRemoteProgressSec(controlledDevice, remoteNowMs)
    : currentTimeSec;
  const coverSrc = isRemote ? controlledDevice?.cover_url || null : localCover;

  return createPortal(
    <div data-music-motion={disableAnimations ? 'off' : undefined} className="p-3 bg-[var(--tl-surface,#0f172a)] text-[var(--tl-text-primary,#f1f5f9)] min-h-full flex flex-col gap-2.5 select-none">
      <div className="flex items-center gap-2.5">
        <div className="w-14 h-14 rounded-xl overflow-hidden shrink-0 bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center">
          {isRemote && !coverSrc ? (
            <Laptop2 size={22} className="text-[var(--music-accent-strong)]" />
          ) : (
            <MusicSafeImage
              src={coverSrc}
              alt={displayTitle}
              className="w-full h-full object-cover"
              fallback={(
                <Disc3 size={22} className="text-[var(--tl-text-secondary,#94a3b8)]" />
              )}
            />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-bold truncate">{displayTitle}</p>
          <MusicArtistLinks
            credits={pipArtistCredits}
            fallbackText={displayArtist}
            mode="inline"
            disabled={pipArtistDisabled}
            className="text-xs text-[var(--tl-text-secondary,#94a3b8)]"
            onBeforeNavigate={() => window.focus()}
          />
          <div className="flex items-center gap-2 mt-1">
            <button
              type="button"
              onClick={() => musicTransport.previous(currentTimeSec)}
              aria-label={pt.previous}
              className="music-tier1 w-8 h-8 inline-flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-white"
            >
              <SkipBack size={16} />
            </button>
            <MusicPlayButton
              onClick={() => musicTransport.togglePlay()}
              busy={playPending}
              aria-label={isPlaying || playPending ? pt.pause : pt.play}
              className="w-8 h-8"
              iconSize={15}
              aria-pressed={isPlaying || playPending}
            />
            <button
              type="button"
              onClick={() => musicTransport.next()}
              aria-label={pt.next}
              className="music-tier1 w-8 h-8 inline-flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-white"
            >
              <SkipForward size={16} />
            </button>
            {!isRemote && recId && currentEntry && (
              <MusicLikeButton
                onClick={() => {
                  const rec = recordings[recId];
                  if (rec) void toggleLike(rec, currentEntry.release_id);
                }}
                aria-pressed={isLiked}
                aria-label={isLiked ? t.discovery.menu.unlike : t.discovery.menu.like}
                iconSize={15}
                className="w-8 h-8"
                shellClassName={isLiked ? 'text-rose-400' : 'text-[var(--tl-text-secondary,#94a3b8)]'}
              />
            )}
          </div>
        </div>

        <div className="flex flex-col gap-1 shrink-0">
          <button
            type="button"
            onClick={() => window.focus()}
            title={pt.returnToTab}
            className="w-7 h-7 rounded-lg flex items-center justify-center bg-white/10 hover:bg-white/20"
          >
            <ArrowUpRight size={14} />
          </button>
          <button
            type="button"
            onClick={handleToggleExpand}
            title={expanded ? t.podcasts.showLess : t.podcasts.showMore}
            className="w-7 h-7 rounded-lg flex items-center justify-center bg-white/10 hover:bg-white/20"
          >
            {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
        </div>
      </div>

      {/* Clickable Scrubber */}
      <input
        type="range"
        min={0}
        max={Math.max(1, effectiveDurationSec || 1)}
        value={Math.min(effectiveTimeSec, Math.max(1, effectiveDurationSec || 1))}
        onChange={(e) => musicTransport.seek(Number(e.target.value))}
        className="w-full h-1 accent-[var(--tl-accent,#38bdf8)] cursor-pointer"
      />

      {expanded && !isRemote && (
        <div className="pt-2 border-t border-white/10 space-y-1.5 overflow-y-auto flex-1">
          <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
            {pt.upNextCard}
          </p>
          {upcoming.map((item) => {
            const upCredits = resolveEntryArtistCredits(item, recordings, savedArtists).all;
            return (
              <div key={item.entry_id} className="text-xs flex items-center gap-1 min-w-0 text-[var(--tl-text-secondary,#cbd5e1)]">
                <span className="font-semibold text-white truncate shrink">{item.title}</span>
                <span aria-hidden="true" className="shrink-0">·</span>
                <MusicArtistLinks
                  credits={upCredits}
                  fallbackText={item.artist_display}
                  mode="inline"
                  disabled={safeModeEnabled || item.kind !== 'song'}
                  className="min-w-0 flex-1"
                  onBeforeNavigate={() => window.focus()}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>,
    pipContainer,
  );
};
