import React, { useEffect, useRef, useState } from 'react';
import { X, RotateCcw, CheckCircle2, AlertTriangle, Loader2, HardDrive, Sun } from 'lucide-react';
import { useMusicStore } from '../../store/useMusicStore';
import type { OfflineTrackState } from '../../types/musicLab';

interface MusicOfflineQueueDrawerProps {
  open: boolean;
  onClose: () => void;
  labels: Record<string, string>;
}

function formatMb(bytes: number | null): string {
  if (bytes === null) return '—';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const MusicOfflineQueueDrawer: React.FC<MusicOfflineQueueDrawerProps> = ({
  open,
  onClose,
  labels,
}) => {
  const { offlineJobs, recordings, storageQuota, retryOfflineJob } = useMusicStore();
  const [keepAwake, setKeepAwake] = useState(false);
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);

  const jobs = Object.values(offlineJobs).sort((a, b) => b.updated_at - a.updated_at);
  const activeDownloadCount = jobs.filter(
    (j) => j.state === 'queued' || j.state === 'downloading' || j.state === 'processing' || j.state === 'persisting_client',
  ).length;
  const wakeLockSupported =
    typeof navigator !== 'undefined' && 'wakeLock' in navigator && typeof (navigator as any).wakeLock?.request === 'function';

  // Keep screen awake via WakeLock API for large mobile offline batches (> 5 tracks, Plan 3 §5.6)
  useEffect(() => {
    if (!open || !keepAwake || activeDownloadCount === 0 || !wakeLockSupported) {
      void wakeLockRef.current?.release().catch(() => undefined);
      wakeLockRef.current = null;
      return;
    }
    let cancelled = false;
    void (navigator as any).wakeLock
      .request('screen')
      .then((sentinel: { release: () => Promise<void> }) => {
        if (cancelled) {
          void sentinel.release().catch(() => undefined);
        } else {
          wakeLockRef.current = sentinel;
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      void wakeLockRef.current?.release().catch(() => undefined);
      wakeLockRef.current = null;
    };
  }, [open, keepAwake, activeDownloadCount, wakeLockSupported]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const stateLabel = (st: OfflineTrackState): string => {
    const map: Record<OfflineTrackState, string> = {
      idle: labels.stateIdle || 'Idle',
      queued: labels.stateQueued || 'Queued',
      resolving: labels.stateResolving || 'Resolving metadata...',
      downloading: labels.stateDownloading || 'Downloading...',
      processing: labels.stateProcessing || 'Processing audio...',
      tagging: labels.stateTagging || 'Embedding tags & cover...',
      persisting_client: labels.statePersisting || 'Saving offline...',
      available_offline: labels.stateAvailableOffline || 'Available offline',
      error: labels.stateError || 'Error',
    };
    return map[st];
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md bg-slate-950 border-l border-white/10 h-full flex flex-col shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/10">
          <div className="flex items-center gap-2">
            <HardDrive size={18} className="text-brand-400" />
            <h2 className="text-base font-bold text-white">{labels.offlineQueueTitle || 'Offline Queue'}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={labels.close || 'Close'}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 transition-colors"
          >
            <X size={18} />
          </button>
        </div>

        {storageQuota && (
          <div className="px-5 py-3 bg-slate-900/70 border-b border-white/10 text-xs space-y-1.5">
            <div className="flex items-center justify-between text-slate-300">
              <span>{labels.deviceStorageLabel || 'Device storage'}</span>
              <span className="tabular-nums font-medium">
                {formatMb(storageQuota.usageBytes)} / {formatMb(storageQuota.quotaBytes)}
              </span>
            </div>
            {storageQuota.usageRatio !== null && (
              <div className="h-1.5 w-full rounded-full bg-white/10 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all ${storageQuota.nearLimit ? 'bg-rose-500' : 'bg-emerald-500'}`}
                  style={{ width: `${Math.min(100, Math.round(storageQuota.usageRatio * 100))}%` }}
                />
              </div>
            )}
            {storageQuota.nearLimit && (
              <p className="text-amber-300">{labels.storageNearLimit || 'Storage quota is almost full.'}</p>
            )}
            {!storageQuota.persistSupported && (
              <p className="text-slate-400">
                {labels.storagePersistUnsupported || 'Persistent storage API unavailable on this browser.'}
              </p>
            )}
          </div>
        )}

        {wakeLockSupported && activeDownloadCount > 5 && (
          <label className="px-5 py-2.5 bg-slate-900/50 border-b border-white/10 flex items-center justify-between gap-2 text-xs text-slate-200 cursor-pointer">
            <span className="inline-flex items-center gap-2">
              <Sun size={14} className="text-amber-300" />
              {labels.keepAwakeLabel || 'Keep screen awake while downloading'}
            </span>
            <input
              type="checkbox"
              checked={keepAwake}
              onChange={(e) => setKeepAwake(e.target.checked)}
              className="h-4 w-4 accent-brand-500"
            />
          </label>
        )}

        <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
          {jobs.length === 0 ? (
            <p className="text-sm text-slate-400 text-center py-10">
              {labels.offlineQueueEmpty || 'No offline downloads in progress.'}
            </p>
          ) : (
            jobs.map((job) => {
              const rec = recordings[job.recording_id];
              const title = rec ? (rec.version_tag ? `${rec.title} (${rec.version_tag})` : rec.title) : job.recording_id;
              return (
                <div
                  key={job.recording_id}
                  className="rounded-xl bg-slate-900/80 border border-white/10 p-3 space-y-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-white truncate">{title}</p>
                      <p className="text-xs text-slate-400">{stateLabel(job.state)}</p>
                    </div>
                    {job.state === 'available_offline' ? (
                      <CheckCircle2 size={16} className="text-emerald-400 shrink-0 mt-0.5" />
                    ) : job.state === 'error' ? (
                      <AlertTriangle size={16} className="text-rose-400 shrink-0 mt-0.5" />
                    ) : job.state !== 'idle' ? (
                      <Loader2 size={16} className="text-brand-400 animate-spin shrink-0 mt-0.5" />
                    ) : null}
                  </div>

                  {job.state !== 'idle' && job.state !== 'available_offline' && job.state !== 'error' && (
                    <div className="h-1.5 rounded-full bg-white/10 overflow-hidden">
                      <div
                        className="h-full bg-brand-500 transition-all"
                        style={{ width: `${Math.max(5, Math.min(100, job.progress))}%` }}
                      />
                    </div>
                  )}

                  {job.state === 'error' && (
                    <div className="flex items-center justify-between gap-2 pt-1">
                      <span className="text-xs text-rose-300 truncate">{job.error_code}</span>
                      {job.retryable && (
                        <button
                          type="button"
                          onClick={() => retryOfflineJob(job.recording_id)}
                          className="inline-flex items-center gap-1 rounded-lg bg-white/10 hover:bg-white/15 px-2.5 py-1 text-xs font-medium text-white transition-colors"
                        >
                          <RotateCcw size={12} />
                          {labels.retry || 'Retry'}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
