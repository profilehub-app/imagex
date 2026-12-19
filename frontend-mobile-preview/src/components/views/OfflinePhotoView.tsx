import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Camera, CheckCircle2, HardDriveDownload, Loader2, RefreshCw, X } from 'lucide-react';
import { translations } from '../../i18n/translations';
import { useAppStore } from '../../store/useAppStore';
import { useContentSafetyStore } from '../../store/useContentSafetyStore';
import {
  listOfflinePhotoAlbums, OfflinePhotoSaveError, photoObjectUrl, readOfflinePhoto, removeOfflinePhotoAlbum,
  saveOfflinePhotoAlbum, type OfflinePhotoAlbum, type OfflinePhotoProgress,
} from '../../services/photoOfflineDb';
import { formatFileSize } from '../../utils/formatters';
import { AppDialog } from '../common/AppDialog';
import { MusicCoverMosaic } from '../music/hub/parts/MusicCoverMosaic';

const action = 'h-10 rounded-xl px-3 inline-flex items-center justify-center gap-2 border border-border bg-surface-elevated hover:bg-surface-hover text-sm leading-tight';

export function formatOfflineSaveErrorMessage(error: unknown, t: Record<string, string>): string {
  if (error instanceof DOMException && error.name === 'QuotaExceededError') {
    return t.quota;
  }
  if (error instanceof OfflinePhotoSaveError) {
    if (error.code === 'safe_mode_blocked') return t.saveErrorSafeMode || t.saveError;
    if (error.code === 'network_error') return `${t.saveError} ${t.saveErrorNetwork || ''}`.trim();
    if (error.code === 'not_photo_album') return t.saveErrorNotPhoto || t.saveError;
    if (error.code === 'original_unavailable') return `${t.saveError} ${t.saveErrorUnavailable || ''}`.trim();
    if (error.code === 'manifest_changed') return `${t.saveError} ${t.saveErrorChanged || ''}`.trim();
    if (error.code === 'decode_failed' || error.code === 'invalid_image_type') {
      return `${t.saveError} ${t.saveErrorDecode || ''}`.trim();
    }
    const suffix = error.status ? ` (HTTP ${error.status})` : '';
    return `${t.saveError}${suffix}`;
  }
  return t.saveError;
}

export interface OfflinePhotoSaveState {
  busy: boolean;
  progress: OfflinePhotoProgress | null;
  errorMessage: string;
  statusMessage: string;
  startSave: () => Promise<void>;
  cancelSave: () => void;
  clearError: () => void;
}

