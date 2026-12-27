import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, Camera, CheckCircle2, HardDriveDownload, Loader2, Pause, Play, RefreshCw, X } from 'lucide-react';
import { translations } from '../../i18n/translations';
import { useAppStore } from '../../store/useAppStore';
import { resolveEffectiveIsNsfw, useContentSafetyStore } from '../../store/useContentSafetyStore';
import {
  OFFLINE_PHOTOS_CHANGED_EVENT,
  cancelOfflinePhotoSave,
  dismissOfflinePhotoSave,
  listOfflinePhotoAlbums,
  OfflinePhotoSaveError,
  pauseOfflinePhotoSave,
  photoObjectUrl,
  readOfflinePhoto,
  removeOfflinePhotoAlbum,
  resumeOfflinePhotoSave,
  startOfflinePhotoSave,
  useOfflinePhotoSaveTask,
  type OfflinePhotoAlbum,
  type OfflinePhotoProgress,
} from '../../services/photoOfflineDb';
import { formatFileSize } from '../../utils/formatters';
import { AppDialog } from '../common/AppDialog';
import { OfflineSafetySelector, type OfflineSafetyFilter } from '../common/OfflineSafetySelector';
import { MusicCoverMosaic } from '../music/hub/parts/MusicCoverMosaic';
import { launchFlyToBell } from '../../services/flyToBell';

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
  paused: boolean;
  progress: OfflinePhotoProgress | null;
  errorMessage: string;
  statusMessage: string;
  completedSummary?: { saved: number; total: number; skipped: number } | null;
  startSave: () => Promise<void>;
  pauseSave: () => void;
  resumeSave: () => void;
  cancelSave: () => void;
  clearError: () => void;
}

/**
 * Attaches to the module-level persistent background photo save manager so
 * navigating away from AlbumDetailView NEVER cancels or loses download progress.
 */
