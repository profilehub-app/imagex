/**
 * Live Import Job Report with counters, review filter, and resume/cancel controls (Plan 3 §5.6).
 */

import React, { useMemo, useState } from 'react';
import { AlertCircle, CheckCircle2, HelpCircle, Play, RefreshCw, XCircle } from 'lucide-react';
import type { MusicImportJobEntry, MusicImportJobResponse } from '../../../../services/musicApi';
import { MusicCoverMosaic } from './MusicCoverMosaic';

export interface MusicImportReportProps {
  job: MusicImportJobResponse;
  savedOnDeviceCount: number;
  labels: {
    progressSummary: string;
    filterAll: string;
    filterReview: string;
    filterUnavailable: string;
    resumeBtn: string;
    cancelBtn: string;
    reviewBadge: string;
    noAudioBadge: string;
  };
  onOpenReview: (entry: MusicImportJobEntry) => void;
  onResume: () => void;
  onCancel: () => void;
}

export const MusicImportReport: React.FC<MusicImportReportProps> = ({
  job,
  savedOnDeviceCount,
  labels,
  onOpenReview,
  onResume,
  onCancel,
}) => {
  const [filter, setFilter] = useState<'all' | 'review' | 'unavailable'>('all');

  const filteredItems = useMemo(() => {
    if (filter === 'review') {
      return job.items.filter(
        (e) => e.match_status === 'review' || e.match_status === 'pending_match',
      );
    }
    if (filter === 'unavailable') {
      return job.items.filter((e) => e.match_status === 'unavailable');
    }
    return job.items;
  }, [job.items, filter]);

  return (
    <section className="rounded-2xl p-4 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.75))] border border-[var(--tl-border,rgba(148,163,184,0.18))] space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 className="text-base font-extrabold text-[var(--tl-text-primary,#f1f5f9)]">
            {job.title}
          </h3>
          <p className="text-xs font-mono text-[var(--tl-text-secondary,#cbd5e1)]">
            {labels.progressSummary
              .replace('{imported}', String(job.seen))
              .replace('{playable}', String(job.matched))
              .replace('{saved}', String(savedOnDeviceCount))}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {job.state !== 'completed' && (
            <button
              type="button"
              onClick={onResume}
              className="min-h-[36px] px-3 rounded-full text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] inline-flex items-center gap-1"
            >
              <RefreshCw size={13} />
              {labels.resumeBtn}
            </button>
          )}
          {job.state !== 'completed' && job.state !== 'cancelled' && (
            <button
              type="button"
              onClick={onCancel}
              className="min-h-[36px] px-3 rounded-full text-xs font-semibold border border-rose-500/40 text-rose-300 inline-flex items-center gap-1"
            >
              <XCircle size={13} />
              {labels.cancelBtn}
            </button>
          )}
        </div>
      </div>

      {/* Filter Tabs */}
      <div className="flex flex-wrap gap-2">
        {(
          [
            ['all', labels.filterAll],
            ['review', labels.filterReview.replace('{count}', String(job.review))],
            ['unavailable', labels.filterUnavailable.replace('{count}', String(job.unavailable))],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setFilter(key)}
            className={`min-h-[34px] px-3 rounded-full text-xs font-semibold transition-colors ${
              filter === key
                ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.2))] text-[var(--music-accent-strong)] border border-[var(--tl-accent-border,rgba(56,189,248,0.45))]'
                : 'bg-[var(--tl-surface,#111827)] text-[var(--tl-text-secondary,#94a3b8)] border border-[var(--tl-border,rgba(148,163,184,0.16))]'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Entries List */}
      <div className="max-h-80 overflow-y-auto space-y-1.5">
        {filteredItems.map((entry) => {
          const title = String(entry.metadata.title || entry.origin_entry_id);
          const artists = Array.isArray(entry.metadata.artists) ? entry.metadata.artists.join(', ') : '';
          const needsReview = entry.match_status === 'review' || entry.match_status === 'pending_match';

          return (
            <div
              key={entry.entry_id}
              className="flex items-center gap-3 p-2.5 rounded-xl bg-[var(--tl-surface,#111827)] border border-[var(--tl-border,rgba(148,163,184,0.12))]"
            >
              <span className="w-7 text-right text-xs font-mono text-[var(--tl-text-secondary,#94a3b8)] shrink-0">
                {entry.position}
              </span>
              <div className="w-9 h-9 rounded-lg overflow-hidden shrink-0">
                <MusicCoverMosaic
                  covers={
                    typeof entry.metadata.cover_url === 'string' && entry.metadata.cover_url
                      ? [entry.metadata.cover_url]
                      : []
                  }
                  alt={title}
                  sizeClass="w-9 h-9"
                  roundedClass="rounded-lg"
                  iconSize={14}
                />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                  {title}
                </p>
                {artists && (
                  <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">{artists}</p>
                )}
              </div>

              {entry.match_status === 'matched' ? (
                <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-400 shrink-0">
                  <CheckCircle2 size={14} />
                  <Play size={11} />
                </span>
              ) : needsReview ? (
                <button
                  type="button"
                  onClick={() => onOpenReview(entry)}
                  className="min-h-[34px] px-3 rounded-full text-xs font-bold bg-amber-500/20 border border-amber-400/40 text-amber-200 inline-flex items-center gap-1 shrink-0"
                >
                  <HelpCircle size={13} />
                  {labels.reviewBadge}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => onOpenReview(entry)}
                  className="min-h-[34px] px-3 rounded-full text-xs font-semibold bg-slate-700/60 text-slate-300 inline-flex items-center gap-1 shrink-0"
                >
                  <AlertCircle size={13} />
                  {labels.noAudioBadge}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
};
