/**
 * Canonical frontend types for Music Library Lab (Stages S1–S5).
 * Strictly isolated from video playlists, Timeline, and persistent video player types.
 */

export type RecordingType =
  | 'studio'
  | 'original_demo'
  | 'remix'
  | 'remaster'
  | 'live'
  | 'acoustic'
  | 'duet'
  | 'unknown';

export type VerificationStatus = 'verified' | 'ambiguous' | 'unmatched' | 'manual';

export type QualityProfile = 'source_original' | 'high' | 'balanced' | 'compact';

export type ProcessingMode =
  | 'stream_only'
  | 'stream_copy'
  | 'transcoded'
  | 'transcoded_fallback';

export type BitrateMode = 'cbr' | 'vbr' | 'abr' | 'unknown';

export interface MusicSourceRef {
  provider: string;
  external_id: string | null;
  source_url: string | null;
}

export interface MusicCoverArt {
  cover_id: string;
  source: 'embedded' | 'cover_art_archive' | 'itunes_fallback' | 'manual_upload' | 'manual_url';
  mime_type: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  byte_size: number;
  sha256: string;
  source_url: string | null;
  approved_manual_crop: boolean;
}

export interface MusicRecording {
  recording_id: string;
  track_id?: string | null;
  title: string;
  version_tag: string | null;
  recording_type: RecordingType;
  track_artists: string[];
  featuring_artists: string[];
  duration_ms: number | null;
  recording_year: number | null;
  isrc: string | null;
  source_ref: MusicSourceRef | null;
  cover_url?: string | null;
  manual_override_fields: string[];
}

export interface MusicReleaseTrack {
  release_id: string;
  recording_id: string;
  disc_number: number;
  track_number: number;
  recording?: MusicRecording | null;
}

export interface MusicReleaseEdition {
  release_id: string;
  album_title: string;
  edition_label: string | null;
  album_artist: string;
  release_year: number | null;
  release_date: string | null;
  total_tracks: number | null;
  total_discs: number;
  cover_art: MusicCoverArt | null;
  match_confidence: number;
  verification_status: VerificationStatus;
  manual_override_fields: string[];
  tracks: MusicReleaseTrack[];
}

export interface AudioStreamMetrics {
  codec: string | null;
  container: string | null;
  bitrate_kbps: number | null;
  bitrate_mode: BitrateMode;
  sample_rate_hz: number | null;
  channels: number | null;
  size_bytes: number | null;
  is_lossless: boolean;
  integrated_lufs?: number | null;
  true_peak_db?: number | null;
}

export interface AudioTelemetry {
  quality_profile: QualityProfile;
  processing_mode: ProcessingMode;
  fallback_reason: string | null;
  source: AudioStreamMetrics;
  saved_file: AudioStreamMetrics | null;
}

export type OfflineTrackState =
  | 'idle'
  | 'queued'
  | 'resolving'
  | 'downloading'
  | 'processing'
  | 'tagging'
  | 'persisting_client'
  | 'available_offline'
  | 'error';

export interface OfflineTrackJob {
  recording_id: string;
  release_id: string | null;
  quality_profile: QualityProfile;
  state: OfflineTrackState;
  progress: number; // 0..100
  error_code: string | null;
  message_key: string | null;
  retryable: boolean;
  updated_at: number;
}

export interface LikedTrackRecord {
  recording_id: string;
  release_id: string | null;
  liked_at: number;
  snapshot_title: string;
  snapshot_artist: string;
}

export interface MusicPlaylistEntry {
  catalogOccurrence?: import('./musicCatalog').CatalogOccurrence;
  artOwner?: import('./musicCatalog').ArtOwner | null;
  source_occurrence_id?: string | null;
  catalog_source_id?: string | null;
  entry_id: string;
  recording_id: string;
  release_id: string | null;
  playlist_position: number; // 1..N, strictly independent of album track_number
  added_at: number;
  art_path?: string | null;
}

export interface MusicUserPlaylist {
  sourceMap?: Record<string, { entry_id: string; source_id: string; position: number; verified?: MusicPlaylistEntry }>;
  removedSourceKeys?: string[];
  completionPending?: { mutationId: string; baseRevision: number; recordingIds: string[] };
  playlist_id: string;
  name: string;
  description: string;
  folder_id?: string | null;
  cover_blob_key: string | null;
  cover_url?: string | null;
  created_at: number;
  updated_at: number;
  entries: MusicPlaylistEntry[];
  removed_entry_ids?: string[];
}

export interface OfflineIndexRecord {
  recording_id: string;
  release_id: string | null;
  quality_profile: QualityProfile;
  blob_key: string;
  cover_blob_key: string | null;
  telemetry: AudioTelemetry;
  saved_at: number;
  byte_size: number;
  integrity_sha256: string;
  /** Source requested when these exact bytes were saved; absent for legacy blobs. */
  audio_source?: { provider: string; id: string; edition_id?: string | null; version?: string | null } | null;
}

export interface StoredAudioBlob {
  blob_key: string;
  blob: Blob;
  mime_type: string;
  byte_size: number;
  sha256: string;
}

export interface StoredCoverBlob {
  cover_key: string;
  blob: Blob;
  mime_type: string;
  width: number;
  height: number;
}

export interface StorageQuotaStatus {
  persisted: boolean;
  persistSupported: boolean;
  usageBytes: number | null;
  quotaBytes: number | null;
  usageRatio: number | null;
  nearLimit: boolean;
}
