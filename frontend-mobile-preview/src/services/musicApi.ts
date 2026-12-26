/**
 * Typed same-origin API client for the isolated /api/music/* backend (Stage S4 + S6).
 */

import type {
  AudioTelemetry,
  MusicRecording,
  MusicReleaseEdition,
  QualityProfile,
  VerificationStatus,
} from '../types/musicLab';

import { MAX_CATALOG_PLAYLIST_TRACKS, CATALOG_PLAYLIST_LIMIT_ERROR } from './musicPlaylistCompletion';
import { isAndroidEmbeddedApp, resolveApiUrl } from './apiBase';

const API_BASE = '/api/music';
const offlineMusicAccessKey = 'imagex_offline_music_access_v1';
export const musicAccessChanged = 'imagex:music-access-changed';

export interface SavedCatalogPlaylist {
  playlist_id: string;
  name: string;
  description: string;
  cover_url: string | null;
  tracks: Array<{ recording: MusicRecording; release_id: string | null; art_path?: string | null;
    catalog_source_id?: string | null; source_occurrence_id?: string | null;
    artOwner?: import('../types/musicCatalog').ArtOwner | null;
    catalogOccurrence?: import('../types/musicCatalog').CatalogOccurrence | null }>;
}

export function canReadOfflineMusic(): boolean {
  try {
    const val = localStorage.getItem(offlineMusicAccessKey);
    if (val === 'allowed') return true;
    if (val === 'denied') return false;
    return isAndroidEmbeddedApp();
  } catch {
    return isAndroidEmbeddedApp();
  }
}

export function isMusicAccessDenied(): boolean {
  try { return localStorage.getItem(offlineMusicAccessKey) === 'denied'; } catch { return false; }
}

export function rememberMusicAccess(status: number, confirmsAccess = false): void {
  if (![401, 403].includes(status) && !(confirmsAccess && status === 200)) return;
  const access = status === 200 ? 'allowed' : 'denied';
  try {
    if (localStorage.getItem(offlineMusicAccessKey) === access) return;
    localStorage.setItem(offlineMusicAccessKey, access);
  } catch { /* A current denial still needs to close the session. */ }
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(musicAccessChanged, { detail: access }));
}

const CANDIDATE_MIME_PROBES = [
  'audio/mp4; codecs="mp4a.40.2"',
  'audio/ogg; codecs="opus"',
  'audio/webm; codecs="opus"',
  'audio/flac',
  'audio/mpeg',
];

export interface YoutubePlaylistPreviewItem {
  playlist_item_id: string;
  position: number;
  video_id: string;
  video_title: string;
  channel_name: string;
  video_thumbnail_url: string | null;
}

export interface YoutubePlaylistPreviewResponse {
  playlist_id: string;
  title: string;
  items: YoutubePlaylistPreviewItem[];
  complete: boolean;
}

export interface YoutubeOfflineTrackResponse {
  id: string;
  source: string;
  source_id: string;
  title: string;
  artist: string;
  album: string;
  album_artist: string;
  genre: string;
  release_date: string;
  track_number: number | null;
  disc_number: number | null;
  duration_ms: number | null;
  has_lyrics: boolean;
  telemetry: AudioTelemetry;
}

export function isYoutubePlaylistUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    if (!['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) {
      return false;
    }
    const listId = parsed.searchParams.get('list');
    if (!listId) return false;
    return parsed.pathname === '/playlist' || !parsed.searchParams.get('v');
  } catch {
    return false;
  }
}

export function detectSupportedAudioCodecs(): string[] {
  if (typeof document === 'undefined') return [];
  const audio = document.createElement('audio');
  if (!audio || typeof audio.canPlayType !== 'function') return [];
  return CANDIDATE_MIME_PROBES.filter((mime) => {
    const res = audio.canPlayType(mime);
    return res === 'probably' || res === 'maybe';
  });
}

async function apiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    credentials: 'same-origin',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  rememberMusicAccess(response.status, path === '/metadata/releases');
  if (!response.ok) {
    let detail = `http_${response.status}`;
    try {
      const body = await response.json();
      if (body && typeof body.detail === 'string') detail = body.detail;
    } catch {
      // keep status code detail
    }
    throw new Error(detail);
  }
  if (response.status === 204 || response.status === 205 || response.headers.get('content-length') === '0') {
    return null as T;
  }
  return response.json() as Promise<T>;
}

export function getStreamAudioUrl(itemId: string): string {
  return resolveApiUrl(`${API_BASE}/stream/${encodeURIComponent(itemId)}`);
}

