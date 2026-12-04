/**
 * Adaptive Playlist Sort Menu (Desktop anchored popover + Mobile bottom sheet).
 *
 * Options match standard music-app playlist sorting:
 * - custom: Custom order (default; enables drag-and-drop / Alt+Arrow reorder)
 * - title: Title (A-Z)
 * - artist: Artist (A-Z)
 * - album: Album (A-Z)
 * - recent: Recently added (newest added first)
 */

import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ArrowUpDown, Check } from 'lucide-react';
import { MusicBottomSheet } from './MusicBottomSheet';

export type PlaylistSortMode = 'custom' | 'title' | 'artist' | 'album' | 'recent';

export interface PlaylistSortLabels {
  sortButton: string;
  sortByTitle: string;
  customOrder: string;
  title: string;
  artist: string;
  album: string;
  recentlyAdded: string;
  cancel: string;
  close?: string;
}

export interface MusicPlaylistSortMenuProps {
  value: PlaylistSortMode;
  onChange: (next: PlaylistSortMode) => void;
  labels: PlaylistSortLabels;
}

function useIsCompactViewport(): boolean {
  const [isCompact, setIsCompact] = useState(() => {
    if (typeof window === 'undefined') return false;
    return (
      window.innerWidth < 768 ||
      (window.matchMedia('(pointer: coarse)').matches && window.innerWidth < 960)
    );
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const update = () => {
      setIsCompact(
        window.innerWidth < 768 ||
          (window.matchMedia('(pointer: coarse)').matches && window.innerWidth < 960),
      );
    };
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  return isCompact;
}

export const MusicPlaylistSortMenu: React.FC<MusicPlaylistSortMenuProps> = ({
  value,
  onChange,
  labels,
}) => {
  const isCompact = useIsCompactViewport();
  const baseId = useId().replace(/:/g, '');
  const triggerId = `music-sort-trigger-${baseId}`;
  const popoverId = `music-sort-popover-${baseId}`;
  const headingId = `music-sort-heading-${baseId}`;

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const enterOnOpenRef = useRef(false);
  const pointerDownTriggerRef = useRef(false);

  const [desktopOpen, setDesktopOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);

  const options: Array<{ id: PlaylistSortMode; label: string }> = [
    { id: 'custom', label: labels.customOrder },
    { id: 'title', label: labels.title },
    { id: 'artist', label: labels.artist },
    { id: 'album', label: labels.album },
    { id: 'recent', label: labels.recentlyAdded },
  ];

  const activeOption = options.find((opt) => opt.id === value) || options[0];
  const isNonDefault = value !== 'custom';

  const supportsPopover =
    typeof HTMLElement !== 'undefined' &&
    Object.prototype.hasOwnProperty.call(HTMLElement.prototype, 'popover');
  const supportsInvoker =
    typeof HTMLButtonElement !== 'undefined' && 'commandForElement' in HTMLButtonElement.prototype;

  const positionFallback = useCallback(() => {
    const popover = popoverRef.current;
    const trigger = triggerRef.current;
    if (!popover || !trigger) return;
    if (typeof CSS !== 'undefined' && CSS.supports?.('position-area: block-end')) return;

    const rect = trigger.getBoundingClientRect();
    const menuWidth = popover.offsetWidth || 240;
    const menuHeight = popover.offsetHeight || 240;
    const margin = 8;

    let left = rect.left;
    if (left + menuWidth > window.innerWidth - margin) {
      left = Math.max(margin, rect.right - menuWidth);
    }
    let top = rect.bottom + 6;
    if (top + menuHeight > window.innerHeight - margin && rect.top - menuHeight - 6 >= margin) {
      top = rect.top - menuHeight - 6;
    }

    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
  }, []);

  const hideDesktopPopover = useCallback(
    (restoreFocus = false) => {
      const popover = popoverRef.current;
      if (!popover) return;
      if (supportsPopover) {
        try {
          if (popover.matches(':popover-open')) {
            popover.hidePopover();
          }
        } catch {
          // Ignore if already closed
        }
      }
      setDesktopOpen(false);
      if (restoreFocus) {
        triggerRef.current?.focus({ preventScroll: true });
      }
    },
    [supportsPopover],
  );

  // Sync native popover toggle events, focus entry on keyboard open, and fallback positioning
  useEffect(() => {
    const popover = popoverRef.current;
    if (!popover || !supportsPopover || isCompact) return;

    const onToggle = (event: Event) => {
      const toggleEv = event as ToggleEvent;
      const nowOpen = toggleEv.newState === 'open';
      setDesktopOpen(nowOpen);
      if (nowOpen) {
        positionFallback();
        if (enterOnOpenRef.current) {
          enterOnOpenRef.current = false;
          const firstItem = menuRef.current?.querySelector<HTMLButtonElement>(
            'button[role="menuitemradio"]:not(:disabled)',
          );
          firstItem?.focus({ preventScroll: true });
        } else if (pointerDownTriggerRef.current) {
          pointerDownTriggerRef.current = false;
          triggerRef.current?.focus({ preventScroll: true });
        }
      } else {
        enterOnOpenRef.current = false;
        pointerDownTriggerRef.current = false;
      }
    };

    popover.addEventListener('toggle', onToggle);
    return () => popover.removeEventListener('toggle', onToggle);
  }, [supportsPopover, isCompact, positionFallback]);

  // Close when focus moves outside the desktop menu
  useEffect(() => {
    if (!desktopOpen || isCompact) return;
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      hideDesktopPopover(false);
    };
    const onOutsidePointer = (e: PointerEvent) => {
      if (supportsPopover) return;
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      hideDesktopPopover(false);
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('pointerdown', onOutsidePointer);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('pointerdown', onOutsidePointer);
    };
  }, [desktopOpen, isCompact, supportsPopover, hideDesktopPopover]);

  // Focusgroup fallback (ArrowUp / ArrowDown / Home / End + role="menu") when native focusgroup is unsupported
  useEffect(() => {
    const menuEl = menuRef.current;
    if (!menuEl || isCompact) return;
    const hasNativeFocusgroup =
      typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype;

    if (!hasNativeFocusgroup) {
      menuEl.setAttribute('role', 'menu');
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        hideDesktopPopover(true);
        return;
      }
      if (e.key === 'Tab') {
        hideDesktopPopover(false);
        return;
      }
      if (hasNativeFocusgroup) return;
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;

      const items = Array.from(
        menuEl.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]:not(:disabled)'),
      );
      if (items.length === 0) return;
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const next =
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? items.length - 1
            : current < 0
              ? 0
              : (current + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
      e.preventDefault();
      items[next]?.focus({ preventScroll: true });
    };

    menuEl.addEventListener('keydown', onKeyDown);
    return () => menuEl.removeEventListener('keydown', onKeyDown);
  }, [isCompact, hideDesktopPopover]);

  const openDesktopFallback = useCallback(() => {
    const popover = popoverRef.current;
    if (!popover) return;
    if (supportsPopover) {
      try {
        if (popover.matches(':popover-open')) {
          popover.hidePopover();
        } else {
          // Pass trigger as implicit anchor source when available
          (popover as HTMLElement & { showPopover: (opts?: { source?: HTMLElement }) => void }).showPopover({
            source: triggerRef.current || undefined,
          });
        }
      } catch {
        popover.togglePopover?.();
      }
    } else {
      setDesktopOpen((prev) => {
        const next = !prev;
        if (next) {
          requestAnimationFrame(() => positionFallback());
        }
        return next;
      });
    }
  }, [supportsPopover, positionFallback]);

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (isCompact) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (desktopOpen) {
        const firstItem = menuRef.current?.querySelector<HTMLButtonElement>(
          'button[role="menuitemradio"]:not(:disabled)',
        );
        firstItem?.focus({ preventScroll: true });
      } else {
        enterOnOpenRef.current = true;
        if (supportsInvoker) {
          triggerRef.current?.click();
        } else {
          openDesktopFallback();
        }
      }
    } else if (e.key === 'Enter' || e.key === ' ') {
      enterOnOpenRef.current = true;
    }
  };

  const handleSelect = (next: PlaylistSortMode) => {
    onChange(next);
    if (isCompact) {
      setSheetOpen(false);
    } else {
      hideDesktopPopover(false);
    }
  };

  const triggerAriaExpanded = isCompact ? sheetOpen : desktopOpen;
  const invokerProps =
    !isCompact && supportsPopover
      ? supportsInvoker
        ? ({ commandfor: popoverId, command: 'toggle-popover' } as Record<string, string>)
        : ({ popovertarget: popoverId } as Record<string, string>)
      : {};

  return (
    <div className="relative inline-flex items-center">
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        aria-haspopup="menu"
        aria-expanded={triggerAriaExpanded}
        aria-label={`${labels.sortByTitle}: ${activeOption.label}`}
        onPointerDown={() => {
          pointerDownTriggerRef.current = true;
        }}
        onKeyDown={handleTriggerKeyDown}
        onClick={() => {
          if (isCompact) {
            setSheetOpen(true);
            return;
          }
          if (!supportsPopover) {
            openDesktopFallback();
          }
        }}
        {...invokerProps}
        className={`min-h-[36px] px-3 rounded-full text-xs font-semibold inline-flex items-center justify-center gap-1.5 border transition-colors ${
          isNonDefault || triggerAriaExpanded
            ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.14))] border-[var(--music-accent-strong,#38bdf8)]/40 text-[var(--music-accent-strong,#38bdf8)]'
            : 'bg-[var(--tl-surface-elevated,#1e293b)] border-[var(--tl-border-strong,rgba(148,163,184,0.25))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]'
        }`}
      >
        <ArrowUpDown size={13} aria-hidden="true" className="shrink-0" />
        <span className="leading-tight whitespace-nowrap">{activeOption.label}</span>
      </button>

      {/* Desktop anchored popover immediately after its trigger (avoids implicit aria-details) */}
      {!isCompact && (
        <div
          ref={popoverRef}
          id={popoverId}
          {...(supportsPopover ? ({ popover: 'auto' } as Record<string, string>) : {})}
          className={`music-sort-popover min-w-[232px] p-1.5 rounded-xl bg-[var(--tl-surface-elevated,#182032)] border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] shadow-2xl text-[var(--tl-text-primary,#f1f5f9)] ${
            !supportsPopover ? (desktopOpen ? 'fixed z-50 block' : 'hidden') : ''
          }`}
        >
          <div
            id={headingId}
            className="px-3 pt-2 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]"
          >
            {labels.sortByTitle}
          </div>
          <div
            ref={menuRef}
            {...({ focusgroup: 'menu nomemory' } as Record<string, string>)}
            aria-labelledby={headingId}
            className="flex flex-col"
          >
            <div role="group" aria-label={labels.sortByTitle} className="flex flex-col gap-0.5">
              {options.map((opt) => {
                const selected = opt.id === value;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    onClick={() => handleSelect(opt.id)}
                    className={`w-full min-h-[38px] px-3 py-2 rounded-lg text-sm font-medium flex items-center justify-between gap-3 text-left transition-colors ${
                      selected
                        ? 'text-[var(--music-accent-strong,#38bdf8)] bg-[var(--tl-accent-soft,rgba(56,189,248,0.12))]'
                        : 'text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]'
                    }`}
                  >
                    <span className="truncate">{opt.label}</span>
                    {selected && (
                      <Check
                        size={16}
                        aria-hidden="true"
                        className="shrink-0 text-[var(--music-accent-strong,#38bdf8)]"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Mobile bottom sheet matching Spotify's "Classificar por" sheet */}
      {isCompact && (
        <MusicBottomSheet
          open={sheetOpen}
          onClose={() => setSheetOpen(false)}
          title={labels.sortByTitle}
          closeLabel={labels.close || labels.cancel}
        >
          <div role="menu" aria-label={labels.sortByTitle} className="flex flex-col gap-1 pb-2">
            {options.map((opt) => {
              const selected = opt.id === value;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  onClick={() => handleSelect(opt.id)}
                  className={`w-full min-h-[48px] px-3 py-2.5 rounded-xl text-[15px] font-medium flex items-center justify-between gap-3 text-left transition-colors ${
                    selected
                      ? 'text-[var(--music-accent-strong,#38bdf8)] bg-[var(--tl-accent-soft,rgba(56,189,248,0.12))]'
                      : 'text-[var(--tl-text-primary,#f1f5f9)] active:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]'
                  }`}
                >
                  <span className="truncate">{opt.label}</span>
                  {selected && (
                    <Check
                      size={18}
                      aria-hidden="true"
                      className="shrink-0 text-[var(--music-accent-strong,#38bdf8)]"
                    />
                  )}
                </button>
              );
            })}

            <div className="pt-3 mt-2 border-t border-[var(--tl-border,rgba(148,163,184,0.14))]">
              <button
                type="button"
                onClick={() => setSheetOpen(false)}
                className="w-full min-h-[46px] rounded-xl text-sm font-semibold text-[var(--tl-text-secondary,#cbd5e1)] hover:text-[var(--tl-text-primary,#f1f5f9)] active:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] transition-colors"
              >
                {labels.cancel}
              </button>
            </div>
          </div>
        </MusicBottomSheet>
      )}
    </div>
  );
};
