/**
 * Floating batch selection action bar anchored 12px above Dock/Mini-player (Plan 3 §5.5).
 * Actions: Play next · Add to queue · Add to playlist · Save offline · Remove · Clear selection.
 */

import React from 'react';
import { Download, ListEnd, ListPlus, Trash2, X } from 'lucide-react';

export interface MusicBatchActionBarProps {
  selectedCount: number;
  canRemove?: boolean;
  labels: {
    selectedCount: string;
    playNext: string;
    addToQueue: string;
    addToPlaylist: string;
    saveOffline: string;
    remove: string;
    clear: string;
  };
  onPlayNext?: () => void;
  onAddToQueue?: () => void;
  onAddToPlaylist?: () => void;
  onSaveOffline?: () => void;
  onRemove?: () => void;
  onClear: () => void;
}

export const MusicBatchActionBar: React.FC<MusicBatchActionBarProps> = ({
  selectedCount,
  canRemove = false,
  labels,
  onPlayNext,
  onAddToQueue,
  onAddToPlaylist,
  onSaveOffline,
  onRemove,
  onClear,
}) => {
  if (selectedCount <= 0) return null;

  return (
    <div
      role="region"
      aria-label={labels.selectedCount.replace('{count}', String(selectedCount))}
      className="fixed left-3 right-3 sm:left-1/2 sm:-translate-x-1/2 sm:w-auto sm:max-w-2xl z-[25] rounded-2xl bg-[var(--tl-surface-elevated,#151e30)] border border-[var(--tl-accent-border,rgba(56,189,248,0.45))] shadow-2xl px-3 py-2 flex flex-wrap items-center gap-2 backdrop-blur-xl"
      style={{ bottom: 'calc(var(--music-bottom-offset, 0px) + 12px)' }}
    >
      <span className="text-xs font-extrabold text-[var(--music-accent-strong)] px-2">
        {labels.selectedCount.replace('{count}', String(selectedCount))}
      </span>

      <div className="flex flex-wrap items-center gap-1.5 flex-1">
        {onPlayNext && (
          <button
            type="button"
            onClick={onPlayNext}
            className="min-h-[36px] px-2.5 rounded-full text-xs font-semibold bg-[var(--tl-surface,#111827)] text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1"
          >
            <ListEnd size={14} />
            <span>{labels.playNext}</span>
          </button>
        )}
        {onAddToQueue && (
          <button
            type="button"
            onClick={onAddToQueue}
            className="min-h-[36px] px-2.5 rounded-full text-xs font-semibold bg-[var(--tl-surface,#111827)] text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1"
          >
            <ListPlus size={14} />
            <span>{labels.addToQueue}</span>
          </button>
        )}
        {onAddToPlaylist && (
          <button
            type="button"
            onClick={onAddToPlaylist}
            className="min-h-[36px] px-2.5 rounded-full text-xs font-semibold bg-[var(--tl-surface,#111827)] text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1"
          >
            <ListPlus size={14} />
            <span>{labels.addToPlaylist}</span>
          </button>
        )}
        {onSaveOffline && (
          <button
            type="button"
            onClick={onSaveOffline}
            className="min-h-[36px] px-2.5 rounded-full text-xs font-semibold bg-[var(--tl-surface,#111827)] text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1"
          >
            <Download size={14} />
            <span>{labels.saveOffline}</span>
          </button>
        )}
        {canRemove && onRemove && (
          <button
            type="button"
            onClick={onRemove}
            className="min-h-[36px] px-2.5 rounded-full text-xs font-semibold bg-rose-500/20 text-rose-300 inline-flex items-center gap-1"
          >
            <Trash2 size={14} />
            <span>{labels.remove}</span>
          </button>
        )}
      </div>

      <button
        type="button"
        onClick={onClear}
        aria-label={labels.clear}
        className="min-w-[36px] min-h-[36px] rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]"
      >
        <X size={16} />
      </button>
    </div>
  );
};
