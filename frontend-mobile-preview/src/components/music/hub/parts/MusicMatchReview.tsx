/**
 * Side-by-side recording version reviewer with temporary preview `<audio>` deck
 * that NEVER destroys the main player queue (Plan 3 §5.6).
 */

import React, { useEffect, useRef, useState } from 'react';
import { Check, Play, Square } from 'lucide-react';
import type { MusicImportEntryCandidate, MusicImportJobEntry } from '../../../../services/musicApi';
import { getStreamAudioUrl, getTrackAudioUrl } from '../../../../services/musicApi';
import { MusicBottomSheet } from './MusicBottomSheet';

export interface MusicMatchReviewProps {
  open: boolean;
  entry: MusicImportJobEntry | null;
  labels: {
    reviewTitle: string;
    listenPreview: string;
    stopPreview: string;
    chooseCandidate: string;
    skipReview: string;
    keepWithoutAudio: string;
    close: string;
    dragHandle: string;
  };
  onClose: () => void;
  onSelectCandidate: (entry: MusicImportJobEntry, ref: { provider: string; kind: string; id: string } | null) => Promise<void> | void;
}

export const MusicMatchReview: React.FC<MusicMatchReviewProps> = ({
  open,
  entry,
  labels,
  onClose,
  onSelectCandidate,
}) => {
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const [playingCandId, setPlayingCandId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const stopPreview = () => {
    const el = previewAudioRef.current;
    if (el) {
      el.pause();
      el.removeAttribute('src');
      el.load();
    }
    setPlayingCandId(null);
  };

  useEffect(() => {
    if (!open) stopPreview();
    return () => stopPreview();
  }, [open]);

  if (!entry) return null;

  const toggleCandidatePreview = (cand: MusicImportEntryCandidate) => {
    const cid = `${cand.ref.provider}:${cand.ref.id}`;
    if (playingCandId === cid) {
      stopPreview();
      return;
    }
    const url =
      cand.ref.provider === 'youtube_music'
        ? getStreamAudioUrl(cand.ref.id)
        : getTrackAudioUrl(cand.ref.id);
    const el = previewAudioRef.current;
    if (!el) return;
    el.src = url;
    el.currentTime = 0;
    void el.play().catch(() => undefined);
    setPlayingCandId(cid);
  };

  const title = String(entry.metadata.title || entry.origin_entry_id);
  const artists = Array.isArray(entry.metadata.artists) ? entry.metadata.artists.join(', ') : '';

  return (
    <MusicBottomSheet
      open={open}
      onClose={() => {
        stopPreview();
        onClose();
      }}
      title={labels.reviewTitle}
      desktopMaxWidth={560}
      closeLabel={labels.close}
      dragHandleLabel={labels.dragHandle}
    >
      <audio
        ref={previewAudioRef}
        onEnded={() => setPlayingCandId(null)}
        className="hidden"
      />

      <div className="space-y-4">
        {/* Source row metadata */}
        <div className="p-3 rounded-xl bg-[var(--tl-surface,#111827)] border border-[var(--tl-border,rgba(148,163,184,0.18))]">
          <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)]">{title}</p>
          {artists && (
            <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{artists}</p>
          )}
        </div>

        {/* Ranked candidates with isolated preview playback */}
        <div className="space-y-2">
          {entry.candidates.map((cand) => {
            const cid = `${cand.ref.provider}:${cand.ref.id}`;
            const isPreviewing = playingCandId === cid;
            return (
              <div
                key={cid}
                className="flex items-center gap-2.5 p-3 rounded-xl bg-[var(--tl-surface,#111827)] border border-[var(--tl-border,rgba(148,163,184,0.16))]"
              >
                <button
                  type="button"
                  onClick={() => toggleCandidatePreview(cand)}
                  aria-label={isPreviewing ? labels.stopPreview : labels.listenPreview}
                  className="min-w-[40px] min-h-[40px] rounded-full flex items-center justify-center bg-[var(--tl-accent-soft,rgba(56,189,248,0.18))] text-[var(--music-accent-strong)] shrink-0"
                >
                  {isPreviewing ? <Square size={14} fill="currentColor" /> : <Play size={15} fill="currentColor" className="translate-x-[1px]" />}
                </button>

                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                    {cand.title || cand.ref.id}
                    {cand.version_tag ? ` (${cand.version_tag})` : ''}
                  </p>
                  {cand.artists && cand.artists.length > 0 && (
                    <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                      {cand.artists.join(', ')}
                    </p>
                  )}
                </div>

                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    stopPreview();
                    setBusy(true);
                    try {
                      await onSelectCandidate(entry, cand.ref);
                      onClose();
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="min-h-[38px] px-3.5 rounded-full text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] inline-flex items-center gap-1 shrink-0"
                >
                  <Check size={13} />
                  {labels.chooseCandidate}
                </button>
              </div>
            );
          })}
        </div>

        {/* Skip / Keep without audio */}
        <div className="flex flex-wrap gap-2 pt-2 border-t border-[var(--tl-border,rgba(148,163,184,0.16))]">
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              stopPreview();
              setBusy(true);
              try {
                await onSelectCandidate(entry, null);
                onClose();
              } finally {
                setBusy(false);
              }
            }}
            className="flex-1 min-h-[42px] rounded-full text-xs font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-primary,#f1f5f9)]"
          >
            {labels.keepWithoutAudio}
          </button>
          <button
            type="button"
            onClick={() => {
              stopPreview();
              onClose();
            }}
            className="min-h-[42px] px-5 rounded-full text-xs font-semibold text-[var(--tl-text-secondary,#94a3b8)]"
          >
            {labels.skipReview}
          </button>
        </div>
      </div>
    </MusicBottomSheet>
  );
};
