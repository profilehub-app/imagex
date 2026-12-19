import React from 'react';
import { ServerOff, Settings2 } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { translations } from '../../i18n/translations';
import { isAndroidEmbeddedApp } from '../../services/apiBase';

interface AndroidOfflineStateCardProps {
  compact?: boolean;
}

/**
 * Friendly empty state shown when an Android APK user visits a server-dependent
 * view without a connected PC server. Never renders outside the Android APK.
 */
export const AndroidOfflineStateCard: React.FC<AndroidOfflineStateCardProps> = ({ compact = false }) => {
  const navigateToView = useAppStore((s) => s.navigateToView);
  const language = useAppStore((s) => s.settings?.language || 'pt-BR');

  if (!isAndroidEmbeddedApp()) return null;

  const t = (translations[language]?.androidServer || translations['pt-BR'].androidServer) as Record<string, string>;

  const handleOpenSettings = () => {
    navigateToView('settings');
    window.setTimeout(() => {
      const el = document.getElementById('android-server-settings');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 180);
  };

  return (
    <div
      data-testid="android-offline-state-card"
      className={`glass-panel rounded-3xl border border-amber-500/30 bg-amber-500/[0.06] flex flex-col items-center justify-center text-center gap-3 ${
        compact ? 'p-5 mx-3 my-3' : 'p-8 sm:p-10 mx-auto my-8 max-w-lg'
      }`}
    >
      <div className="inline-flex h-12 w-12 items-center justify-center rounded-2xl border border-amber-400/30 bg-amber-500/15 text-amber-300">
        <ServerOff size={22} />
      </div>
      <div className="space-y-1">
        <h2 className="text-base font-extrabold text-[var(--text-primary)]">{t.offlineCardTitle}</h2>
        <p className="text-xs leading-relaxed text-[var(--text-secondary)] max-w-sm">{t.offlineCardDesc}</p>
      </div>
      <button
        type="button"
        onClick={handleOpenSettings}
        className="inline-flex h-10 items-center justify-center gap-2 rounded-xl border border-amber-400/40 bg-amber-500/20 px-4 text-xs font-bold leading-tight text-[var(--text-primary)] hover:bg-amber-500/30 transition-colors cursor-pointer"
      >
        <Settings2 size={14} />
        <span>{t.offlineCardAction}</span>
      </button>
    </div>
  );
};
