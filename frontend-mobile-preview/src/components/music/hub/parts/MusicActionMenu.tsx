import React, { useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { MusicBottomSheet } from './MusicBottomSheet';

type MusicActionMenuProps = {
  label: string;
  closeLabel: string;
  dragHandleLabel: string;
  className?: string;
  children: (close: () => void) => React.ReactNode;
};

export function MusicActionMenu({
  label, closeLabel, dragHandleLabel, className = 'w-11 h-11', children,
}: MusicActionMenuProps) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return (
    <div className="music-slot-wrap">
      <button
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        className={`music-tier1 relative inline-flex shrink-0 items-center justify-center rounded-full border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] ${className}`}
      >
        <span className="music-action-menu-face pointer-events-none inline-flex h-full w-full items-center justify-center rounded-full">
          <MoreHorizontal size={18} aria-hidden="true" />
        </span>
      </button>
      <MusicBottomSheet
        open={open}
        onClose={close}
        title={label}
        closeLabel={closeLabel}
        dragHandleLabel={dragHandleLabel}
        desktopPresentation="popover"
        desktopMaxWidth={360}
      >
        <div className="flex flex-col gap-1">{children(close)}</div>
      </MusicBottomSheet>
    </div>
  );
}

export function MusicActionMenuItem({ className = '', ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={`music-tier1 min-h-10 inline-flex items-center gap-2 rounded-lg px-3 text-left text-sm leading-tight hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] disabled:opacity-45 ${className}`}
      {...props}
    />
  );
}
