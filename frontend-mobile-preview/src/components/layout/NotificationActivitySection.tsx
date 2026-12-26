import React, { useMemo } from 'react';
import {
  Activity,
  Disc3,
  ExternalLink,
  Film,
  Image as ImageIcon,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import {
  clearFinishedBackgroundActivities,
  type BackgroundActivityItem,
  type BackgroundActivityStatus,
} from '../../services/backgroundActivityStore';
import { useBackgroundActivities } from '../../hooks/useBackgroundActivities';
import { isIosWebKit } from '../../services/musicAudioGraph';
import { formatFileSize } from '../../utils/formatters';
import { translations } from '../../i18n/translations';
import type { ExtractionJob, ViewId } from '../../types';

const ACTIVE_SET = new Set<BackgroundActivityStatus>(['queued', 'running', 'paused']);

function mapJobToActivity(
  job: ExtractionJob,
  handlers: {
    onPause: (id: string) => void;
    onResume: (id: string) => void;
    onCancel: (id: string) => void;
    onRetry: (job: ExtractionJob) => void;
    onDismiss: (id: string) => void;
    onOpen: (job: ExtractionJob) => void;
  },
): BackgroundActivityItem {
  const stageLower = (job.currentStage || '').toLowerCase();
  let status: BackgroundActivityStatus;
  if (job.status === 'completed') status = 'completed';
  else if (job.status === 'failed') status = 'failed';
  else if (job.status === 'cancelled') status = 'cancelled';
  else if (job.status === 'paused') status = 'paused';
  else if (job.status === 'queued' || stageLower.includes('fila') || stageLower.includes('queue')) {
    status = 'queued';
  } else {
    status = 'running';
  }

  const total = job.discoveredImagesCount > 0 ? job.discoveredImagesCount : undefined;
  const current = job.resolvedOriginalCount >= 0 ? job.resolvedOriginalCount : undefined;
  const rawPct =
    typeof job.progressPercent === 'number' && Number.isFinite(job.progressPercent)
      ? Math.max(0, Math.min(100, Math.round(job.progressPercent)))
      : total && current !== undefined
      ? Math.min(100, Math.round((current / total) * 100))
      : status === 'completed'
      ? 100
      : null;

  return {
    id: `job:${job.id}`,
    kind: 'extraction_job',
    title: job.title || job.url || job.id,
    subtitle: job.currentStage || undefined,
    status,
    current,
    total,
    bytesLoaded: typeof job.downloadedBytes === 'number' && job.downloadedBytes > 0 ? job.downloadedBytes : undefined,
    totalBytes: typeof job.totalBytes === 'number' && job.totalBytes > 0 ? job.totalBytes : undefined,
    percent: rawPct,
    errorMessage: job.error || undefined,
    isNsfw: Boolean((job as ExtractionJob & { contentSafety?: { isNsfw?: boolean } }).contentSafety?.isNsfw),
    linkViewId: job.status === 'completed' && job.resultAlbumId ? 'album-detail' : 'job-history',
    linkAlbumId: job.resultAlbumId || undefined,
    updatedAt: Date.parse(job.endTime || job.startTime || '') || Date.now(),
    onPause: status === 'running' ? () => handlers.onPause(job.id) : undefined,
    onResume: status === 'paused' ? () => handlers.onResume(job.id) : undefined,
    onCancel: status === 'running' || status === 'paused' || status === 'queued' ? () => handlers.onCancel(job.id) : undefined,
    onRetry: status === 'failed' || status === 'cancelled' ? () => handlers.onRetry(job) : undefined,
    onOpen: () => handlers.onOpen(job),
    onDismiss:
      status === 'completed' || status === 'failed' || status === 'cancelled'
        ? () => handlers.onDismiss(job.id)
        : undefined,
  };
}

function getKindMeta(kind: BackgroundActivityItem['kind'], t: Record<string, string>) {
  switch (kind) {
    case 'photo_album':
      return {
        label: t.activityKindPhoto || 'Album',
        Icon: ImageIcon,
        tileCls: 'bg-sky-500/15 border-sky-500/30 text-sky-400',
      };
    case 'music_collection':
      return {
        label: t.activityKindMusic || 'Music',
        Icon: Disc3,
        tileCls: 'bg-violet-500/15 border-violet-500/30 text-violet-400',
      };
    case 'video_offline':
      return {
        label: t.activityKindVideo || 'Video',
        Icon: Film,
        tileCls: 'bg-cyan-500/15 border-cyan-500/30 text-cyan-400',
      };
    default:
      return {
        label: t.activityKindJob || 'Extraction',
        Icon: Sparkles,
        tileCls: 'bg-brand-500/15 border-brand-500/30 text-brand-400',
      };
  }
}

function getStatusPill(status: BackgroundActivityStatus, t: Record<string, string>) {
  switch (status) {
    case 'running':
      return {
        label: t.activityRunning || 'In progress',
        cls: 'bg-brand-500/15 border-brand-500/35 text-brand-300',
        cardCls: 'border-brand-500/30',
      };
    case 'queued':
      return {
        label: t.activityQueued || 'Queued',
        cls: 'bg-slate-500/15 border-slate-500/30 text-slate-300',
        cardCls: 'border-border',
      };
    case 'paused':
      return {
        label: t.activityPaused || 'Paused',
        cls: 'bg-amber-500/15 border-amber-500/35 text-amber-300',
        cardCls: 'border-amber-500/35',
      };
    case 'completed':
      return {
        label: t.activityCompleted || 'Completed',
        cls: 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300',
        cardCls: 'border-emerald-500/30',
      };
    case 'failed':
      return {
        label: t.activityFailed || 'Failed',
        cls: 'bg-rose-500/15 border-rose-500/35 text-rose-300',
        cardCls: 'border-rose-500/35',
      };
    default:
      return {
        label: t.activityCancelled || 'Cancelled',
        cls: 'bg-slate-500/15 border-slate-500/30 text-slate-400',
        cardCls: 'border-border',
      };
  }
}

export interface NotificationActivitySectionProps {
  safeModeEnabled: boolean;
  musicSafeModeLocked: boolean;
  language: 'pt-BR' | 'en-US';
  onNavigate: (viewId: ViewId, albumId?: string) => void;
  onCloseDrawer: () => void;
}

export const NotificationActivitySection: React.FC<NotificationActivitySectionProps> = ({
  safeModeEnabled,
  musicSafeModeLocked,
  language,
  onNavigate,
  onCloseDrawer,
}) => {
  const t = (translations[language]?.notifications || translations['en-US'].notifications) as Record<string, string>;
  const clientItems = useBackgroundActivities();
  const jobs = useAppStore((s) => s.jobs);
  const sessionJobIds = useAppStore((s) => s.sessionJobIds);
  const dismissedDockJobIds = useAppStore((s) => s.dismissedDockJobIds);
  const pauseJob = useAppStore((s) => s.pauseJob);
  const resumeJob = useAppStore((s) => s.resumeJob);
  const cancelJob = useAppStore((s) => s.cancelJob);
  const retryJob = useAppStore((s) => s.retryJob);
  const dismissDockJob = useAppStore((s) => s.dismissDockJob);
  const setActiveJobById = useAppStore((s) => s.setActiveJobById);
  const albums = useAppStore((s) => s.albums);

  const items = useMemo(() => {
    const jobItems = jobs
      .filter((job) => sessionJobIds.includes(job.id) && !dismissedDockJobIds.includes(job.id))
      .map((job) =>
        mapJobToActivity(job, {
          onPause: (id) => { void pauseJob(id); },
          onResume: (id) => { void resumeJob(id); },
          onCancel: (id) => { void cancelJob(id); },
          onRetry: (j) => { void retryJob(j); },
          onDismiss: (id) => dismissDockJob(id),
          onOpen: (j) => {
            setActiveJobById(j.id);
            if (j.status === 'completed' && j.resultAlbumId) {
              onNavigate('album-detail', j.resultAlbumId);
            } else {
              onNavigate('job-history');
            }
            onCloseDrawer();
          },
        }),
      );

    const combined = [...clientItems, ...jobItems].filter((item) => {
      if (musicSafeModeLocked && item.kind === 'music_collection') return false;
      if (safeModeEnabled) {
        if (item.isNsfw) return false;
        if (item.kind === 'photo_album' && item.linkAlbumId) {
          const matched = albums.find((a) => a.id === item.linkAlbumId);
          if (matched?.contentSafety?.isNsfw) return false;
        }
      }
      return true;
    });

    combined.sort((a, b) => {
      const aActive = ACTIVE_SET.has(a.status) ? 0 : 1;
      const bActive = ACTIVE_SET.has(b.status) ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      return b.updatedAt - a.updatedAt;
    });

    return combined;
  }, [
    albums,
    cancelJob,
    clientItems,
    dismissDockJob,
    dismissedDockJobIds,
    jobs,
    musicSafeModeLocked,
    onCloseDrawer,
    onNavigate,
    pauseJob,
    resumeJob,
    retryJob,
    safeModeEnabled,
    sessionJobIds,
    setActiveJobById,
  ]);

  if (items.length === 0) return null;

  const activeCount = items.filter((item) => ACTIVE_SET.has(item.status)).length;
  const hasActiveTransfer = items.some(
    (item) => item.status === 'running' || item.status === 'queued',
  );
  const showIosKeepOpenHint = hasActiveTransfer && isIosWebKit();
  const finishedClientCount = clientItems.filter((item) => !ACTIVE_SET.has(item.status)).length;
  const finishedJobIds = jobs
    .filter(
      (job) =>
        sessionJobIds.includes(job.id) &&
        !dismissedDockJobIds.includes(job.id) &&
        (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled'),
    )
    .map((job) => job.id);
  const canClearFinished = finishedClientCount > 0 || finishedJobIds.length > 0;

  const handleOpenItem = (item: BackgroundActivityItem) => {
    if (item.onOpen) {
      item.onOpen();
      return;
    }
    if (item.musicRoute && !musicSafeModeLocked) {
      if (typeof window !== 'undefined' && item.musicRoute.startsWith('#/music-lab')) {
        window.location.hash = item.musicRoute;
      }
      onNavigate('music-lab');
      onCloseDrawer();
      return;
    }
    if (item.linkViewId) {
      onNavigate(item.linkViewId, item.linkAlbumId);
      onCloseDrawer();
    }
  };

  return (
    <section
      data-testid="notification-activity-section"
      aria-label={t.activityTitle || 'Background activity'}
      className="space-y-2.5 pb-3 border-b border-border/70"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Activity size={14} className="text-brand-400 shrink-0" aria-hidden="true" />
          <h4 className="text-[11px] font-bold uppercase tracking-wider text-slate-300 truncate">
            {t.activityTitle || 'Background activity'}
          </h4>
          {activeCount > 0 && (
            <span className="inline-flex h-5 min-w-[20px] items-center justify-center rounded-full bg-brand-500/20 border border-brand-500/35 px-1.5 font-mono text-[10px] font-bold text-brand-300 tabular-nums shrink-0">
              {activeCount}
            </span>
          )}
        </div>
        {canClearFinished && (
          <button
            type="button"
            onClick={() => {
              clearFinishedBackgroundActivities();
              for (const jid of finishedJobIds) dismissDockJob(jid);
            }}
            className="h-7 px-2 rounded-lg inline-flex items-center justify-center gap-1 border border-transparent hover:border-border hover:bg-surface-elevated text-[11px] font-medium text-slate-400 hover:text-slate-200 transition-colors cursor-pointer shrink-0"
          >
            <Trash2 size={11} aria-hidden="true" />
            <span>{t.activityClearFinished || 'Clear finished'}</span>
          </button>
        )}
      </div>

      {showIosKeepOpenHint && (
        <p className="text-[11px] leading-snug text-amber-300/90 px-0.5 truncate" title={t.activityIosKeepOpenHint}>
          {t.activityIosKeepOpenHint}
        </p>
      )}

      <div className="space-y-2">
        {items.map((item) => {
          const kind = getKindMeta(item.kind, t);
          const pill = getStatusPill(item.status, t);
          const KindIcon = kind.Icon;
          const isDeterminate = item.percent !== null && Number.isFinite(item.percent);
          const statsParts: string[] = [];
          if (typeof item.current === 'number' && typeof item.total === 'number' && item.total > 0) {
            statsParts.push(`${item.current}/${item.total}`);
          }
          if (typeof item.bytesLoaded === 'number' && item.bytesLoaded > 0) {
            statsParts.push(
              item.totalBytes && item.totalBytes > item.bytesLoaded
                ? `${formatFileSize(item.bytesLoaded)} / ${formatFileSize(item.totalBytes)}`
                : formatFileSize(item.bytesLoaded),
            );
          }
          if (isDeterminate) {
            statsParts.push(`${item.percent}%`);
          }
          const canOpen = Boolean(item.onOpen || item.musicRoute || item.linkViewId);
          const showControls = Boolean(
            item.onPause ||
              item.onResume ||
              item.onCancel ||
              item.onRetry ||
              item.onRestartFromScratch ||
              canOpen ||
              item.onDismiss,
          );

          return (
            <article
              key={item.id}
              data-testid={`activity-card-${item.kind}`}
              data-status={item.status}
              className={`rounded-2xl border bg-surface-elevated/90 p-3 space-y-2.5 shadow-sm transition-colors ${pill.cardCls}`}
            >
              <div className="flex items-start gap-2.5">
                <div className={`w-9 h-9 rounded-xl border inline-flex items-center justify-center shrink-0 ${kind.tileCls}`}>
                  <KindIcon size={16} aria-hidden="true" />
                </div>
                <div className="flex-1 min-w-0 space-y-1">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <h5 className="text-xs font-semibold text-slate-100 leading-snug truncate" title={item.title}>
                        {item.title}
                      </h5>
                      <div className="flex items-center gap-1.5 mt-0.5 min-w-0">
                        <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 shrink-0">
                          {kind.label}
                        </span>
                        {item.subtitle && (
                          <>
                            <span className="text-slate-600 text-[10px]" aria-hidden="true">·</span>
                            <span className="text-[11px] text-slate-400 truncate" title={item.subtitle}>
                              {item.subtitle}
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                    <span className={`inline-flex h-5 shrink-0 items-center justify-center rounded-full border px-2 text-[10px] font-semibold leading-tight whitespace-nowrap ${pill.cls}`}>
                      {pill.label}
                    </span>
                  </div>
                </div>
              </div>

              {(ACTIVE_SET.has(item.status) || item.status === 'completed' || item.status === 'failed') && (
                <div className="space-y-1.5">
                  <progress
                    className="imagex-offline-progress block w-full h-1.5"
                    data-state={item.status}
                    max={100}
                    value={isDeterminate ? item.percent! : undefined}
                    aria-label={`${item.title} — ${pill.label}`}
                  />
                  {statsParts.length > 0 && (
                    <div className="flex items-center justify-end text-[10.5px] font-mono text-slate-300 tabular-nums">
                      <span>{statsParts.join(' · ')}</span>
                    </div>
                  )}
                </div>
              )}

              {item.status === 'failed' && item.errorMessage && (
                <p
                  data-testid="activity-error-message"
                  className="text-[11.5px] leading-snug text-rose-300 bg-rose-500/10 border border-rose-500/25 rounded-xl px-2.5 py-2 break-words line-clamp-3"
                >
                  {item.errorMessage}
                </p>
              )}

              {item.status === 'paused' && item.errorMessage && (
                <p
                  data-testid="activity-paused-message"
                  className="text-[11.5px] leading-snug text-amber-300 bg-amber-500/10 border border-amber-500/25 rounded-xl px-2.5 py-2 break-words"
                >
                  {item.errorMessage}
                </p>
              )}

              {showControls && (
                <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {item.onPause && (
                      <button
                        type="button"
                        onClick={item.onPause}
                        className="h-8 px-2.5 rounded-lg inline-flex items-center justify-center gap-1 border border-border bg-surface hover:bg-surface-hover text-[11px] font-semibold text-slate-200 leading-tight transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <Pause size={12} aria-hidden="true" />
                        <span>{t.activityPause || 'Pause'}</span>
                      </button>
                    )}
                    {item.onResume && (
                      <button
                        type="button"
                        onClick={item.onResume}
                        className="h-8 px-2.5 rounded-lg inline-flex items-center justify-center gap-1 border border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 text-[11px] font-semibold text-amber-200 leading-tight transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <Play size={12} aria-hidden="true" />
                        <span>{t.activityResume || 'Resume'}</span>
                      </button>
                    )}
                    {item.onRetry && (
                      <button
                        type="button"
                        onClick={item.onRetry}
                        className="h-8 px-2.5 rounded-lg inline-flex items-center justify-center gap-1 border border-brand-500/40 bg-brand-500/15 hover:bg-brand-500/25 text-[11px] font-semibold text-brand-300 leading-tight transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        <span>{t.activityRetry || 'Retry'}</span>
                      </button>
                    )}
                    {item.onRestartFromScratch && (
                      <button
                        type="button"
                        onClick={item.onRestartFromScratch}
                        className="h-8 px-2.5 rounded-lg inline-flex items-center justify-center gap-1 border border-rose-500/35 bg-rose-500/10 hover:bg-rose-500/20 text-[11px] font-semibold text-rose-200 leading-tight transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        <span>{t.activityRestartFromScratch}</span>
                      </button>
                    )}
                    {item.onCancel && (
                      <button
                        type="button"
                        onClick={item.onCancel}
                        className="h-8 px-2.5 rounded-lg inline-flex items-center justify-center gap-1 border border-border bg-surface hover:border-rose-500/40 hover:bg-rose-500/15 text-[11px] font-semibold text-slate-300 hover:text-rose-200 leading-tight transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <X size={12} aria-hidden="true" />
                        <span>{t.activityCancel || 'Cancel'}</span>
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 ml-auto">
                    {canOpen && (
                      <button
                        type="button"
                        onClick={() => handleOpenItem(item)}
                        className="h-8 px-2.5 rounded-lg inline-flex items-center justify-center gap-1 border border-border bg-surface hover:bg-surface-hover text-[11px] font-semibold text-slate-200 leading-tight transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <ExternalLink size={12} aria-hidden="true" />
                        <span>{t.activityOpen || 'Open'}</span>
                      </button>
                    )}
                    {item.onDismiss && (
                      <button
                        type="button"
                        onClick={item.onDismiss}
                        aria-label={t.dismiss || 'Dismiss'}
                        title={t.dismiss || 'Dismiss'}
                        className="h-8 w-8 rounded-lg inline-flex items-center justify-center border border-transparent hover:border-border hover:bg-surface text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
                      >
                        <X size={13} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
};
