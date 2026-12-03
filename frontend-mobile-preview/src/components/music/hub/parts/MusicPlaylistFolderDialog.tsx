/**
 * Playlist folders manager modal via `MusicBottomSheet` (Plan 3 §5.6 & §7.3).
 */

import React, { useState } from 'react';
import { Folder, Plus, Trash2 } from 'lucide-react';
import type { PlaylistFolderRecord } from '../../../../types/musicHub';
import { MusicBottomSheet } from './MusicBottomSheet';

export interface MusicPlaylistFolderDialogProps {
  open: boolean;
  folders: PlaylistFolderRecord[];
  labels: {
    foldersTitle: string;
    newFolderPlaceholder: string;
    addFolder: string;
    close: string;
    dragHandle: string;
  };
  onClose: () => void;
  onCreateFolder: (name: string) => Promise<unknown>;
  onDeleteFolder: (folderId: string) => Promise<void>;
}

export const MusicPlaylistFolderDialog: React.FC<MusicPlaylistFolderDialogProps> = ({
  open,
  folders,
  labels,
  onClose,
  onCreateFolder,
  onDeleteFolder,
}) => {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      await onCreateFolder(name.trim());
      setName('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <MusicBottomSheet
      open={open}
      onClose={onClose}
      title={labels.foldersTitle}
      desktopMaxWidth={420}
      containsInput
      closeLabel={labels.close}
      dragHandleLabel={labels.dragHandle}
    >
      <div className="space-y-4">
        <form onSubmit={handleCreate} className="flex gap-2">
          <input
            type="text"
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={labels.newFolderPlaceholder}
            className="flex-1 min-w-0 h-11 px-3 rounded-xl bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-base text-[var(--tl-text-primary,#f1f5f9)] focus:outline-none focus:border-[var(--tl-accent,#38bdf8)]"
          />
          <button
            type="submit"
            disabled={!name.trim() || busy}
            className="min-h-[44px] px-4 rounded-xl text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] inline-flex items-center gap-1.5 disabled:opacity-45"
          >
            <Plus size={15} />
            {labels.addFolder}
          </button>
        </form>

        <div className="space-y-1.5">
          {folders.map((folder) => (
            <div
              key={folder.folder_id}
              className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[var(--tl-surface,#111827)] border border-[var(--tl-border,rgba(148,163,184,0.14))]"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <Folder size={16} className="text-[var(--music-accent-strong)] shrink-0" />
                <span className="text-sm font-medium text-[var(--tl-text-primary,#f1f5f9)] truncate">
                  {folder.name}
                </span>
              </div>
              <button
                type="button"
                onClick={() => void onDeleteFolder(folder.folder_id)}
                aria-label={folder.name}
                className="min-w-[36px] min-h-[36px] rounded-full flex items-center justify-center text-rose-400 hover:bg-rose-500/10"
              >
                <Trash2 size={15} />
              </button>
            </div>
          ))}
        </div>
      </div>
    </MusicBottomSheet>
  );
};