export function useOfflinePhotoSave({
  albumId,
  albumTitle,
  photoCount,
}: {
  albumId: string;
  albumTitle?: string;
  photoCount?: number;
}): OfflinePhotoSaveState {
  const language = useAppStore(s => s.settings.language);
  const addNotification = useAppStore(s => s.addNotification);
  const t = translations[language].localLibrary;
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<OfflinePhotoProgress | null>(null);
  const [errorMessage, setErrorMessage] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const controllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      controllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    setErrorMessage('');
    setStatusMessage('');
    setProgress(null);
  }, [albumId]);

  const cancelSave = useCallback(() => {
    if (!controllerRef.current) return;
    controllerRef.current.abort();
  }, []);

  const clearError = useCallback(() => {
    setErrorMessage('');
    setStatusMessage('');
  }, []);

  const startSave = useCallback(async () => {
    if (busy || !albumId) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    setBusy(true);
    setErrorMessage('');
    setProgress({ phase: 'manifest', saved: 0, total: photoCount || 0, bytesLoaded: 0, percent: 0 });
    setStatusMessage(t.phaseManifest || t.saving);

    const displayTitle = albumTitle || albumId;

    try {
      // Persistence requests are best effort, especially in a Home Screen app.
      void navigator.storage?.persist?.().catch(() => false);
      const result = await saveOfflinePhotoAlbum(
        albumId,
        (current, total, rich) => {
          if (!mountedRef.current) return;
          const next: OfflinePhotoProgress = rich || {
            phase: 'downloading',
            saved: current,
            total,
            bytesLoaded: 0,
            percent: total > 0 ? Math.round((current / total) * 100) : 0,
          };
          setProgress(next);
          if (next.phase === 'manifest') setStatusMessage(t.phaseManifest || t.saving);
          else if (next.phase === 'verifying') setStatusMessage(t.phaseVerifying || t.saving);
          else if (next.phase === 'saving') setStatusMessage(t.phaseSaving || t.saving);
          else setStatusMessage(`${t.phaseDownloading || t.saving} ${current}/${total} (${next.percent}%)`);
        },
        { signal: controller.signal },
      );

      if (mountedRef.current) {
        setProgress(null);
        setStatusMessage(t.saved);
      }
      addNotification({
        type: 'success',
        title: t.savedTitle || t.saved,
        message: `${t.saved} ${(t.savedMsg || '')
          .replace('{count}', String(result.total))
          .replace('{size}', formatFileSize(result.bytesLoaded))
          .replace('{title}', displayTitle)}`.trim(),
        linkViewId: 'album-detail',
        linkAlbumId: albumId,
      });
    } catch (error) {
      if ((error as { name?: string })?.name === 'AbortError') {
        if (mountedRef.current) {
          setProgress(null);
          setStatusMessage((t.canceledTitle || t.cancel));
        }
        addNotification({
          type: 'info',
          title: t.canceledTitle || t.cancel,
          message: (t.canceledMsg || '').replace('{title}', displayTitle),
          silent: true,
        });
      } else {
        const message = formatOfflineSaveErrorMessage(error, t);
        if (mountedRef.current) {
          setProgress(null);
          setErrorMessage(message);
          setStatusMessage(message);
        }
        addNotification({
          type: 'error',
          title: t.saveErrorTitle || t.save,
          message,
        });
      }
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }, [addNotification, albumId, albumTitle, busy, photoCount, t]);

  return {
    busy,
    progress,
    errorMessage,
    statusMessage,
    startSave,
    cancelSave,
    clearError,
  };
}

