import React, { useEffect, useRef, useState } from 'react';
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  WifiOff,
  Radio,
  X,
  Disc3,
  Info,
} from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useMusicStore } from '../../store/useMusicStore';
import { getAudioBlob, getCoverBlob } from '../../services/musicOfflineDb';
import { getCoverUrl, getStreamAudioUrl } from '../../services/musicApi';
import { translations } from '../../i18n/translations';
import { registerMusicSafetyCleanup } from '../../services/musicSafetySession';
import { MusicTelemetryBadge } from './MusicTelemetryBadge';

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('data_url_failed'));
    };
    reader.onerror = () => reject(reader.error || new Error('data_url_failed'));
    reader.readAsDataURL(blob);
  });
}

export const MusicAudioEngine: React.FC = () => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR');
  const currentView = useAppStore((s) => s.currentView);
  const t = translations[language]?.musicLab || translations['pt-BR']?.musicLab || {};

  const {
    currentRecordingId,
    recordings,
    releases,
    offlineIndex,
    isPlaying,
    playbackSource,
    activeTelemetry,
    setPlaying,
    playNext,
    playPrevious,
  } = useMusicStore();

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [audioSrc, setAudioSrc] = useState<string | null>(null);
  const [coverSrc, setCoverSrc] = useState<string | null>(null);
  const [lockscreenArtworkSrc, setLockscreenArtworkSrc] = useState<string | null>(null);
  const [lockscreenArtworkMime, setLockscreenArtworkMime] = useState<string>('image/jpeg');
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(0.9);
  const [muted, setMuted] = useState(false);
  const [showTelemetry, setShowTelemetry] = useState(false);

  const recording = currentRecordingId ? recordings[currentRecordingId] : null;
  const offlineEntry = currentRecordingId ? offlineIndex[currentRecordingId] : null;
  const release =
    (offlineEntry?.release_id ? releases[offlineEntry.release_id] : null) ||
    Object.values(releases).find((rel) =>
      rel.tracks.some((tr) => tr.recording_id === currentRecordingId),
    ) ||
    null;

  useEffect(() => {
    let cancelled = false;
    let createdAudioUrl: string | null = null;
    let createdCoverUrl: string | null = null;

    async function loadSources() {
      if (!currentRecordingId) {
        setAudioSrc(null);
        setCoverSrc(null);
        setLockscreenArtworkSrc(null);
        return;
      }

      if (offlineEntry) {
        const storedAudio = await getAudioBlob(offlineEntry.blob_key).catch(() => undefined);
        if (!cancelled && storedAudio?.blob) {
          createdAudioUrl = URL.createObjectURL(storedAudio.blob);
          setAudioSrc(createdAudioUrl);
        }
        if (offlineEntry.cover_blob_key) {
          const storedCover = await getCoverBlob(offlineEntry.cover_blob_key).catch(() => undefined);
          if (!cancelled && storedCover?.blob) {
            createdCoverUrl = URL.createObjectURL(storedCover.blob);
            setCoverSrc(createdCoverUrl);
            setLockscreenArtworkMime(storedCover.mime_type || 'image/jpeg');
            // iOS lockscreen MediaSession requires a data: URL when offline (blob: URLs are ignored)
            blobToDataUrl(storedCover.blob)
              .then((dataUrl) => {
                if (!cancelled) setLockscreenArtworkSrc(dataUrl);
              })
              .catch(() => undefined);
          }
        } else if (release?.cover_art?.cover_id) {
          const url = getCoverUrl(release.cover_art.cover_id);
          setCoverSrc(url);
          setLockscreenArtworkSrc(url);
          setLockscreenArtworkMime(release.cover_art.mime_type || 'image/jpeg');
        } else {
          setCoverSrc(null);
          setLockscreenArtworkSrc(null);
        }
        return;
      }

      const streamKey = recording?.track_id || recording?.source_ref?.external_id || currentRecordingId;
      if (!cancelled) {
        setAudioSrc(getStreamAudioUrl(streamKey));
        if (release?.cover_art?.cover_id) {
          const url = getCoverUrl(release.cover_art.cover_id);
          setCoverSrc(url);
          setLockscreenArtworkSrc(url);
          setLockscreenArtworkMime(release.cover_art.mime_type || 'image/jpeg');
        } else {
          setCoverSrc(null);
          setLockscreenArtworkSrc(null);
        }
      }
    }

    loadSources();

    return () => {
      cancelled = true;
      if (createdAudioUrl) URL.revokeObjectURL(createdAudioUrl);
      if (createdCoverUrl) URL.revokeObjectURL(createdCoverUrl);
    };
  }, [currentRecordingId, offlineEntry?.blob_key, offlineEntry?.cover_blob_key, recording?.track_id, recording?.source_ref?.external_id, release?.cover_art?.cover_id, release?.cover_art?.mime_type]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el || !audioSrc) return;
    el.volume = muted ? 0 : volume;
    if (isPlaying) {
      el.play().catch(() => setPlaying(false));
    } else {
      el.pause();
    }
  }, [audioSrc, isPlaying, volume, muted, setPlaying]);

  // Wire MediaSession API for iOS/Android lockscreen with resolved artist, album, and offline-safe artwork
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !recording) return;
    try {
      const mainArtists =
        recording.track_artists.length > 0
          ? recording.track_artists
          : release?.album_artist
            ? [release.album_artist]
            : [];
      const artistText = [
        mainArtists.join(', '),
        recording.featuring_artists.length ? `feat. ${recording.featuring_artists.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join(' ');
      navigator.mediaSession.metadata = new MediaMetadata({
        title: recording.version_tag ? `${recording.title} (${recording.version_tag})` : recording.title,
        artist: artistText || release?.album_artist || '',
        album: release?.album_title || '',
        artwork: lockscreenArtworkSrc
          ? [{ src: lockscreenArtworkSrc, sizes: '512x512', type: lockscreenArtworkMime }]
          : [],
      });
      navigator.mediaSession.setActionHandler('play', () => setPlaying(true));
      navigator.mediaSession.setActionHandler('pause', () => setPlaying(false));
      navigator.mediaSession.setActionHandler('nexttrack', () => playNext());
      navigator.mediaSession.setActionHandler('previoustrack', () => playPrevious());
    } catch {
      // Ignore unsupported MediaSession handlers
    }
  }, [recording, release?.album_title, release?.album_artist, lockscreenArtworkSrc, lockscreenArtworkMime, setPlaying, playNext, playPrevious]);

  // Publish --music-dock-height & register Safe Mode audio cleanup (§10.2 & §4.3)
  useEffect(() => {
    const unregister = registerMusicSafetyCleanup(() => {
      const el = audioRef.current;
      if (el) {
        el.pause();
        el.removeAttribute('src');
        el.load();
      }
    });
    return unregister;
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    const visible = Boolean(currentRecordingId && currentView !== 'shorts');
    root.style.setProperty('--music-dock-height', visible ? '68px' : '0px');
    root.style.setProperty(
      '--music-bottom-offset',
      'calc(var(--music-nav-height, 0px) + var(--music-dock-height, 0px))',
    );
    return () => {
      root.style.setProperty('--music-dock-height', '0px');
    };
  }, [currentRecordingId, currentView]);

  if (!currentRecordingId || currentView === 'shorts') {
    return (
      <audio
        ref={audioRef}
        src={audioSrc || undefined}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
        onEnded={() => playNext()}
        className="hidden"
      />
    );
  }

  const displayTitle = recording
    ? recording.version_tag
      ? `${recording.title} (${recording.version_tag})`
      : recording.title
    : currentRecordingId;
  const displayArtist = recording
    ? [
        (recording.track_artists.length ? recording.track_artists : release?.album_artist ? [release.album_artist] : []).join(', '),
        recording.featuring_artists.length ? `feat. ${recording.featuring_artists.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join(' ')
    : '';

  return (
    <div
      role="region"
      aria-label={t.playerRegionLabel || 'Music player'}
      className="music-player fixed inset-x-0 z-40 border-t border-white/10 bg-slate-950/92 backdrop-blur-xl px-3 sm:px-6 py-2.5 shadow-2xl"
      style={{ bottom: 'var(--music-nav-height, 0px)' }}
    >
      <audio
        ref={audioRef}
        src={audioSrc || undefined}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
        onEnded={() => playNext()}
        className="hidden"
      />

      {showTelemetry && activeTelemetry && (
        <div className="max-w-md ml-auto mb-2.5">
          <MusicTelemetryBadge telemetry={activeTelemetry} labels={t} />
        </div>
      )}

      <div className="max-w-7xl mx-auto flex flex-col sm:flex-row items-center gap-3">
        <div className="flex items-center gap-3 w-full sm:w-1/3 min-w-0">
          <div className="w-11 h-11 rounded-xl overflow-hidden bg-slate-800 border border-white/10 shrink-0 flex items-center justify-center">
            {coverSrc ? (
              <img src={coverSrc} alt={displayTitle} className="w-full h-full object-cover" />
            ) : (
              <Disc3 size={20} className="text-slate-400" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-white truncate">{displayTitle}</p>
            <div className="flex items-center gap-2 text-xs text-slate-400 truncate">
              <span className="truncate">{displayArtist}</span>
              <span className="inline-flex items-center gap-1 shrink-0 rounded-full px-1.5 py-0.5 text-[10px] bg-white/10 text-slate-200">
                {playbackSource === 'offline_blob' ? (
                  <>
                    <WifiOff size={10} className="text-emerald-400" />
                    {t.badgeOffline || 'Offline'}
                  </>
                ) : (
                  <>
                    <Radio size={10} className="text-sky-400" />
                    {t.badgeStreaming || 'Streaming'}
                  </>
                )}
              </span>
            </div>
          </div>
        </div>

        <div className="flex flex-col items-center gap-1.5 w-full sm:w-1/3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={playPrevious}
              aria-label={t.prevTrack || 'Previous track'}
              className="p-1.5 rounded-full text-slate-300 hover:text-white hover:bg-white/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
            >
              <SkipBack size={18} />
            </button>
            <button
              type="button"
              onClick={() => setPlaying(!isPlaying)}
              aria-label={isPlaying ? t.pause || 'Pause' : t.play || 'Play'}
              className="w-9 h-9 rounded-full bg-white text-slate-950 hover:scale-105 active:scale-95 transition-transform flex items-center justify-center shadow-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
            >
              {isPlaying ? <Pause size={18} /> : <Play size={18} className="ml-0.5" />}
            </button>
            <button
              type="button"
              onClick={playNext}
              aria-label={t.nextTrack || 'Next track'}
              className="p-1.5 rounded-full text-slate-300 hover:text-white hover:bg-white/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
            >
              <SkipForward size={18} />
            </button>
          </div>

          <div className="flex items-center gap-2 w-full">
            <span className="text-[11px] tabular-nums text-slate-400 w-9 text-right">
              {formatTime(currentTime)}
            </span>
            <input
              type="range"
              min={0}
              max={duration || 100}
              step={0.5}
              value={Math.min(currentTime, duration || 100)}
              onChange={(e) => {
                const next = Number(e.target.value);
                setCurrentTime(next);
                if (audioRef.current) audioRef.current.currentTime = next;
              }}
              aria-label={t.seekPosition || 'Seek position'}
              className="flex-1 h-1.5 accent-brand-500 cursor-pointer rounded-full"
            />
            <span className="text-[11px] tabular-nums text-slate-400 w-9">
              {formatTime(duration)}
            </span>
          </div>
        </div>

        <div className="hidden sm:flex items-center justify-end gap-2.5 w-1/3">
          {activeTelemetry && (
            <button
              type="button"
              onClick={() => setShowTelemetry((v) => !v)}
              aria-label={t.toggleTelemetry || 'Audio telemetry'}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs bg-white/10 hover:bg-white/15 text-slate-200 transition-colors"
            >
              <Info size={13} />
              <span>{activeTelemetry.saved_file?.codec?.toUpperCase() || activeTelemetry.source.codec?.toUpperCase() || 'AUDIO'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setMuted((m) => !m)}
            aria-label={muted ? t.unmute || 'Unmute' : t.mute || 'Mute'}
            className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-white/10 transition-colors"
          >
            {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
          </button>
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={muted ? 0 : volume}
            onChange={(e) => {
              setMuted(false);
              setVolume(Number(e.target.value));
            }}
            aria-label={t.volume || 'Volume'}
            className="w-20 h-1.5 accent-brand-500 cursor-pointer"
          />
          <button
            type="button"
            onClick={() => {
              setPlaying(false);
              useMusicStore.setState({ currentRecordingId: null, isPlaying: false });
            }}
            aria-label={t.closePlayer || 'Close player'}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 transition-colors"
          >
            <X size={16} />
          </button>
        </div>
      </div>
    </div>
  );
};
