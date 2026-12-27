/**
 * Music Hub N1 Notification Preferences Panel (Phase 8 / F4 — Plan 2 §8 N1).
 *
 * - Opt-in toggles for New Releases, New Podcast Episodes, and Import Completion
 * - Temporary silence window (`musicQuietUntil`: off / 2h / 8h)
 * - Requests OS browser push permission ONLY on explicit user action after capability check
 */

import { MusicToggleSwitch } from './MusicToggleSwitch';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, BellOff, Moon } from 'lucide-react';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { translations } from '../../../../i18n/translations';
import { useClientPlatform } from '../../../../services/clientPlatform';
import {
  fetchMusicNotificationPreferences,
  getBrowserPushPermissionState,
  requestBrowserPushPermission,
  updateMusicNotificationPreferences,
  type MusicNotificationPreferences,
} from '../../../../services/musicNotifications';

export const MusicNotificationSettings: React.FC = () => {
  const platform = useClientPlatform();
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const savedArtists = useMusicStore((s) => s.savedArtists);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const nt = t.notifications;

  const [prefs, setPrefs] = useState<MusicNotificationPreferences>({
    musicReleasesEnabled: false,
    musicPodcastsEnabled: false,
    musicImportsEnabled: true,
    musicQuietUntil: null,
  });
  const [pushState, setPushState] = useState(() => getBrowserPushPermissionState());
  const [saving, setSaving] = useState(false);

  const watchedArtistsCount = Object.values(savedArtists).filter((a) => Boolean(a?.notify_releases)).length;

  const refreshPrefs = useCallback(() => {
    void fetchMusicNotificationPreferences().then(setPrefs).catch(() => undefined);
  }, []);

  useEffect(() => {
    refreshPrefs();
  }, [refreshPrefs, watchedArtistsCount]);

  const recheckTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const scheduleRecheck = () => {
      if (recheckTimerRef.current !== null) {
        window.clearTimeout(recheckTimerRef.current);
      }
      recheckTimerRef.current = window.setTimeout(() => {
        recheckTimerRef.current = null;
        refreshPrefs();
        if (!platform.isDesktopApp && !platform.isAndroidApk) {
          setPushState(getBrowserPushPermissionState());
        }
      }, 250);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        scheduleRecheck();
      }
    };
    window.addEventListener('focus', scheduleRecheck);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', scheduleRecheck);
      document.removeEventListener('visibilitychange', onVisibility);
      if (recheckTimerRef.current !== null) {
        window.clearTimeout(recheckTimerRef.current);
      }
    };
  }, [refreshPrefs, platform.isDesktopApp, platform.isAndroidApk]);

  const handleUpdate = async (patch: Partial<MusicNotificationPreferences>) => {
    setSaving(true);
    try {
      const next = await updateMusicNotificationPreferences(patch);
      setPrefs(next);
    } catch {
      setPrefs((prev) => ({ ...prev, ...patch }));
    } finally {
      setSaving(false);
    }
  };

  const setQuietHours = (hours: number | null) => {
    const iso = hours ? new Date(Date.now() + hours * 3600_000).toISOString() : null;
    void handleUpdate({ musicQuietUntil: iso });
  };

  const isQuiet = Boolean(prefs.musicQuietUntil && Date.parse(prefs.musicQuietUntil) > Date.now());

  const showBrowserPushBtn =
    !platform.isDesktopApp &&
    !platform.isAndroidApk &&
    platform.id !== 'ios_safari' &&
    pushState !== 'unsupported' &&
    pushState !== 'granted';
  const notifT = (translations[language]?.notifications || translations['pt-BR']?.notifications) as Record<string, string | undefined>;

  return (
    <section className="rounded-2xl p-4 sm:p-5 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.16))] space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Bell size={18} className="text-[var(--music-accent-strong)]" />
          <h3 className="text-base font-bold text-[var(--tl-text-primary,#f1f5f9)]">{nt.title}</h3>
        </div>
        {showBrowserPushBtn && (
          <button
            type="button"
            onClick={() => void requestBrowserPushPermission().then(setPushState)}
            className="inline-flex items-center justify-center h-9 px-3 rounded-full text-xs font-semibold leading-tight border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors"
          >
            {nt.enableBrowserPush}
          </button>
        )}
      </div>
      {platform.id === 'ios_safari' && notifT?.hintIosHomeScreen && (
        <p className="text-xs leading-relaxed text-amber-300/90">
          {notifT.hintIosHomeScreen}
        </p>
      )}

      <div className="space-y-3">
        {(
          [
            ['musicReleasesEnabled', nt.newReleasesLabel, nt.newReleasesDesc],
            ['musicPodcastsEnabled', nt.newEpisodesLabel, nt.newEpisodesDesc],
            ['musicImportsEnabled', nt.importsLabel, nt.importsDesc],
          ] as const
        ).map(([key, label, desc]) => (
          <label
            key={key}
            className="flex items-start justify-between gap-3 cursor-pointer p-2.5 rounded-xl hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.08))]"
          >
            <div className="min-w-0">
              <p className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{label}</p>
              <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{desc}</p>
            </div>
            <MusicToggleSwitch
              disabled={saving}
              checked={Boolean(prefs[key])}
              onChange={(checked) => void handleUpdate({ [key]: checked })}
            />
          </label>
        ))}
      </div>

      {/* Temporary Silence Controls */}
      <div className="pt-3 border-t border-[var(--tl-border,rgba(148,163,184,0.12))] flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-[var(--tl-text-secondary,#94a3b8)] inline-flex items-center gap-1.5">
          {isQuiet ? <BellOff size={14} className="text-amber-300" /> : <Moon size={14} />}
          {isQuiet ? nt.quietActive : nt.quietTitle}
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={saving}
            onClick={() => setQuietHours(2)}
            className="inline-flex items-center justify-center h-7 px-3 rounded-full text-xs font-semibold leading-tight border border-transparent bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] text-[var(--tl-text-primary,#f1f5f9)] hover:border-[var(--tl-border-strong,rgba(148,163,184,0.28))] transition-colors disabled:opacity-50"
          >
            2h
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => setQuietHours(8)}
            className="inline-flex items-center justify-center h-7 px-3 rounded-full text-xs font-semibold leading-tight border border-transparent bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] text-[var(--tl-text-primary,#f1f5f9)] hover:border-[var(--tl-border-strong,rgba(148,163,184,0.28))] transition-colors disabled:opacity-50"
          >
            8h
          </button>
          {isQuiet && (
            <button
              type="button"
              disabled={saving}
              onClick={() => setQuietHours(null)}
              className="inline-flex items-center justify-center h-7 px-3 rounded-full text-xs font-semibold leading-tight border border-amber-400/30 bg-amber-500/20 text-amber-200 hover:bg-amber-500/30 transition-colors disabled:opacity-50"
            >
              {nt.quietOff}
            </button>
          )}
        </div>
      </div>
    </section>
  );
};