export function OfflinePhotoProgressPanel({
  state,
  className = '',
}: {
  state: OfflinePhotoSaveState;
  className?: string;
}) {
  const t = translations[useAppStore(s => s.settings.language)].localLibrary;
  const { busy, progress, errorMessage, cancelSave, startSave, clearError } = state;

  if (busy && progress) {
    const isIndeterminate = progress.phase === 'manifest' || progress.total <= 0;
    const phaseText =
      progress.phase === 'manifest'
        ? (t.phaseManifest || t.saving)
        : progress.phase === 'verifying'
        ? (t.phaseVerifying || t.saving)
        : progress.phase === 'saving'
        ? (t.phaseSaving || t.saving)
        : (t.phaseDownloading || t.saving);
    return (
      <div
        role="status"
        aria-live="polite"
        data-testid="offline-photo-progress"
        className={`rounded-2xl border border-brand-500/35 bg-surface-elevated/85 px-3.5 py-3 space-y-2 shadow-sm ${className}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Loader2 size={15} className="text-brand-400 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
            <span className="text-xs font-semibold text-slate-100 truncate">{phaseText}</span>
          </div>
          <div className="flex items-center gap-2.5 shrink-0">
            {progress.total > 0 && (
              <span className="text-[11px] font-mono text-slate-300 tabular-nums whitespace-nowrap">
                {progress.saved}/{progress.total}
                {progress.bytesLoaded > 0 ? ` · ${formatFileSize(progress.bytesLoaded)}` : ''}
                {!isIndeterminate ? ` · ${progress.percent}%` : ''}
              </span>
            )}
            <button
              type="button"
              onClick={cancelSave}
              className="h-7 px-2.5 rounded-lg inline-flex items-center justify-center gap-1 border border-border bg-surface hover:bg-surface-hover text-[11px] font-semibold text-slate-200 leading-tight transition-colors cursor-pointer whitespace-nowrap"
            >
              <X size={12} aria-hidden="true" />
              <span>{t.cancel || 'Cancel'}</span>
            </button>
          </div>
        </div>
        <progress
          className="imagex-offline-progress block w-full h-2"
          max={100}
          value={isIndeterminate ? undefined : progress.percent}
          aria-label={phaseText}
        />
      </div>
    );
  }

  if (errorMessage) {
    return (
      <div
        role="alert"
        data-testid="offline-photo-error"
        className={`rounded-2xl border border-rose-500/45 bg-rose-950/35 px-3.5 py-3 flex flex-wrap items-center justify-between gap-3 text-rose-200 shadow-sm ${className}`}
      >
        <div className="flex items-start gap-2.5 min-w-0 flex-1">
          <AlertCircle size={16} className="text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
          <p className="text-xs leading-relaxed break-words">{errorMessage}</p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => void startSave()}
            className="h-8 px-2.5 rounded-lg inline-flex items-center justify-center gap-1.5 border border-rose-400/40 bg-rose-500/20 hover:bg-rose-500/30 text-xs font-semibold text-rose-100 leading-tight transition-colors cursor-pointer whitespace-nowrap"
          >
            <RefreshCw size={12} aria-hidden="true" />
            <span>{t.retry}</span>
          </button>
          <button
            type="button"
            onClick={clearError}
            aria-label={t.close}
            title={t.close}
            className="h-8 w-8 rounded-lg inline-flex items-center justify-center border border-transparent hover:bg-white/10 text-rose-200 transition-colors cursor-pointer"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  if (state.statusMessage === t.saved) {
    return (
      <div
        role="status"
        aria-live="polite"
        className={`rounded-2xl border border-emerald-500/35 bg-emerald-950/30 px-3.5 py-2.5 flex items-center justify-between gap-2 text-emerald-200 text-xs font-medium ${className}`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <CheckCircle2 size={15} className="text-emerald-400 shrink-0" aria-hidden="true" />
          <span className="truncate">{t.saved}</span>
        </div>
        <button
          type="button"
          onClick={clearError}
          aria-label={t.close}
          title={t.close}
          className="h-7 w-7 rounded-lg inline-flex items-center justify-center border border-transparent hover:bg-white/10 text-emerald-200 transition-colors cursor-pointer shrink-0"
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
    );
  }

  return null;
}

export function OfflinePhotoSave({
  albumId,
  albumTitle,
  photoCount,
}: {
  albumId: string;
  albumTitle?: string;
  photoCount?: number;
}) {
  const t = translations[useAppStore(s => s.settings.language)].localLibrary;
  const state = useOfflinePhotoSave({ albumId, albumTitle, photoCount });
  return (
    <div className="space-y-2.5">
      <button
        type="button"
        aria-label={t.save}
        title={t.save}
        className={`${action} cursor-pointer disabled:opacity-60`}
        disabled={state.busy}
        onClick={() => void state.startSave()}
      >
        {state.busy ? (
          <Loader2 size={15} className="motion-safe:animate-spin" aria-hidden="true" />
        ) : (
          <HardDriveDownload size={15} aria-hidden="true" />
        )}
        <span>{t.saveShort || t.save}</span>
      </button>
      <OfflinePhotoProgressPanel state={state} />
    </div>
  );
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
  const hideNsfw = useContentSafetyStore(
    s => s.connection === 'denied' || s.enabled || (!s.hydrated && !s.offlineAuthorized),
  );
  const [albums, setAlbums] = useState<OfflinePhotoAlbum[] | null>(null);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const [albumId, setAlbumId] = useState(initialId);
  const [photo, setPhoto] = useState<{ title: string; url: string } | null>(null);
  const [imageError, setImageError] = useState(false);
  const [removing, setRemoving] = useState(false);
  const visibleAlbums = albums?.filter(item => !(hideNsfw && item.isNsfw)) ?? null;
  const album = visibleAlbums?.find(item => item.id === albumId);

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
    </> : visibleAlbums && visibleAlbums.length === 0 ? <p>{t.emptyPhotos}</p> : <ul className="space-y-2">
      {(visibleAlbums || []).map(item => <li key={item.id}>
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
