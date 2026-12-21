import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Bell,
  CheckCheck,
  CheckCircle2,
  Info,
  Loader2,
  Music2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Trash2,
  X,
} from 'lucide-react';
import {
  createOverlayChannel,
  type OverlayBridgeMessage,
  type OverlayCommandMessage,
  type OverlayStateSnapshot,
} from '../../services/overlaySyncBridge';
import { desktopOverlayApi } from '../../services/desktopOverlayApi';
import { translations } from '../../i18n/translations';
import { NotificationMusicVolumeRow } from '../music/player/NotificationMusicVolumeRow';

function formatClock(sec: number | null | undefined): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${mins}:${rem.toString().padStart(2, '0')}`;
}

const EMPTY_SNAPSHOT: OverlayStateSnapshot = {
  language: 'pt-BR',
  theme: 'dark',
  disableAllAnimations: false,
  safeModeLocked: false,
  notifications: [],
  music: {
    hasTrack: false,
    title: '',
    artist: '',
    coverUrl: null,
    isPlaying: false,
    playPending: false,
    currentTimeSec: 0,
    durationSec: null,
    volume: 0.9,
    muted: false,
  },
};

/**
 * Dedicated frameless, transparent right-docked Notification Center overlay
 * mounted at `#/overlay-notifications` inside the secondary PyWebView topmost window.
 */
