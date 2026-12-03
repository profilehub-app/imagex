/**
 * Keyboard Shortcuts Reference Dialog (`?` — Phase 9 / U5 — Plan 3 §7.4).
 */

import React from 'react';
import { Keyboard } from 'lucide-react';
import { useAppStore } from '../../../../store/useAppStore';
import { translations } from '../../../../i18n/translations';
import { MusicBottomSheet } from './MusicBottomSheet';

export interface MusicShortcutsDialogProps {
  open: boolean;
  onClose: () => void;
}

export const MusicShortcutsDialog: React.FC<MusicShortcutsDialogProps> = ({ open, onClose }) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const st = t.shortcuts;

  const rows: Array<[string, string]> = [
    ['Space / K', st.playPause],
    ['← / →', st.seekStep],
    ['Shift + ← / →', st.prevNext],
    ['↑ / ↓', st.volumeStep],
    ['M', st.mute],
    ['S', st.shuffle],
    ['R', st.repeat],
    ['Q', st.queue],
    ['L / Shift + L', st.lyrics],
    ['E', st.equalizer],
    ['D', st.devices],
    ['I', st.contextPanel],
    ['H', st.likeTrack],
    ['/ · Ctrl+Shift+F', st.focusSearch],
    ['Ctrl+Shift+B', st.focusLibraryRail],
    ['?', st.openHelp],
  ];

  return (
    <MusicBottomSheet
      open={open}
      onClose={onClose}
      title={st.title}
      closeLabel={t.close}
      dragHandleLabel={t.sheet.dragHandle}
      desktopPresentation="dialog"
      desktopMaxWidth={560}
    >
      <div className="p-4 space-y-3">
        <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] flex items-center gap-1.5">
          <Keyboard size={14} className="text-[var(--music-accent-strong)]" />
          {st.safeNotice}
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {rows.map(([keys, desc]) => (
            <div
              key={keys}
              className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border,rgba(148,163,184,0.14))]"
            >
              <span className="text-xs text-[var(--tl-text-primary,#f1f5f9)]">{desc}</span>
              <kbd className="px-2 py-0.5 rounded-md text-[11px] font-mono font-bold bg-[var(--tl-surface-elevated,#1e293b)] border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--music-accent-strong)] shrink-0">
                {keys}
              </kbd>
            </div>
          ))}
        </div>
      </div>
    </MusicBottomSheet>
  );
};
