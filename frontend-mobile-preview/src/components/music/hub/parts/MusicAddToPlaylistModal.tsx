/**
 * Multi-select "Add to playlist" modal (Plan 3 §5.6 & §7.3).
 *
 * - Pre-checks playlists that already contain the single target track.
 * - For batch additions with duplicates, offers inline prompt: "Skip duplicates" vs "Add all".
 * - Allows quick playlist creation without leaving the modal.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { ListMusic, Plus } from 'lucide-react';
import type { MusicUserPlaylist } from '../../../../types/musicLab';
import { MusicBottomSheet } from './MusicBottomSheet';

export interface MusicAddToPlaylistModalProps {
  open: boolean;
  recordingIds: string[];
  playlists: MusicUserPlaylist[];
  labels: {
    title: string;
    newPlaylist: string;
    done: string;
    batchDuplicatesPrompt: string;
    skipDuplicates: string;
    addAllAnyway: string;
    tracksCount: string;
    close: string;
    dragHandle: string;
  };
  onClose: () => void;
  onApply: (changes: {
    addTo: string[];
    removeFrom: string[];
    skipDuplicates: boolean;
  }) => Promise<void> | void;
  onQuickCreatePlaylist: (name: string) => Promise<MusicUserPlaylist>;
}

export const MusicAddToPlaylistModal: React.FC<MusicAddToPlaylistModalProps> = ({
  open,
  recordingIds,
  playlists,
  labels,
  onClose,
  onApply,
  onQuickCreatePlaylist,
}) => {
  const isSingle = recordingIds.length === 1;
  const singleId = isSingle ? recordingIds[0] : null;

  const initialMembership = useMemo(() => {
    const map = new Set<string>();
    if (singleId) {
      for (const pl of playlists) {
        if (pl.entries.some((e) => e.recording_id === singleId)) {
          map.add(pl.playlist_id);
        }
      }
    }
    return map;
  }, [playlists, singleId]);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [quickName, setQuickName] = useState('');
  const [duplicateConflict, setDuplicateConflict] = useState<{ count: number } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSelectedIds(new Set(initialMembership));
    setDuplicateConflict(null);
    setQuickName('');
  }, [open, initialMembership]);

  const togglePlaylist = (playlistId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(playlistId)) next.delete(playlistId);
      else next.add(playlistId);
      return next;
    });
  };

  const commitSelection = async (skipDuplicates: boolean) => {
    const addTo = Array.from(selectedIds).filter((id) => !initialMembership.has(id));
    const removeFrom = isSingle
      ? Array.from(initialMembership).filter((id) => !selectedIds.has(id))
      : [];
    setBusy(true);
    try {
      await onApply({ addTo, removeFrom, skipDuplicates });
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const handleDone = () => {
    if (!isSingle && selectedIds.size > 0) {
      let dupCount = 0;
      for (const plId of selectedIds) {
        const pl = playlists.find((p) => p.playlist_id === plId);
        if (!pl) continue;
        const existingSet = new Set(pl.entries.map((e) => e.recording_id));
        for (const recId of recordingIds) {
          if (existingSet.has(recId)) dupCount += 1;
        }
      }
      if (dupCount > 0 && !duplicateConflict) {
        setDuplicateConflict({ count: dupCount });
        return;
      }
    }
    void commitSelection(true);
  };

  return (
    <MusicBottomSheet
      open={open}
      onClose={onClose}
      title={labels.title}
      desktopMaxWidth={460}
      containsInput
      closeLabel={labels.close}
      dragHandleLabel={labels.dragHandle}
    >
      <div className="space-y-4">
        {/* Quick create playlist inline */}
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!quickName.trim() || busy) return;
            setBusy(true);
            try {
              const created = await onQuickCreatePlaylist(quickName.trim());
              setSelectedIds((prev) => new Set(prev).add(created.playlist_id));
              setQuickName('');
            } finally {
              setBusy(false);
            }
          }}
          className="flex gap-2"
        >
          <input
            type="text"
            value={quickName}
            onChange={(e) => setQuickName(e.target.value)}
            placeholder={labels.newPlaylist}
            className="flex-1 min-w-0 h-11 px-3 rounded-xl bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-base text-[var(--tl-text-primary,#f1f5f9)] focus:outline-none focus:border-[var(--tl-accent,#38bdf8)]"
          />
          <button
            type="submit"
            disabled={!quickName.trim() || busy}
            className="min-w-[44px] min-h-[44px] px-3 rounded-xl bg-[var(--tl-surface-elevated,#1e293b)] border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-primary,#f1f5f9)] flex items-center justify-center disabled:opacity-45"
            aria-label={labels.newPlaylist}
          >
            <Plus size={18} />
          </button>
        </form>

        {/* Multi-select playlist checkboxes */}
        <div className="space-y-1 max-h-[45vh] overflow-y-auto">
          {playlists.map((pl) => {
            const checked = selectedIds.has(pl.playlist_id);
            return (
              <label
                key={pl.playlist_id}
                className="flex items-center gap-3 p-2.5 rounded-xl hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => togglePlaylist(pl.playlist_id)}
                  className="h-4 w-4 accent-[var(--tl-accent,#38bdf8)]"
                />
                <div className="w-9 h-9 rounded-lg bg-[var(--tl-surface,#111827)] flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] shrink-0">
                  <ListMusic size={16} />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                    {pl.name}
                  </p>
                  <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">
                    {labels.tracksCount.replace('{count}', String(pl.entries.length))}
                  </p>
                </div>
              </label>
            );
          })}
        </div>

        {/* Batch duplicate prompt (§5.6) */}
        {duplicateConflict && (
          <div className="p-3 rounded-xl bg-amber-500/[0.12] border border-amber-400/30 space-y-2.5">
            <p className="text-xs font-medium text-amber-200">
              {labels.batchDuplicatesPrompt.replace('{count}', String(duplicateConflict.count))}
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void commitSelection(true)}
                className="flex-1 min-h-[40px] rounded-full text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]"
              >
                {labels.skipDuplicates}
              </button>
              <button
                type="button"
                onClick={() => void commitSelection(false)}
                className="flex-1 min-h-[40px] rounded-full text-xs font-semibold border border-amber-400/40 text-amber-100"
              >
                {labels.addAllAnyway}
              </button>
            </div>
          </div>
        )}

        {!duplicateConflict && (
          <button
            type="button"
            disabled={busy}
            onClick={handleDone}
            className="w-full min-h-[44px] rounded-full text-sm font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] disabled:opacity-45"
          >
            {labels.done}
          </button>
        )}
      </div>
    </MusicBottomSheet>
  );
};
