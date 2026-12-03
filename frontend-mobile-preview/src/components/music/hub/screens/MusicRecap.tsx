/**
 * Local Interactive Recap Cards Screen (`screen=recap` — Phase 9 / U5 — Plan 3 §5.8).
 *
 * 100% locally measured device statistics (zero remote telemetry) with swipeable/clickable
 * story cards and local `<canvas>` PNG export.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, Sparkles } from 'lucide-react';
import type { ListeningEventRecord, MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { translations } from '../../../../i18n/translations';
import { loadRecentListeningEvents } from '../../../../services/musicListeningEvents';

export interface MusicRecapProps {
  onNavigate: (next: MusicRouteState) => void;
}

export const MusicRecap: React.FC<MusicRecapProps> = ({ onNavigate }) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const rt = t.recap;

  const listeningHistory = useMusicStore((s) => s.listeningHistory);
  const likedTracks = useMusicStore((s) => s.likedTracks);
  const playlists = useMusicStore((s) => s.playlists);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const recordings = useMusicStore((s) => s.recordings);

  const [events, setEvents] = useState<ListeningEventRecord[]>([]);
  const [slideIdx, setSlideIdx] = useState(0);

  useEffect(() => {
    void loadRecentListeningEvents().then(setEvents).catch(() => undefined);
  }, []);

  const slides = useMemo(() => {
    const totalMs =
      events.reduce((acc, e) => acc + (e.played_ms || 0), 0) ||
      listeningHistory.reduce((acc, h) => acc + (h.position_ms || 0), 0);
    const totalMinutes = Math.round(totalMs / 60_000);

    const artistCounts = new Map<string, number>();
    const trackCounts = new Map<string, number>();
    for (const ev of events) {
      for (const a of ev.artist_names) artistCounts.set(a, (artistCounts.get(a) || 0) + 1);
      if (ev.kind === 'complete_listen') {
        trackCounts.set(ev.local_entity_id, (trackCounts.get(ev.local_entity_id) || 0) + 1);
      }
    }
    for (const h of listeningHistory) {
      const a = h.artist_display.split(/,\s*/)[0];
      if (a) artistCounts.set(a, (artistCounts.get(a) || 0) + 1);
      trackCounts.set(h.entity_key, (trackCounts.get(h.entity_key) || 0) + 1);
    }

    const topArtist =
      Array.from(artistCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] || rt.noneYet;
    const topTrackId = Array.from(trackCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0];
    const topTrackTitle =
      (topTrackId &&
        (recordings[topTrackId]?.title ||
          listeningHistory.find((h) => h.entity_key === topTrackId)?.title)) ||
      rt.noneYet;

    return [
      {
        id: 'time',
        gradient: 'from-sky-600/80 via-indigo-900 to-slate-950',
        eyebrow: rt.cardTimeEyebrow,
        headline: `${totalMinutes} min`,
        subline: rt.cardTimeSubline,
      },
      {
        id: 'artist',
        gradient: 'from-purple-600/80 via-fuchsia-950 to-slate-950',
        eyebrow: rt.cardArtistEyebrow,
        headline: topArtist,
        subline: rt.cardArtistSubline,
      },
      {
        id: 'track',
        gradient: 'from-emerald-600/80 via-teal-950 to-slate-950',
        eyebrow: rt.cardTrackEyebrow,
        headline: topTrackTitle,
        subline: rt.cardTrackSubline,
      },
      {
        id: 'library',
        gradient: 'from-amber-600/80 via-rose-950 to-slate-950',
        eyebrow: rt.cardLibraryEyebrow,
        headline: `${Object.keys(likedTracks).length} ♡ · ${playlists.length} PL`,
        subline: rt.cardLibrarySubline.replace('{offline}', String(Object.keys(offlineIndex).length)),
      },
    ];
  }, [events, listeningHistory, recordings, likedTracks, playlists, offlineIndex, rt]);

  const activeSlide = slides[slideIdx] || slides[0];

  const handleExportPng = () => {
    if (typeof document === 'undefined') return;
    const canvas = document.createElement('canvas');
    canvas.width = 1080;
    canvas.height = 1350;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const grad = ctx.createLinearGradient(0, 0, 1080, 1350);
    grad.addColorStop(0, '#0ea5e9');
    grad.addColorStop(0.5, '#1e1b4b');
    grad.addColorStop(1, '#090b11');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 1080, 1350);

    ctx.fillStyle = 'rgba(255,255,255,0.75)';
    ctx.font = 'bold 34px sans-serif';
    ctx.fillText('IMAGEX MUSIC · LOCAL RECAP', 80, 130);

    ctx.fillStyle = '#38bdf8';
    ctx.font = 'bold 40px sans-serif';
    ctx.fillText(activeSlide.eyebrow.toUpperCase(), 80, 480);

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 84px sans-serif';
    ctx.fillText(activeSlide.headline.slice(0, 26), 80, 610);

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '36px sans-serif';
    ctx.fillText(activeSlide.subline.slice(0, 56), 80, 710);

    const url = canvas.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = url;
    a.download = `imagex-music-recap-${activeSlide.id}.png`;
    a.click();
  };

  return (
    <div className="max-w-md mx-auto space-y-5 pb-8">
      <div className="flex items-center justify-between gap-2">
        <h1 className="text-xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-2">
          <Sparkles size={18} className="text-[var(--music-accent-strong)]" />
          {t.screens.recapTitle}
        </h1>
        <button
          type="button"
          onClick={() => onNavigate({ screen: 'profile' })}
          className="text-xs font-semibold text-[var(--music-accent-strong)] hover:underline"
        >
          {t.back}
        </button>
      </div>

      {/* Story Card */}
      <div
        className={`relative aspect-[4/5] rounded-3xl p-7 bg-gradient-to-br ${activeSlide.gradient} border border-white/15 shadow-2xl flex flex-col justify-between text-white overflow-hidden`}
      >
        {/* Progress Indicators */}
        <div className="flex gap-1.5">
          {slides.map((s, idx) => (
            <button
              key={s.id}
              type="button"
              onClick={() => setSlideIdx(idx)}
              aria-label={`Slide ${idx + 1}`}
              className={`h-1 flex-1 rounded-full transition-colors ${
                idx === slideIdx ? 'bg-white' : 'bg-white/30'
              }`}
            />
          ))}
        </div>

        <div className="space-y-3 my-auto">
          <p className="text-xs font-bold uppercase tracking-widest text-sky-200">
            {activeSlide.eyebrow}
          </p>
          <p className="text-4xl font-extrabold leading-tight break-words">
            {activeSlide.headline}
          </p>
          <p className="text-sm text-slate-200 leading-relaxed">{activeSlide.subline}</p>
        </div>

        <p className="text-[11px] font-mono uppercase tracking-wider text-white/60">
          IMAGEX Music · {rt.localMeasuredBadge}
        </p>
      </div>

      {/* Controls */}
      <div className="flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => setSlideIdx((i) => (i - 1 + slides.length) % slides.length)}
          aria-label={t.player.previous}
          className="min-w-[44px] min-h-[44px] rounded-full border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] flex items-center justify-center text-[var(--tl-text-primary,#f1f5f9)]"
        >
          <ChevronLeft size={20} />
        </button>

        <button
          type="button"
          onClick={handleExportPng}
          className="min-h-[44px] px-5 rounded-full text-sm font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] inline-flex items-center gap-2 cute-press"
        >
          <Download size={16} />
          {rt.exportPngBtn}
        </button>

        <button
          type="button"
          onClick={() => setSlideIdx((i) => (i + 1) % slides.length)}
          aria-label={t.player.next}
          className="min-w-[44px] min-h-[44px] rounded-full border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] flex items-center justify-center text-[var(--tl-text-primary,#f1f5f9)]"
        >
          <ChevronRight size={20} />
        </button>
      </div>
    </div>
  );
};
