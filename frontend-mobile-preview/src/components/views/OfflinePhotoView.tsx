import { useEffect, useState } from 'react';
import { Camera, Download } from 'lucide-react';
import { translations } from '../../i18n/translations';
import { useAppStore } from '../../store/useAppStore';
import { useContentSafetyStore } from '../../store/useContentSafetyStore';
import {
  listOfflinePhotoAlbums, photoObjectUrl, readOfflinePhoto, removeOfflinePhotoAlbum,
  saveOfflinePhotoAlbum, type OfflinePhotoAlbum,
} from '../../services/photoOfflineDb';
import { AppDialog } from '../common/AppDialog';
import { MusicCoverMosaic } from '../music/hub/parts/MusicCoverMosaic';

const action = 'h-10 rounded-xl px-3 inline-flex items-center justify-center gap-2 border border-border bg-surface-elevated hover:bg-surface-hover text-sm leading-tight';

export function OfflinePhotoSave({ albumId }: { albumId: string }) {
  const t = translations[useAppStore(s => s.settings.language)].localLibrary;
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const save = async () => {
    setBusy(true);
    setStatus(t.saving);
    try {
      // Persistence requests are best effort, especially in a Home Screen app.
      void navigator.storage?.persist?.().catch(() => false);
      await saveOfflinePhotoAlbum(albumId, (current, total) => setStatus(`${t.saving} ${current}/${total}`));
      setStatus(t.saved);
    } catch (error) {
      setStatus(error instanceof DOMException && error.name === 'QuotaExceededError' ? t.quota : t.saveError);
    } finally {
      setBusy(false);
    }
  };
  return <div className="flex flex-wrap items-center gap-2">
    <button type="button" className={action} disabled={busy} onClick={() => void save()}>
      <Download size={15} aria-hidden="true" />{t.save}
    </button>
    <span role="status" className="text-sm text-slate-300">{status}</span>
  </div>;
}

function PhotoCover({ album }: { album: OfflinePhotoAlbum }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const objectUrl = photoObjectUrl(album.cover);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [album.cover]);
  return <MusicCoverMosaic covers={url ? [url] : []} alt="" sizeClass="w-16 h-16" />;
}

export function OfflinePhotoView({ initialId, onBack }: { initialId?: string | null; onBack?: () => void }) {
  const t = translations[useAppStore(s => s.settings.language)].localLibrary;
  const locked = useContentSafetyStore(
    s => s.connection === 'denied' || (s.enabled && !s.offlineAuthorized) || (s.hydrated && s.enabled),
  );
  const [albums, setAlbums] = useState<OfflinePhotoAlbum[] | null>(null);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const [albumId, setAlbumId] = useState(initialId);
  const [photo, setPhoto] = useState<{ title: string; url: string } | null>(null);
  const [imageError, setImageError] = useState(false);
  const [removing, setRemoving] = useState(false);
  const album = albums?.find(item => item.id === albumId);

  useEffect(() => {
    let current = true;
    if (locked) return;
    listOfflinePhotoAlbums().then(items => { if (current) setAlbums(items); }).catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [locked, revision]);

  useEffect(() => {
    const url = photo?.url;
    return () => { if (url) URL.revokeObjectURL(url); };
  }, [photo?.url]);

  const openPhoto = async (index: number, title: string) => {
    if (!album) return;
    setImageError(false);
    try {
      const original = await readOfflinePhoto(album.id, index);
      if (!original?.bytes.byteLength) throw new Error('photo_missing');
      setPhoto({ title, url: photoObjectUrl(original) });
    } catch {
      setImageError(true);
    }
  };

  const remove = async () => {
    if (!album) return;
    try {
      await removeOfflinePhotoAlbum(album.id);
      setAlbums(items => items?.filter(item => item.id !== album.id) ?? []);
      setAlbumId(null);
    } catch {
      setError(true);
    } finally {
      setRemoving(false);
    }
  };

  return <section className="p-4 sm:p-6 mx-auto w-full max-w-5xl space-y-4">
    {onBack && !album && <button type="button" className={action} onClick={onBack}>{t.back}</button>}
    <h1 className="text-xl font-bold">{t.photos}</h1>
    {locked ? <p role="status">{t.denied}</p> : error ? <div role="alert" className="space-y-2">
      <p>{t.readError}</p>
      <button type="button" className={action} onClick={() => { setError(false); setRevision(value => value + 1); }}>{t.retry}</button>
    </div> : !albums ? <p role="status">{translations[useAppStore.getState().settings.language].musicHub.loading}</p> : album ? <>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className={action} onClick={() => { setAlbumId(null); setImageError(false); }}>{t.back}</button>
        <h2 className="text-lg font-semibold break-all">{album.title}</h2>
        <span className="text-sm text-slate-300">{t.photoCount.replace('{count}', album.photos.length)}</span>
      </div>
      <ol className="space-y-2">
        {album.photos.map((item, index) => <li key={item.id}>
          <button type="button" className={action} onClick={() => void openPhoto(index, item.title || `#${index + 1}`)}>
            <Camera size={15} aria-hidden="true" />{item.title || `#${index + 1}`}
          </button>
        </li>)}
      </ol>
      {imageError && <p role="alert">{t.imageError}</p>}
      <button type="button" className={action} onClick={() => setRemoving(true)}>{t.remove}</button>
      {removing && <AppDialog titleId="offline-remove-title" onClose={() => setRemoving(false)} className="rounded-2xl bg-surface text-slate-100 border border-border p-4 backdrop:bg-black/75">
        <h2 id="offline-remove-title" className="mb-3 font-semibold">{album.title}</h2>
        <button type="button" className={action} onClick={() => setRemoving(false)}>{t.close}</button>
        <button type="button" className={`${action} ml-2 text-rose-300`} onClick={() => void remove()}>{t.remove}</button>
      </AppDialog>}
    </> : albums.length === 0 ? <p>{t.emptyPhotos}</p> : <ul className="space-y-2">
      {albums.map(item => <li key={item.id}>
        <button type="button" onClick={() => setAlbumId(item.id)} className="w-full min-w-0 flex items-center gap-3 rounded-xl bg-surface-elevated hover:bg-surface-hover border border-border p-2 text-left">
          <PhotoCover album={item} />
          <span className="min-w-0">
            <strong className="block truncate">{item.title}</strong>
            <span className="text-sm text-slate-300">{t.photoCount.replace('{count}', item.photos.length)}</span>
          </span>
        </button>
      </li>)}
    </ul>}
    {!locked && photo && <AppDialog titleId="offline-photo-title" onClose={() => { setPhoto(null); setImageError(false); }}
      className="m-0 h-[100dvh] w-[100dvw] max-h-none max-w-none bg-black text-white backdrop:bg-black">
      <div className="h-full flex flex-col pt-[env(safe-area-inset-top,0px)] pb-[env(safe-area-inset-bottom,0px)] pl-[env(safe-area-inset-left,0px)] pr-[env(safe-area-inset-right,0px)]">
        <div className="flex items-center justify-between gap-3 px-3 py-2">
          <h2 id="offline-photo-title" className="truncate">{photo.title}</h2>
          <button type="button" className={action} onClick={() => { setPhoto(null); setImageError(false); }}>{t.close}</button>
        </div>
        {imageError ? <p role="alert" className="m-auto">{t.imageError}</p> : <img src={photo.url} alt={photo.title}
          className="min-h-0 flex-1 w-full object-contain" onError={() => setImageError(true)} />}
      </div>
    </AppDialog>}
  </section>;
}
