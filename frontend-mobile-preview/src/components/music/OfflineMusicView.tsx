import { useEffect, useState } from 'react';
import { Play } from 'lucide-react';
import { translations } from '../../i18n/translations';
import { getCoverBlob } from '../../services/musicOfflineDb';
import { useAppStore } from '../../store/useAppStore';
import { useMusicStore } from '../../store/useMusicStore';
import { MusicCoverMosaic } from './hub/parts/MusicCoverMosaic';

function OfflineCover({ blobKey }: { blobKey?: string | null }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    setUrl(null);
    if (blobKey) void getCoverBlob(blobKey).then(record => {
      if (active && record?.blob) {
        objectUrl = URL.createObjectURL(record.blob);
        setUrl(objectUrl);
      }
    }).catch(() => undefined);
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [blobKey]);
  return <MusicCoverMosaic covers={url ? [url] : []} alt="" sizeClass="w-16 h-16" />;
}

export function OfflineMusicView({ initialRelease }: { initialRelease?: string | null }) {
  const language = useAppStore(s => s.settings.language);
  const t = translations[language].localLibrary;
  const loading = translations[language].musicHub.loading;
  const hydrated = useMusicStore(s => s.hydrated);
  const error = useMusicStore(s => s.hydrationError);
  const hydrate = useMusicStore(s => s.hydrateOfflineLibrary);
  const tracks = useMusicStore(s => s.offlineIndex);
  const releases = useMusicStore(s => s.releases);
  const playlists = useMusicStore(s => s.playlists);
  const recordings = useMusicStore(s => s.recordings);
  const play = useMusicStore(s => s.playRecording);
  const [albumId, setAlbumId] = useState(initialRelease);
  useEffect(() => { if (!hydrated) void hydrate(); }, [hydrate, hydrated]);

  const downloadedIds = Object.keys(tracks);
  const albums = Object.values(releases).map(release => {
    const ids = [...new Set(release.tracks.map(track => track.recording_id).filter(id => tracks[id]))];
    const cover = ids.map(id => tracks[id].cover_blob_key).find(Boolean)
      || (release.cover_art ? `cover:${release.cover_art.cover_id}` : `catalog-cover:${release.release_id}`);
    return { id: release.release_id, name: release.album_title, artist: release.album_artist, ids, cover };
  }).filter(album => album.ids.length > 0);
  const collections = [...albums, ...playlists.map(playlist => {
    const ids = [...playlist.entries].sort((left, right) => left.playlist_position - right.playlist_position)
      .map(entry => entry.recording_id).filter(id => tracks[id]);
    return { id: playlist.playlist_id, name: playlist.name, artist: '',
      ids, cover: ids.map(id => tracks[id].cover_blob_key).find(Boolean) };
  }).filter(playlist => playlist.ids.length > 0)];
  const selected = collections.find(collection => collection.id === albumId);
  const inAlbum = new Set(collections.flatMap(collection => collection.ids));
  const ids = selected?.ids ?? downloadedIds.filter(id => !inAlbum.has(id));

  return <section className="p-4 sm:p-6 mx-auto w-full max-w-5xl space-y-4">
    <h1 className="text-xl font-bold">{t.music}</h1>
    {error ? <div role="alert">
      <p>{t.readError}</p>
      <button type="button" className="h-10 px-3 rounded-xl border border-border bg-surface-elevated" onClick={() => void hydrate()}>{t.retry}</button>
    </div> : !hydrated ? <p role="status">{loading}</p> : downloadedIds.length === 0 ? <p>{t.emptyMusic}</p> : <>
      {selected ? <div className="flex items-center gap-3">
        <OfflineCover blobKey={selected.cover} />
        <div className="min-w-0">
          <button type="button" className="h-10 px-3 rounded-xl border border-border bg-surface-elevated" onClick={() => setAlbumId(null)}>{t.back}</button>
          <h2 className="font-bold break-all">{selected.name}</h2>
          {selected.artist && <p className="text-sm text-slate-300">{selected.artist}</p>}
        </div>
      </div> : <ul className="space-y-2">
        {collections.map(({ id, name, artist, cover, ids }) => <li key={id}>
          <button type="button" onClick={() => setAlbumId(id)} className="w-full flex items-center gap-3 p-2 rounded-xl border border-border bg-surface-elevated hover:bg-surface-hover text-left">
            <OfflineCover blobKey={cover} />
            <span className="min-w-0">
              <strong className="block truncate">{name}</strong>
              <span className="block truncate text-sm text-slate-300">{artist && `${artist} · `}{t.trackCount.replace('{count}', ids.length)}</span>
            </span>
          </button>
        </li>)}
      </ul>}
      <ol className="space-y-2">
        {ids.map((id, index) => <li key={`${id}:${index}`}>
          <button type="button" className="w-full min-h-11 inline-flex items-center gap-3 text-left rounded-xl border border-border bg-surface-elevated hover:bg-surface-hover px-3 leading-tight" onClick={() => play(id, ids, null, index)}>
            <Play size={15} className="ml-0.5 shrink-0" aria-hidden="true" />
            <span className="tabular-nums text-slate-400">{index + 1}</span>
            <span className="truncate">{recordings[id]?.title || id}</span>
          </button>
        </li>)}
      </ol>
    </>}
  </section>;
}
