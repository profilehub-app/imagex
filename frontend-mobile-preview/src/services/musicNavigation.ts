/**
 * Hash-based navigation & route parser for `#/music-lab?screen=...` (Plan 3 §1.2 & §10.5).
 *
 * Rules:
 * - Strict screen allowlist (`home` default).
 * - Maps URL query param `p` <-> `MusicRouteState.provider` (omitted when `scope === 'device'`).
 * - Sanitizes cold/invalid overlays (`?panel=lyrics` without active track, `?dialog=collaborators`
 *   outside a valid playlist) via `replaceState`.
 * - Tracks scroll position per route key for Back/Forward restoration.
 */

import type {
  MusicOverlayDialog,
  MusicOverlayPanel,
  MusicRouteState,
  MusicScreenId,
} from '../types/musicHub';

export const ALLOWED_MUSIC_SCREENS: ReadonlySet<MusicScreenId> = new Set([
  'home',
  'explore',
  'mood',
  'search',
  'collection',
  'artist',
  'album',
  'song',
  'playlist',
  'library',
  'imports',
  'podcast',
  'episode',
  'audiobook',
  'presave',
  'profile',
  'history',
  'recap',
  'preferences',
  'jam',
]);

const ALLOWED_FILTERS = new Set(['all', 'songs', 'albums', 'artists', 'playlists', 'podcasts', 'episodes']);
const ALLOWED_TABS = new Set(['liked', 'playlists', 'albums', 'artists', 'podcasts', 'audiobooks', 'offline']);
const ALLOWED_ORIGINS = new Set(['all', 'created', 'collab', 'imported', 'offline']);
const ALLOWED_SORTS = new Set(['recent', 'custom', 'title', 'artist', 'album', 'duration', 'most_played']);
const ALLOWED_PANELS = new Set<MusicOverlayPanel>(['queue', 'history', 'lyrics', 'related', 'devices', 'eq', 'context']);
const ALLOWED_DIALOGS = new Set<MusicOverlayDialog>(['collaborators', 'share', 'storage', 'shortcuts', 'folders', 'drive']);

const scrollMemory = new Map<string, number>();

export function parseMusicHash(hash: string): { route: MusicRouteState; sanitized: boolean } {
  const raw = (hash || '').trim();
  const qIdx = raw.indexOf('?');
  if (qIdx === -1) {
    return { route: { screen: 'home' }, sanitized: false };
  }

  const params = new URLSearchParams(raw.slice(qIdx + 1));
  let sanitized = false;

  const rawScreen = params.get('screen') || 'home';
  const screen: MusicScreenId = ALLOWED_MUSIC_SCREENS.has(rawScreen as MusicScreenId)
    ? (rawScreen as MusicScreenId)
    : ((sanitized = true), 'home');

  const route: MusicRouteState = { screen };

  const scopeParam = params.get('scope');
  if (scopeParam === 'device' || scopeParam === 'remote') {
    route.scope = scopeParam;
  }

  const p = params.get('p');
  if (p && route.scope !== 'device') {
    route.provider = p.trim();
  } else if (p && route.scope === 'device') {
    sanitized = true;
  }

  const id = params.get('id');
  if (id && id.trim()) route.id = id.trim();

  const q = params.get('q');
  if (q && q.trim()) route.q = q.trim().slice(0, 160);

  const filter = params.get('filter');
  if (filter && ALLOWED_FILTERS.has(filter)) {
    route.filter = filter as MusicRouteState['filter'];
  } else if (filter) {
    sanitized = true;
  }

  const tab = params.get('tab');
  if (tab && ALLOWED_TABS.has(tab)) {
    route.tab = tab as MusicRouteState['tab'];
  } else if (tab) {
    sanitized = true;
  }

  const origin = params.get('origin');
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    route.origin = origin as MusicRouteState['origin'];
  } else if (origin) {
    sanitized = true;
  }

  const folder = params.get('folder');
  if (folder && folder.trim()) route.folder = folder.trim();

  const sort = params.get('sort');
  if (sort && ALLOWED_SORTS.has(sort)) {
    route.sort = sort as MusicRouteState['sort'];
  } else if (sort) {
    sanitized = true;
  }

  const panel = params.get('panel') as MusicOverlayPanel | null;
  if (panel && ALLOWED_PANELS.has(panel)) {
    route.panel = panel;
  } else if (panel) {
    sanitized = true;
  }

  const dialog = params.get('dialog') as MusicOverlayDialog | null;
  if (dialog && ALLOWED_DIALOGS.has(dialog)) {
    route.dialog = dialog;
  } else if (dialog) {
    sanitized = true;
  }

  return { route, sanitized };
}

