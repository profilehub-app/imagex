/**
 * WCAG-Safe Music Hub Keyboard Shortcuts Coordinator (Phase 9 / U5 — Plan 3 §7.4).
 *
 * Strict Non-Conflict Guarantees:
 * - Never fires inside `<input>`, `<textarea>`, `<select>`, `[contenteditable]`
 * - `Space` NEVER intercepts `<button>`, `<a href>`, `[role="button"]`, `[role="tab"]`,
 *   `[role="slider"]`, or `[role="menuitem"]` (WCAG keyboard operability!)
 * - `Ctrl/Cmd + K` remains 100% free for IMAGEX global CommandPalette!
 * - `Ctrl/Cmd + Shift + L` remains 100% untouched for Safe Mode Quick Lock (`App.tsx:146`)!
 * - `Ctrl/Cmd + Shift + B` focuses the internal filter of MusicLibraryRail!
 */

export interface MusicShortcutHandlers {
  onTogglePlay: () => void;
  onSeekDelta: (deltaSec: number) => void;
  onPreviousTrack: () => void;
  onNextTrack: () => void;
  onVolumeDelta: (delta: number) => void;
  onToggleMute: () => void;
  onToggleShuffle: () => void;
  onCycleRepeat: () => void;
  onToggleQueue: () => void;
  onToggleLyrics: (immersive: boolean) => void;
  onToggleEqualizer: () => void;
  onToggleDevices: () => void;
  onToggleContextPanel: () => void;
  onToggleLikeCurrent: () => void;
  onFocusSearch: () => void;
  onFocusLibraryRail: () => void;
  onOpenShortcutsHelp: () => void;
  isSpokenActive?: () => boolean;
}

export interface ShortcutTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

const INTERACTIVE_ROLES = new Set(['button', 'tab', 'slider', 'menuitem', 'link', 'checkbox', 'switch']);

