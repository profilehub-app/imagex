import React, { useSyncExternalStore } from 'react';
import { AlertCircle, CheckCircle2, CloudDownload, X } from 'lucide-react';
import {
  dismissAppShellCacheProgress,
  getAppShellCacheProgressSnapshot,
  subscribeAppShellCacheProgress,
} from '../../services/appShellSw';
import { isAndroidEmbeddedApp } from '../../services/apiBase';
import { useAppStore } from '../../store/useAppStore';
import { translations } from '../../i18n/translations';

/**
 * Non-blocking status pill shown only when the Service Worker is actively downloading
 * the App Shell assets for offline reopen (e.g. first launch in Safari Standalone PWA
 * or right after a new build update). Completely silent on subsequent cached launches
 * and never rendered inside the embedded Android APK.
 */
export const AppShellCacheToast: React.FC = () => {
  const snapshot = useSyncExternalStore(
    subscribeAppShellCacheProgress,
    getAppShellCacheProgressSnapshot,
    getAppShellCacheProgressSnapshot,
  );
  const language = useAppStore((s) => s.settings.language);
  const notificationDrawerOpen = useAppStore((s) => s.notificationDrawerOpen);

  if (isAndroidEmbeddedApp()) return null;
  if (notificationDrawerOpen || snapshot.phase === 'idle' || snapshot.dismissed) return null;

  const t = (translations[language]?.notifications || translations['en-US'].notifications) as Record<string, string>;
  const pct =
    snapshot.phase === 'ready'
      ? 100
      : snapshot.total > 0
        ? Math.min(99, Math.round((snapshot.loaded / snapshot.total) * 100))
        : null;

  const title =
    snapshot.phase === 'ready'
      ? t.shellCacheReadyTitle || 'Ready to open offline'
      : snapshot.phase === 'error'
        ? t.shellCacheErrorTitle || 'Could not save the interface offline right now.'
        : t.shellCacheSavingTitle || 'Saving interface for offline use…';

  const hint =
    snapshot.phase === 'caching' && snapshot.total > 0
      ? (t.shellCacheSavingHint || 'Keep the app open for a few seconds ({loaded}/{total}).')
          .replace('{loaded}', String(snapshot.loaded))
          .replace('{total}', String(snapshot.total))
      : null;

  const progressState =
    snapshot.phase === 'ready' ? 'completed' : snapshot.phase === 'error' ? 'failed' : 'running';

  return (
    <aside
      data-testid="app-shell-cache-toast"
      data-phase={snapshot.phase}
      role="status"
      aria-live="polite"
      style={{
        backgroundColor: 'color-mix(in srgb, var(--bg-surface-elevated, #162032) 96%, transparent)',
        borderColor: 'var(--border-color, rgba(148, 163, 184, 0.25))',
        color: 'var(--text-primary, #f1f5f9)',
      }}
      className="fixed left-1/2 -translate-x-1/2 bottom-[calc(var(--music-bottom-offset,0px)+env(safe-area-inset-bottom,0px)+16px)] z-[90] w-[calc(100%-24px)] max-w-sm rounded-2xl border backdrop-blur-md shadow-2xl px-3.5 py-2.5"
    >
      <div className="flex items-start gap-2.5">
        <div className="mt-0.5 shrink-0">
          {snapshot.phase === 'ready' ? (
            <CheckCircle2 size={16} className="text-emerald-400" aria-hidden="true" />
          ) : snapshot.phase === 'error' ? (
            <AlertCircle size={16} className="text-amber-400" aria-hidden="true" />
          ) : (
            <CloudDownload size={16} className="text-brand-400 motion-safe:animate-pulse" aria-hidden="true" />
          )}
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <p
              className="text-xs font-semibold leading-tight truncate"
              style={{ color: 'var(--text-primary, #f1f5f9)' }}
            >
              {title}
            </p>
            {pct !== null && (
              <span
                className="font-mono text-[10.5px] font-semibold tabular-nums shrink-0"
                style={{ color: 'var(--text-secondary, #cbd5e1)' }}
              >
                {pct}%
              </span>
            )}
          </div>
          {hint && (
            <p
              className="text-[11px] leading-snug"
              style={{ color: 'var(--text-secondary, #94a3b8)' }}
            >
              {hint}
            </p>
          )}
          {snapshot.phase !== 'error' && (
            <progress
              className="imagex-offline-progress block w-full h-1.5"
              data-state={progressState}
              max={100}
              value={pct ?? undefined}
              aria-label={title}
            />
          )}
        </div>
        <button
          type="button"
          onClick={dismissAppShellCacheProgress}
          aria-label={t.dismiss || 'Dismiss'}
          title={t.dismiss || 'Dismiss'}
          style={{ color: 'var(--text-secondary, #94a3b8)' }}
          className="h-7 w-7 -mr-1 -mt-0.5 rounded-lg border border-transparent hover:border-border hover:bg-surface inline-flex items-center justify-center transition-colors cursor-pointer shrink-0"
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
    </aside>
  );
};