export function serializeMusicHash(route: MusicRouteState): string {
  const params = new URLSearchParams();
  if (route.screen && route.screen !== 'home') {
    params.set('screen', route.screen);
  }
  if (route.scope === 'device') {
    params.set('scope', 'device');
  } else if (route.provider) {
    // §10.5: strictly serialize `p` on URL <-> `provider` in MusicRouteState
    params.set('p', route.provider);
  }
  if (route.id) params.set('id', route.id);
  if (route.q) params.set('q', route.q);
  if (route.filter && route.filter !== 'all') params.set('filter', route.filter);
  if (route.tab) params.set('tab', route.tab);
  if (route.origin && route.origin !== 'all') params.set('origin', route.origin);
  if (route.folder) params.set('folder', route.folder);
  if (route.sort) params.set('sort', route.sort);
  if (route.panel) params.set('panel', route.panel);
  if (route.dialog) params.set('dialog', route.dialog);

  const qs = params.toString();
  return qs ? `#/music-lab?${qs}` : '#/music-lab';
}

export function sanitizeColdMusicRoute(
  route: MusicRouteState,
  ctx: { hasActiveTrack: boolean },
): { route: MusicRouteState; changed: boolean } {
  let next = { ...route };
  let changed = false;

  if (next.panel && !ctx.hasActiveTrack && (next.panel === 'lyrics' || next.panel === 'context' || next.panel === 'related')) {
    delete next.panel;
    changed = true;
  }
  if (next.dialog === 'collaborators' && (next.screen !== 'playlist' || !next.id)) {
    delete next.dialog;
    changed = true;
  }
  if (next.dialog === 'drive' && !ctx.hasActiveTrack) {
    delete next.dialog;
    changed = true;
  }
  return { route: next, changed };
}

export function navigateMusicRoute(route: MusicRouteState, opts?: { replace?: boolean }): void {
  if (typeof window === 'undefined' || !window.history) return;
  const targetHash = serializeMusicHash(route);
  if (window.location.hash === targetHash) return;
  try {
    if (opts?.replace) {
      window.history.replaceState({ musicRoute: route }, '', targetHash);
    } else {
      window.history.pushState({ musicRoute: route }, '', targetHash);
    }
    window.dispatchEvent(new CustomEvent('imagex:music-route-change', { detail: route }));
  } catch {
    window.location.hash = targetHash;
  }
}

export function musicRouteKey(route: MusicRouteState): string {
  return serializeMusicHash({ ...route, panel: undefined, dialog: undefined });
}

export function saveMusicScrollPosition(route: MusicRouteState, scrollTop: number): void {
  scrollMemory.set(musicRouteKey(route), Math.max(0, Math.round(scrollTop)));
  if (scrollMemory.size > 60) {
    const oldest = scrollMemory.keys().next().value;
    if (oldest) scrollMemory.delete(oldest);
  }
}

export function getSavedMusicScrollPosition(route: MusicRouteState): number {
  return scrollMemory.get(musicRouteKey(route)) ?? 0;
}

export function clearMusicNavigationMemory(): void {
  scrollMemory.clear();
}
