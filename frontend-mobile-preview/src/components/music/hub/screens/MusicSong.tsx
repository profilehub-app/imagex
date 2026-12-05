import React, { useEffect, useMemo, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { translations } from '../../../../i18n/translations';
import { findLocalRecordingIdForSong } from '../../../../services/musicActions';
import { getCatalogSong, MusicCatalogApiError } from '../../../../services/musicCatalogApi';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicPlayerStore } from '../../../../store/useMusicPlayerStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { refKey, type Song } from '../../../../types/musicCatalog';
import type { MusicRouteState } from '../../../../types/musicHub';
import { MusicPlayButton } from '../parts/MusicActionButton';
import { MusicHero } from '../parts/MusicHero';
import { MusicScreenState } from '../parts/MusicScreenState';

interface MusicSongProps {
  songRef: Song['ref'];
  initialSong?: Song;
  isOfflineShell: boolean;
  safeModeLocked: boolean;
  onNavigate: (next: MusicRouteState) => void;
  onBack: () => void;
  onPlaySong: (song: Song) => void;
  onOpenSongMenu: (song: Song) => void;
  onAtmosphericColor: (hex: string | null) => void;
  onLanAuthRequired: () => void;
}

export const MusicSong: React.FC<MusicSongProps> = ({
  songRef,
  initialSong,
  isOfflineShell,
  safeModeLocked,
  onNavigate,
  onBack,
  onPlaySong,
  onOpenSongMenu,
  onAtmosphericColor,
  onLanAuthRequired,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const { id, provider } = songRef;
  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const offlineOnly = isOfflineShell || offlineModeManual;
  const hydrating = useMusicStore((s) => s.hydrating);
  const recordings = useMusicStore((s) => s.recordings);
  const aliases = useMusicStore((s) => s.entityAliases);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const status = useMusicPlayerStore((s) => s.status);
  const setPlaying = useMusicPlayerStore((s) => s.setPlaying);
  const [catalogSong, setCatalogSong] = useState<Song>();
  const [requestError, setRequestError] = useState<'not_found' | 'error'>();
  const [retry, setRetry] = useState(0);

  const fetchCatalogSong = Boolean(id && provider !== 'device' && !initialSong && !safeModeLocked && !offlineOnly);
  useEffect(() => {
    if (!fetchCatalogSong) return;
    const controller = new AbortController();
    void getCatalogSong(provider, id, {
      locale: language,
      market: language === 'pt-BR' ? 'BR' : 'US',
      signal: controller.signal,
    }).then(({ data }) => {
      if (controller.signal.aborted) return;
      if (data?.ref?.kind === 'song' && data.ref.id === id && data.ref.provider === provider) setCatalogSong(data);
      else setRequestError('not_found');
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof MusicCatalogApiError) {
        if (error.requiresLanPairing) onLanAuthRequired();
        if (error.status === 404 || error.status === 409) {
          setRequestError('not_found');
          return;
        }
      }
      setRequestError('error');
    });
    return () => controller.abort();
  }, [fetchCatalogSong, id, language, onLanAuthRequired, provider, retry]);

  const localRecordingId = useMemo(() => findLocalRecordingIdForSong({ ref: songRef }, recordings, aliases)
    ?? (provider === 'device' ? id : `rec:${provider}:${id}`), [aliases, id, provider, recordings, songRef]);
  const localRecording = recordings[localRecordingId];
  const downloaded = offlineIndex[localRecordingId];
  const deviceSong = useMemo<Song | undefined>(() => {
    if (!localRecording) return undefined;
    const playable = Boolean(downloaded || localRecording.track_id || localRecording.source_ref?.external_id);
    return {
      ref: { provider, kind: 'song', id },
      title: localRecording.title,
      art: localRecording.cover_url
        ? { path: localRecording.cover_url, role: 'cover', width: 544, height: 544 }
        : null,
      artists: localRecording.track_artists.map((name) => ({ name, artist: null })),
      featuring: localRecording.featuring_artists.map((name) => ({ name, artist: null })),
      version_tag: localRecording.version_tag,
      album: null,
      duration_ms: localRecording.duration_ms,
      explicit: null,
      available: playable,
      can_stream: playable,
      can_save_offline: playable && !downloaded,
      can_export: Boolean(localRecording.track_id),
    };
  }, [downloaded, id, localRecording, provider]);

  const song = safeModeLocked ? undefined : initialSong ?? catalogSong ?? deviceSong;
  const resolvedRecordingId = useMemo(
    () => song ? findLocalRecordingIdForSong(song, recordings, aliases) : null,
    [aliases, recordings, song],
  );
  if (!song) {
    if ((fetchCatalogSong && !requestError) || (!safeModeLocked && hydrating)) {
      return <MusicScreenState variant="loading" title={t.loading} />;
    }
    const variant = requestError || (offlineOnly ? 'offline' : 'not_found');
    const [title, description] = {
      error: [t.states.errorTitle, t.states.errorDesc],
      offline: [t.states.offlineTitle, t.states.offlineDesc],
      not_found: [t.states.notFoundTitle, t.states.notFoundDesc],
    }[variant];
    return (
      <MusicScreenState
        variant={variant}
        title={title}
        description={description}
        actionLabel={variant === 'error' ? t.retry : t.back}
        onAction={variant === 'error' ? () => {
          setRequestError(undefined);
          setRetry((value) => value + 1);
        } : onBack}
        secondaryActionLabel={variant === 'error' ? t.back : undefined}
        onSecondaryAction={onBack}
      />
    );
  }

  const isCurrent = currentEntry?.kind === 'song' && Boolean(
    (currentEntry.ref && refKey(currentEntry.ref) === refKey(song.ref))
      || (resolvedRecordingId && resolvedRecordingId === currentEntry.recording_id),
  );
  const isPlaying = isCurrent && status === 'playing';
  const canPlay = song.available && (offlineOnly
    ? Boolean(resolvedRecordingId && offlineIndex[resolvedRecordingId])
    : song.can_stream);
  const handlePlay = () => {
    if (isCurrent && (status === 'playing' || status === 'paused')) setPlaying(!isPlaying);
    else onPlaySong(song);
  };
  const title = song.version_tag ? `${song.title} (${song.version_tag})` : song.title;
  const seconds = song.duration_ms === null ? null : Math.floor(song.duration_ms / 1000);
  const duration = seconds === null ? null : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  const navigateToCredit = (credit: NonNullable<Song['artists'][number]['artist']>) => {
    onNavigate({
      screen: 'artist',
      scope: credit.provider === 'device' ? 'device' : 'remote',
      provider: credit.provider === 'device' ? undefined : credit.provider,
      id: credit.id,
    });
  };

  return (
    <div className="music-collection-screen space-y-5 pb-6">
      <MusicHero
        eyebrow={t.discovery.kindLabels.song}
        title={title}
        subtitle={song.artists.length > 0 && (
          <div className="flex flex-wrap items-center justify-center gap-2 sm:justify-start">
            {[...song.artists, ...song.featuring].map(({ name, artist }, index) => artist ? (
              <button key={`${name}:${index}`} type="button" onClick={() => navigateToCredit(artist)}
                className="font-bold text-[var(--tl-text-primary,#f1f5f9)] hover:underline">
                {name}
              </button>
            ) : <span key={`${name}:${index}`}>{name}</span>)}
          </div>
        )}
        metaLine={duration && <span className="font-mono tabular-nums">{duration}</span>}
        covers={song.art?.path ? [song.art.path] : []}
        playLabel={t.discovery.menu.playNow}
        pauseLabel={t.player.pause}
        isPlaying={isPlaying}
        backLabel={t.back}
        onBack={onBack}
        onPlay={canPlay ? handlePlay : undefined}
        onAtmosphericColor={onAtmosphericColor}
        actions={(
          <div className="flex flex-wrap items-center gap-2.5">
            <MusicPlayButton
              onClick={handlePlay}
              disabled={!canPlay}
              aria-label={isPlaying ? t.player.pause : t.discovery.menu.playNow}
              aria-pressed={isPlaying}
              className="w-11 h-11 disabled:opacity-45"
              iconSize={22}
            />
            <button
              type="button"
              onClick={() => onOpenSongMenu(song)}
              aria-label={t.moreOptions}
              className="music-tier1 w-11 h-11 inline-flex items-center justify-center rounded-full border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)]"
            >
              <MoreHorizontal size={20} />
            </button>
          </div>
        )}
      />
    </div>
  );
};
