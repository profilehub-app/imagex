import { MusicSafeImage } from './hub/parts/MusicSafeImage';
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
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../store/useContentSafetyStore';
import { runMusicSafetyTeardown, unlockMusicSafetySession } from '../../services/musicSafetySession';
import { useMusicStore } from '../../store/useMusicStore';
import { translations } from '../../i18n/translations';
import {
  autoResolveReleaseCoverApi,
  exportTrackBlob,
  getCoverUrl,
  getTrackAudioUrl,
  isYoutubePlaylistUrl,
  listReleasesApi,
  listSavedCatalogPlaylists,
  isMusicAccessDenied,
  musicAccessChanged,
  pairLanDevice,
  previewYoutubePlaylist,
  saveYoutubeOffline,
} from '../../services/musicApi';
import type {
  MusicRecording,
  MusicReleaseEdition,
  MusicReleaseTrack,
  QualityProfile,
  StoredCoverBlob,
} from '../../types/musicLab';
import { MusicLibraryPanels } from './MusicLibraryPanels';
import { MusicOfflineQueueDrawer } from './MusicOfflineQueueDrawer';
import { MusicMetadataFixModal } from './MusicMetadataFixModal';
import { MusicHubShell } from './hub/MusicHubShell';
import { getAppShellOfflineReadiness } from '../../services/appShellSw';
import { getCoverBlob } from '../../services/musicOfflineDb';
import { reconcileReleaseTracksWithPreview } from '../../services/musicReleaseMerge';

