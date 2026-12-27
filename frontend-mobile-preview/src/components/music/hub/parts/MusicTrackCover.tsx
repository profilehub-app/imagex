import React from 'react';
import type { Song } from '../../../../types/musicCatalog';
import {
  dedupeCoverCandidates,
  offlineCoverBelongsToEdition,
  selectTrackArtCandidates,
  toIdbCoverUri,
} from '../../../../services/musicCoverArt';
import { findLocalRecordingIdForSong } from '../../../../services/musicActions';
import { useMusicEditionCover, useMusicPlayerCover } from '../../../../hooks/useMusicEditionCover';
import type { MusicQueueEntry } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { MusicCoverMosaic, type MusicCoverMosaicProps } from './MusicCoverMosaic';

type Props = Omit<MusicCoverMosaicProps, 'covers' | 'alt'> & {
  song: Song;
  localOnly?: boolean;
  priority?: 'high' | 'auto';
};

function VisibleCover({
  children,
  sizeClass = 'w-full aspect-square',
  eager = false,
}: React.PropsWithChildren<{ sizeClass?: string; eager?: boolean }>) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [ready, setReady] = React.useState(() => eager || typeof IntersectionObserver === 'undefined');
  React.useEffect(() => {
    if (ready || !ref.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setReady(true);
    }, { rootMargin: '240px' });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [ready]);
  return <div ref={ref} className={sizeClass}>{ready && children}</div>;
}

export const MusicTrackCover = React.memo(function MusicTrackCover(props: Props) {
  return (
    <VisibleCover sizeClass={props.sizeClass} eager={props.priority === 'high'}>
      <TrackImage {...props} />
    </VisibleCover>
  );
});

export function useTrackCover(song: Song, localOnly?: boolean) {
  const locale = useAppStore((s) => s.settings.language);
  const offlineEntry = useMusicStore((s) => {
    const direct = s.offlineIndex[song.ref.id];
    if (direct) return direct;
    const localRecId = findLocalRecordingIdForSong(song, s.recordings, s.entityAliases);
    if (localRecId && s.offlineIndex[localRecId]) return s.offlineIndex[localRecId];
    const recPrefixed = `rec:${song.ref.provider}:${song.ref.id}`;
    if (s.offlineIndex[recPrefixed]) return s.offlineIndex[recPrefixed];
    if (song.ref.provider === 'youtube_music') {
      const ytShort = `rec:yt:${song.ref.id}`;
      if (s.offlineIndex[ytShort]) return s.offlineIndex[ytShort];
    }
    for (const off of Object.values(s.offlineIndex)) {
      if (
        off.audio_source &&
        off.audio_source.provider === song.ref.provider &&
        off.audio_source.id === song.ref.id
      ) {
        return off;
      }
    }
    return undefined;
  });
  const offlineCandidates = React.useMemo(() => {
    if (!offlineEntry) return [];
    const matchesEdition =
      !song.album ||
      offlineEntry.release_id === null ||
      (offlineEntry.release_id !== null && offlineCoverBelongsToEdition(song.album, offlineEntry));
    if (!matchesEdition) return [];
    return [
      toIdbCoverUri(offlineEntry.cover_blob_key),
      toIdbCoverUri(`track-cover:${offlineEntry.recording_id}`),
    ];
  }, [offlineEntry, song.album]);
  const ownCandidates = song.artOwner || song.catalogOccurrence
    ? selectTrackArtCandidates({ ref: song.ref, edition: song.album }, [{ path: song.art?.path, owner: song.artOwner }])
    : [song.art?.role === 'cover' ? song.art.path : null];
  const candidates = React.useMemo(
    () => dedupeCoverCandidates([...offlineCandidates, ...ownCandidates]),
    [offlineCandidates, ownCandidates],
  );
  return useMusicEditionCover({
    identity: JSON.stringify([song.ref.provider, song.ref.id, song.version_tag]),
    edition: song.album,
    candidates,
    locale,
    localOnly,
  });
}

function TrackImage({ song, localOnly, ...props }: Props) {
  const path = useTrackCover(song, localOnly);
  return <MusicCoverMosaic {...props} alt={song.title} covers={path ? [path] : []} />;
}

function QueueImage({ entry }: { entry: MusicQueueEntry }) {
  const locale = useAppStore(s => s.settings.language);
  const path = useMusicPlayerCover(entry, locale);
  return <MusicCoverMosaic covers={path ? [path] : []} alt={entry.title} roundedClass="rounded-lg" iconSize={16} />;
}

export const MusicQueueCover = React.memo(function MusicQueueCover({ entry }: { entry: MusicQueueEntry }) {
  return <VisibleCover><QueueImage entry={entry} /></VisibleCover>;
});
