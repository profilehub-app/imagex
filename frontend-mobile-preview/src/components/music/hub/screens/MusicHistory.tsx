/**
 * Recently Played Chronological History Screen (`screen=history` — Phase 9 / U5 — Plan 3 §5.8).
 *
 * Groups local IDB `listeningHistory` into Today / Yesterday / This week / Earlier
 * with instant filter and confirmed Clear History.
 */

import { MusicSafeImage } from '../parts/MusicSafeImage';
import React, { useMemo, useState } from 'react';
import { Clock, Disc3, Play, Search, Trash2 } from 'lucide-react';
import type { Song } from '../../../../types/musicCatalog';
import type { ListeningHistoryRecord, MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { translations } from '../../../../i18n/translations';
import { MusicScreenState } from '../parts/MusicScreenState';

export interface MusicHistoryProps {
  onNavigate: (next: MusicRouteState) => void;
  onPlaySong: (song: Song, queue?: Song[]) => void;
}

type HistoryBucket = 'today' | 'yesterday' | 'thisWeek' | 'earlier';

export function groupHistoryByRecency(
  items: readonly ListeningHistoryRecord[],
  nowMs = Date.now(),
): Record<HistoryBucket, ListeningHistoryRecord[]> {
  const out: Record<HistoryBucket, ListeningHistoryRecord[]> = {
    today: [],
    yesterday: [],
    thisWeek: [],
    earlier: [],
  };
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  const startOfWeek = startOfToday - 7 * 86_400_000;

  const sorted = [...items].sort((a, b) => b.last_played_at - a.last_played_at);
  for (const item of sorted) {
    if (item.last_played_at >= startOfToday) out.today.push(item);
    else if (item.last_played_at >= startOfYesterday) out.yesterday.push(item);
    else if (item.last_played_at >= startOfWeek) out.thisWeek.push(item);
    else out.earlier.push(item);
  }
  return out;
}

export const MusicHistory: React.FC<MusicHistoryProps> = ({ onNavigate, onPlaySong }) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const ht = t.history;

  const listeningHistory = useMusicStore((s) => s.listeningHistory);
  const clearHistoryAndEvents = useMusicStore((s) => s.clearHistoryAndEvents);

  const [query, setQuery] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return listeningHistory;
    return listeningHistory.filter((h) =>
      `${h.title} ${h.artist_display}`.toLowerCase().includes(q),
    );
  }, [listeningHistory, query]);

  const grouped = useMemo(() => groupHistoryByRecency(filtered), [filtered]);
  const bucketOrder: Array<[HistoryBucket, string]> = [
    ['today', ht.groupToday],
    ['yesterday', ht.groupYesterday],
    ['thisWeek', ht.groupThisWeek],
    ['earlier', ht.groupEarlier],
  ];

  const handleOpenRow = (item: ListeningHistoryRecord) => {
    if (item.kind === 'episode' && item.ref) {
      onNavigate({ screen: 'episode', provider: item.ref.provider, id: item.ref.id });
      return;
    }
    const song: Song = {
      ref:
        item.ref && item.ref.kind === 'song'
          ? { provider: item.ref.provider, kind: 'song', id: item.ref.id }
          : { provider: 'device', kind: 'song', id: item.entity_key },
      title: item.title,
      art: item.art,
      artists: [{ name: item.artist_display || 'Unknown Artist', artist: null }],
      featuring: [],
      version_tag: null,
      album: item.release_id ? { provider: 'device', kind: 'album', id: item.release_id } : null,
      duration_ms: item.duration_ms,
      explicit: null,
      available: true,
      can_stream: true,
      can_save_offline: false,
      can_export: false,
    };
    onPlaySong(song);
  };

  return (
    <div className="space-y-5 pb-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-2">
          <Clock size={22} className="text-[var(--music-accent-strong)]" />
          {t.screens.historyTitle}
        </h1>

        {listeningHistory.length > 0 && (
          confirmClear ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  void clearHistoryAndEvents();
                  setConfirmClear(false);
                }}
                className="min-h-[38px] px-4 rounded-full text-xs font-bold bg-rose-500 text-white"
              >
                {t.profile.confirmClearHistory}
              </button>
              <button
                type="button"
                onClick={() => setConfirmClear(false)}
                className="min-h-[38px] px-3 rounded-full text-xs text-[var(--tl-text-secondary,#94a3b8)]"
              >
                {t.close}
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmClear(true)}
              className="min-h-[38px] px-3.5 rounded-full text-xs font-semibold border border-rose-500/30 text-rose-400 inline-flex items-center gap-1.5"
            >
              <Trash2 size={13} />
              {t.profile.clearHistory}
            </button>
          )
        )}
      </div>

      {/* Quick Filter */}
      <div className="flex items-center gap-2 h-11 px-3.5 rounded-xl bg-[var(--tl-surface,#111827)] border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] max-w-md">
        <Search size={16} className="text-[var(--tl-text-secondary,#94a3b8)]" />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={ht.filterPlaceholder}
          className="flex-1 bg-transparent text-base sm:text-sm text-[var(--tl-text-primary,#f1f5f9)] focus:outline-none"
        />
      </div>

      {filtered.length === 0 ? (
        <MusicScreenState variant="empty" title={ht.emptyTitle} description={ht.emptyDesc} />
      ) : (
        <div className="space-y-6">
          {bucketOrder.map(([key, heading]) => {
            const rows = grouped[key];
            if (rows.length === 0) return null;
            return (
              <section key={key} className="space-y-2">
                <h2 className="text-xs font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
                  {heading}
                </h2>
                <div className="space-y-1.5">
                  {rows.map((item) => (
                    <button
                      key={`${item.entity_key}-${item.last_played_at}`}
                      type="button"
                      onClick={() => handleOpenRow(item)}
                      className="w-full p-2.5 rounded-xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.14))] hover:border-[var(--tl-border-strong,rgba(148,163,184,0.3))] flex items-center gap-3 text-left"
                    >
                      <div className="w-11 h-11 rounded-lg overflow-hidden bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center shrink-0">
                        <MusicSafeImage
                          src={item.art?.path ? item.art.path : null}
                          alt={item.title}
                          className="w-full h-full object-cover"
                          fallback={(
                            <Disc3 size={18} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                          )}
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                          {item.title}
                        </p>
                        <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                          {item.artist_display}
                        </p>
                      </div>
                      <span className="text-[11px] font-mono text-[var(--tl-text-secondary,#94a3b8)] shrink-0">
                        {new Date(item.last_played_at).toLocaleTimeString(language, {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                      <Play size={15} className="text-[var(--music-accent-strong)] shrink-0" />
                    </button>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
};
