/**
 * Local Listening Profile Screen (`screen=profile` — Phase 9 / U5 — Plan 3 §5.8).
 *
 * - Circular avatar hero (176px desktop / 112px mobile), locally editable name
 * - Real local-only summary (`N playlists · N saved · Xh listened`) — ZERO third-party metrics/followers
 * - Period selector: `7 / 30 / 90 days` + "Ver Recap" CTA + Privacy controls (Private Session / Clear history)
 * - Shelves labeled "Visíveis apenas para você": Top Artists, Top Tracks (top 10), Your Playlists, Recent Artists
 */

import { MusicBottomSheet } from '../parts/MusicBottomSheet';
import { MusicActionMenu, MusicActionMenuItem } from '../parts/MusicActionMenu';
import { MusicSafeImage } from '../parts/MusicSafeImage';
import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Clock,
  Disc3,
  Edit3,
  EyeOff,
  ListMusic,
  Play,
  Sparkles,
  Trash2,
  UserRound,
} from 'lucide-react';
import type { Song } from '../../../../types/musicCatalog';
import type { ListeningEventRecord, MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { translations } from '../../../../i18n/translations';
import { loadRecentListeningEvents } from '../../../../services/musicListeningEvents';

export interface MusicListeningProfileProps {
  onNavigate: (next: MusicRouteState) => void;
  onPlaySong: (song: Song, queue?: Song[]) => void;
}

const MS_PER_DAY = 86_400_000;

export const MusicListeningProfile: React.FC<MusicListeningProfileProps> = ({
  onNavigate,
  onPlaySong,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const pt = t.profile;

  const playlists = useMusicStore((s) => s.playlists);
  const likedTracks = useMusicStore((s) => s.likedTracks);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const recordings = useMusicStore((s) => s.recordings);
  const listeningHistory = useMusicStore((s) => s.listeningHistory);
  const clearHistoryAndEvents = useMusicStore((s) => s.clearHistoryAndEvents);

  const deviceLabel = useMusicPreferencesStore((s) => s.deviceLabel);
  const setDeviceLabel = useMusicPreferencesStore((s) => s.setDeviceLabel);
  const privateSessionActive = useMusicPreferencesStore((s) => s.isPrivateSessionActive());
  const togglePrivateSession = useMusicPreferencesStore((s) => s.togglePrivateSession);

  const [days, setDays] = useState<7 | 30 | 90>(30);
  const [events, setEvents] = useState<ListeningEventRecord[]>([]);
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState(deviceLabel || pt.defaultProfileName);
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => {
    void loadRecentListeningEvents().then(setEvents).catch(() => undefined);
  }, [listeningHistory.length]);

  const stats = useMemo(() => {
    const cutoff = Date.now() - days * MS_PER_DAY;
    const periodEvents = events.filter((e) => e.occurred_at >= cutoff);
    const periodHistory = listeningHistory.filter((h) => h.last_played_at >= cutoff);

    let totalMs = 0;
    const artistScores = new Map<string, number>();
    const trackCounts = new Map<string, number>();

    for (const ev of periodEvents) {
      totalMs += ev.played_ms || 0;
      for (const a of ev.artist_names) {
        if (a) artistScores.set(a, (artistScores.get(a) || 0) + 1);
      }
      if (ev.kind === 'complete_listen') {
        trackCounts.set(ev.local_entity_id, (trackCounts.get(ev.local_entity_id) || 0) + 1);
      }
    }
    for (const h of periodHistory) {
      if (totalMs === 0) totalMs += h.position_ms || 0;
      if (h.artist_display) {
        const primary = h.artist_display.split(/,\s*/)[0];
        if (primary) artistScores.set(primary, (artistScores.get(primary) || 0) + 1);
      }
      trackCounts.set(h.entity_key, (trackCounts.get(h.entity_key) || 0) + 1);
    }

    const topArtists = Array.from(artistScores.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([name, plays]) => ({ name, plays }));

    const topTracks = Array.from(trackCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([id, plays]) => {
        const rec = recordings[id];
        const hist =
          periodHistory.find((h) => h.entity_key === id) ||
          listeningHistory.find((h) => h.entity_key === id || h.recording_id === id);
        const title = rec?.title || hist?.title || '';
        if (!title || title.startsWith('rec:')) return null;
        const artist = rec?.track_artists.join(', ') || hist?.artist_display || '';
        const song: Song = {
          ref:
            hist?.ref && hist.ref.kind === 'song'
              ? { provider: hist.ref.provider, kind: 'song', id: hist.ref.id }
              : { provider: 'device', kind: 'song', id },
          title,
          art: hist?.art ?? null,
          artists: [{ name: artist || 'Unknown Artist', artist: null }],
          featuring: [],
          version_tag: rec?.version_tag ?? null,
          album: null,
          duration_ms: rec?.duration_ms ?? hist?.duration_ms ?? null,
          explicit: null,
          available: true,
          can_stream: true,
          can_save_offline: !offlineIndex[id],
          can_export: Boolean(rec?.track_id),
        };
        return { id, plays, song };
      })
      .filter((x): x is { id: string; plays: number; song: Song } => x !== null)
      .slice(0, 10);

    const recentArtists = Array.from(
      new Set(
        periodHistory
          .map((h) => h.artist_display.split(/,\s*/)[0])
          .filter(Boolean),
      ),
    ).slice(0, 8);

    return {
      hoursListened: (totalMs / 3_600_000).toFixed(1),
      topArtists,
      topTracks,
      recentArtists,
    };
  }, [days, events, listeningHistory, recordings, offlineIndex]);

  const savedCount = Object.keys(likedTracks).length + Object.keys(offlineIndex).length;
  const displayName = deviceLabel || pt.defaultProfileName;

  return (
    <div className="space-y-6 pb-8">
      {/* Hero Horizontal Atmospheric Card with Circular Avatar */}
      <section className="rounded-2xl p-5 sm:p-6 bg-gradient-to-b from-[var(--tl-accent-soft,rgba(56,189,248,0.18))] to-[var(--tl-surface,#111827)] border border-[var(--tl-border,rgba(148,163,184,0.16))] flex flex-col sm:flex-row items-center gap-5">
        <div className="w-[112px] h-[112px] sm:w-[176px] sm:h-[176px] rounded-full bg-[var(--tl-surface-elevated,#1e293b)] border-2 border-[var(--tl-accent-border,rgba(56,189,248,0.4))] flex items-center justify-center shrink-0 shadow-card-elevated">
          <UserRound size={64} className="text-[var(--music-accent-strong)]" />
        </div>

        <div className="flex-1 min-w-0 text-center sm:text-left space-y-2.5">
          <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--music-accent-strong)]">
            {pt.eyebrow}
          </p>

          {editingName ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setDeviceLabel(draftName.trim() || pt.defaultProfileName);
                setEditingName(false);
              }}
              className="flex items-center justify-center sm:justify-start gap-2"
            >
              <input
                type="text"
                maxLength={48}
                autoFocus
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                className="h-10 px-3 rounded-xl text-base font-bold bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-accent,#38bdf8)] text-[var(--tl-text-primary,#f1f5f9)]"
              />
              <button
                type="submit"
                className="w-10 h-10 rounded-full bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] flex items-center justify-center"
              >
                <Check size={16} />
              </button>
            </form>
          ) : (
            <div className="flex items-center justify-center sm:justify-start gap-2">
              <h1 className="text-2xl sm:text-4xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                {displayName}
              </h1>
              <button
                type="button"
                onClick={() => {
                  setDraftName(displayName);
                  setEditingName(true);
                }}
                aria-label={pt.editName}
                className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-white hover:bg-white/10"
              >
                <Edit3 size={15} />
              </button>
            </div>
          )}

          {/* Real Device-Only Summary (Zero followers or fabricated streams) */}
          <p className="text-xs sm:text-sm font-mono tabular-nums text-[var(--tl-text-secondary,#94a3b8)]">
            {pt.summaryLine
              .replace('{playlists}', String(playlists.length))
              .replace('{saved}', String(savedCount))
              .replace('{hours}', stats.hoursListened)}
          </p>

          <div className="pt-1 flex flex-wrap items-center justify-center sm:justify-start gap-2">
            {/* 7 / 30 / 90 days selector */}
            <div className="h-10 inline-flex items-stretch rounded-full p-0.5 bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border,rgba(148,163,184,0.2))]">
              {([7, 30, 90] as const).map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setDays(d)}
                  className={`music-tier1 px-3 rounded-full text-xs font-mono font-bold leading-tight border border-transparent inline-flex items-center justify-center ${
                    days === d
                      ? 'bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]'
                      : 'text-[var(--tl-text-secondary,#94a3b8)] hover:text-white'
                  }`}
                >
                  {d}d
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => onNavigate({ screen: 'recap' })}
              className="music-tier1 h-10 px-4 rounded-full text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] inline-flex items-center justify-center gap-1.5 leading-tight"
            >
              <Sparkles size={14} />
              {pt.viewRecap}
            </button>

            <MusicActionMenu label={t.moreOptions} closeLabel={t.close} dragHandleLabel={t.sheet.dragHandle} className="h-10 w-10">
              {(close) => (
                <>
                  <MusicActionMenuItem onClick={() => { close(); onNavigate({ screen: 'history' }); }}>
                    <Clock size={14} /> {t.nav.history}
                  </MusicActionMenuItem>
                  <MusicActionMenuItem aria-pressed={privateSessionActive} onClick={() => togglePrivateSession(6)}>
                    <EyeOff size={14} /> {pt.privateSessionToggle}
                  </MusicActionMenuItem>
                  <MusicActionMenuItem className="mt-1 border-t border-rose-500/30 text-rose-400" onClick={() => {
                    close();
                    setConfirmClear(true);
                  }}>
                    <Trash2 size={14} /> {pt.clearHistory}
                  </MusicActionMenuItem>
                </>
              )}
            </MusicActionMenu>
          </div>
        </div>
      </section>

      <MusicBottomSheet open={confirmClear} onClose={() => setConfirmClear(false)} title={pt.clearHistory} closeLabel={t.close} dragHandleLabel={t.sheet.dragHandle}>
        <div className="flex flex-wrap justify-end gap-2">
          <MusicActionMenuItem onClick={() => setConfirmClear(false)}>{t.discovery.cancel}</MusicActionMenuItem>
          <MusicActionMenuItem className="bg-rose-500 text-white hover:bg-rose-600" onClick={() => {
            void clearHistoryAndEvents().then(() => {
              setEvents([]);
              setConfirmClear(false);
            });
          }}>{pt.confirmClearHistory}</MusicActionMenuItem>
        </div>
      </MusicBottomSheet>

      {/* Top Artists (Circular Portraits, "Visible only to you") */}
      <section className="space-y-3">
        <div>
          <h2 className="text-lg font-bold text-[var(--tl-text-primary,#f1f5f9)]">{pt.topArtistsTitle}</h2>
          <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{pt.visibleOnlyToYou}</p>
        </div>
        {stats.topArtists.length === 0 ? (
          <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{pt.emptyStats}</p>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
            {stats.topArtists.map((a) => (
              <button
                key={a.name}
                type="button"
                onClick={() => onNavigate({ screen: 'artist', scope: 'device', id: a.name })}
                className="p-3 rounded-2xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.14))] flex flex-col items-center gap-2 text-center hover:border-[var(--tl-border-strong,rgba(148,163,184,0.3))]"
              >
                <div className="w-20 h-20 rounded-full bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center">
                  <UserRound size={28} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                </div>
                <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate w-full">
                  {a.name}
                </p>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Top Tracks (Top 10) */}
      <section className="space-y-3">
        <div>
          <h2 className="text-lg font-bold text-[var(--tl-text-primary,#f1f5f9)]">{pt.topTracksTitle}</h2>
          <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{pt.visibleOnlyToYou}</p>
        </div>
        {stats.topTracks.length === 0 ? (
          <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{pt.emptyStats}</p>
        ) : (
          <div className="space-y-1.5">
            {stats.topTracks.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                onClick={() => onPlaySong(item.song, stats.topTracks.map((x) => x.song))}
                className="w-full p-2.5 rounded-xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.5))] border border-[var(--tl-border,rgba(148,163,184,0.14))] hover:border-[var(--tl-border-strong,rgba(148,163,184,0.3))] flex items-center gap-3 text-left"
              >
                <span className="w-6 text-center text-xs font-mono font-bold text-[var(--tl-text-secondary,#94a3b8)]">
                  {idx + 1}
                </span>
                <div className="w-10 h-10 rounded-lg overflow-hidden bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center shrink-0">
                  <MusicSafeImage
                    src={item.song.art?.path ? item.song.art.path : null}
                    alt={item.song.title}
                    className="w-full h-full object-cover"
                    fallback={(
                      <Disc3 size={16} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                    )}
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                    {item.song.title}
                  </p>
                  <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                    {item.song.artists.map((a) => a.name).join(', ')}
                  </p>
                </div>
                <Play size={15} className="text-[var(--music-accent-strong)] shrink-0" />
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Your Playlists */}
      {playlists.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-lg font-bold text-[var(--tl-text-primary,#f1f5f9)]">{pt.yourPlaylistsTitle}</h2>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {playlists.slice(0, 8).map((pl) => (
              <button
                key={pl.playlist_id}
                type="button"
                onClick={() => onNavigate({ screen: 'playlist', scope: 'device', id: pl.playlist_id })}
                className="p-3 rounded-2xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.14))] text-left space-y-2"
              >
                <div className="w-12 h-12 rounded-xl bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center text-[var(--music-accent-strong)]">
                  <ListMusic size={20} />
                </div>
                <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">{pl.name}</p>
                <p className="text-xs font-mono text-[var(--tl-text-secondary,#94a3b8)]">
                  {t.rail.tracksCount.replace('{count}', String(pl.entries.length))}
                </p>
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