export function getStreamVideoUrl(itemId: string, mode: 'visual' | 'muxed' = 'visual'): string {
  const qs = mode === 'muxed' ? '?mode=muxed' : '';
  return resolveApiUrl(`${API_BASE}/stream/${encodeURIComponent(itemId)}/video${qs}`);
}

export function getTrackAudioUrl(trackId: string, attachment = false): string {
  const suffix = attachment ? '?attachment=true' : '';
  return resolveApiUrl(`${API_BASE}/tracks/${encodeURIComponent(trackId)}/audio${suffix}`);
}

export function getCoverUrl(coverId: string): string {
  return resolveApiUrl(`${API_BASE}/metadata/covers/${encodeURIComponent(coverId)}`);
}

export function fetchStreamTelemetry(videoId: string): Promise<AudioTelemetry | null> {
  return apiJson<AudioTelemetry | null>(`/stream/${encodeURIComponent(videoId)}/telemetry`);
}

export function previewYoutubePlaylist(url: string): Promise<YoutubePlaylistPreviewResponse> {
  return apiJson<YoutubePlaylistPreviewResponse>('/youtube/preview', {
    method: 'POST',
    body: JSON.stringify({ url }),
  });
}

export function saveYoutubeOffline(
  url: string,
  quality: QualityProfile = 'balanced',
  supportedAudioCodecs: string[] = detectSupportedAudioCodecs(),
): Promise<YoutubeOfflineTrackResponse> {
  return apiJson<YoutubeOfflineTrackResponse>('/youtube/offline', {
    method: 'POST',
    body: JSON.stringify({
      url,
      quality,
      supported_audio_codecs: supportedAudioCodecs,
    }),
  });
}

