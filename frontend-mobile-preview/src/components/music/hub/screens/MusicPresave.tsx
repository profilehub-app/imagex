/**
 * Pre-save Upcoming Releases Screen (`screen=presave` — Phase 11 / U7 — Plan 3 §5.7).
 *
 * Shows locally pre-saved upcoming releases with real date countdown (`Xd Xh`) and
 * 1-tap cancel/remove. Never fabricates release dates or counts.
 */

import { MusicSafeImage } from '../parts/MusicSafeImage';
import React, { useMemo } from 'react';
import { Bell, CalendarClock, Disc3, Trash2 } from 'lucide-react';
import type { MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { translations } from '../../../../i18n/translations';
import { MusicScreenState } from '../parts/MusicScreenState';

export interface MusicPresaveProps {
  onNavigate: (next: MusicRouteState) => void;
}

export function formatReleaseCountdown(releaseDateIso: string, nowMs = Date.now()): string | null {
  const targetMs = Date.parse(`${releaseDateIso}T00:00:00Z`);
  if (!Number.isFinite(targetMs)) return null;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return '0d';
  const days = Math.floor(diffMs / 86_400_000);
  const hours = Math.floor((diffMs % 86_400_000) / 3_600_000);
  return days > 0 ? `${days}d ${hours}h` : `${Math.max(1, hours)}h`;
}

export const MusicPresave: React.FC<MusicPresaveProps> = ({ onNavigate }) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const pt = t.presave;

  const presavedReleases = useMusicStore((s) => s.presavedReleases);
  const togglePresaveRelease = useMusicStore((s) => s.togglePresaveRelease);

  const items = useMemo(
    () =>
      Object.values(presavedReleases).sort((a, b) =>
        a.release_date.localeCompare(b.release_date),
      ),
    [presavedReleases],
  );

  return (
    <div className="space-y-5 pb-8">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-2">
            <CalendarClock size={22} className="text-[var(--music-accent-strong)]" />
            {t.screens.presaveTitle}
          </h1>
          <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] mt-0.5">{pt.subtitle}</p>
        </div>
      </div>

      {items.length === 0 ? (
        <MusicScreenState
          variant="empty"
          title={pt.emptyTitle}
          description={pt.emptyDesc}
          actionLabel={t.nav.explore}
          onAction={() => onNavigate({ screen: 'explore' })}
        />
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {items.map((rel) => {
            const countdown = formatReleaseCountdown(rel.release_date);
            return (
              <div
                key={rel.release_key}
                className="rounded-2xl p-4 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.16))] flex items-center gap-3.5"
              >
                <div className="w-16 h-16 rounded-xl overflow-hidden bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center shrink-0">
                  <MusicSafeImage
                    src={rel.art?.path ? rel.art.path : null}
                    alt={rel.title}
                    className="w-full h-full object-cover"
                    fallback={(
                      <Disc3 size={24} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                    )}
                  />
                </div>
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                    {rel.title}
                  </p>
                  <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                    {rel.artist_display}
                  </p>
                  <div className="flex items-center gap-2 text-[11px] font-mono">
                    <span className="px-2 py-0.5 rounded-full bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))] text-[var(--music-accent-strong)] font-bold">
                      {countdown === '0d' ? pt.releasedBadge : `${pt.countdownPrefix} ${countdown || rel.release_date}`}
                    </span>
                    {rel.notify_on_release && <Bell size={12} className="text-emerald-300" />}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void togglePresaveRelease(rel)}
                  aria-label={pt.removePresave}
                  className="w-9 h-9 rounded-full flex items-center justify-center text-rose-400 hover:bg-rose-500/10 shrink-0"
                >
                  <Trash2 size={15} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
