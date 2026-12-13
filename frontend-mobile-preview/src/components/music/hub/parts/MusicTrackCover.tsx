import React from 'react';
import type { Song } from '../../../../types/musicCatalog';
import { selectTrackArtCandidates } from '../../../../services/musicCoverArt';
import { useMusicEditionCover, useMusicPlayerCover } from '../../../../hooks/useMusicEditionCover';
import type { MusicQueueEntry } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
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
  const locale = useAppStore(s => s.settings.language);
  const candidates = song.artOwner || song.catalogOccurrence
    ? selectTrackArtCandidates({ ref: song.ref, edition: song.album }, [{ path: song.art?.path, owner: song.artOwner }])
    : [song.art?.role === 'cover' ? song.art.path : null];
  return useMusicEditionCover({
    identity: JSON.stringify([song.ref.provider, song.ref.id, song.version_tag]),
    edition: song.album, candidates, locale, localOnly,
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
