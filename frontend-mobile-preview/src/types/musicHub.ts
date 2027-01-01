/**
 * Canonical TypeScript contracts for Music Hub Shell, Player, Preferences, and IDB v2–v5 records.
 * Strictly aligned with docs/music-plan-3-uiux.md §4.4 & §10.1.
 */
import type { Art, ArtOwner, CatalogOccurrence, Credit, Ref } from './musicCatalog';
import type { AudioTelemetry, QualityProfile } from './musicLab';

export type MusicScreenId =
  | 'home'
  | 'explore'
  | 'mood'
  | 'search'
  | 'collection'
  | 'artist'
  | 'album'
  | 'song'
  | 'playlist'
  | 'library'
  | 'imports'
  | 'podcast'
  | 'episode'
  | 'audiobook'
  | 'presave'
  | 'profile'
  | 'history'
  | 'recap'
  | 'preferences'
  | 'jam';

export type MusicOverlayPanel =
  | 'queue'
  | 'history'
  | 'lyrics'
  | 'related'
  | 'devices'
  | 'eq'
  | 'context';

export type MusicOverlayDialog =
  | 'collaborators'
  | 'share'
  | 'storage'
  | 'shortcuts'
  | 'folders'
  | 'drive';

export interface MusicRouteState {
  screen: MusicScreenId;
  provider?: string;
  id?: string;
  scope?: 'remote' | 'device';
  q?: string;
  filter?: 'all' | 'songs' | 'albums' | 'artists' | 'playlists' | 'podcasts' | 'episodes';
  tab?: 'liked' | 'playlists' | 'albums' | 'artists' | 'podcasts' | 'audiobooks' | 'offline';
  origin?: 'all' | 'created' | 'collab' | 'imported' | 'offline';
  folder?: string;
  sort?: 'recent' | 'custom' | 'title' | 'artist' | 'album' | 'duration' | 'most_played';
  panel?: MusicOverlayPanel;
  dialog?: MusicOverlayDialog;
}

export interface MusicQueueContextSource {
  selectionKey?: string;
  kind:
    | 'album'
    | 'playlist'
    | 'artist'
    | 'liked'
    | 'search'
    | 'radio'
    | 'offline'
    | 'mix'
    | 'podcast'
    | 'audiobook';
  id: string;
  title: string;
  ref?: Ref | null;
  album_art?: Art | null;
  scope: 'remote' | 'device';
}

export interface MusicQueueEntry {
  catalogOccurrence?: CatalogOccurrence;
  artOwner?: ArtOwner | null;
  entry_id: string;
  kind: 'song' | 'episode' | 'chapter';
  ref: Ref | null;
  recording_id: string | null;
  release_id: string | null;
  album_ref?: Ref<'album'> | null;
  album_art?: Art | null;
  title: string;
  version_tag: string | null;
  artist_display: string;
  artists?: Credit[];
  featuring?: Credit[];
  album_title: string | null;
  art: Art | null;
  cover_blob_key?: string | null;
  duration_ms: number | null;
  explicit: boolean | null;
  added_by_name?: string | null;
  media_kind?: 'audio' | 'music_video';
  video_id?: string | null;
  video_duration_ms?: number | null;
}

export type MusicTransportStatus =
  | 'idle'
  | 'resolving'
  | 'buffering'
  | 'playing'
  | 'paused'
  | 'ended'
  | 'error';

export type MusicConnectMode = 'local' | 'transferring' | 'remote_controlling' | 'unavailable';

export interface MusicPlayerStoreState {
  generation: number;
  status: MusicTransportStatus;
  playbackSource: 'offline_blob' | 'remote_stream' | null;
  activeTelemetry: AudioTelemetry | null;
  errorCode: string | null;
  stalledSince: number | null;
  reconnectAttempt: number;
  reconnectMaxAttempts: number;
  reconnectExhausted: boolean;

  contextSource: MusicQueueContextSource | null;
  currentEntry: MusicQueueEntry | null;
  userQueue: MusicQueueEntry[];
  contextQueue: MusicQueueEntry[];
  contextBaseOrder: MusicQueueEntry[];
  autoplayQueue: MusicQueueEntry[];
  sessionHistory: MusicQueueEntry[];

  shuffle: boolean;
  repeat: 'off' | 'all' | 'one';
  volume: number;
  muted: boolean;
  durationSec: number | null;
  seekable: boolean;
  sleepTimerEndsAt: number | null;
  sleepTimerMode: 'off' | 'duration' | 'end_of_item';