export function useOfflinePhotoSave({
  albumId,
  albumTitle,
  photoCount,
  isNsfw,
}: {
  albumId: string;
  albumTitle?: string;
  photoCount?: number;
  isNsfw?: boolean;
}): OfflinePhotoSaveState {
  const language = useAppStore(s => s.settings.language);
  const t = translations[language].localLibrary;
  const task = useOfflinePhotoSaveTask(albumId);

  const busy = Boolean(task && (task.status === 'running' || task.status === 'queued'));
  const paused = Boolean(task && task.status === 'paused');

  const progress: OfflinePhotoProgress | null =
    task && (busy || paused)
      ? {
          phase: task.phase,
          saved: task.saved,
          skipped: task.skipped,
          total: task.total,
          bytesLoaded: task.bytesLoaded,
          percent: task.percent,
        }
      : null;

  const errorMessage = task && task.status === 'failed' ? (task.errorMessage || t.saveError) : '';
  const completedSummary =
    task && task.status === 'completed'
      ? { saved: task.saved, total: task.total, skipped: task.skipped }
      : null;
  const statusMessage =
    task && task.status === 'completed'
      ? (task.skipped > 0 && t.savedPartialBanner
          ? t.savedPartialBanner
              .replace('{saved}', String(task.saved))
              .replace('{total}', String(task.total))
              .replace('{skipped}', String(task.skipped))
          : t.saved)
      : task && task.status === 'failed'
      ? errorMessage
      : task && task.status === 'paused'
      ? (translations[language]?.notifications?.activityPaused || 'Paused')
      : busy
      ? (t.phaseDownloading || t.saving)
      : '';

  const startSave = useCallback(async () => {
    if (!albumId) return;
    startOfflinePhotoSave(albumId, { title: albumTitle, photoCount, isNsfw });
  }, [albumId, albumTitle, isNsfw, photoCount]);

  const pauseSave = useCallback(() => {
    if (!albumId) return;
    pauseOfflinePhotoSave(albumId);
  }, [albumId]);

  const resumeSave = useCallback(() => {
    if (!albumId) return;
    resumeOfflinePhotoSave(albumId);
  }, [albumId]);

  const cancelSave = useCallback(() => {
    if (!albumId) return;
    cancelOfflinePhotoSave(albumId);
  }, [albumId]);

  const clearError = useCallback(() => {
    if (!albumId) return;
    dismissOfflinePhotoSave(albumId);
  }, [albumId]);

  return {
    busy,
    paused,
    progress,
    errorMessage,
    statusMessage,
    completedSummary,
    startSave,
    pauseSave,
    resumeSave,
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
  const language = useAppStore(s => s.settings.language);
  const t = translations[language].localLibrary;
  const nt = translations[language].notifications || {};
  const { busy, paused, progress, errorMessage, pauseSave, resumeSave, cancelSave, startSave, clearError } = state;

  if ((busy || paused) && progress) {
    const isIndeterminate = !paused && (progress.phase === 'manifest' || progress.total <= 0);
    const phaseText = paused
      ? (nt.activityPaused || 'Paused')
      : progress.phase === 'manifest'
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
        data-status={paused ? 'paused' : 'running'}
        className={`rounded-2xl border ${paused ? 'border-amber-500/35' : 'border-brand-500/35'} bg-surface-elevated/85 px-3.5 py-3 space-y-2 shadow-sm ${className}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            {paused ? (
              <Pause size={15} className="text-amber-400 shrink-0" aria-hidden="true" />
            ) : (
              <Loader2 size={15} className="text-brand-400 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
            )}
            <span className="text-xs font-semibold text-slate-100 truncate">{phaseText}</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {progress.total > 0 && (
              <span className="text-[11px] font-mono text-slate-300 tabular-nums whitespace-nowrap mr-1 inline-flex items-center gap-1.5">
                <span>
                  {progress.saved}/{progress.total}
                  {progress.bytesLoaded > 0 ? ` · ${formatFileSize(progress.bytesLoaded)}` : ''}
                  {!isIndeterminate ? ` · ${progress.percent}%` : ''}
                </span>
                {typeof progress.skipped === 'number' && progress.skipped > 0 && (
                  <span
                    data-testid="offline-progress-skipped"
                    className="text-amber-300 font-semibold"
                  >
                    · {(t.skippedProgress || '{count} unavailable').replace('{count}', String(progress.skipped))}
                  </span>
                )}
              </span>
            )}
            {paused ? (
              <button
                type="button"
                onClick={resumeSave}
                className="h-7 px-2.5 rounded-lg inline-flex items-center justify-center gap-1 border border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 text-[11px] font-semibold text-amber-200 leading-tight transition-colors cursor-pointer whitespace-nowrap"
              >
                <Play size={12} aria-hidden="true" />
                <span>{nt.activityResume || 'Resume'}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={pauseSave}
                className="h-7 px-2.5 rounded-lg inline-flex items-center justify-center gap-1 border border-border bg-surface hover:bg-surface-hover text-[11px] font-semibold text-slate-200 leading-tight transition-colors cursor-pointer whitespace-nowrap"
              >
                <Pause size={12} aria-hidden="true" />
                <span>{nt.activityPause || 'Pause'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={cancelSave}
              className="h-7 px-2.5 rounded-lg inline-flex items-center justify-center gap-1 border border-border bg-surface hover:border-rose-500/40 hover:bg-rose-500/15 text-[11px] font-semibold text-slate-200 hover:text-rose-200 leading-tight transition-colors cursor-pointer whitespace-nowrap"
            >
              <X size={12} aria-hidden="true" />
              <span>{t.cancel || 'Cancel'}</span>
            </button>
          </div>
        </div>
        <progress
          className="imagex-offline-progress block w-full h-2"
          data-state={paused ? 'paused' : 'running'}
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

  if (state.completedSummary) {
    const isPartial = state.completedSummary.skipped > 0;
    return (
      <div
        role="status"
        aria-live="polite"
        data-testid={isPartial ? 'offline-photo-partial-saved' : 'offline-photo-saved-banner'}
        className={`rounded-2xl border px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs font-medium ${
          isPartial
            ? 'border-amber-500/40 bg-amber-950/35 text-amber-200'
            : 'border-emerald-500/35 bg-emerald-950/30 text-emerald-200'
        } ${className}`}
      >
        <div className="flex items-center gap-2 min-w-0">
          {isPartial ? (
            <AlertCircle size={15} className="text-amber-400 shrink-0" aria-hidden="true" />
          ) : (
            <CheckCircle2 size={15} className="text-emerald-400 shrink-0" aria-hidden="true" />
          )}
          <span className={isPartial ? 'leading-snug' : 'truncate'}>{state.statusMessage}</span>
        </div>
        <button
          type="button"
          onClick={clearError}
          aria-label={t.close}
          title={t.close}
          className={`h-7 w-7 rounded-lg inline-flex items-center justify-center border border-transparent hover:bg-white/10 transition-colors cursor-pointer shrink-0 ${
            isPartial ? 'text-amber-200' : 'text-emerald-200'
          }`}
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
  isNsfw,
}: {
  albumId: string;
  albumTitle?: string;
  photoCount?: number;
  isNsfw?: boolean;
}) {
  const t = translations[useAppStore(s => s.settings.language)].localLibrary;
  const state = useOfflinePhotoSave({ albumId, albumTitle, photoCount, isNsfw });
  return (
    <div className="space-y-2.5">
      <button
        type="button"
        aria-label={t.save}
        title={t.save}
        className={`${action} cursor-pointer disabled:opacity-60`}
        disabled={state.busy}
        onClick={(e) => {
          launchFlyToBell(e.currentTarget, 'photo_album');
          void (state.paused ? state.resumeSave() : state.startSave());
        }}
      >
        {state.busy ? (
          <Loader2 size={15} className="motion-safe:animate-spin" aria-hidden="true" />
        ) : state.paused ? (
          <Play size={15} aria-hidden="true" />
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
  const language = useAppStore(s => s.settings.language);
  const isEn = language === 'en-US';
  const t = translations[language].localLibrary;
  const locked = useContentSafetyStore(
    s => s.connection === 'denied',
  );
  const hideNsfw = useContentSafetyStore(
    s => s.connection === 'denied',
  );
  const safeModeEnabled = useContentSafetyStore(s => s.enabled);
  const safetyOverrides = useContentSafetyStore(s => s.overrides);
  const onlineAlbums = useAppStore(s => s.albums);
  const [albums, setAlbums] = useState<OfflinePhotoAlbum[] | null>(null);
  const [safetyFilter, setSafetyFilter] = useState<OfflineSafetyFilter>(() =>
    safeModeEnabled ? 'sfw' : 'all',
  );
  useEffect(() => {
    setSafetyFilter(safeModeEnabled ? 'sfw' : 'all');
  }, [safeModeEnabled]);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const [albumId, setAlbumId] = useState(initialId);
  const [photo, setPhoto] = useState<{ title: string; url: string } | null>(null);
  const [imageError, setImageError] = useState(false);
  const [removing, setRemoving] = useState(false);
  const onlineAlbumById = useMemo(() => new Map(onlineAlbums.map(a => [a.id, a])), [onlineAlbums]);
  const isItemNsfw = (item: OfflinePhotoAlbum): boolean =>
    resolveEffectiveIsNsfw(
      'albums',
      item.id,
      onlineAlbumById.get(item.id)?.contentSafety,
      safetyOverrides,
      Boolean(item.isNsfw),
    );
  const allowedAlbums = albums?.filter(item => !(hideNsfw && isItemNsfw(item))) ?? null;
  const sfwCount = allowedAlbums?.filter(item => !isItemNsfw(item)).length ?? 0;
  const nsfwCount = allowedAlbums?.filter(item => isItemNsfw(item)).length ?? 0;
  const visibleAlbums =
    allowedAlbums?.filter(item => {
      const effectiveNsfw = isItemNsfw(item);
      if (safetyFilter === 'sfw') return !effectiveNsfw;
      if (safetyFilter === 'nsfw') return effectiveNsfw;
      return true;
    }) ?? null;
  const album = visibleAlbums?.find(item => item.id === albumId);

  useEffect(() => {
    let current = true;
    if (locked) return;
    const load = () => {
      listOfflinePhotoAlbums().then(items => { if (current) setAlbums(items); }).catch(() => { if (current) setError(true); });
    };
    load();
    window.addEventListener(OFFLINE_PHOTOS_CHANGED_EVENT, load);
    return () => {
      current = false;
      window.removeEventListener(OFFLINE_PHOTOS_CHANGED_EVENT, load);
    };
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
    </> : visibleAlbums && visibleAlbums.length === 0 && (!allowedAlbums || allowedAlbums.length === 0) ? <p>{t.emptyPhotos}</p> : <>
      {allowedAlbums && allowedAlbums.length > 0 && (
        <OfflineSafetySelector
          value={safetyFilter}
          onChange={setSafetyFilter}
          counts={{
            all: allowedAlbums.length,
            sfw: sfwCount,
            nsfw: nsfwCount,
          }}
          size="md"
          testId="offline-photo-safety-filter"
          label={t.safetyFilterLabel || (isEn ? 'Filter offline albums by content safety rating' : 'Filtrar álbuns offline por classificação de conteúdo')}
          allLabel={t.safetyFilterAll || (isEn ? 'All' : 'Todos')}
          sfwLabel={t.safetyFilterSfw || 'SFW'}
          nsfwLabel={t.safetyFilterNsfw || 'NSFW'}
        />
      )}
      {visibleAlbums && visibleAlbums.length === 0 ? <p>{t.emptyPhotos}</p> : <ul className="space-y-2">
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
    </>}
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