export function isEditableTarget(target: ShortcutTargetLike | null): boolean {
  if (!target) return false;
  const tag = (target.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return false;
}

export function isInteractiveSpaceTarget(target: ShortcutTargetLike | null): boolean {
  if (!target) return false;
  const tag = (target.tagName || '').toUpperCase();
  if (tag === 'BUTTON' || tag === 'A') return true;
  const role = (target.getAttribute?.('role') || '').toLowerCase();
  if (INTERACTIVE_ROLES.has(role)) return true;
  if (typeof target.closest === 'function') {
    if (target.closest('button, a[href], [role="button"], [role="tab"], [role="slider"], [role="menuitem"]')) {
      return true;
    }
  }
  return false;
}

export type MusicShortcutAction =
  | 'toggle_play'
  | 'seek_back'
  | 'seek_forward'
  | 'prev_track'
  | 'next_track'
  | 'volume_up'
  | 'volume_down'
  | 'toggle_mute'
  | 'toggle_shuffle'
  | 'cycle_repeat'
  | 'toggle_queue'
  | 'toggle_lyrics'
  | 'toggle_lyrics_immersive'
  | 'toggle_equalizer'
  | 'toggle_devices'
  | 'toggle_context_panel'
  | 'toggle_like'
  | 'focus_search'
  | 'focus_library_rail'
  | 'open_help'
  | null;

/**
 * Pure keydown classifier exported for deterministic unit testing.
 */
export function resolveMusicShortcutAction(ev: {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  target?: ShortcutTargetLike | null;
}): MusicShortcutAction {
  const key = ev.key || '';
  const low = key.toLowerCase();
  const hasMod = Boolean(ev.ctrlKey || ev.metaKey);

  // NEVER hijack Ctrl/Cmd+K (CommandPalette) or Ctrl/Cmd+Shift+L (Safe Mode Quick Lock)
  if (hasMod && low === 'k') return null;
  if (hasMod && ev.shiftKey && low === 'l') return null;

  // Modifier shortcuts allowed even from non-editable contexts
  if (hasMod && ev.shiftKey && !ev.altKey) {
    if (low === 'b') return 'focus_library_rail';
    if (low === 'f') return 'focus_search';
    return null;
  }

  if (hasMod || ev.altKey) return null;
  if (isEditableTarget(ev.target || null)) return null;

  // Space: strict WCAG protection on buttons, links, tabs, sliders, menuitems
  if (key === ' ' || ev.code === 'Space') {
    if (isInteractiveSpaceTarget(ev.target || null)) return null;
    return 'toggle_play';
  }

  if (key === '?') return 'open_help';
  if (key === '/') return 'focus_search';

  if (ev.shiftKey) {
    if (key === 'ArrowLeft') return 'prev_track';
    if (key === 'ArrowRight') return 'next_track';
    if (low === 'l') return 'toggle_lyrics_immersive';
    return null;
  }

  switch (low) {
    case 'k':
      return 'toggle_play';
    case 'arrowleft':
      return 'seek_back';
    case 'arrowright':
      return 'seek_forward';
    case 'arrowup':
      return 'volume_up';
    case 'arrowdown':
      return 'volume_down';
    case 'm':
      return 'toggle_mute';
    case 's':
      return 'toggle_shuffle';
    case 'r':
      return 'cycle_repeat';
    case 'q':
      return 'toggle_queue';
    case 'l':
      return 'toggle_lyrics';
    case 'e':
      return 'toggle_equalizer';
    case 'd':
      return 'toggle_devices';
    case 'i':
      return 'toggle_context_panel';
    case 'h':
      return 'toggle_like';
    default:
      return null;
  }
}

export function attachMusicKeyboardShortcuts(handlers: MusicShortcutHandlers): () => void {
  if (typeof window === 'undefined') return () => undefined;

  const onKeyDown = (e: KeyboardEvent) => {
    const action = resolveMusicShortcutAction({
      key: e.key,
      code: e.code,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      target: e.target as ShortcutTargetLike | null,
    });
    if (!action) return;

    const spoken = Boolean(handlers.isSpokenActive?.());
    e.preventDefault();

    switch (action) {
      case 'toggle_play':
        handlers.onTogglePlay();
        break;
      case 'seek_back':
        handlers.onSeekDelta(spoken ? -15 : -5);
        break;
      case 'seek_forward':
        handlers.onSeekDelta(spoken ? 30 : 5);
        break;
      case 'prev_track':
        handlers.onPreviousTrack();
        break;
      case 'next_track':
        handlers.onNextTrack();
        break;
      case 'volume_up':
        handlers.onVolumeDelta(0.05);
        break;
      case 'volume_down':
        handlers.onVolumeDelta(-0.05);
        break;
      case 'toggle_mute':
        handlers.onToggleMute();
        break;
      case 'toggle_shuffle':
        handlers.onToggleShuffle();
        break;
      case 'cycle_repeat':
        handlers.onCycleRepeat();
        break;
      case 'toggle_queue':
        handlers.onToggleQueue();
        break;
      case 'toggle_lyrics':
        handlers.onToggleLyrics(false);
        break;
      case 'toggle_lyrics_immersive':
        handlers.onToggleLyrics(true);
        break;
      case 'toggle_equalizer':
        handlers.onToggleEqualizer();
        break;
      case 'toggle_devices':
        handlers.onToggleDevices();
        break;
      case 'toggle_context_panel':
        handlers.onToggleContextPanel();
        break;
      case 'toggle_like':
        handlers.onToggleLikeCurrent();
        break;
      case 'focus_search':
        handlers.onFocusSearch();
        break;
      case 'focus_library_rail':
        handlers.onFocusLibraryRail();
        break;
      case 'open_help':
        handlers.onOpenShortcutsHelp();
        break;
    }
  };

  window.addEventListener('keydown', onKeyDown);
  return () => window.removeEventListener('keydown', onKeyDown);
}