  connectMode: MusicConnectMode;
  remoteDeviceId: string | null;
  remoteDeviceName: string | null;
  activeJamId: string | null;
}

export interface CustomEqPreset {
  id: string;
  name: string;
  bands: [number, number, number, number, number];
}

export interface MusicPreferencesState {
  preferredQuality: QualityProfile;
  wifiOnlyDownloads: boolean;
  explicitFilter: 'allow' | 'hide_strict';
  autoplayEnabled: boolean;
  crossfadeSeconds: number;
  gaplessEnabled: boolean;
  loudnessMode: 'off' | 'quiet' | 'normal' | 'loud';
  monoAudio: boolean;
  balance: number;
  eqEnabled: boolean;
  eqPresetId: string;
  eqBands: [number, number, number, number, number];
  customEqPresets: CustomEqPreset[];
  musicPlaybackRate: number;
  spokenSpeedByEntity: Record<string, number>;
  railMode: 'expanded' | 'compact';
  tracklistDensity: 'comfortable' | 'compact';
  libraryViewMode: 'list' | 'grid';
  openContextOnPlay: boolean;
  trackChangeToast: boolean;
  immersiveSpectrum: boolean;
  privateSessionUntil: number | null;
  offlineModeManual: boolean;
  deviceLabel: string;
  preferredSinkId: string | null;
  onboardingGenres: string[];
  onboardingDismissed: boolean;
  autoSyncImportedPlaylists: boolean;
  autoDownloadSavedPlaylists: boolean;
  chartsMarket: string;
  chartsMarketMode: 'auto' | 'manual';
  subRegionId: string | null;
  subRegionMode: 'auto' | 'manual' | 'off';
  /** Coarse local-only hint (`market` + optional `subRegionId`). Never stores lat/lon. */
  localGeoHint: { market: string; subRegionId: string | null; detectedAt: number } | null;
  hideYoutubeSessionHintPermanently: boolean;
}

export type MusicPlaylistEntryState = 'resolved' | 'pending_match' | 'unavailable';

/** Retrocompatible with v1 MusicPlaylistEntry (`playlist_position` & Unix ms `added_at`). */
export interface MusicPlaylistEntryV2 {
  entry_id: string;
  playlist_position: number;
  state?: MusicPlaylistEntryState;
  recording_id: string | null;
  release_id: string | null;
  ref?: Ref<'song'> | null;
  snapshot_title?: string;
  snapshot_artist?: string;
  duration_ms?: number | null;
  origin_entry_id?: string | null;
  added_at: number;
  added_by_id?: string | null;
  added_by_name?: string | null;
}

// ── IDB v2 Record Contracts (§4.4) ────────────────────────────────────────────

export interface ListeningHistoryRecord {
  album_ref?: Ref<'album'> | null;
  artOwner?: ArtOwner | null;
  catalogOccurrence?: CatalogOccurrence;
  version_tag?: string | null;
  entity_key: string;
  kind: 'song' | 'episode' | 'chapter';
  ref: Ref | null;
  recording_id: string | null;
  release_id: string | null;
  title: string;
  artist_display: string;
  art: Art | null;
  cover_blob_key: string | null;
  position_ms: number;
  duration_ms: number | null;
  completed: boolean;
  last_played_at: number;
}

export type ListeningEventType =
  | 'complete_listen'
  | 'early_skip'
  | 'like'
  | 'unlike'
  | 'save_album'
  | 'follow_artist'
  | 'add_to_playlist';

export interface ListeningEventRecord {
  event_id: string;
  session_id: string;
  local_entity_id: string;
  artist_names: string[];
  genres: string[];
  kind: ListeningEventType;
  occurred_at: number;
  played_ms: number;
  duration_ms: number | null;
  context: string;
}

export interface LastPlayerSessionRecord {
  session_key: 'active';
  contextSource: MusicQueueContextSource | null;
  currentEntry: MusicQueueEntry | null;
  positionSec: number;
  userQueue: MusicQueueEntry[];
  contextQueue: MusicQueueEntry[];
  /** Original remaining order before shuffle; absent in older snapshots. */
  contextBaseOrder?: MusicQueueEntry[];
  /** The source was still loading or failed when this snapshot was captured. */
  contextIncomplete?: boolean;
  shuffle: boolean;
  repeat: 'off' | 'all' | 'one';
  updated_at: number;
}

export interface SavedAlbumRecord {
  album_key: string;
  ref: Ref<'album'> | null;
  release_id: string | null;
  title: string;
  artist_display: string;
  year: number | null;
  art: Art | null;
  cover_blob_key: string | null;
  saved_at: number;
}

