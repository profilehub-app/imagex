import React, { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  Loader2,
  Plug,
  QrCode,
  Server,
  ServerOff,
  Unplug,
  AlertCircle,
} from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useContentSafetyStore } from '../../store/useContentSafetyStore';
import { translations } from '../../i18n/translations';
import {
  ANDROID_QR_SCANNED_EVENT,
  ANDROID_SERVER_CHANGED_EVENT,
  type AndroidQrScanEventDetail,
  getApiBaseUrl,
  isAndroidEmbeddedApp,
  normalizeServerUrl,
  setAndroidServerUrl,
  testServerConnection,
} from '../../services/apiBase';

type ConnectionVisualState = 'unconfigured' | 'disconnected' | 'connecting' | 'connected' | 'error';

/**
 * Android-ONLY PC Server Configuration Card inside SettingsView.
 *
 * HARD GUARD: Never mounts on Desktop (Windows app or browser) or Web/PWA.
 * Only renders when `isAndroidEmbeddedApp()` is true.
 */
export const AndroidServerSettingsCard: React.FC = () => {
  const isAndroid = isAndroidEmbeddedApp();
  const language = useAppStore((s) => s.settings?.language || 'pt-BR');
  const addNotification = useAppStore((s) => s.addNotification);
  const syncBackendData = useAppStore((s) => s.syncBackendData);
  const safetyHydrate = useContentSafetyStore((s) => s.hydrate);
  const safetyHydrated = useContentSafetyStore((s) => s.hydrated);

  const [savedUrl, setSavedUrl] = useState<string>(() => (isAndroid ? getApiBaseUrl() : ''));
  const [urlInput, setUrlInput] = useState<string>(() => (isAndroid ? getApiBaseUrl() : ''));
  const [visualState, setVisualState] = useState<ConnectionVisualState>(() => {
    if (!isAndroid) return 'unconfigured';
    const current = getApiBaseUrl();
    if (!current) return 'unconfigured';
    return safetyHydrated ? 'connected' : 'disconnected';
  });
  const [serverVersion, setServerVersion] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);

  const t = (translations[language]?.androidServer || translations['pt-BR'].androidServer) as Record<string, string>;

  const runConnectAndSave = useCallback(
    async (rawTarget: string, announce = true) => {
      const normalized = normalizeServerUrl(rawTarget);
      if (!normalized) {
        setVisualState('error');
        setFeedbackError(t.qrInvalidUrl);
        return;
      }

      setUrlInput(normalized);
      setVisualState('connecting');
      setFeedbackError(null);

      const result = await testServerConnection(normalized, 5000);
      if (result.ok && result.normalizedUrl) {
        const persisted = setAndroidServerUrl(result.normalizedUrl);
        setSavedUrl(persisted);
        setUrlInput(persisted);
        setServerVersion(result.version || null);
        setVisualState('connected');
        setFeedbackError(null);

        if (announce) {
          addNotification({
            type: 'success',
            title: t.statusConnected,
            message: result.version
              ? `${t.connectedSuccess} (v${result.version})`
              : t.connectedSuccess,
          });
        }

        // Immediately hydrate server data without restarting the APK.
        void safetyHydrate(true).then(() => {
          void syncBackendData();
        });
      } else {
        setVisualState('error');
        setServerVersion(null);
        setFeedbackError(result.error || t.statusError);
      }
    },
    [addNotification, safetyHydrate, syncBackendData, t],
  );

  // Probe saved server URL on mount to display live status + version.
  useEffect(() => {
    if (!isAndroid) return;
    const current = getApiBaseUrl();
    setSavedUrl(current);
    setUrlInput(current);
    if (!current) {
      setVisualState('unconfigured');
      setServerVersion(null);
      return;
    }
    let cancelled = false;
    setVisualState('connecting');
    void testServerConnection(current, 4500).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setVisualState('connected');
        setServerVersion(res.version || null);
        setFeedbackError(null);
      } else {
        setVisualState('disconnected');
        setServerVersion(null);
        setFeedbackError(res.error || null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isAndroid]);

  // Listen for native QR scan results and external server changes.
  useEffect(() => {
    if (!isAndroid) return;

    const handleQrScanned = (ev: Event) => {
      const detail = (ev as CustomEvent<AndroidQrScanEventDetail>).detail || {};
      if (detail.cancelled) {
        if (detail.error) {
          setFeedbackError(detail.error);
        }
        return;
      }
      const candidate = detail.normalizedUrl || detail.rawValue || '';
      const normalized = normalizeServerUrl(candidate);
      if (!normalized) {
        setVisualState('error');
        setFeedbackError(t.qrInvalidUrl);
        return;
      }
      void runConnectAndSave(normalized, true);
    };

    const handleServerChanged = () => {
      const current = getApiBaseUrl();
      setSavedUrl(current);
      if (!current) {
        setVisualState('unconfigured');
        setServerVersion(null);
      }
    };

    window.addEventListener(ANDROID_QR_SCANNED_EVENT, handleQrScanned);
    window.addEventListener(ANDROID_SERVER_CHANGED_EVENT, handleServerChanged);
    return () => {
      window.removeEventListener(ANDROID_QR_SCANNED_EVENT, handleQrScanned);
      window.removeEventListener(ANDROID_SERVER_CHANGED_EVENT, handleServerChanged);
    };
  }, [isAndroid, runConnectAndSave, t.qrInvalidUrl]);

  // Hard gate: never render in Desktop or regular Web/PWA DOM.
  if (!isAndroid) return null;

  const handleScanQr = () => {
    setFeedbackError(null);
    if (window.ImageXAndroidBridge && typeof window.ImageXAndroidBridge.startQrScan === 'function') {
      window.ImageXAndroidBridge.startQrScan();
    } else {
      setFeedbackError(t.qrUnavailable);
    }
  };

  const handleDisconnect = () => {
    setAndroidServerUrl('');
    setSavedUrl('');
    setUrlInput('');
    setServerVersion(null);
    setFeedbackError(null);
    setVisualState('unconfigured');
    void safetyHydrate(true);
    addNotification({
      type: 'info',
      title: t.statusDisconnected,
      message: t.disconnectedNotice,
    });
  };

  const badgeMeta = (() => {
    switch (visualState) {
      case 'connected':
        return {
          label: serverVersion ? `${t.statusConnected} · v${serverVersion}` : t.statusConnected,
          className: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300',
          icon: <CheckCircle2 size={13} />,
        };
      case 'connecting':
        return {
          label: t.statusConnecting,
          className: 'border-sky-500/35 bg-sky-500/15 text-sky-300',
          icon: <Loader2 size={13} className="animate-spin" />,
        };
      case 'error':
        return {
          label: t.statusError,
          className: 'border-rose-500/35 bg-rose-500/15 text-rose-300',
          icon: <AlertCircle size={13} />,
        };
      case 'disconnected':
        return {
          label: t.statusDisconnected,
          className: 'border-amber-500/35 bg-amber-500/15 text-amber-300',
          icon: <ServerOff size={13} />,
        };
      default:
        return {
          label: t.statusNotConfigured,
          className: 'border-border bg-surface-elevated text-[var(--text-secondary)]',
          icon: <ServerOff size={13} />,
        };
    }
  })();

  const isConnecting = visualState === 'connecting';

  return (
    <section
      id="android-server-settings"
      data-testid="android-server-settings-card"
      className="glass-panel p-4 sm:p-6 rounded-3xl border border-brand-500/30 bg-gradient-to-r from-brand-950/20 via-surface/70 to-surface/90 space-y-4"
    >
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-brand-500/30 bg-brand-500/15 text-brand-400">
            <Server size={18} />
          </div>
          <div className="space-y-1">
            <h3 className="font-extrabold text-sm text-[var(--text-primary)]">{t.cardTitle}</h3>
            <p className="text-xs leading-relaxed text-[var(--text-secondary)]">{t.cardDesc}</p>
          </div>
        </div>

        <span
          data-testid="android-server-status-badge"
          className={`inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full border px-3 text-[11px] font-bold leading-tight self-start ${badgeMeta.className}`}
        >
          {badgeMeta.icon}
          <span>{badgeMeta.label}</span>
        </span>
      </div>

      <div className="space-y-2">
        <label
          htmlFor="android-server-url-input"
          className="block text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]"
        >
          {t.urlLabel}
        </label>
        <input
          id="android-server-url-input"
          data-testid="android-server-url-input"
          type="url"
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          value={urlInput}
          onChange={(e) => {
            setUrlInput(e.target.value);
            if (feedbackError) setFeedbackError(null);
          }}
          placeholder={t.urlPlaceholder}
          className="w-full h-11 rounded-xl border border-border bg-surface-elevated px-3.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-brand-500"
        />
        {feedbackError && (
          <p className="text-xs font-medium text-rose-400 flex items-center gap-1.5">
            <AlertCircle size={13} className="shrink-0" />
            <span>{feedbackError}</span>
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2.5">
        <button
          type="button"
          onClick={() => void runConnectAndSave(urlInput, true)}
          disabled={isConnecting || !urlInput.trim()}
          data-testid="android-server-connect-btn"
          className="inline-flex h-10 items-center justify-center gap-2 rounded-xl border border-brand-500/40 bg-brand-600 px-4 text-xs font-bold leading-tight text-white hover:bg-brand-500 disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer"
        >
          {isConnecting ? <Loader2 size={14} className="animate-spin" /> : <Plug size={14} />}
          <span>{t.testAndConnect}</span>
        </button>

        <button
          type="button"
          onClick={handleScanQr}
          disabled={isConnecting}
          data-testid="android-server-scan-qr-btn"
          className="inline-flex h-10 items-center justify-center gap-2 rounded-xl border border-border bg-surface-elevated px-4 text-xs font-bold leading-tight text-[var(--text-primary)] hover:bg-surface-hover disabled:opacity-50 transition-colors cursor-pointer"
        >
          <QrCode size={14} />
          <span>{t.scanQr}</span>
        </button>

        {savedUrl && (
          <button
            type="button"
            onClick={handleDisconnect}
            disabled={isConnecting}
            data-testid="android-server-disconnect-btn"
            className="inline-flex h-10 items-center justify-center gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 text-xs font-bold leading-tight text-rose-300 hover:bg-rose-500/20 disabled:opacity-50 transition-colors cursor-pointer"
          >
            <Unplug size={14} />
            <span>{t.disconnect}</span>
          </button>
        )}
      </div>
    </section>
  );
};