export function searchMetadataEditions(payload: {
  album_title: string;
  album_artist: string;
  track_count?: number | null;
  observed_tracks?: Array<{
    title: string;
    version_tag?: string | null;
    duration_ms?: number | null;
    track_number?: number | null;
  }>;
  limit?: number;
}): Promise<{ verification_status: VerificationStatus; candidates: MusicReleaseEdition[] }> {
  return apiJson('/metadata/search-editions', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function listReleasesApi(): Promise<{ releases: MusicReleaseEdition[] }> {
  return apiJson('/metadata/releases');
}

export type SharedCatalogAlbumPayload = MusicReleaseEdition & {
  cover_source_url?: string | null;
  cover_data_url?: string | null;
};

export function saveSharedAlbum(edition: SharedCatalogAlbumPayload, signal?: AbortSignal): Promise<MusicReleaseEdition> {
  return apiJson('/metadata/library-albums', { method: 'PUT', body: JSON.stringify(edition), signal });
}

export function listSavedCatalogPlaylists(signal?: AbortSignal): Promise<{ playlists: SavedCatalogPlaylist[] }> {
  return apiJson('/playlists/saved-catalog', { signal });
}

export function saveCatalogPlaylist(snapshot: SavedCatalogPlaylist): Promise<SavedCatalogPlaylist> {
  if (snapshot.tracks.length > MAX_CATALOG_PLAYLIST_TRACKS) {
    return Promise.reject(new Error(CATALOG_PLAYLIST_LIMIT_ERROR));
  }
  return apiJson('/playlists/saved-catalog', { method: 'PUT', body: JSON.stringify(snapshot) });
}

export function patchReleaseApi(
  releaseId: string,
  patch: Partial<Pick<MusicReleaseEdition, 'album_title' | 'edition_label' | 'album_artist' | 'release_year' | 'release_date' | 'total_tracks' | 'total_discs'>> & {
    apply_candidate?: MusicReleaseEdition;
  },
): Promise<MusicReleaseEdition> {
  return apiJson(`/metadata/release/${encodeURIComponent(releaseId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function patchTrackMetadataApi(
  recordingId: string,
  patch: Partial<Pick<MusicRecording, 'title' | 'version_tag' | 'recording_type' | 'track_artists' | 'featuring_artists' | 'duration_ms' | 'recording_year' | 'isrc'>> & {
    release_id?: string;
    disc_number?: number;
    track_number?: number;
  },
): Promise<MusicRecording> {
  return apiJson(`/metadata/track/${encodeURIComponent(recordingId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function patchRecordingSource(
  recordingId: string,
  payload: {
    source_ref: { provider: string; external_id: string | null; source_url?: string | null } | null;
    duration_ms?: number | null;
    release_id?: string | null;
  },
): Promise<MusicRecording> {
  return apiJson<MusicRecording>(`/metadata/recordings/${encodeURIComponent(recordingId)}/source`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function uploadReleaseCoverFile(
  releaseId: string,
  file: File,
  allowManualCrop = false,
): Promise<MusicReleaseEdition> {
  const form = new FormData();
  form.append('file', file);
  form.append('allow_manual_crop', allowManualCrop ? 'true' : 'false');
  const res = await fetch(`${API_BASE}/metadata/release/${encodeURIComponent(releaseId)}/cover`, {
    method: 'POST',
    credentials: 'same-origin',
    body: form,
  });
  if (!res.ok) {
    throw new Error(`cover_upload_${res.status}`);
  }
  return res.json() as Promise<MusicReleaseEdition>;
}

export function retagTrackInPlaceApi(payload: {
  track_id: string;
  recording_id?: string | null;
  release_id?: string | null;
}): Promise<{ track: Record<string, unknown>; format: string; has_cover: boolean; reencoded: boolean }> {
  return apiJson('/metadata/retag', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function exportTrackBlob(payload: {
  track_id: string;
  quality?: QualityProfile;
  supported_audio_codecs?: string[];
  recording_id?: string | null;
  release_id?: string | null;
}): Promise<{ blob: Blob; filename: string; processingMode: string | null }> {
  const res = await fetch(`${API_BASE}/export`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...payload,
      supported_audio_codecs: payload.supported_audio_codecs ?? detectSupportedAudioCodecs(),
    }),
  });
  if (!res.ok) {
    throw new Error(`export_failed_${res.status}`);
  }
  const cd = res.headers.get('content-disposition') || '';
  const utf8Match = cd.match(/filename\*=utf-8''([^;]+)/i);
  const plainMatch = cd.match(/filename="([^"]+)"/i);
  const filename = utf8Match
    ? decodeURIComponent(utf8Match[1])
    : plainMatch
      ? plainMatch[1]
      : 'exported-track.m4a';
  return {
    blob: await res.blob(),
    filename,
    processingMode: res.headers.get('x-imagex-processing-mode'),
  };
}

export function getDesktopMusicPairingCode(): Promise<{ token: string }> {
  return apiJson('/lan/pairing-code', { method: 'POST' });
}

export function getDesktopMusicLanAccess(): Promise<{ requires_pairing: boolean }> {
  return apiJson('/lan/access');
}

export function setDesktopMusicLanAccess(requiresPairing: boolean): Promise<{ requires_pairing: boolean }> {
  return apiJson('/lan/access', {
    method: 'PUT',
    body: JSON.stringify({ requires_pairing: requiresPairing }),
  });
}

export function pairLanDevice(token: string): Promise<{ paired: boolean }> {
  return apiJson('/lan/pair', {
    method: 'POST',
    body: JSON.stringify({ token }),
  });
}

export function unpairLanDevice(): Promise<{ paired: boolean }> {
  return apiJson('/lan/unpair', { method: 'POST' });
}

import type { LocalMusicFolder } from '../types/musicHub';

export function autoResolveReleaseCoverApi(
  releaseId: string,
  payload: {
    album_title: string;
    album_artist: string;
    track_count?: number | null;
    allow_itunes_fallback?: boolean;
  },
): Promise<MusicReleaseEdition> {
  return apiJson(`/metadata/release/${encodeURIComponent(releaseId)}/auto-cover`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

// ── Local Music Folders ("Mostrar músicas de...") ─────────────────────────────

export function listLocalFoldersApi(): Promise<{ folders: LocalMusicFolder[] }> {
  return apiJson('/local-folders');
}

export function addLocalFolderApi(folderPath: string): Promise<LocalMusicFolder> {
  return apiJson('/local-folders', {
    method: 'POST',
    body: JSON.stringify({ path: folderPath }),
  });
}

export function updateLocalFolderApi(
  folderId: string,
  enabled: boolean,
): Promise<LocalMusicFolder> {
  return apiJson(`/local-folders/${encodeURIComponent(folderId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ enabled }),
  });
}

export function scanLocalFolderApi(
  folderId: string,
): Promise<{ folder: LocalMusicFolder; imported: number; skipped: number }> {
  return apiJson(`/local-folders/${encodeURIComponent(folderId)}/scan`, {
    method: 'POST',
  });
}

export function deleteLocalFolderApi(
  folderId: string,
): Promise<{ deleted: boolean; folder_id: string }> {
  return apiJson(`/local-folders/${encodeURIComponent(folderId)}`, {
    method: 'DELETE',
  });
}

// ── Full Import Jobs (/api/music/imports/* — Phase 6 / F2 / I1) ───────────────

export interface MusicImportPreviewItem {
  origin_entry_id: string;
  position: number;
  kind: 'song' | 'episode' | 'unavailable';
  title: string;
  version_tag?: string | null;
  artists?: string[];
  album?: string | null;
  duration_ms?: number | null;
  video_id?: string | null;
  cover_url?: string | null;
}

export interface MusicImportPreviewResponse {
  preview_id: string;
  provider: 'spotify' | 'youtube_music';
  title: string;
  description?: string | null;
  cover_url?: string | null;
  total_hint: number | null;
  items: MusicImportPreviewItem[];
  access: 'public' | 'partial' | 'unavailable';
  expires_at: number;
}

export interface MusicImportStartResponse {
  job_id: string;
  import_id: string;
  revision: number;
  state: string;
}

export interface MusicImportEntryCandidate {
  ref: { provider: string; kind: string; id: string };
  title?: string;
  version_tag?: string | null;
  artists?: string[];
  duration_ms?: number | null;
  reason?: string;
  score?: number;
}

export interface MusicImportJobEntry {
  entry_id: string;
  origin_entry_id: string;
  position: number;
  kind: string;
  metadata: MusicImportPreviewItem & Record<string, unknown>;
  match_status: 'matched' | 'review' | 'pending_match' | 'unavailable';
  candidates: MusicImportEntryCandidate[];
  selected_ref: { provider: string; kind: string; id: string } | null;
  actions: { stream_path?: string } | null;
}

export interface MusicImportJobResponse {
  job_id: string;
  import_id: string;
  provider: string;
  title: string;
  description?: string | null;
  cover_url?: string | null;
  state: string;
  revision: number;
  seen: number;
  total_hint: number | null;
  enumeration_complete: boolean;
  matched: number;
  review: number;
  unavailable: number;
  items: MusicImportJobEntry[];
  next_cursor: string | null;
}

export interface MusicImportSyncItem {
  origin_entry_id: string;
  position: number;
  kind: string;
  metadata: MusicImportPreviewItem & Record<string, unknown>;
  match_status: 'matched' | 'review' | 'pending_match' | 'unavailable';
  selected_ref: { provider: string; kind: string; id: string } | null;
}

export interface MusicImportSyncResponse {
  provider: string;
  source_url: string;
  title: string;
  description?: string | null;
  cover_url?: string | null;
  total_hint: number | null;
  enumeration_complete: boolean;
  matched: number;
  newly_resolved: number;
  cached_hits: number;
  synced_at: number;
  items: MusicImportSyncItem[];
}

export function previewMusicImportApi(url: string): Promise<MusicImportPreviewResponse> {
  return apiJson('/imports/preview', {
    method: 'POST',
    body: JSON.stringify({ url }),
  });
}

export function syncMusicImportSourceApi(url: string): Promise<MusicImportSyncResponse> {
  return apiJson('/imports/sync', {
    method: 'POST',
    body: JSON.stringify({ url }),
  });
}

export function startMusicImportApi(
  previewId: string,
  requestId: string,
): Promise<MusicImportStartResponse> {
  return apiJson('/imports', {
    method: 'POST',
    body: JSON.stringify({ preview_id: previewId, request_id: requestId }),
  });
}

export function getMusicImportJobApi(
  jobId: string,
  cursor?: string | null,
  limit?: number,
): Promise<MusicImportJobResponse> {
  const params = new URLSearchParams();
  if (cursor) params.set('cursor', cursor);
  if (limit) params.set('limit', String(limit));
  const qs = params.toString() ? `?${params.toString()}` : '';
  return apiJson(`/imports/${encodeURIComponent(jobId)}${qs}`);
}

export function patchMusicImportEntryApi(
  jobId: string,
  entryId: string,
  payload: {
    selected_ref: { provider: string; kind: string; id: string } | null;
    expected_revision: number;
  },
): Promise<{ job_id: string; entry_id: string; revision: number; match_status: string }> {
  return apiJson(`/imports/${encodeURIComponent(jobId)}/entries/${encodeURIComponent(entryId)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export function resumeMusicImportApi(jobId: string): Promise<MusicImportJobResponse> {
  return apiJson(`/imports/${encodeURIComponent(jobId)}/resume`, { method: 'POST' });
}

export function cancelMusicImportApi(jobId: string): Promise<MusicImportJobResponse> {
  return apiJson(`/imports/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
}

export function deleteSharedAlbum(releaseId: string): Promise<{ deleted: boolean; release_id: string }> {
  return apiJson(`/metadata/library-albums/${encodeURIComponent(releaseId)}`, {
    method: 'DELETE',
  });
}