export const OverlayNotificationsShell: React.FC = () => {
  const [snapshot, setSnapshot] = useState<OverlayStateSnapshot>(EMPTY_SNAPSHOT);
  const [panelVisible, setPanelVisible] = useState<boolean>(true);
  const [draggingSec, setDraggingSec] = useState<number | null>(null);
  const [pendingSeekSec, setPendingSeekSec] = useState<number | null>(null);

  const channelRef = useRef<BroadcastChannel | null>(null);
  const openedAtRef = useRef<number>(Date.now());
  const blurTimerRef = useRef<number | null>(null);
  const scrubberTrackRef = useRef<HTMLDivElement | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const draggingSecRef = useRef<number | null>(null);
  const pendingSeekTimerRef = useRef<number | null>(null);
  const lastTrackKeyRef = useRef<string>('');

  const sendCommand = useCallback((cmd: OverlayCommandMessage) => {
    try {
      channelRef.current?.postMessage(cmd);
    } catch {
      // Ignore closed channel
    }
  }, []);

  const requestClose = useCallback((reason: 'blur' | 'esc' | 'close' = 'close') => {
    void desktopOverlayApi.hide(reason).catch(() => {});
  }, []);

  // Lock dark high-contrast root background and publish mount readiness beacon for native diagnostics
  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const root = document.getElementById('root');
    const prevHtmlBg = html.style.background;
    const prevBodyBg = body.style.background;
    const prevRootBg = root?.style.background ?? '';
    html.style.background = '#0b101d';
    body.style.background = '#0b101d';
    if (root) root.style.background = '#0b101d';
    html.dataset.ambientMesh = 'off';
    html.dataset.overlayMounted = 'true';
    (window as unknown as { __IMAGEX_OVERLAY_MOUNTED__?: boolean }).__IMAGEX_OVERLAY_MOUNTED__ = true;
    return () => {
      html.style.background = prevHtmlBg;
      body.style.background = prevBodyBg;
      if (root) root.style.background = prevRootBg;
      delete html.dataset.overlayMounted;
      delete (window as unknown as { __IMAGEX_OVERLAY_MOUNTED__?: boolean }).__IMAGEX_OVERLAY_MOUNTED__;
    };
  }, []);

  // Keep overlay always in high-contrast dark gaming surface regardless of main app light/dark theme
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', 'dark-slate');
    document.documentElement.dataset.ambientMesh = 'off';
    if (snapshot.disableAllAnimations) {
      document.documentElement.setAttribute('data-disable-animations', 'true');
    } else {
      document.documentElement.removeAttribute('data-disable-animations');
    }
  }, [snapshot.disableAllAnimations]);

  // Connect BroadcastChannel to main ImageX window with bounded hydration retries
  useEffect(() => {
    const ch = createOverlayChannel();
    channelRef.current = ch;
    if (!ch) return;

    let receivedSnapshot = false;
    const retryTimers: number[] = [];

    const onMessage = (event: MessageEvent<OverlayBridgeMessage>) => {
      const msg = event.data;
      if (msg && msg.type === 'state-snapshot' && msg.payload) {
        receivedSnapshot = true;
        setSnapshot(msg.payload);
      }
    };
    ch.addEventListener('message', onMessage);
    ch.postMessage({ type: 'request-state' } satisfies OverlayCommandMessage);

    for (const delayMs of [250, 750, 1500]) {
      const id = window.setTimeout(() => {
        if (!receivedSnapshot && channelRef.current === ch) {
          try {
            ch.postMessage({ type: 'request-state' } satisfies OverlayCommandMessage);
          } catch {
            // Ignore closed channel
          }
        }
      }, delayMs);
      retryTimers.push(id);
    }

    return () => {
      for (const id of retryTimers) window.clearTimeout(id);
      ch.removeEventListener('message', onMessage);
      ch.close();
      channelRef.current = null;
    };
  }, []);

  // Listen for native PyWebView open/close events, Escape key, and window blur (click back to game)
  useEffect(() => {
    const onOverlayOpen = () => {
      openedAtRef.current = Date.now();
      if (blurTimerRef.current !== null) {
        window.clearTimeout(blurTimerRef.current);
        blurTimerRef.current = null;
      }
      setPanelVisible(true);
      sendCommand({ type: 'request-state' });
    };

    const onOverlayClose = () => {
      // Keep panel mounted & opaque; native Win32 SW_HIDE hides the window cleanly without risking a blank #0b101d panel on reopen.
      setPanelVisible(true);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        requestClose('esc');
      }
    };

    const onWindowBlur = () => {
      // Evaluate window.pywebview dynamically (it may be injected after initial mount).
      // Under Windows WS_EX_NOACTIVATE, document.hasFocus() is routinely false while interacting
      // with the overlay over a borderless game; native _watch_active_game handles outside-click,
      // Escape, game-exit, and Alt+Tab dismissal reliably without false self-dismissals.
      if (Boolean((window as unknown as { pywebview?: unknown }).pywebview)) return;
      if (Date.now() - openedAtRef.current < 320) return;
      if (blurTimerRef.current !== null) window.clearTimeout(blurTimerRef.current);
      blurTimerRef.current = window.setTimeout(() => {
        blurTimerRef.current = null;
        if (!document.hasFocus()) {
          requestClose('blur');
        }
      }, 120);
    };

    const onVisibilityChange = () => {
      if (!document.hidden) {
        onOverlayOpen();
      }
    };

    window.addEventListener('imagex:overlay-open', onOverlayOpen);
    window.addEventListener('imagex:overlay-close', onOverlayClose);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      if (blurTimerRef.current !== null) window.clearTimeout(blurTimerRef.current);
      window.removeEventListener('imagex:overlay-open', onOverlayOpen);
      window.removeEventListener('imagex:overlay-close', onOverlayClose);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [requestClose, sendCommand]);

  const isEn = snapshot.language === 'en-US';
  const t = translations[snapshot.language]?.notifications || translations['en-US'].notifications;
  const clearAllLabel = (t as Record<string, string>).clearAll || (isEn ? 'Clear all' : 'Limpar tudo');
  const dismissLabel = (t as Record<string, string>).dismiss || (isEn ? 'Dismiss' : 'Dispensar');
  const hasUnreadNotifications = snapshot.notifications.some((n) => !n.isRead);
  const music = snapshot.music;
  const showMusicCard = Boolean(music.hasTrack && !snapshot.safeModeLocked);
  const safeDuration = music.durationSec && music.durationSec > 0 ? music.durationSec : 0;
  const trackKey = `${music.title}||${music.artist}||${safeDuration}`;

  // Clear any pending optimistic seek once the host confirms a position near target or track changes
  useEffect(() => {
    if (lastTrackKeyRef.current !== trackKey) {
      lastTrackKeyRef.current = trackKey;
      activePointerIdRef.current = null;
      draggingSecRef.current = null;
      setDraggingSec(null);
      setPendingSeekSec(null);
      if (pendingSeekTimerRef.current !== null) {
        window.clearTimeout(pendingSeekTimerRef.current);
        pendingSeekTimerRef.current = null;
      }
      return;
    }
    if (pendingSeekSec !== null && Math.abs(music.currentTimeSec - pendingSeekSec) <= 2.0) {
      setPendingSeekSec(null);
      if (pendingSeekTimerRef.current !== null) {
        window.clearTimeout(pendingSeekTimerRef.current);
        pendingSeekTimerRef.current = null;
      }
    }
  }, [music.currentTimeSec, pendingSeekSec, trackKey]);

  useEffect(() => {
    return () => {
      if (pendingSeekTimerRef.current !== null) {
        window.clearTimeout(pendingSeekTimerRef.current);
      }
    };
  }, []);

  const commitSeek = useCallback(
    (targetSec: number) => {
      if (safeDuration <= 0) return;
      const clamped = Math.max(0, Math.min(safeDuration, targetSec));
      setPendingSeekSec(clamped);
      if (pendingSeekTimerRef.current !== null) {
        window.clearTimeout(pendingSeekTimerRef.current);
      }
      pendingSeekTimerRef.current = window.setTimeout(() => {
        pendingSeekTimerRef.current = null;
        setPendingSeekSec(null);
      }, 1200);
      sendCommand({ type: 'seek', sec: clamped });
    },
    [safeDuration, sendCommand],
  );

  const clientXToSec = useCallback(
    (clientX: number): number => {
      const el = scrubberTrackRef.current;
      if (!el || safeDuration <= 0) return 0;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return 0;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return ratio * safeDuration;
    },
    [safeDuration],
  );

  const finishScrub = useCallback(
    (commit: boolean, finalClientX?: number) => {
      if (activePointerIdRef.current === null && draggingSecRef.current === null) return;
      const finalSec =
        typeof finalClientX === 'number'
          ? clientXToSec(finalClientX)
          : draggingSecRef.current;
      activePointerIdRef.current = null;
      draggingSecRef.current = null;
      setDraggingSec(null);
      if (commit && typeof finalSec === 'number' && Number.isFinite(finalSec)) {
        commitSeek(finalSec);
      }
    },
    [clientXToSec, commitSeek],
  );

  // Safety fallback: never leave draggingSec stuck if pointer capture is lost or unavailable
  useEffect(() => {
    if (draggingSec === null) return;
    const onGlobalUp = (e: PointerEvent) => finishScrub(true, e.clientX);
    const onGlobalCancel = () => finishScrub(false);
    window.addEventListener('pointerup', onGlobalUp, true);
    window.addEventListener('pointercancel', onGlobalCancel, true);
    window.addEventListener('blur', onGlobalCancel);
    return () => {
      window.removeEventListener('pointerup', onGlobalUp, true);
      window.removeEventListener('pointercancel', onGlobalCancel, true);
      window.removeEventListener('blur', onGlobalCancel);
    };
  }, [draggingSec !== null, finishScrub]);

  const shownTimeSec =
    draggingSec !== null
      ? draggingSec
      : pendingSeekSec !== null
        ? pendingSeekSec
        : music.currentTimeSec;
  const progressPct =
    safeDuration > 0 ? Math.min(100, Math.max(0, (shownTimeSec / safeDuration) * 100)) : 0;
  const remainingSec = safeDuration > 0 ? Math.max(0, safeDuration - shownTimeSec) : null;

  return (
    <div
      data-overlay-notifications-shell="true"
      data-ambient-mesh="off"
      className="fixed inset-0 flex justify-end overflow-hidden select-none bg-[#0b101d]"
    >
      <style>{'html, body, #root { background: #0b101d !important; background-color: #0b101d !important; color-scheme: dark; }'}</style>
      <aside
        data-overlay-panel-open={panelVisible ? 'true' : 'false'}
        className={`pointer-events-auto w-full max-w-[404px] h-full bg-[#0b101d] text-slate-100 border-l border-white/15 shadow-2xl flex flex-col transition-opacity duration-150 ${
          panelVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      >
        {/* Header */}
        <div className="px-4 h-12 bg-[#0f1628] border-b border-white/10 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Bell size={18} className="text-brand-400 shrink-0" />
            <h1 className="font-bold text-sm text-slate-100 truncate">{t.centerTitle}</h1>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-brand-500/20 border border-brand-400/40 text-brand-300 shrink-0">
              OVERLAY
            </span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => sendCommand({ type: 'mark-all-read' })}
              disabled={!hasUnreadNotifications}
              className="w-9 h-9 rounded-lg border border-transparent text-slate-300 hover:text-white hover:bg-white/10 inline-flex items-center justify-center transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-slate-300"
              aria-label={t.markAllRead}
            >
              <CheckCheck size={16} />
            </button>
            <button
              type="button"
              onClick={() => sendCommand({ type: 'clear-all-notifications' })}
              disabled={snapshot.notifications.length === 0}
              data-overlay-clear-all="true"
              className="w-9 h-9 rounded-lg border border-transparent text-slate-300 hover:text-rose-300 hover:bg-rose-500/15 hover:border-rose-500/30 inline-flex items-center justify-center transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:border-transparent disabled:hover:text-slate-300"
              aria-label={clearAllLabel}
            >
              <Trash2 size={16} />
            </button>
            <button
              type="button"
              onClick={() => requestClose('close')}
              className="w-9 h-9 rounded-lg border border-transparent text-slate-300 hover:text-white hover:bg-white/10 inline-flex items-center justify-center transition-colors cursor-pointer"
              aria-label={isEn ? 'Close overlay (Esc)' : 'Fechar overlay (Esc)'}
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {/* Pinned Live Music Card */}
          {showMusicCard && (
            <section
              data-overlay-music-card="true"
              aria-label={isEn ? 'Now playing' : 'Tocando agora'}
              className="relative overflow-hidden rounded-2xl border p-3.5 shadow-lg backdrop-blur-xl"
              style={{
                background:
                  'linear-gradient(155deg, color-mix(in srgb, var(--tl-accent, #38bdf8) 14%, var(--tl-surface-elevated, #111827)) 0%, color-mix(in srgb, var(--tl-surface, #0b0f19) 92%, transparent) 100%)',
                borderColor:
                  'color-mix(in srgb, var(--tl-accent, #38bdf8) 32%, var(--tl-border, rgba(148,163,184,0.2)))',
              }}
            >
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 rounded-xl overflow-hidden shrink-0 bg-surface-elevated ring-1 ring-white/10 flex items-center justify-center">
                  {music.coverUrl ? (
                    <img
                      src={music.coverUrl}
                      alt={music.title}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <Music2 size={20} className="text-slate-400" />
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-bold text-slate-100 truncate leading-snug">
                    {music.title}
                  </p>
                  <p className="text-xs text-slate-300/80 truncate leading-snug mt-0.5">
                    {music.artist || (isEn ? 'Playing in background' : 'Tocando em segundo plano')}
                  </p>
                </div>
                <div
                  className="notif-card-waveform shrink-0"
                  data-paused={music.isPlaying || music.playPending ? undefined : 'true'}
                  aria-hidden="true"
                >
                  <span className="notif-card-wave-bar" />
                  <span className="notif-card-wave-bar" />
                  <span className="notif-card-wave-bar" />
                  <span className="notif-card-wave-bar" />
                  <span className="notif-card-wave-bar" />
                </div>
              </div>

              {/* Scrubber (Pointer-Capture + Optimistic Seek Lock — never freezes or snaps back) */}
              <div className="mt-3">
                <div
                  ref={scrubberTrackRef}
                  role="slider"
                  tabIndex={safeDuration > 0 ? 0 : -1}
                  aria-label={isEn ? 'Seek track position' : 'Posição da música'}
                  aria-valuemin={0}
                  aria-valuemax={Math.round(safeDuration)}
                  aria-valuenow={Math.round(shownTimeSec)}
                  aria-disabled={safeDuration <= 0}
                  data-overlay-scrubber="true"
                  onPointerDown={(e) => {
                    if (safeDuration <= 0 || e.button !== 0) return;
                    e.preventDefault();
                    activePointerIdRef.current = e.pointerId;
                    try {
                      e.currentTarget.setPointerCapture(e.pointerId);
                    } catch {
                      // Fallback if pointer capture is unavailable
                    }
                    const sec = clientXToSec(e.clientX);
                    draggingSecRef.current = sec;
                    setDraggingSec(sec);
                  }}
                  onPointerMove={(e) => {
                    if (activePointerIdRef.current !== e.pointerId) return;
                    const sec = clientXToSec(e.clientX);
                    draggingSecRef.current = sec;
                    setDraggingSec(sec);
                  }}
                  onPointerUp={(e) => {
                    if (activePointerIdRef.current !== e.pointerId) return;
                    try {
                      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                        e.currentTarget.releasePointerCapture(e.pointerId);
                      }
                    } catch {
                      // Ignore
                    }
                    finishScrub(true, e.clientX);
                  }}
                  onPointerCancel={(e) => {
                    if (activePointerIdRef.current !== e.pointerId) return;
                    finishScrub(false);
                  }}
                  onLostPointerCapture={() => {
                    if (activePointerIdRef.current !== null) {
                      finishScrub(true);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (safeDuration <= 0) return;
                    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
                      e.preventDefault();
                      commitSeek(shownTimeSec + 5);
                    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
                      e.preventDefault();
                      commitSeek(shownTimeSec - 5);
                    } else if (e.key === 'Home') {
                      e.preventDefault();
                      commitSeek(0);
                    } else if (e.key === 'End') {
                      e.preventDefault();
                      commitSeek(safeDuration);
                    }
                  }}
                  className={`group relative h-5 flex items-center touch-none select-none focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/70 rounded ${
                    safeDuration > 0 ? 'cursor-pointer' : 'cursor-default opacity-60'
                  }`}
                >
                  <div className="w-full h-1.5 rounded-full bg-white/15 overflow-hidden">
                    <div
                      className={`h-full rounded-full ${draggingSec !== null ? '' : 'transition-[width] duration-150'}`}
                      style={{
                        width: `${progressPct}%`,
                        background: 'var(--tl-accent, #38bdf8)',
                      }}
                    />
                  </div>
                  {safeDuration > 0 && (
                    <span
                      aria-hidden="true"
                      className={`pointer-events-none absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 rounded-full bg-white shadow ring-2 ring-brand-400/70 transition-opacity ${
                        draggingSec !== null ? 'opacity-100 scale-110' : 'opacity-0 group-hover:opacity-100'
                      }`}
                      style={{ left: `${progressPct}%` }}
                    />
                  )}
                </div>
                <div className="flex items-center justify-between text-[10.5px] font-mono text-slate-300/75 mt-0.5">
                  <span data-overlay-clock-elapsed="true">{formatClock(shownTimeSec)}</span>
                  <span data-overlay-clock-remaining="true">{remainingSec !== null ? `-${formatClock(remainingSec)}` : '--:--'}</span>
                </div>
              </div>

              {/* Transport */}
              <div className="mt-2 flex items-center justify-between gap-1">
                <div className="w-10" />
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => sendCommand({ type: 'prev-track', currentTimeSec: music.currentTimeSec })}
                    className="w-10 h-10 rounded-full inline-flex items-center justify-center text-slate-100 hover:bg-white/10 active:scale-95 transition-all"
                    aria-label={isEn ? 'Previous track' : 'Faixa anterior'}
                  >
                    <SkipBack size={19} fill="currentColor" />
                  </button>
                  <button
                    type="button"
                    onClick={() => sendCommand({ type: 'toggle-play' })}
                    className="w-11 h-11 rounded-full inline-flex items-center justify-center active:scale-95 transition-all shadow-md"
                    style={{
                      background: 'var(--tl-accent, #38bdf8)',
                      color: 'var(--tl-accent-contrast, #0b0f19)',
                    }}
                    aria-label={music.isPlaying ? (isEn ? 'Pause' : 'Pausar') : (isEn ? 'Play' : 'Reproduzir')}
                  >
                    {music.playPending ? (
                      <Loader2 size={20} className="animate-spin" />
                    ) : music.isPlaying ? (
                      <Pause size={20} fill="currentColor" />
                    ) : (
                      <Play size={20} fill="currentColor" className="translate-x-[1px]" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => sendCommand({ type: 'next-track' })}
                    className="w-10 h-10 rounded-full inline-flex items-center justify-center text-slate-100 hover:bg-white/10 active:scale-95 transition-all"
                    aria-label={isEn ? 'Next track' : 'Próxima faixa'}
                  >
                    <SkipForward size={19} fill="currentColor" />
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => sendCommand({ type: 'stop-music' })}
                  className="w-10 h-10 rounded-full inline-flex items-center justify-center text-slate-400 hover:text-rose-300 hover:bg-rose-500/15 active:scale-95 transition-all"
                  aria-label={isEn ? 'Stop music' : 'Parar música'}
                >
                  <X size={16} />
                </button>
              </div>

              {/* Volume */}
              <NotificationMusicVolumeRow
                volume={typeof music.volume === 'number' && Number.isFinite(music.volume) ? music.volume : 0.9}
                muted={Boolean(music.muted)}
                isEn={isEn}
                isOverlaySurface
                onSetVolume={(vol) => sendCommand({ type: 'set-volume', volume: vol })}
                onToggleMute={() => sendCommand({ type: 'toggle-mute' })}
              />
            </section>
          )}

          {/* Notifications List */}
          {snapshot.notifications.length === 0 ? (
            !showMusicCard && (
              <div className="text-center py-12 text-slate-500 text-xs">
                {t.noNotifications}
              </div>
            )
          ) : (
            snapshot.notifications.map((notif) => (
              <div
                key={notif.id}
                className={`p-3 rounded-xl border transition-all ${
                  notif.isRead
                    ? 'bg-[#121a2d] border-white/10 text-slate-300'
                    : 'bg-[#16213a] border-brand-400/40 text-slate-100 shadow-sm'
                }`}
              >
                <div className="flex items-start gap-2.5">
                  <div className="mt-0.5 shrink-0">
                    {notif.type === 'success' && <CheckCircle2 size={16} className="text-emerald-400" />}
                    {notif.type === 'warning' && <AlertTriangle size={16} className="text-amber-400" />}
                    {notif.type === 'error' && <AlertCircle size={16} className="text-rose-400" />}
                    {notif.type === 'info' && <Info size={16} className="text-brand-400" />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <h4 className="text-xs font-semibold text-white truncate">{notif.title}</h4>
                      <div className="flex items-center gap-1 shrink-0">
                        <span className="text-[10px] font-mono leading-tight tabular-nums text-slate-400">{notif.timestamp}</span>
                        <button
                          type="button"
                          data-overlay-dismiss-notification={notif.id}
                          onClick={() => sendCommand({ type: 'dismiss-notification', id: notif.id })}
                          className="w-7 h-7 -mr-1 rounded-lg border border-transparent inline-flex items-center justify-center text-slate-400 hover:text-rose-300 hover:bg-rose-500/15 hover:border-rose-500/30 transition-colors cursor-pointer shrink-0"
                          aria-label={dismissLabel}
                        >
                          <X size={13} />
                        </button>
                      </div>
                    </div>
                    <p className="text-[11px] text-slate-200 mt-1 leading-relaxed">{notif.message}</p>
                  </div>
                </div>
              </div>
            ))
          )}
        </div>

        {/* Footer Hint */}
        <div className="px-4 py-2 bg-[#0f1628] border-t border-white/10 text-[10.5px] text-slate-300 flex items-center justify-between shrink-0">
          <span>{isEn ? 'Click back on the game or press Esc to close' : 'Clique no jogo ou aperte Esc para fechar'}</span>
        </div>
      </aside>
    </div>
  );
};
