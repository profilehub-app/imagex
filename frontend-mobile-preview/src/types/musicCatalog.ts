/**
 * Public Music Catalog v1 contract types (TypeScript mirror of src/server/music_catalog_models.py).
 * Single snake_case JSON serialization; discriminated by `ref.kind`.
 */

export type Filter =
  | 'all'
  | 'songs'
  | 'albums'
  | 'artists'
  | 'playlists'
  | 'podcasts'
  | 'episodes';

export type Kind =
  | 'song'
  | 'album'
  | 'artist'
  | 'playlist'
  | 'mood'
  | 'podcast'
  | 'episode';

export type ArtistSection = 'top_songs' | 'albums' | 'singles_eps' | 'related_artists';

export type Op =
  | 'home'
  | 'explore'
  | 'mood'
  | 'collection'
  | 'search'
  | 'artist'
  | 'album'
  | 'song'
  | 'playlist'
  | 'radio'
  | 'podcast'
  | 'episode';

export type ArtRole = 'cover' | 'portrait' | 'banner';
export type ReleaseType = 'album' | 'single' | 'ep';
export type Freshness = 'fresh' | 'stale';
export type ChartCadence = 'intraday' | 'daily' | 'weekly';

export interface ChartMeta {
  source_id: string;
  source_label: string;
  chart_id: string;
  chart_title: string;
  market: string;
  market_label: string;
  cadence: ChartCadence;
}

export interface Ref<K extends Kind = Kind> {
  provider: string;
  kind: K;
  id: string;
}

export interface Art {
  path: string;
  role: ArtRole;
  width: number;
  height: number;
}

export interface Credit {
  name: string;
  artist: Ref<'artist'> | null;
}

export interface Card<K extends Kind> {
  ref: Ref<K>;
  title: string;
  art: Art | null;
}

export interface Song extends Card<'song'> {
  catalogOccurrence?: CatalogOccurrence;
  artOwner?: ArtOwner | null;
  artists: Credit[];
  featuring: Credit[];
  version_tag: string | null;
  album: Ref<'album'> | null;
  duration_ms: number | null;
  explicit: boolean | null;
  available: boolean;
  can_stream: boolean;
  can_save_offline: boolean;
  can_export: boolean;
  unavailable_reason?: string | null;
  chart_rank?: number | null;
  media_kind?: 'audio' | 'music_video';
  video_id?: string | null;
  video_duration_ms?: number | null;
}

export interface Album extends Card<'album'> {
  artists: Credit[];
  release_type: ReleaseType;
  edition_label: string | null;
  year: number | null;
  track_count: number | null;
  explicit: boolean | null;
}

export type Artist = Card<'artist'>;

export interface Playlist extends Card<'playlist'> {
  owner_name: string | null;
  track_count: number | null;
}

export type Mood = Card<'mood'>;

export interface Podcast extends Card<'podcast'> {
  publisher: string | null;
  description: string | null;
  category: string | null;
  language: string | null;
}

export interface EpisodeChapter {
  start_ms: number;
  title: string;
}

export interface Episode extends Card<'episode'> {
  podcast: Ref<'podcast'>;
  published_at: string | null;
  duration_ms: number | null;
  description: string | null;
  explicit: boolean | null;
  chapters: EpisodeChapter[];
  can_stream: boolean;
  can_save_offline: boolean;
}

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
  chart_meta?: ChartMeta | null;
}

export interface PodcastDetail {
  show: Podcast;
  episodes: Page<Episode>;
}

export type Item = Song | Album | Artist | Playlist | Mood | Podcast | Episode;
export type SearchItem = Song | Album | Artist | Playlist | Podcast | Episode;

export interface Shelf {
  id: string;
  title: string;
  eyebrow?: string | null;
  items: Item[];
  has_more?: boolean;
}

export type Feed = Page<Shelf>;
export type Search = Page<SearchItem>;
export type Radio = Page<Song>;

