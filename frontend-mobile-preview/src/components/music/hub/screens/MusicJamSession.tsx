/**
 * LAN Jam Listening Session Screen (`screen=jam` — Phase 13 / U9 — Plan 3 §6).
 *
 * Host creates a 6-character code + zero-dep `<svg>` QR code; guests on the same LAN join,
 * add tracks to the shared queue, and sync playback state via SSE (`jam_ended` on Safe Mode).
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  Pause,
  Play,
  Plus,
  PowerOff,
  Radio,
  SkipForward,
  Users,
} from 'lucide-react';
import type { MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPlayerStore } from '../../../../store/useMusicPlayerStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { translations } from '../../../../i18n/translations';
import {
  addJamQueueApi,
  createJamApi,
  endJamApi,
  joinJamApi,
  subscribeJamEvents,
  updateJamPlaybackApi,
  type JamState,
} from '../../../../services/musicCollaborationApi';
import { getOrCreateMusicDeviceId } from '../../../../services/musicDeviceHandoff';
import { generateQrMatrix } from '../../../../services/musicQrSvg';

export interface MusicJamSessionProps {
  onNavigate: (next: MusicRouteState) => void;
}

export const MusicJamSession: React.FC<MusicJamSessionProps> = () => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const jt = t.jam;

  const recordings = useMusicStore((s) => s.recordings);
  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const setActiveJamId = useMusicPlayerStore((s) => s.setActiveJamId);
  const deviceLabel = useMusicPreferencesStore((s) => s.deviceLabel) || 'IMAGEX Listener';
  const selfDeviceId = useMemo(() => getOrCreateMusicDeviceId(), []);

  const [jam, setJam] = useState<JamState | null>(null);
  const [joinCodeInput, setJoinCodeInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!jam) {
      setActiveJamId(null);
      return;
    }
    setActiveJamId(jam.jam_id);
    return subscribeJamEvents(jam.jam_id, {
      onState: (next) => setJam(next),
      onEnded: () => {
        setJam(null);
        setActiveJamId(null);
        setNotice(jt.endedNotice);
      },
    });
  }, [jam?.jam_id, setActiveJamId, jt.endedNotice]);

  const handleStartJam = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const created = await createJamApi({
        host_device_id: selfDeviceId,
        host_name: deviceLabel,
        allow_guest_controls: true,
        current_track: currentEntry
          ? {
              recording_id: currentEntry.recording_id,
              title: currentEntry.title,
              artist: currentEntry.artist_display,
            }
          : null,
      });
      setJam(created);
    } catch {
      setNotice(t.states.errorDesc);
    } finally {
      setBusy(false);
    }
  };

  const handleJoinJam = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!joinCodeInput.trim() || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const joined = await joinJamApi({
        join_code: joinCodeInput.trim().toUpperCase(),
        device_id: selfDeviceId,
        display_name: deviceLabel,
      });
      setJam(joined);
      setJoinCodeInput('');
    } catch {
      setNotice(jt.invalidCode);
    } finally {
      setBusy(false);
    }
  };

  const localTracks = useMemo(() => Object.values(recordings).slice(0, 12), [recordings]);

  const qrMatrix = useMemo(
    () => (jam ? generateQrMatrix(`imagex-jam:${jam.join_code}`) : []),
    [jam],
  );
  const qn = qrMatrix.length;
  const qrView = qn + 8;
  const qrPath = useMemo(
    () =>
      qrMatrix
        .flatMap((row, r) => row.map((v, c) => (v ? `M${c + 4},${r + 4}h1v1h-1z` : '')))
        .join(''),
    [qrMatrix],
  );

  return (
    <div className="max-w-2xl mx-auto space-y-6 pb-8">
      <div className="flex items-center justify-between gap-2">
        <h1 className="text-2xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-2">
          <Users size={22} className="text-[var(--music-accent-strong)]" />
          {t.screens.jamTitle}
        </h1>
        {jam && (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-mono font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-400/35">
            <Radio size={12} />
            {jam.join_code}
          </span>
        )}
      </div>

      {notice && (
        <p className="text-xs font-semibold text-amber-300 px-3 py-2 rounded-xl bg-amber-500/10 border border-amber-400/30">
          {notice}
        </p>
      )}

      {!jam ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="rounded-2xl p-5 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.16))] space-y-3">
            <h2 className="text-base font-bold text-[var(--tl-text-primary,#f1f5f9)]">{jt.hostTitle}</h2>
            <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{jt.hostDesc}</p>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleStartJam()}
              className="w-full min-h-[44px] rounded-full text-xs font-extrabold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] cute-press"
            >
              {jt.startJamBtn}
            </button>
          </div>

          <form
            onSubmit={(e) => void handleJoinJam(e)}
            className="rounded-2xl p-5 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.16))] space-y-3"
          >
            <h2 className="text-base font-bold text-[var(--tl-text-primary,#f1f5f9)]">{jt.joinTitle}</h2>
            <input
              type="text"
              maxLength={12}
              value={joinCodeInput}
              onChange={(e) => setJoinCodeInput(e.target.value.toUpperCase())}
              placeholder={jt.codePlaceholder}
              className="w-full min-h-[42px] px-3.5 rounded-xl text-sm font-mono uppercase bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-primary,#f1f5f9)]"
            />
            <button
              type="submit"
              disabled={busy || !joinCodeInput.trim()}
              className="w-full min-h-[44px] rounded-full text-xs font-bold border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)] disabled:opacity-45"
            >
              {jt.joinJamBtn}
            </button>
          </form>
        </div>
      ) : (
        <div className="space-y-5">
          {/* Active Jam Header + QR */}
          <section className="rounded-2xl p-5 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.18))] flex flex-col sm:flex-row items-center gap-5">
            {qn > 0 && (
              <svg
                viewBox={`0 0 ${qrView} ${qrView}`}
                width={136}
                height={136}
                shapeRendering="crispEdges"
                className="rounded-xl bg-white p-1 shrink-0"
              >
                <rect width="100%" height="100%" fill="#ffffff" />
                <path d={qrPath} fill="#0f172a" />
              </svg>
            )}
            <div className="flex-1 min-w-0 space-y-2.5 text-center sm:text-left">
              <p className="text-xs font-mono font-bold text-[var(--music-accent-strong)]">
                {jt.codeLabel}: {jam.join_code}
              </p>
              <p className="text-lg font-extrabold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                {String(jam.current_track?.title || jt.waitingForTrack)}
              </p>
              <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">
                {jt.participantsLabel}: {jam.participants.map((p) => p.name).join(', ')}
              </p>
              <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2 pt-1">
                <button
                  type="button"
                  onClick={() =>
                    void updateJamPlaybackApi(jam.jam_id, {
                      device_id: selfDeviceId,
                      is_playing: !jam.is_playing,
                    }).then(setJam)
                  }
                  className="music-tier1 min-h-[38px] px-4 rounded-full text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] inline-flex items-center gap-1.5"
                >
                  {jam.is_playing ? <Pause size={14} /> : <Play size={14} className="translate-x-[1px]" />}
                  {jam.is_playing ? t.player.pause : t.player.play}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void updateJamPlaybackApi(jam.jam_id, {
                      device_id: selfDeviceId,
                      advance_next: true,
                    }).then(setJam)
                  }
                  className="min-h-[38px] px-3.5 rounded-full text-xs font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1.5"
                >
                  <SkipForward size={14} />
                  {t.player.next}
                </button>
                {jam.host_device_id === selfDeviceId && (
                  <button
                    type="button"
                    onClick={() => {
                      void endJamApi(jam.jam_id, selfDeviceId);
                      setJam(null);
                    }}
                    className="min-h-[38px] px-3.5 rounded-full text-xs font-semibold border border-rose-500/35 text-rose-400 inline-flex items-center gap-1.5"
                  >
                    <PowerOff size={13} />
                    {jt.endJamBtn}
                  </button>
                )}
              </div>
            </div>
          </section>

          {/* Shared Queue */}
          <section className="space-y-2">
            <h2 className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)]">
              {jt.sharedQueueTitle} ({jam.shared_queue.length})
            </h2>
            {jam.shared_queue.length === 0 ? (
              <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{jt.emptyQueue}</p>
            ) : (
              <div className="space-y-1.5">
                {jam.shared_queue.map((item, idx) => (
                  <div
                    key={String(item.jam_entry_id || idx)}
                    className="p-2.5 rounded-xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.5))] border border-[var(--tl-border,rgba(148,163,184,0.14))] flex items-center justify-between gap-2"
                  >
                    <span className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                      {String(item.title || 'Track')}
                    </span>
                    <span className="text-[11px] text-[var(--tl-text-secondary,#94a3b8)] shrink-0">
                      {String(item.added_by || '')}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Quick Add from Local Library */}
          {localTracks.length > 0 && (
            <section className="space-y-2">
              <h2 className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)]">
                {jt.addFromLibraryTitle}
              </h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {localTracks.map((rec) => (
                  <button
                    key={rec.recording_id}
                    type="button"
                    onClick={() =>
                      void addJamQueueApi(jam.jam_id, deviceLabel, {
                        recording_id: rec.recording_id,
                        title: rec.title,
                        artist: rec.track_artists.join(', '),
                      }).then(setJam)
                    }
                    className="p-2.5 rounded-xl bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border,rgba(148,163,184,0.16))] hover:border-[var(--tl-accent,#38bdf8)] flex items-center justify-between gap-2 text-left"
                  >
                    <div className="min-w-0">
                      <p className="text-xs font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                        {rec.title}
                      </p>
                      <p className="text-[11px] text-[var(--tl-text-secondary,#94a3b8)] truncate">
                        {rec.track_artists.join(', ')}
                      </p>
                    </div>
                    <Plus size={15} className="text-[var(--music-accent-strong)] shrink-0" />
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
};
