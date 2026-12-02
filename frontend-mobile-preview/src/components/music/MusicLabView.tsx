import React, { useEffect, useState } from 'react';
import {
  Music,
  Play,
  Download,
  HardDriveDownload,
  Heart,
  SlidersHorizontal,
  WifiOff,
  Radio,
  Disc3,
  ListPlus,
  AlertTriangle,
  ListChecks,
} from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useMusicStore } from '../../store/useMusicStore';
import { translations } from '../../i18n/translations';
import {
  exportTrackBlob,
  getCoverUrl,
  getTrackAudioUrl,
  listReleasesApi,
  saveYoutubeOffline,
} from '../../services/musicApi';
import type { MusicRecording, MusicReleaseEdition, QualityProfile } from '../../types/musicLab';
import { MusicLibraryPanels } from './MusicLibraryPanels';
import { MusicOfflineQueueDrawer } from './MusicOfflineQueueDrawer';
import { MusicMetadataFixModal } from './MusicMetadataFixModal';

function formatDuration(ms: number | null): string {
  if (!ms || ms <= 0) return '--:--';
  const totalSec = Math.round(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export const MusicLabView: React.FC = () => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR');
  const t = translations[language]?.musicLab || translations['pt-BR']?.musicLab || {};

  const {
    hydrated,
    releases,
    recordings,
    likedTracks,
    playlists,
    offlineIndex,
    offlineJobs,
    preferredQuality,
    hydrateOfflineLibrary,
    setPreferredQuality,
    upsertReleaseLocal,
    toggleLike,
    addToPlaylist,
    setOfflineJobState,
    commitOfflineTrack,
    playRecording,
  } = useMusicStore();

  const [selectedReleaseId, setSelectedReleaseId] = useState<string | null>(null);
  const [queueDrawerOpen, setQueueDrawerOpen] = useState(false);
  const [fixModalOpen, setFixModalOpen] = useState(false);
  const [fixRecording, setFixRecording] = useState<MusicRecording | null>(null);
  const [youtubeUrl, setYoutubeUrl] = useState('');
  const [actionStatus, setActionStatus] = useState<string | null>(null);
  const [offlineBanner, setOfflineBanner] = useState(false);

  // Hydrate 100% offline from IndexedDB first, then optionally sync releases from backend
  useEffect(() => {
    hydrateOfflineLibrary();
    listReleasesApi()
      .then((res) => {
        setOfflineBanner(false);
        for (const rel of res.releases || []) {
          upsertReleaseLocal(rel);
        }
      })
      .catch(() => {
        // Backend offline or disabled: keep working cleanly from IndexedDB
        setOfflineBanner(true);
      });
  }, [hydrateOfflineLibrary, upsertReleaseLocal]);

  const releaseList = Object.values(releases);
  const activeRelease: MusicReleaseEdition | null =
    (selectedReleaseId ? releases[selectedReleaseId] : null) || releaseList[0] || null;

  const activeJobsCount = Object.values(offlineJobs).filter(
    (j) => j.state !== 'idle' && j.state !== 'available_offline',
  ).length;

  const handleSaveYoutubeOffline = async (e: React.FormEvent) => {
    e.preventDefault();
    const url = youtubeUrl.trim();
    if (!url) return;
    const tempRecId = `yt:${Date.now()}`;
    setActionStatus(null);
    setOfflineJobState(tempRecId, 'downloading', { qualityProfile: preferredQuality, progress: 25 });
    setQueueDrawerOpen(true);

    try {
      const saved = await saveYoutubeOffline(url, preferredQuality);
      setOfflineJobState(tempRecId, 'persisting_client', { progress: 80 });
      const audioRes = await fetch(getTrackAudioUrl(saved.id), { credentials: 'same-origin' });
      const blob = await audioRes.blob();
      const recording: MusicRecording = {
        recording_id: saved.id,
        track_id: saved.id,
        title: saved.title,
        version_tag: null,
        recording_type: 'unknown',
        track_artists: [],
        featuring_artists: [],
        duration_ms: null,
        recording_year: null,
        isrc: null,
        source_ref: { provider: 'youtube', external_id: null, source_url: url },
        manual_override_fields: [],
      };
      await commitOfflineTrack(
        {
          recording_id: saved.id,
          release_id: null,
          quality_profile: preferredQuality,
          blob_key: `audio:${saved.id}`,
          cover_blob_key: null,
          telemetry: saved.telemetry,
          saved_at: Date.now(),
          byte_size: blob.size,
          integrity_sha256: saved.source_id,
        },
        {
          blob_key: `audio:${saved.id}`,
          blob,
          mime_type: blob.type || 'audio/mp4',
          byte_size: blob.size,
          sha256: saved.source_id,
        },
        null,
        recording,
      );
      setYoutubeUrl('');
      setActionStatus(t.savedOfflineSuccess || 'Track saved offline on this device.');
    } catch (err) {
      setOfflineJobState(tempRecId, 'error', {
        errorCode: err instanceof Error ? err.message : 'offline_failed',
        retryable: true,
      });
    }
  };

  const handleExportTrack = async (rec: MusicRecording) => {
    if (!rec.track_id) return;
    try {
      const exported = await exportTrackBlob({
        track_id: rec.track_id,
        quality: preferredQuality,
        recording_id: rec.recording_id,
        release_id: activeRelease?.release_id ?? null,
      });
      const url = URL.createObjectURL(exported.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = exported.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setActionStatus(t.exportFailed || 'Export failed.');
    }
  };

  const qualityOptions: Array<{ id: QualityProfile; label: string }> = [
    { id: 'source_original', label: t.qualitySourceOriginal || 'Source Original' },
    { id: 'high', label: t.qualityHigh || 'High' },
    { id: 'balanced', label: t.qualityBalanced || 'Balanced' },
    { id: 'compact', label: t.qualityCompact || 'Compact (128 kbps)' },
  ];

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 pb-28 space-y-6">
      {/* Header */}
      <header className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-brand-500/30 to-violet-500/30 border border-white/15 flex items-center justify-center text-brand-300 shadow-lg">
            <Music size={22} />
          </div>
          <div>
            <h1 className="text-xl sm:text-2xl font-bold text-white tracking-tight">
              {t.title || 'Music Library Lab'}
            </h1>
            <p className="text-xs text-slate-400">
              {t.subtitle || 'Isolated local music library, honest telemetry, and offline device playback'}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* Quality Selector */}
          <label className="inline-flex items-center gap-2 rounded-xl bg-slate-900/80 border border-white/10 px-3 py-2 text-xs text-slate-300">
            <span className="text-slate-400">{t.qualityLabel || 'Quality'}:</span>
            <select
              value={preferredQuality}
              onChange={(e) => setPreferredQuality(e.target.value as QualityProfile)}
              className="bg-transparent text-white font-semibold focus:outline-none cursor-pointer"
            >
              {qualityOptions.map((opt) => (
                <option key={opt.id} value={opt.id} className="bg-slate-950 text-white">
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          {/* Offline Queue Trigger */}
          <button
            type="button"
            onClick={() => setQueueDrawerOpen(true)}
            className="inline-flex items-center gap-2 rounded-xl bg-white/10 hover:bg-white/15 border border-white/10 px-3.5 py-2 text-xs font-semibold text-white transition-colors"
          >
            <ListChecks size={15} />
            <span>{t.offlineQueueTitle || 'Offline Queue'}</span>
            {activeJobsCount > 0 && (
              <span className="rounded-full bg-brand-500 px-1.5 py-0.5 text-[10px] font-bold text-white">
                {activeJobsCount}
              </span>
            )}
          </button>
        </div>
      </header>

      {offlineBanner && (
        <div className="flex items-center gap-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 px-4 py-2.5 text-xs text-amber-200">
          <WifiOff size={15} className="shrink-0" />
          <span>
            {t.offlineModeBanner ||
              'Offline mode: playing from local device storage (IndexedDB). Connect to the PC backend to stream or download new tracks.'}
          </span>
        </div>
      )}

      {/* Quick Save Offline Bar */}
      <form
        onSubmit={handleSaveYoutubeOffline}
        className="flex flex-col sm:flex-row gap-2.5 rounded-2xl bg-slate-900/60 border border-white/10 p-3.5"
      >
        <input
          value={youtubeUrl}
          onChange={(e) => setYoutubeUrl(e.target.value)}
          placeholder={t.urlPlaceholder || 'Paste a public YouTube / YouTube Music link...'}
          className="flex-1 rounded-xl bg-slate-950 border border-white/10 px-3.5 py-2 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-brand-500"
        />
        <button
          type="submit"
          className="inline-flex items-center justify-center gap-2 rounded-xl bg-brand-600 hover:bg-brand-500 px-4 py-2 text-xs font-semibold text-white transition-colors shrink-0"
        >
          <HardDriveDownload size={15} />
          <span>{t.saveOfflineBtn || 'Save Offline'}</span>
        </button>
      </form>

      {actionStatus && <p className="text-xs text-emerald-300 px-1">{actionStatus}</p>}

      {/* Album / Release Edition Detail Split View (Desktop 2-col, Mobile stacked) */}
      {activeRelease && (
        <section className="rounded-2xl bg-slate-900/60 border border-white/10 p-5 grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Left: Square Cover + Album Info + Actions */}
          <div className="lg:col-span-4 space-y-4">
            {releaseList.length > 1 && (
              <select
                value={activeRelease.release_id}
                onChange={(e) => setSelectedReleaseId(e.target.value)}
                className="w-full rounded-xl bg-slate-950 border border-white/10 px-3 py-2 text-xs text-white"
              >
                {releaseList.map((rel) => (
                  <option key={rel.release_id} value={rel.release_id}>
                    {rel.album_title} {rel.edition_label ? `(${rel.edition_label})` : ''}
                  </option>
                ))}
              </select>
            )}

            <div className="aspect-square w-full max-w-xs mx-auto lg:mx-0 rounded-2xl overflow-hidden bg-slate-950 border border-white/10 flex items-center justify-center shadow-xl">
              {activeRelease.cover_art?.cover_id ? (
                <img
                  src={getCoverUrl(activeRelease.cover_art.cover_id)}
                  alt={activeRelease.album_title}
                  className="w-full h-full object-cover"
                />
              ) : (
                <Disc3 size={56} className="text-slate-600" />
              )}
            </div>

            <div className="space-y-1">
              <h2 className="text-xl font-bold text-white">{activeRelease.album_title}</h2>
              <p className="text-sm text-slate-300 font-medium">{activeRelease.album_artist}</p>
              <p className="text-xs text-slate-400">
                {[
                  activeRelease.edition_label,
                  activeRelease.release_year,
                  `${activeRelease.total_tracks || activeRelease.tracks.length} ${t.tracksUnit || 'tracks'}`,
                ]
                  .filter(Boolean)
                  .join(' • ')}
              </p>
            </div>

            {(activeRelease.verification_status === 'ambiguous' ||
              activeRelease.verification_status === 'unmatched') && (
              <div className="flex items-start gap-2 rounded-xl bg-amber-500/10 border border-amber-500/30 p-3 text-xs text-amber-200">
                <AlertTriangle size={15} className="shrink-0 mt-0.5" />
                <span>{t.ambiguousBanner || 'Edition needs confirmation. Review candidates or edit manually.'}</span>
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              {activeRelease.tracks[0]?.recording && (
                <button
                  type="button"
                  onClick={() =>
                    playRecording(
                      activeRelease.tracks[0].recording_id,
                      activeRelease.tracks.map((tr) => tr.recording_id),
                    )
                  }
                  className="inline-flex items-center gap-2 rounded-xl bg-white text-slate-950 hover:bg-slate-200 px-4 py-2 text-xs font-bold transition-colors"
                >
                  <Play size={14} className="ml-0.5" />
                  {t.play || 'Play'}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setFixRecording(null);
                  setFixModalOpen(true);
                }}
                className="inline-flex items-center gap-2 rounded-xl bg-white/10 hover:bg-white/15 px-3.5 py-2 text-xs font-semibold text-white transition-colors"
              >
                <SlidersHorizontal size={14} />
                {t.fixMetadataBtn || 'Fix metadata / cover'}
              </button>
            </div>
          </div>

          {/* Right: Ordered Tracklist */}
          <div className="lg:col-span-8 space-y-1.5">
            {activeRelease.tracks.map((tr) => {
              const rec = tr.recording || recordings[tr.recording_id];
              if (!rec) return null;
              const isLiked = Boolean(likedTracks[rec.recording_id]);
              const isOff = Boolean(offlineIndex[rec.recording_id]);
              return (
                <div
                  key={`${tr.disc_number}-${tr.track_number}-${tr.recording_id}`}
                  className="group flex items-center justify-between gap-3 rounded-xl px-3 py-2.5 hover:bg-white/5 border border-transparent hover:border-white/10 transition-colors"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <span className="text-xs tabular-nums text-slate-500 w-6 text-right shrink-0">
                      {tr.track_number}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        playRecording(
                          rec.recording_id,
                          activeRelease.tracks.map((x) => x.recording_id),
                        )
                      }
                      aria-label={t.play || 'Play'}
                      className="w-8 h-8 rounded-full bg-white/5 group-hover:bg-brand-600 text-slate-200 group-hover:text-white flex items-center justify-center shrink-0 transition-colors"
                    >
                      <Play size={13} className="ml-0.5" />
                    </button>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <p className="text-sm font-medium text-white truncate">{rec.title}</p>
                        {rec.version_tag && (
                          <span className="rounded-md bg-white/10 px-1.5 py-0.5 text-[10px] text-slate-300 shrink-0">
                            {rec.version_tag}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-400 truncate">
                        {[
                          rec.track_artists.join(', '),
                          rec.featuring_artists.length ? `feat. ${rec.featuring_artists.join(', ')}` : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {isOff ? (
                      <span title={t.badgeOffline || 'Offline'} className="text-emerald-400">
                        <WifiOff size={13} />
                      </span>
                    ) : (
                      <span title={t.badgeStreaming || 'Streaming'} className="text-slate-500">
                        <Radio size={13} />
                      </span>
                    )}
                    <span className="text-xs tabular-nums text-slate-400 w-10 text-right">
                      {formatDuration(rec.duration_ms)}
                    </span>
                    <button
                      type="button"
                      onClick={() => toggleLike(rec, activeRelease.release_id)}
                      aria-label={t.likeTrack || 'Like'}
                      className={`p-1.5 rounded-lg transition-colors ${
                        isLiked ? 'text-rose-400' : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      <Heart size={14} fill={isLiked ? 'currentColor' : 'none'} />
                    </button>
                    {playlists[0] && (
                      <button
                        type="button"
                        onClick={() => addToPlaylist(playlists[0].playlist_id, rec.recording_id, activeRelease.release_id)}
                        title={t.addToPlaylist || 'Add to playlist'}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-white"
                      >
                        <ListPlus size={14} />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setFixRecording(rec);
                        setFixModalOpen(true);
                      }}
                      title={t.editTrackMetadata || 'Edit track metadata'}
                      className="p-1.5 rounded-lg text-slate-400 hover:text-white"
                    >
                      <SlidersHorizontal size={13} />
                    </button>
                    {rec.track_id && (
                      <button
                        type="button"
                        onClick={() => handleExportTrack(rec)}
                        title={t.exportFile || 'Export'}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-white"
                      >
                        <Download size={14} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Local Offline Library Panels: Offline / Liked / Playlists */}
      {hydrated && <MusicLibraryPanels labels={t} />}

      <MusicOfflineQueueDrawer
        open={queueDrawerOpen}
        onClose={() => setQueueDrawerOpen(false)}
        labels={t}
      />

      <MusicMetadataFixModal
        open={fixModalOpen}
        onClose={() => setFixModalOpen(false)}
        release={activeRelease}
        recording={fixRecording}
        labels={t}
      />
    </div>
  );
};
