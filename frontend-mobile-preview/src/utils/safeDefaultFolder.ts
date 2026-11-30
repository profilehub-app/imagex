import { useContentSafetyStore } from '../store/useContentSafetyStore';

const ALWAYS_VISIBLE_DEFAULT_NAMES = new Set(['geral', 'general', 'extraídos', 'extraidos', 'extracted']);

/**
 * Resolves the effective destination folder for new extractions/saves.
 * If Safe Mode is active and the user's configured default folder is hidden,
 * falls back cleanly to a visible SFW default folder without altering saved settings.
 */
export function resolveSafeDefaultFolder(options: {
  configured?: string | null;
  visibleFolders?: Array<{ name?: string | null } | string>;
  fallback: string;
  safeModeEnabled?: boolean;
}): string {
  const configured = (options.configured || '').trim();
  const fallback = (options.fallback || 'Geral').trim() || 'Geral';
  if (!configured) return fallback;

  const isLocked =
    options.safeModeEnabled !== undefined
      ? options.safeModeEnabled
      : Boolean(
          useContentSafetyStore.getState().enabled ||
            (globalThis as Record<string, unknown>).__imagexSafeModeLocked
        );

  if (!isLocked) return configured;

  const lower = configured.toLowerCase();
  const visible = (options.visibleFolders || []).map((entry) =>
    (typeof entry === 'string' ? entry : entry?.name || '').trim().toLowerCase()
  );
  if (visible.includes(lower)) return configured;
  if (visible.length === 0 && ALWAYS_VISIBLE_DEFAULT_NAMES.has(lower)) return configured;

  return fallback;
}