export interface SavedArtistRecord {
  artist_key: string;
  ref: Ref<'artist'> | null;
  name: string;
  art: Art | null;
  notify_releases: boolean;
  followed_at: number;
}

export interface PlaylistFolderRecord {
  folder_id: string;
  name: string;
  position: number;
  created_at: number;
  updated_at: number;
}

export interface PinnedItemRecord {
  pin_key: string;
  kind: 'playlist' | 'album' | 'artist' | 'folder' | 'podcast';
  entity_id: string;
  title: string;
  subtitle: string | null;
  art: Art | null;
  cover_blob_key: string | null;
  position: number;
  pinned_at: number;
}

export interface RecentSearchRecord {
  query_norm: string;
  query_raw: string;
  filter: 'all' | 'songs' | 'albums' | 'artists' | 'playlists' | 'podcasts' | 'episodes';
  searched_at: number;
}

export interface ImportLinkRecord {
  import_id: string;
  job_id: string;
  playlist_id: string;
  provider: string;
  source_url: string;
  last_cursor: string | null;
  revision: number;
  state: string;
  updated_at: number;
}

export interface EntityAliasRecord {
  ref_key: string;
  provider: string;
  kind: string;
  external_id: string;
  local_id: string;
  updated_at: number;
}

export interface RecommendationFeedbackRecord {
  entity_key: string;
  action: 'show_less' | 'hide';
  updated_at: number;
}

export interface LocalMusicFolder {
  folder_id: string;
  path: string;
  enabled: boolean;
  last_scan_at: number | null;
  track_count: number;
}

// ── IDB v3 Podcast Record Contracts (Phase 7 / F3 / P1) ──────────────────────

export interface PodcastShowRecord {
  podcast_id: string;
  provider: string;
  title: string;
  publisher: string | null;
  description: string | null;
  category: string | null;
  language: string | null;
  art: Art | null;
  feed_url?: string | null;
  updated_at: number;
}

export interface PodcastEpisodeChapterRecord {
  start_ms: number;
  title: string;
}

export interface PodcastEpisodeRecord {
  episode_id: string;
  podcast_id: string;
  provider: string;
  title: string;
  published_at: string | null;
  duration_ms: number | null;
  description: string | null;
  explicit: boolean | null;
  art: Art | null;
  chapters: PodcastEpisodeChapterRecord[];
  can_stream: boolean;
  can_save_offline: boolean;
  offline_blob_key?: string | null;
  offline_byte_size?: number | null;
  offline_saved_at?: number | null;
  updated_at: number;
}

export interface PodcastSubscriptionRecord {
  podcast_id: string;
  provider: string;
  notify_new_episodes: boolean;
  subscribed_at: number;
}

export interface PodcastProgressRecord {
  episode_id: string;
  podcast_id: string;
  position_ms: number;
  duration_ms: number | null;
  played: boolean;
  updated_at: number;
}

// ── IDB v4 Lyrics, Audiobooks (.m4b) & Pre-save Contracts (Phase 11 / U7) ────

export interface LyricsLine {
  start_ms: number | null;
  text: string;
}

export interface LyricsCacheRecord {
  recording_id: string;
  track_id?: string | null;
  synced: boolean;
  format: 'lrc' | 'sylt' | 'plain' | 'none';
  lines: LyricsLine[];
  plain_text: string;
  updated_at: number;
}

export interface AudiobookChapter {
  chapter_id: string;
  index: number;
  title: string;
  start_ms: number;
  end_ms: number | null;
}

export interface AudiobookRecord {
  audiobook_id: string;
  track_id: string;
  title: string;
  author: string;
  narrator?: string | null;
  duration_ms: number | null;
  art: Art | null;
  chapters: AudiobookChapter[];
  last_position_ms: number;
  updated_at: number;
}

export interface AudiobookBookmarkRecord {
  bookmark_id: string;
  audiobook_id: string;
  position_ms: number;
  note: string;
  created_at: number;
}

export interface PresavedReleaseRecord {
  release_key: string;
  provider: string;
  external_id: string;
  title: string;
  artist_display: string;
  release_date: string; // ISO YYYY-MM-DD
  art: Art | null;
  notify_on_release: boolean;
  created_at: number;
}

// ── IDB v5 Collaboration Metadata Contract (Phase 13 / U9) ───────────────────

export interface CollaborationMetaRecord {
  playlist_id: string;
  enabled: boolean;
  role: 'owner' | 'editor' | 'viewer';
  revision: number;
  last_synced_at: number;
}
