/**
 * Create / Edit User Playlist modal via `MusicBottomSheet` (Plan 3 §5.6).
 * Includes name (1-120), description (0-500), folder assignment,
 * `exclude_from_taste` toggle, and named deletion confirmation.
 */

import React, { useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import type { MusicUserPlaylist } from '../../../../types/musicLab';
import type { PlaylistFolderRecord } from '../../../../types/musicHub';
import { MusicBottomSheet } from './MusicBottomSheet';
import { MusicToggleSwitch } from './MusicToggleSwitch';

export interface MusicPlaylistDialogProps {
  open: boolean;
  playlist: MusicUserPlaylist | null;
  folders: PlaylistFolderRecord[];
  initialFolderId?: string | null;
  initialExcludeFromTaste?: boolean;
  labels: {
    newPlaylist: string;
    editPlaylist: string;
    deletePlaylist: string;
    deleteConfirmPrompt: string;
    playlistNameLabel: string;
    playlistDescLabel: string;
    playlistFolderLabel: string;
    noFolder: string;
    excludeFromTaste: string;
    excludeFromTasteHint: string;
    save: string;
    create: string;
    cancel: string;
    close: string;
    dragHandle: string;
  };
  onClose: () => void;
  onSave: (payload: {
    name: string;
    description: string;
    folderId: string | null;
    excludeFromTaste: boolean;
  }) => Promise<void> | void;
  onDelete?: (playlistId: string) => Promise<void> | void;
}

export const MusicPlaylistDialog: React.FC<MusicPlaylistDialogProps> = ({
  open,
  playlist,
  folders,
  initialFolderId = null,
  initialExcludeFromTaste = false,
  labels,
  onClose,
  onSave,
  onDelete,
}) => {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [folderId, setFolderId] = useState<string>('');
  const [excludeFromTaste, setExcludeFromTaste] = useState(false);
  const [deleteStep, setDeleteStep] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(playlist?.name || '');
    setDescription(playlist?.description || '');
    setFolderId(initialFolderId || '');
    setExcludeFromTaste(initialExcludeFromTaste);
    setDeleteStep(false);
    setDeleteConfirmText('');
    setBusy(false);
  }, [open, playlist, initialFolderId, initialExcludeFromTaste]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = name.trim();
    if (!cleaned || busy) return;
    setBusy(true);
    try {
      await onSave({
        name: cleaned.slice(0, 120),
        description: description.trim().slice(0, 500),
        folderId: folderId || null,
        excludeFromTaste,
      });
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const canConfirmDelete =
    Boolean(playlist) && deleteConfirmText.trim().toLowerCase() === playlist!.name.trim().toLowerCase();

  return (
    <MusicBottomSheet
      open={open}
      onClose={onClose}
      title={playlist ? labels.editPlaylist : labels.newPlaylist}
      desktopMaxWidth={460}
      containsInput
      closeLabel={labels.close}
      dragHandleLabel={labels.dragHandle}
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <label className="block space-y-1">
          <span className="text-xs font-semibold text-[var(--tl-text-secondary,#94a3b8)]">
            {labels.playlistNameLabel}
          </span>
          <input
            type="text"
            required
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full h-11 px-3 rounded-xl bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-base text-[var(--tl-text-primary,#f1f5f9)] focus:outline-none focus:border-[var(--tl-accent,#38bdf8)]"
          />
        </label>

        <label className="block space-y-1">
          <span className="text-xs font-semibold text-[var(--tl-text-secondary,#94a3b8)]">
            {labels.playlistDescLabel}
          </span>
          <textarea
            rows={3}
            maxLength={500}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="w-full p-3 rounded-xl bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-sm text-[var(--tl-text-primary,#f1f5f9)] focus:outline-none focus:border-[var(--tl-accent,#38bdf8)] resize-none"
          />
        </label>

        {folders.length > 0 && (
          <label className="block space-y-1">
            <span className="text-xs font-semibold text-[var(--tl-text-secondary,#94a3b8)]">
              {labels.playlistFolderLabel}
            </span>
            <select
              value={folderId}
              onChange={(e) => setFolderId(e.target.value)}
              className="w-full h-11 px-3 rounded-xl bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-sm text-[var(--tl-text-primary,#f1f5f9)]"
            >
              <option value="">{labels.noFolder}</option>
              {folders.map((f) => (
                <option key={f.folder_id} value={f.folder_id}>
                  {f.name}
                </option>
              ))}
            </select>
          </label>
        )}

        <div className="flex items-start justify-between gap-3 p-3 rounded-xl bg-[var(--tl-surface,#111827)] border border-[var(--tl-border,rgba(148,163,184,0.16))]">
          <span className="space-y-0.5 min-w-0 flex-1">
            <span className="block text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">
              {labels.excludeFromTaste}
            </span>
            <span className="block text-xs text-[var(--tl-text-secondary,#94a3b8)]">
              {labels.excludeFromTasteHint}
            </span>
          </span>
          <MusicToggleSwitch
            checked={excludeFromTaste}
            onChange={setExcludeFromTaste}
            ariaLabel={labels.excludeFromTaste}
            className="mt-0.5"
          />
        </div>

        <div className="flex gap-2 pt-1">
          <button
            type="submit"
            disabled={!name.trim() || busy}
            className="flex-1 min-h-[44px] rounded-full text-sm font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] disabled:opacity-45"
          >
            {playlist ? labels.save : labels.create}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] px-4 rounded-full text-sm font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-primary,#f1f5f9)]"
          >
            {labels.cancel}
          </button>
        </div>

        {playlist && onDelete && (
          <div className="pt-3 border-t border-[var(--tl-border,rgba(148,163,184,0.16))] space-y-2">
            {!deleteStep ? (
              <button
                type="button"
                onClick={() => setDeleteStep(true)}
                className="w-full min-h-[40px] rounded-xl text-xs font-semibold text-rose-400 hover:bg-rose-500/10 inline-flex items-center justify-center gap-1.5"
              >
                <Trash2 size={14} />
                {labels.deletePlaylist}
              </button>
            ) : (
              <div className="space-y-2 p-3 rounded-xl bg-rose-500/10 border border-rose-500/30">
                <p className="text-xs text-rose-200">{labels.deleteConfirmPrompt}</p>
                <input
                  type="text"
                  value={deleteConfirmText}
                  onChange={(e) => setDeleteConfirmText(e.target.value)}
                  placeholder={playlist.name}
                  className="w-full h-10 px-3 rounded-lg bg-[var(--tl-bg,#0b0f19)] border border-rose-500/40 text-sm text-[var(--tl-text-primary,#f1f5f9)]"
                />
                <button
                  type="button"
                  disabled={!canConfirmDelete || busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await onDelete(playlist.playlist_id);
                      onClose();
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="w-full min-h-[40px] rounded-full text-xs font-bold bg-rose-600 text-white disabled:opacity-45"
                >
                  {labels.deletePlaylist}
                </button>
              </div>
            )}
          </div>
        )}
      </form>
    </MusicBottomSheet>
  );
};
