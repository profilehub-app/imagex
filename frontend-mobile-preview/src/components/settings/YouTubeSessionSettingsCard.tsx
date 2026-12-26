import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  KeyRound,
  Loader2,
  LogOut,
  RefreshCw,
  ShieldAlert,
  AlertTriangle,
  Monitor,
  X,
} from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import {
  useContentSafetyStore,
  selectIsMusicLockedBySafeMode,
} from '../../store/useContentSafetyStore';
import { useMusicPlayerStore } from '../../store/useMusicPlayerStore';
import { translations } from '../../i18n/translations';
import { soundEffects } from '../../services/soundEffects';
import { triggerHaptic } from '../../services/haptics';
import {
  cancelYouTubeSessionConnect,
  disconnectYouTubeSession,
  fetchYouTubeSessionStatus,
  isLocalDesktopLoopbackSurface,
  startYouTubeSessionConnect,
  type UiYouTubeSessionState,
  type YouTubeSessionStatus,
} from '../../services/musicYoutubeSessionApi';
import { AppDialog } from '../common/AppDialog';

export const YouTubeSessionSettingsCard: React.FC = () => {
  const settings = useAppStore((s) => s.settings);
  const settingsFocusSection = useAppStore((s) => s.settingsFocusSection);
  const setSettingsFocusSection = useAppStore((s) => s.setSettingsFocusSection);
  const isSafeModeBlocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);

  const lang = settings.language === 'en-US' ? 'en-US' : 'pt-BR';
  const t = translations[lang].settings;
  const noAnim = Boolean(settings.disableAllAnimations);

  const [status, setStatus] = useState<YouTubeSessionStatus | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [busyAction, setBusyAction] = useState<'connect' | 'cancel' | 'disconnect' | 'refresh' | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [disconnectDialogOpen, setDisconnectDialogOpen] = useState(false);
  const [highlighted, setHighlighted] = useState(false);

  const sectionRef = useRef<HTMLDivElement | null>(null);
  const prevBackendStateRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadStatus = useCallback(async (isManualRefresh = false) => {
    if (isManualRefresh) setBusyAction('refresh');
    try {
      const next = await fetchYouTubeSessionStatus();
      if (!mountedRef.current) return;
      const prev = prevBackendStateRef.current;
      prevBackendStateRef.current = next.state;
      setStatus(next);
      setLocalError(null);

      // Selective sound strictly on connecting -> connected transition, auto-muted during music playback.
      if (prev === 'connecting' && next.state === 'connected') {
        triggerHaptic('confirm');
        const isPlayingMusic = useMusicPlayerStore.getState().status === 'playing';
        if (settings.soundEnabled && !isPlayingMusic) {
          soundEffects.notify('success', true);
        }
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setLocalError(err instanceof Error ? err.message : 'status_failed');
    } finally {
      if (mountedRef.current) {
        setLoading(false);
        if (isManualRefresh) setBusyAction(null);
      }
    }
  }, [settings.soundEnabled]);

  useEffect(() => {
    void loadStatus(false);
  }, [loadStatus, isSafeModeBlocked]);

  // Light polling (1.5s) while connecting, paused when tab is hidden.
  useEffect(() => {
    if (status?.state !== 'connecting') return;
    let timer: number | null = null;
    const tick = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void loadStatus(false);
    };
    timer = window.setInterval(tick, 1500);
    const onVis = () => {
      if (!document.hidden) void loadStatus(false);
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      if (timer !== null) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [status?.state, loadStatus]);

  // Consume deep-link / hint focus section ('youtube-session').
  useEffect(() => {
    if (settingsFocusSection === 'youtube-session' && sectionRef.current) {
      sectionRef.current.scrollIntoView({
        behavior: noAnim ? 'auto' : 'smooth',
        block: 'center',
      });
      setHighlighted(true);
      setSettingsFocusSection(null);
      const tmr = window.setTimeout(() => setHighlighted(false), 1700);
      return () => window.clearTimeout(tmr);
    }
  }, [settingsFocusSection, setSettingsFocusSection, noAnim]);

  const handleConnect = async () => {
    if (busyAction || isSafeModeBlocked || !isLocalDesktopLoopbackSurface()) return;
    setBusyAction('connect');
    setLocalError(null);
    triggerHaptic('tick');
    try {
      const next = await startYouTubeSessionConnect();
      if (!mountedRef.current) return;
      prevBackendStateRef.current = next.state;
      setStatus(next);
    } catch (err) {
      if (!mountedRef.current) return;
      setLocalError(err instanceof Error ? err.message : 'connect_failed');
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleCancel = async () => {
    if (busyAction) return;
    setBusyAction('cancel');
    triggerHaptic('tick');
    try {
      const next = await cancelYouTubeSessionConnect();
      if (!mountedRef.current) return;
      prevBackendStateRef.current = next.state;
      setStatus(next);
      setLocalError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setLocalError(err instanceof Error ? err.message : 'cancel_failed');
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleConfirmDisconnect = async () => {
    setDisconnectDialogOpen(false);
    setBusyAction('disconnect');
    triggerHaptic('tick');
    try {
      const next = await disconnectYouTubeSession();
      if (!mountedRef.current) return;
      prevBackendStateRef.current = next.state;
      setStatus(next);
      setLocalError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setLocalError(err instanceof Error ? err.message : 'disconnect_failed');
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const uiState: UiYouTubeSessionState = loading
    ? 'loading'
    : localError && !status
      ? 'error'
      : isSafeModeBlocked && status?.state !== 'connected'
        ? 'unavailable'
        : status?.state || 'disconnected';

  const errorCode = localError || status?.error_code || null;

  const badgeLabel = (() => {
    switch (uiState) {
      case 'loading':
        return t.ytSessionBadgeLoading;
      case 'connecting':
        return t.ytSessionBadgeConnecting;
      case 'connected':
        return t.ytSessionBadgeConnected;
      case 'stale_session':
        return t.ytSessionBadgeStale;
      case 'unavailable':
        return isSafeModeBlocked || errorCode === 'safe_mode_blocked'
          ? t.ytSessionBadgeBlocked
          : t.ytSessionBadgeDesktopOnly;
      case 'error':
        return t.ytSessionBadgeError;
      default:
        return t.ytSessionBadgeAnonymous;
    }
  })();

  const formattedConnectedAt = (() => {
    if (!status?.connected_at) return '—';
    try {
      return new Intl.DateTimeFormat(lang, {
        dateStyle: 'short',
        timeStyle: 'short',
      }).format(new Date(status.connected_at));
    } catch {
      return status.connected_at;
    }
  })();

  const unavailableReasonText = (() => {
    if (isSafeModeBlocked || errorCode === 'safe_mode_blocked') {
      return t.ytSessionReasonSafeMode;
    }
    if (errorCode === 'youtube_session_browser_unavailable') {
      return t.ytSessionReasonBrowserUnavailable;
    }
    return t.ytSessionReasonDesktopOnly;
  })();

  return (
    <>
      <section
        id="settings-youtube-session"
        ref={sectionRef}
        aria-labelledby="yt-session-card-title"
        className={`glass-panel yt-session-card rounded-2xl p-5 sm:p-6 space-y-4 scroll-mt-24 ${
          highlighted ? 'yt-session-card--highlighted' : ''
        }`}
      >
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 bg-[var(--bg-surface-elevated)] border border-[var(--border-color)] text-[var(--accent-color)]">
              <KeyRound size={17} />
            </div>
            <div className="min-w-0 space-y-0.5">
              <h3
                id="yt-session-card-title"
                className="font-extrabold text-sm text-[var(--text-primary)] leading-tight"
              >
                {t.ytSessionTitle}
              </h3>
              <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                {t.ytSessionSubtitle}
              </p>
            </div>
          </div>

          <span className="yt-session-badge shrink-0" data-state={uiState}>
            {uiState === 'connecting' && <Loader2 size={13} className="animate-spin" />}
            {uiState === 'connected' && <CheckCircle2 size={13} />}
            {uiState === 'stale_session' && <AlertTriangle size={13} />}
            {uiState === 'unavailable' && <Monitor size={13} />}
            {uiState === 'error' && <ShieldAlert size={13} />}
            <span>{badgeLabel}</span>
          </span>
        </div>

        <div className="yt-session-divider" aria-hidden="true" />

        {/* Recessed Well (Zero nested glass) */}
        <div className="yt-session-well p-3.5 sm:p-4 text-xs leading-relaxed text-[var(--text-secondary)]">
          {uiState === 'loading' && (
            <div className="space-y-2 py-0.5" aria-busy="true">
              <div className="h-3.5 w-3/4 rounded bg-[var(--bg-surface-hover)] animate-pulse" />
              <div className="h-3.5 w-1/2 rounded bg-[var(--bg-surface-hover)] animate-pulse" />
            </div>
          )}

          {uiState === 'disconnected' && <p>{t.ytSessionDescDisconnected}</p>}

          {uiState === 'connecting' && (
            <div className="flex items-start gap-2.5">
              <Loader2 size={15} className="animate-spin shrink-0 mt-0.5 text-[var(--accent-color)]" />
              <p>{t.ytSessionDescConnecting}</p>
            </div>
          )}

          {uiState === 'connected' && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="space-y-0.5">
                <div className="text-[11px] uppercase tracking-wider text-[var(--text-muted)] font-semibold">
                  {t.ytSessionMetaStatus}
                </div>
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  {t.ytSessionMetaActive}
                </div>
              </div>
              <div className="space-y-0.5">
                <div className="text-[11px] uppercase tracking-wider text-[var(--text-muted)] font-semibold">
                  {t.ytSessionMetaConnectedAt}
                </div>
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  {formattedConnectedAt}
                </div>
              </div>
              <div className="space-y-0.5">
                <div className="text-[11px] uppercase tracking-wider text-[var(--text-muted)] font-semibold">
                  {t.ytSessionMetaScope}
                </div>
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  {t.ytSessionMetaLoopbackOnly}
                </div>
              </div>
            </div>
          )}

          {uiState === 'stale_session' && <p>{t.ytSessionDescStale}</p>}

          {uiState === 'unavailable' && (
            <p id="yt-session-unavailable-reason">{unavailableReasonText}</p>
          )}

          {uiState === 'error' && (
            <div className="space-y-1.5">
              <p>{t.ytSessionDescError}</p>
              {errorCode && (
                <code className="inline-block text-[11px] font-mono text-[var(--text-muted)]">
                  {errorCode}
                </code>
              )}
            </div>
          )}
        </div>

        {/* Actions row — strict 0px sibling height parity */}
        <div className="flex flex-wrap items-center gap-2.5">
          {(uiState === 'loading' || uiState === 'unavailable') && (
            <button
              type="button"
              disabled
              aria-describedby={uiState === 'unavailable' ? 'yt-session-unavailable-reason' : undefined}
              className="yt-session-btn-hitbox min-h-[44px] sm:min-h-[36px] sm:h-9"
            >
              <span className="btn-shell bg-[var(--accent-color)] text-white">
                <KeyRound size={14} />
                <span>{t.ytSessionActionConnect}</span>
              </span>
            </button>
          )}

          {uiState === 'disconnected' && (
            <button
              type="button"
              onClick={handleConnect}
              disabled={busyAction !== null || !status?.can_connect}
              className="yt-session-btn-hitbox min-h-[44px] sm:min-h-[36px] sm:h-9"
            >
              <span className="btn-shell bg-[var(--accent-color)] text-white">
                {busyAction === 'connect' ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <KeyRound size={14} />
                )}
                <span>{t.ytSessionActionConnect}</span>
              </span>
            </button>
          )}

          {uiState === 'connecting' && (
            <>
              <button
                type="button"
                disabled
                className="yt-session-btn-hitbox min-h-[44px] sm:min-h-[36px] sm:h-9"
              >
                <span className="btn-shell bg-[var(--accent-color)] text-white">
                  <Loader2 size={14} className="animate-spin" />
                  <span>{t.ytSessionActionConnecting}</span>
                </span>
              </button>
              <button
                type="button"
                onClick={handleCancel}
                disabled={busyAction === 'cancel'}
                className="yt-session-btn-secondary min-h-[44px] sm:min-h-[36px] sm:h-9"
              >
                <X size={14} />
                <span>{t.ytSessionActionCancel}</span>
              </button>
            </>
          )}

          {uiState === 'connected' && (
            <>
              <button
                type="button"
                onClick={() => void loadStatus(true)}
                disabled={busyAction !== null}
                className="yt-session-btn-secondary min-h-[44px] sm:min-h-[36px] sm:h-9"
              >
                <RefreshCw size={14} className={busyAction === 'refresh' ? 'animate-spin' : ''} />
                <span>{t.ytSessionActionRefresh}</span>
              </button>
              <button
                type="button"
                onClick={() => setDisconnectDialogOpen(true)}
                disabled={busyAction !== null}
                className="yt-session-btn-secondary min-h-[44px] sm:min-h-[36px] sm:h-9"
              >
                <LogOut size={14} />
                <span>{t.ytSessionActionDisconnect}</span>
              </button>
            </>
          )}

          {uiState === 'stale_session' && (
            <>
              <button
                type="button"
                onClick={handleConnect}
                disabled={busyAction !== null || !status?.can_connect}
                className="yt-session-btn-hitbox min-h-[44px] sm:min-h-[36px] sm:h-9"
              >
                <span className="btn-shell bg-[var(--accent-color)] text-white">
                  <KeyRound size={14} />
                  <span>{t.ytSessionActionReconnect}</span>
                </span>
              </button>
              <button
                type="button"
                onClick={() => setDisconnectDialogOpen(true)}
                disabled={busyAction !== null}
                className="yt-session-btn-secondary min-h-[44px] sm:min-h-[36px] sm:h-9"
              >
                <LogOut size={14} />
                <span>{t.ytSessionActionDisconnect}</span>
              </button>
            </>
          )}

          {uiState === 'error' && (
            <>
              <button
                type="button"
                onClick={handleConnect}
                disabled={busyAction !== null}
                className="yt-session-btn-hitbox min-h-[44px] sm:min-h-[36px] sm:h-9"
              >
                <span className="btn-shell bg-[var(--accent-color)] text-white">
                  <RefreshCw size={14} />
                  <span>{t.ytSessionActionRetry}</span>
                </span>
              </button>
              {status && (status.cookie_count > 0 || status.session_epoch > 0) && (
                <button
                  type="button"
                  onClick={() => setDisconnectDialogOpen(true)}
                  disabled={busyAction !== null}
                  className="yt-session-btn-secondary min-h-[44px] sm:min-h-[36px] sm:h-9"
                >
                  <LogOut size={14} />
                  <span>{t.ytSessionActionClear}</span>
                </button>
              )}
            </>
          )}
        </div>
      </section>

      {disconnectDialogOpen && (
        <AppDialog
          titleId="yt-session-disconnect-title"
          descriptionId="yt-session-disconnect-desc"
          onClose={() => setDisconnectDialogOpen(false)}
          className="max-w-md w-full rounded-2xl p-5 sm:p-6 bg-[var(--bg-surface)] border border-[var(--border-color)] text-[var(--text-primary)] space-y-4 shadow-2xl"
        >
          <div className="space-y-1.5">
            <h3 id="yt-session-disconnect-title" className="text-sm font-extrabold text-[var(--text-primary)]">
              {t.ytSessionDisconnectTitle}
            </h3>
            <p id="yt-session-disconnect-desc" className="text-xs leading-relaxed text-[var(--text-secondary)]">
              {t.ytSessionDisconnectMessage}
            </p>
          </div>
          <div className="flex items-center justify-end gap-2.5 w-full pt-1">
            <button
              type="button"
              onClick={() => setDisconnectDialogOpen(false)}
              className="yt-session-btn-secondary min-h-[44px] sm:min-h-[36px] sm:h-9"
            >
              {t.ytSessionActionCancel}
            </button>
            <button
              type="button"
              onClick={handleConfirmDisconnect}
              className="yt-session-btn-hitbox min-h-[44px] sm:min-h-[36px] sm:h-9"
            >
              <span className="btn-shell bg-[var(--accent-color)] text-white">
                <LogOut size={14} />
                <span>{t.ytSessionActionDisconnect}</span>
              </span>
            </button>
          </div>
        </AppDialog>
      )}
    </>
  );
};
