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
  },
};

/**
 * Dedicated frameless, transparent right-docked Notification Center overlay
 * mounted at `#/overlay-notifications` inside the secondary PyWebView topmost window.
 */
export const OverlayNotificationsShell: React.FC = () => {
  const [snapshot, setSnapshot] = useState<OverlayStateSnapshot>(EMPTY_SNAPSHOT);
  const [panelVisible, setPanelVisible] = useState<boolean>(false);
  const [draggingSec, setDraggingSec] = useState<number | null>(null);

  const channelRef = useRef<BroadcastChannel | null>(null);
  const openedAtRef = useRef<number>(Date.now());
  const blurTimerRef = useRef<number | null>(null);

  const sendCommand = useCallback((cmd: OverlayCommandMessage) => {
    try {
      channelRef.current?.postMessage(cmd);
    } catch {
      // Ignore closed channel
    }
  }, []);

  const requestClose = useCallback((reason: 'blur' | 'esc' | 'close' = 'close') => {
    setPanelVisible(false);
    void desktopOverlayApi.hide(reason).catch(() => {});
  }, []);

  // Lock dark high-contrast root background so WebView2 never flashes white or washes out text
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
    return () => {
      html.style.background = prevHtmlBg;
      body.style.background = prevBodyBg;
      if (root) root.style.background = prevRootBg;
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

  // Connect BroadcastChannel to main ImageX window
  useEffect(() => {
    const ch = createOverlayChannel();
    channelRef.current = ch;
    if (!ch) return;

    const onMessage = (event: MessageEvent<OverlayBridgeMessage>) => {
      const msg = event.data;
      if (msg && msg.type === 'state-snapshot' && msg.payload) {
        setSnapshot(msg.payload);
      }
    };
    ch.addEventListener('message', onMessage);
    ch.postMessage({ type: 'request-state' } satisfies OverlayCommandMessage);

    return () => {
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
      setPanelVisible(false);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        requestClose('esc');
      }
    };

    const onWindowBlur = () => {
      // Grace period right after opening so OS focus handoff never immediately dismisses overlay
      if (Date.now() - openedAtRef.current < 320) return;
      if (blurTimerRef.current !== null) window.clearTimeout(blurTimerRef.current);
      blurTimerRef.current = window.setTimeout(() => {
        blurTimerRef.current = null;
        if (!document.hasFocus()) {
          requestClose('blur');
        }
      }, 120);
    };

    window.addEventListener('imagex:overlay-open', onOverlayOpen);
    window.addEventListener('imagex:overlay-close', onOverlayClose);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('blur', onWindowBlur);

    return () => {
      if (blurTimerRef.current !== null) window.clearTimeout(blurTimerRef.current);
      window.removeEventListener('imagex:overlay-open', onOverlayOpen);
      window.removeEventListener('imagex:overlay-close', onOverlayClose);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [requestClose, sendCommand]);

  const isEn = snapshot.language === 'en-US';
  const t = translations[snapshot.language]?.notifications || translations['en-US'].notifications;
  const music = snapshot.music;
  const showMusicCard = Boolean(music.hasTrack && !snapshot.safeModeLocked);
  const safeDuration = music.durationSec && music.durationSec > 0 ? music.durationSec : 0;
  const shownTimeSec = draggingSec !== null ? draggingSec : music.currentTimeSec;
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
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => sendCommand({ type: 'mark-all-read' })}
              className="w-9 h-9 rounded-lg text-slate-300 hover:text-white hover:bg-white/10 flex items-center justify-center transition-colors"
              title={t.markAllRead}
              aria-label={t.markAllRead}
            >
              <CheckCheck size={16} />
            </button>
            <button
              type="button"
              onClick={() => requestClose('close')}
              className="w-9 h-9 rounded-lg text-slate-300 hover:text-white hover:bg-white/10 flex items-center justify-center transition-colors"
              title={isEn ? 'Close overlay (Esc)' : 'Fechar overlay (Esc)'}
              aria-label={isEn ? 'Close overlay' : 'Fechar overlay'}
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

              {/* Scrubber */}
              <div className="mt-3">
                <div className="relative h-4 flex items-center">
                  <div className="w-full h-1.5 rounded-full bg-white/15 overflow-hidden">
                    <div
                      className="h-full rounded-full transition-[width] duration-150"
                      style={{
                        width: `${progressPct}%`,
                        background: 'var(--tl-accent, #38bdf8)',
                      }}
                    />
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={safeDuration || 100}
                    step={0.5}
                    value={safeDuration > 0 ? Math.min(safeDuration, shownTimeSec) : 0}
                    disabled={safeDuration <= 0}
                    aria-label={isEn ? 'Seek track position' : 'Posição da música'}
                    onChange={(e) => setDraggingSec(Number(e.target.value))}
                    onPointerUp={(e) => {
                      const sec = Number((e.target as HTMLInputElement).value);
                      setDraggingSec(null);
                      if (safeDuration > 0) sendCommand({ type: 'seek', sec });
                    }}
                    className="absolute inset-0 w-full h-full opacity-0 cursor-pointer disabled:cursor-default"
                  />
                </div>
                <div className="flex items-center justify-between text-[10.5px] font-mono text-slate-300/75 -mt-0.5">
                  <span>{formatClock(shownTimeSec)}</span>
                  <span>{remainingSec !== null ? `-${formatClock(remainingSec)}` : '--:--'}</span>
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
                  title={isEn ? 'Stop music' : 'Parar música'}
                  aria-label={isEn ? 'Stop music' : 'Parar música'}
                >
                  <X size={16} />
                </button>
              </div>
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
                        <span className="text-[10px] font-mono text-slate-400">{notif.timestamp}</span>
                        {notif.serverManaged && (
                          <button
                            type="button"
                            onClick={() => sendCommand({ type: 'dismiss-notification', id: notif.id })}
                            className="p-0.5 rounded text-slate-400 hover:text-white hover:bg-white/10"
                            aria-label={isEn ? 'Dismiss' : 'Dispensar'}
                          >
                            <X size={11} />
                          </button>
                        )}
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