function formatDuration(ms: number | null): string {
  if (!ms || ms <= 0) return '--:--';
  const totalSec = Math.round(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function splitArtistString(rawArtist: string, fallbackArtist = ''): {
  trackArtists: string[];
  featuringArtists: string[];
} {
  const clean = (rawArtist || '').trim();
  if (!clean) {
    const fb = fallbackArtist.trim();
    return { trackArtists: fb ? [fb] : [], featuringArtists: [] };
  }
  const match = clean.match(/^(.*?)\s+(?:feat\.?|ft\.?|featuring)\s+(.+)$/i);
  if (match) {
    const main = match[1].trim();
    const feat = match[2].trim();
    return {
      trackArtists: main ? [main] : [],
      featuringArtists: feat ? [feat] : [],
    };
  }
  return { trackArtists: [clean], featuringArtists: [] };
}

function cleanAlbumPrefix(title: string): string {
  return (title || '').replace(/^Album\s*-\s*/i, '').trim() || title;
}

async function fetchReleaseCoverBlob(
  release: MusicReleaseEdition | null,
): Promise<{ coverKey: string; coverBlob: StoredCoverBlob } | null> {
  if (!release?.cover_art?.cover_id) return null;
  try {
    const res = await fetch(getCoverUrl(release.cover_art.cover_id), {
      credentials: 'same-origin',
    });
    if (!res.ok) return null;
    const blob = await res.blob();
    const coverKey = `cover:${release.cover_art.cover_id}`;
    return {
      coverKey,
      coverBlob: {
        cover_key: coverKey,
        blob,
        mime_type: release.cover_art.mime_type || blob.type || 'image/jpeg',
        width: release.cover_art.width || 600,
        height: release.cover_art.height || 600,
      },
    };
  } catch {
    return null;
  }
}

export interface MusicLabViewProps {
  onOpenMobileMenu?: () => void;
}

export const MusicLabView: React.FC<MusicLabViewProps> = ({ onOpenMobileMenu }) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR');
  const t = translations[language]?.musicLab || translations['pt-BR']?.musicLab || {};

  const {
    hydrated,
    hydrationError,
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
    cacheReleaseCoverOffline,
    toggleLike,
    addToPlaylist,
    setOfflineJobState,
    clearOfflineJob,
    commitOfflineTrack,
    playRecording,
  } = useMusicStore();

  const [selectedReleaseId, setSelectedReleaseId] = useState<string | null>(null);
  const [queueDrawerOpen, setQueueDrawerOpen] = useState(false);
  const [fixModalOpen, setFixModalOpen] = useState(false);
  const [fixRecording, setFixRecording] = useState<MusicRecording | null>(null);
  const [youtubeUrl, setYoutubeUrl] = useState('');
  const [actionStatus, setActionStatus] = useState<string | null>(null);
  const [savingBusy, setSavingBusy] = useState(false);
  const [offlineBanner, setOfflineBanner] = useState(false);
  const [lanPairRequired, setLanPairRequired] = useState(false);
  const [lanTokenInput, setLanTokenInput] = useState('');
  const [lanPairError, setLanPairError] = useState<string | null>(null);
  const swReadiness = getAppShellOfflineReadiness();
  const [activeCoverSrc, setActiveCoverSrc] = useState<string | null>(null);
  const [resolvingCover, setResolvingCover] = useState(false);
  const autoCoverAttemptedRef = React.useRef<Set<string>>(new Set());
  const previewReconcileRef = React.useRef<Set<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    const onAccessChanged = (event: Event) => {
      if ((event as CustomEvent).detail === 'denied') runMusicSafetyTeardown();
    };
    window.addEventListener(musicAccessChanged, onAccessChanged);
    async function initAndSync() {
      const denied = isMusicAccessDenied();
      if (!denied) await hydrateOfflineLibrary();
      if (cancelled) return;
      try {
        const res = await listReleasesApi();
        if (cancelled) return;
        if (denied && !selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) {
          unlockMusicSafetySession();
          await hydrateOfflineLibrary();
        }
        void listSavedCatalogPlaylists().then(async ({ playlists: shared }) => {
          for (const snapshot of shared || []) {
            if (cancelled || selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) return;
            await useMusicStore.getState().adoptSharedCatalogPlaylist(snapshot);
          }
        }).catch(() => undefined);
        setOfflineBanner(false);
        for (const rel of res.releases || []) {
          await upsertReleaseLocal(rel);
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof Error && err.message === 'lan_token_required') {
          setLanPairRequired(true);
        } else {
          setOfflineBanner(true);
        }
      }
    }
    initAndSync();
    return () => {
      cancelled = true;
      window.removeEventListener(musicAccessChanged, onAccessChanged);
    };
  }, [hydrateOfflineLibrary, upsertReleaseLocal]);

  const releaseList = Object.values(releases);
  const activeRelease: MusicReleaseEdition | null =
    (selectedReleaseId ? releases[selectedReleaseId] : null) || releaseList[0] || null;

  // Load album cover from IndexedDB first (works 100% offline), falling back to backend URL when online
  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    async function resolveCoverDisplay() {
      if (!activeRelease?.cover_art?.cover_id) {
        setActiveCoverSrc(null);
        return;
      }
      const coverKey = `cover:${activeRelease.cover_art.cover_id}`;
      const stored = await getCoverBlob(coverKey).catch(() => undefined);
      if (!cancelled && stored?.blob) {
        objectUrl = URL.createObjectURL(stored.blob);
        setActiveCoverSrc(objectUrl);
        return;
      }
      if (!cancelled) {
        setActiveCoverSrc(getCoverUrl(activeRelease.cover_art.cover_id));
        // Cache into IndexedDB in background when online so it stays visible offline
        if (!offlineBanner && !lanPairRequired) {
          cacheReleaseCoverOffline(activeRelease.release_id, activeRelease.cover_art);
        }
      }
    }
    resolveCoverDisplay();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [activeRelease?.release_id, activeRelease?.cover_art?.cover_id, offlineBanner, lanPairRequired, cacheReleaseCoverOffline]);

  // If a local-release:* edition had tracks wiped or needs order alignment, reconcile via preview (zero audio downloads)
  useEffect(() => {
    if (
      !activeRelease ||
      !activeRelease.release_id.startsWith('local-release:') ||
      offlineBanner ||
      lanPairRequired ||
      previewReconcileRef.current.has(activeRelease.release_id)
    ) {
      return;
    }
    const needsReconcile =
      activeRelease.tracks.length === 0 ||
      (activeRelease.total_tracks !== null && activeRelease.tracks.length < activeRelease.total_tracks);
    if (!needsReconcile) return;

    previewReconcileRef.current.add(activeRelease.release_id);
    const listId = activeRelease.release_id.slice('local-release:'.length);
    previewYoutubePlaylist(`https://music.youtube.com/playlist?list=${listId}`)
      .then(async (preview) => {
        const aligned = reconcileReleaseTracksWithPreview(
          activeRelease,
          preview.items,
          offlineIndex,
          recordings,
        );
        if (aligned.length > 0) {
          await upsertReleaseLocal({
            ...activeRelease,
            tracks: aligned,
            total_tracks: activeRelease.total_tracks ?? aligned.length,
          });
        }
      })
      .catch(() => undefined);
  }, [activeRelease, offlineBanner, lanPairRequired, offlineIndex, recordings, upsertReleaseLocal]);

    // Automatically resolve official edition cover once when online if activeRelease has no cover yet
  useEffect(() => {
    if (
      !activeRelease ||
      activeRelease.cover_art ||
      offlineBanner ||
      lanPairRequired ||
      autoCoverAttemptedRef.current.has(activeRelease.release_id)
    ) {
      return;
    }
    autoCoverAttemptedRef.current.add(activeRelease.release_id);
    setResolvingCover(true);
    autoResolveReleaseCoverApi(activeRelease.release_id, {
      album_title: activeRelease.album_title,
      album_artist: activeRelease.album_artist,
      track_count: activeRelease.total_tracks || activeRelease.tracks.length || null,
      allow_itunes_fallback: true,
    })
      .then(async (updated) => {
        const merged: MusicReleaseEdition = {
          ...activeRelease,
          cover_art: updated.cover_art,
          verification_status: updated.cover_art ? 'verified' : activeRelease.verification_status,
        };
        await upsertReleaseLocal(merged);
        if (updated.cover_art) {
          await cacheReleaseCoverOffline(merged.release_id, updated.cover_art);
        }
      })
      .catch(() => undefined)
      .finally(() => setResolvingCover(false));
  }, [activeRelease?.release_id, activeRelease?.cover_art, offlineBanner, lanPairRequired, upsertReleaseLocal, cacheReleaseCoverOffline]);

  const activeJobsCount = Object.values(offlineJobs).filter(
    (j) => j.state !== 'idle' && j.state !== 'available_offline',
  ).length;

  /**
   * Save a single YouTube video URL offline into IndexedDB (preserving real artist,
   * duration, release link, and cover blob when available).
   */
  const downloadSingleTrackOffline = async (
    videoUrl: string,
    opts: {
      jobKey: string;
      releaseId?: string | null;
      fallbackArtist?: string;
      coverBundle?: { coverKey: string; coverBlob: StoredCoverBlob } | null;
    },
  ): Promise<MusicRecording> => {
    const { jobKey, releaseId = null, fallbackArtist = '', coverBundle = null } = opts;
    setOfflineJobState(jobKey, 'downloading', {
      releaseId,
      qualityProfile: preferredQuality,
      progress: 25,
    });

    const saved = await saveYoutubeOffline(videoUrl, preferredQuality);
    setOfflineJobState(jobKey, 'persisting_client', {
      releaseId,
      qualityProfile: preferredQuality,
      progress: 80,
    });

    const audioRes = await fetch(getTrackAudioUrl(saved.id), { credentials: 'same-origin' });
    if (!audioRes.ok) {
      throw new Error(`audio_fetch_${audioRes.status}`);
    }
    const blob = await audioRes.blob();
    const { trackArtists, featuringArtists } = splitArtistString(
      saved.artist || saved.album_artist,
      fallbackArtist,
    );

    const recording: MusicRecording = {
      recording_id: saved.id,
      track_id: saved.id,
      title: saved.title,
      version_tag: null,
      recording_type: 'studio',
      track_artists: trackArtists,
      featuring_artists: featuringArtists,
      duration_ms: saved.duration_ms ?? null,
      recording_year:
        saved.release_date && /^\d{4}/.test(saved.release_date)
          ? Number(saved.release_date.slice(0, 4))
          : null,
      isrc: null,
      source_ref: { provider: 'youtube', external_id: null, source_url: videoUrl },
      manual_override_fields: [],
    };

    await commitOfflineTrack(
      {
        recording_id: saved.id,
        release_id: releaseId,
        quality_profile: preferredQuality,
        blob_key: `audio:${saved.id}`,
        cover_blob_key: coverBundle ? coverBundle.coverKey : null,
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
      coverBundle ? coverBundle.coverBlob : null,
      recording,
    );

    // Always clean up temporary placeholder job key so it never stays stuck in "Saving offline..."
    if (jobKey !== saved.id) {
      clearOfflineJob(jobKey);
    }
    return recording;
  };

  const handleSaveYoutubeOffline = async (e: React.FormEvent) => {
    e.preventDefault();
    const url = youtubeUrl.trim();
    if (!url || savingBusy) return;
    setActionStatus(null);
    setSavingBusy(true);

    try {
      // Album / Playlist flow (e.g. https://music.youtube.com/playlist?list=OLAK5uy_...)
      if (isYoutubePlaylistUrl(url)) {
        const preview = await previewYoutubePlaylist(url);
        const albumTitle = cleanAlbumPrefix(preview.title || 'Album');
        const releaseId = `local-release:${preview.playlist_id}`;
        const existingRelease = releases[releaseId] || null;
        const firstChannel = preview.items.find((it) => it.channel_name)?.channel_name || '';
        const albumArtist =
          existingRelease?.album_artist ||
          firstChannel.replace(/\s*-\s*Topic$/i, '').trim() ||
          'Unknown Artist';

        // Build initial ordered tracklist (1..N) immediately so all tracks appear in order
        const initialTracks: MusicReleaseTrack[] = preview.items.map((item, idx) => {
          const recId = `yt-vid:${item.video_id}`;
          const { trackArtists, featuringArtists } = splitArtistString(
            item.channel_name.replace(/\s*-\s*Topic$/i, '').trim(),
            albumArtist,
          );
          return {
            release_id: releaseId,
            recording_id: recId,
            disc_number: 1,
            track_number: idx + 1,
            recording: {
              recording_id: recId,
              track_id: null,
              title: item.video_title || `Track ${idx + 1}`,
              version_tag: null,
              recording_type: 'studio',
              track_artists: trackArtists,
              featuring_artists: featuringArtists,
              duration_ms: null,
              recording_year: null,
              isrc: null,
              source_ref: {
                provider: 'youtube',
                external_id: item.video_id,
                source_url: `https://www.youtube.com/watch?v=${item.video_id}`,
              },
              manual_override_fields: [],
            },
          };
        });

        let workingRelease: MusicReleaseEdition = {
          release_id: releaseId,
          album_title: existingRelease?.album_title || albumTitle,
          edition_label: existingRelease?.edition_label ?? null,
          album_artist: albumArtist,
          release_year: existingRelease?.release_year ?? null,
          release_date: existingRelease?.release_date ?? null,
          total_tracks: initialTracks.length,
          total_discs: 1,
          cover_art: existingRelease?.cover_art ?? null,
          match_confidence: existingRelease?.match_confidence ?? 0,
          verification_status: existingRelease?.verification_status ?? 'unmatched',
          manual_override_fields: existingRelease?.manual_override_fields ?? [],
          tracks: initialTracks,
        };

        await upsertReleaseLocal(workingRelease);
        setSelectedReleaseId(releaseId);
        setYoutubeUrl('');

        // Queue all tracks in order
        for (const tr of initialTracks) {
          setOfflineJobState(tr.recording_id, 'queued', {
            releaseId,
            qualityProfile: preferredQuality,
            progress: 0,
          });
        }
        setQueueDrawerOpen(true);

        const coverBundle = await fetchReleaseCoverBlob(workingRelease);
        let savedCount = 0;

        // Process tracks serially in exact album order (1..N)
        for (let i = 0; i < preview.items.length; i += 1) {
          const item = preview.items[i];
          const placeholderId = `yt-vid:${item.video_id}`;
          const trackUrl = `https://www.youtube.com/watch?v=${item.video_id}`;
          try {
            const savedRec = await downloadSingleTrackOffline(trackUrl, {
              jobKey: placeholderId,
              releaseId,
              fallbackArtist: albumArtist,
              coverBundle,
            });
            savedCount += 1;

            // Update release track entry with the real saved recording_id & metadata
            const updatedTracks = workingRelease.tracks.map((tr, idx) =>
              idx === i
                ? {
                    ...tr,
                    recording_id: savedRec.recording_id,
                    recording: savedRec,
                  }
                : tr,
            );
            workingRelease = { ...workingRelease, tracks: updatedTracks };
            await upsertReleaseLocal(workingRelease);
          } catch (err) {
            setOfflineJobState(placeholderId, 'error', {
              releaseId,
              errorCode: err instanceof Error ? err.message : 'offline_failed',
              retryable: true,
            });
          }
        }

        setActionStatus(
          `${savedCount}/${preview.items.length} ${t.tracksUnit || 'tracks'} — ${t.savedOfflineSuccess || 'Saved offline.'}`,
        );
        return;
      }

      // Single video track flow
      const tempRecId = `yt:${Date.now()}`;
      setQueueDrawerOpen(true);
      try {
        await downloadSingleTrackOffline(url, { jobKey: tempRecId });
        setYoutubeUrl('');
        setActionStatus(t.savedOfflineSuccess || 'Track saved offline on this device.');
      } catch (err) {
        setOfflineJobState(tempRecId, 'error', {
          errorCode: err instanceof Error ? err.message : 'offline_failed',
          retryable: true,
        });
      }
    } catch (err) {
      setActionStatus(err instanceof Error ? err.message : 'offline_failed');
    } finally {
      setSavingBusy(false);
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

  const legacyLabContent = (
    <div className="max-w-7xl mx-auto px-2 sm:px-4 py-4 pb-10 space-y-6">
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
          <label className="inline-flex items-center gap-2 rounded-xl bg-slate-900/80 border border-white/10 px-3 py-2 text-xs text-slate-300">
            <span className="text-slate-400">{t.qualityLabel || 'Quality'}:</span>
            <select
              value={preferredQuality}
              onChange={(e) => setPreferredQuality(e.target.value as QualityProfile)}
              className="h-9 bg-transparent text-white font-semibold leading-tight focus:outline-none cursor-pointer"
            >
              {qualityOptions.map((opt) => (
                <option key={opt.id} value={opt.id} className="bg-slate-950 text-white">
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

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

      {!swReadiness.isSecureContext && (
        <div className="flex items-center gap-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 px-4 py-2.5 text-xs text-amber-200">
          <AlertTriangle size={15} className="shrink-0" />
          <span>
            {t.insecureContextNotice ||
              'To reopen the PWA offline on mobile, open via trusted LAN HTTPS (run scripts/start_music_lan_https.py on your PC).'}
          </span>
        </div>
      )}

      {lanPairRequired && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setLanPairError(null);
            try {
              await pairLanDevice(lanTokenInput.trim());
              setLanPairRequired(false);
              setLanTokenInput('');
              const res = await listReleasesApi();
              for (const rel of res.releases || []) upsertReleaseLocal(rel);
            } catch {
              setLanPairError(t.lanPairError || 'Invalid token or pairing unavailable.');
            }
          }}
          className="rounded-xl bg-brand-500/10 border border-brand-500/30 p-3.5 space-y-2.5"
        >
          <p className="text-xs font-semibold text-brand-200">{t.lanPairTitle || 'Secure Local Network (LAN) Pairing'}</p>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="password"
              value={lanTokenInput}
              onChange={(e) => setLanTokenInput(e.target.value)}
              placeholder={t.lanPairPlaceholder || 'Paste IMAGEX_MUSIC_LAN_TOKEN from your PC...'}
              className="flex-1 rounded-xl bg-slate-950 border border-white/10 px-3 py-2 text-xs text-white"
            />
            <button
              type="submit"
              className="rounded-xl bg-brand-600 hover:bg-brand-500 px-4 py-2 text-xs font-semibold text-white shrink-0"
            >
              {t.lanPairBtn || 'Pair device'}
            </button>
          </div>
          {lanPairError && <p className="text-xs text-rose-300">{lanPairError}</p>}
        </form>
      )}

      {hydrationError && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl bg-rose-500/15 border border-rose-500/30 px-4 py-3 text-xs text-rose-200">
          <div className="flex items-center gap-2">
            <AlertTriangle size={15} className="shrink-0" />
            <span>
              {t.localDbError || 'Could not open local music library on this device.'} ({hydrationError})
            </span>
          </div>
          <button
            type="button"
            onClick={() => hydrateOfflineLibrary()}
            className="rounded-lg bg-white/10 hover:bg-white/20 px-3 py-1.5 font-semibold text-white shrink-0"
          >
            {t.retry || 'Retry'}
          </button>
        </div>
      )}

      {offlineBanner && (
        <div className="flex items-center gap-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 px-4 py-2.5 text-xs text-amber-200">
          <WifiOff size={15} className="shrink-0" />
          <span>
            {t.offlineModeBanner ||
              'Offline mode: playing from local device storage (IndexedDB). Connect to the PC backend to stream or download new tracks.'}
          </span>
        </div>
      )}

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
          disabled={savingBusy}
          className="inline-flex items-center justify-center gap-2 rounded-xl bg-brand-600 hover:bg-brand-500 disabled:opacity-50 px-4 py-2 text-xs font-semibold text-white transition-colors shrink-0"
        >
          <HardDriveDownload size={15} />
          <span>{t.saveOfflineBtn || 'Save Offline'}</span>
        </button>
      </form>

      {actionStatus && <p className="text-xs text-emerald-300 px-1">{actionStatus}</p>}

      {activeRelease && (
        <section className="rounded-2xl bg-slate-900/60 border border-white/10 p-5 grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-4 space-y-4">
            {releaseList.length > 1 && (
              <select
                value={activeRelease.release_id}
                onChange={(e) => setSelectedReleaseId(e.target.value)}
                className="w-full h-9 rounded-xl bg-slate-950 border border-white/10 px-3 text-xs leading-tight text-white"
              >
                {releaseList.map((rel) => (
                  <option key={rel.release_id} value={rel.release_id}>
                    {rel.album_title} {rel.edition_label ? `(${rel.edition_label})` : ''}
                  </option>
                ))}
              </select>
            )}

            <div className="aspect-square w-full max-w-xs mx-auto lg:mx-0 rounded-2xl overflow-hidden bg-slate-950 border border-white/10 flex items-center justify-center shadow-xl">
              <MusicSafeImage
                src={activeCoverSrc}
                alt={activeRelease.album_title}
                className="w-full h-full object-cover"
                fallback={(
                  <Disc3 size={56} className={resolvingCover ? 'text-brand-400 animate-spin' : 'text-slate-600'} />
                )}
              />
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

  return (
    <MusicHubShell
      onOpenMobileMenu={onOpenMobileMenu}
      legacyContent={legacyLabContent}
      lanPairingRequired={lanPairRequired}
      onLanPaired={async () => {
        setLanPairRequired(false);
        try {
          const res = await listReleasesApi();
          if (selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) return;
          unlockMusicSafetySession();
          await hydrateOfflineLibrary();
          for (const rel of res.releases || []) await upsertReleaseLocal(rel);
        } catch {
          // Best-effort refresh after LAN pairing
        }
      }}
      onDismissLanPairing={() => setLanPairRequired(false)}
    />
  );
};
