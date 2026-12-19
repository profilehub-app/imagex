import React, { useEffect, useState } from 'react';
import { ServerOff, Settings2, X } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useContentSafetyStore } from '../../store/useContentSafetyStore';
import { translations } from '../../i18n/translations';
import {
  ANDROID_SERVER_CHANGED_EVENT,
  isAndroidEmbeddedApp,
  isServerConfigured,
} from '../../services/apiBase';

/**
 * Dismissible notice shown ONLY inside the embedded Android APK when the PC server
 * is not configured or unreachable. Users can close it and continue using offline
 * Music Hub / Gallery freely, or tap straight through to Settings > Server.
 */
export const AndroidServerStatusBanner: React.FC = () => {
  const isAndroid = isAndroidEmbeddedApp();
  const navigateToView = useAppStore((s) => s.navigateToView);
  const language = useAppStore((s) => s.settings?.language || 'pt-BR');
  const safetyHydrated = useContentSafetyStore((s) => s.hydrated);
  const safetyConnection = useContentSafetyStore((s) => s.connection);

  const [configured, setConfigured] = useState<boolean>(() => isServerConfigured());
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (!isAndroid) return;
    const handleServerChanged = () => {
      const nowConfigured = isServerConfigured();
      setConfigured(nowConfigured);
      if (!nowConfigured) {
        setDismissed(false);
      }
    };
    window.addEventListener(ANDROID_SERVER_CHANGED_EVENT, handleServerChanged);
    return () => window.removeEventListener(ANDROID_SERVER_CHANGED_EVENT, handleServerChanged);
  }, [isAndroid]);

  // Hard gate: never render on Desktop or normal Web/PWA browsers.
  if (!isAndroid) return null;

  const isConnected = configured && safetyHydrated && safetyConnection === 'ready';
  if (isConnected || dismissed) return null;

  const t = (translations[language]?.androidServer || translations['pt-BR'].androidServer) as Record<string, string>;

  const handleGoToSettings = () => {
    navigateToView('settings');
    window.setTimeout(() => {
      const el = document.getElementById('android-server-settings');
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 180);
  };

  return (
    <div
      role="status"
      data-testid="android-server-status-banner"
      className="mx-3 mt-2 mb-1 sm:mx-4 rounded-2xl border border-amber-500/35 bg-amber-500/[0.10] backdrop-blur-md px-3.5 py-2.5 flex items-center justify-between gap-3 shrink-0"
    >
      <div className="flex items-start sm:items-center gap-2.5 min-w-0 flex-1">
        <span className="mt-0.5 sm:mt-0 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-amber-400/30 bg-amber-500/15 text-amber-300">
          <ServerOff size={15} />
        </span>
        <div className="min-w-0">
          <p className="text-xs font-bold leading-tight text-[var(--text-primary)] truncate">
            {t.bannerTitle}
          </p>
          <p className="text-[11px] leading-snug text-[var(--text-secondary)] line-clamp-2">
            {t.bannerDesc}
          </p>
        </div>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={handleGoToSettings}
          data-testid="android-banner-configure-btn"
          className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl border border-amber-400/40 bg-amber-500/20 px-3 text-xs font-bold leading-tight text-[var(--text-primary)] hover:bg-amber-500/30 transition-colors cursor-pointer whitespace-nowrap"
        >
          <Settings2 size={14} />
          <span>{t.bannerAction}</span>
        </button>
        <button
          type="button"
          onClick={() => setDismissed(true)}
          aria-label={t.bannerDismiss}
          data-testid="android-banner-dismiss-btn"
          className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-transparent text-[var(--text-secondary)] hover:bg-white/10 hover:text-[var(--text-primary)] transition-colors cursor-pointer"
        >
          <X size={15} />
        </button>
      </div>
    </div>
  );
};