export interface ArtistDetail {
  artist: Artist;
  banner: Art | null;
  top_songs: Page<Song>;
  albums: Page<Album>;
  singles_eps: Page<Album>;
  related_artists: Page<Artist>;
}

export interface Manifest {
  session_id: string;
  revision: string;
  first_position: number;
  through_position: number;
  filtered_positions: number[];
  total_exact: number | null;
  origin_exhausted: boolean;
}

export interface VerifiedAudio {
  provider: string;
  id: string;
  edition_id: string | null;
  version: string | null;
  duration_ms: number | null;
  binding_id: string;
}

/** Stable evidence only. Short-lived media bindings never enter IndexedDB. */
export interface CatalogOccurrence {
  entry_id: string;
  source_id: string | null;
  kind: 'album' | 'playlist';
  collection_id: string;
  locale: 'pt-BR' | 'en-US';
  market: string;
  position: number;
  audio: Omit<VerifiedAudio, 'binding_id'>;
}

export type Resolution = { seq: number; reason: string | null } & (
  | { status: 'verified'; audio: VerifiedAudio }
  | { status: 'pending' | 'retryable_error' | 'unavailable'; audio: null }
);

export interface ArtOwner {
  provider: string;
  kind: 'recording' | 'edition';
  id: string;
  edition_id: string | null;
}

export interface VerificationUpdate {
  entry_id: string;
  position: number;
  song: Song;
  art_owner: ArtOwner | null;
  resolution: Resolution;
}

export interface VerificationResponse {
  session_id: string;
  revision: string;
  updates: VerificationUpdate[];
}

interface ManifestFields {
  resolution?: Resolution;
  art_owner?: ArtOwner | null;
  source_occurrence_id?: string | null;
}

export interface AlbumRow extends ManifestFields {
  entry_id?: string;
  position?: number;
  catalog_source_id?: string | null;
  song: Song;
  disc_number: number | null;
  track_number: number | null;
}

export interface Entry extends ManifestFields {
  entry_id: string;
  position: number;
  song: Song;
  catalog_source_id?: string | null;
}

export interface AlbumDetail {
  manifest?: Manifest;
  album: Album;
  release_date: string | null;
  total_discs: number | null;
  alternate_editions: Album[];
  tracks: Page<AlbumRow>;
}

export interface PlaylistDetail {
  manifest?: Manifest;
  playlist: Playlist;
  description: string | null;
  entries: Page<Entry>;
}

export interface Descriptor {
  provider: string;
  label: string;
  operations: Op[];
  filters: Filter[];
}

export interface ProvidersData {
  providers: Descriptor[];
}

export interface MediaAccess {
  stream_path: string | null;
  offline_path: string | null;
  export_path: string | null;
  telemetry_path: string | null;
  open_at_source: string | null;
  playback_provider: string | null;
  reason: string | null;
}

export interface Issue {
  section: string;
  code: string;
  retryable: boolean;
}

export interface Result<T> {
  schema_version: 1;
  data: T;
  partial: boolean;
  issues: Issue[];
  fetched_at: string;
  freshness: Freshness;
}

// ── Type Guards & Ref Key Helpers ─────────────────────────────────────────────

export function refKey(ref: Ref): string {
  return `${ref.provider}:${ref.kind}:${ref.id}`;
}

export function isSong(item: Item): item is Song {
  return item.ref.kind === 'song';
}

export function isAlbum(item: Item): item is Album {
  return item.ref.kind === 'album';
}

export function isArtist(item: Item): item is Artist {
  return item.ref.kind === 'artist';
}

export function isPlaylist(item: Item): item is Playlist {
  return item.ref.kind === 'playlist';
}

export function isMood(item: Item): item is Mood {
  return item.ref.kind === 'mood';
}

export function isPodcast(item: Item): item is Podcast {
  return item.ref.kind === 'podcast';
}

export function isEpisode(item: Item): item is Episode {
  return item.ref.kind === 'episode';
}
