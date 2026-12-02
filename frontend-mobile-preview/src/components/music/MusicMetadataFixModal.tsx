import React, { useState } from 'react';
import { X, Search, Upload, Check, RefreshCw, AlertCircle } from 'lucide-react';
import {
  patchReleaseApi,
  patchTrackMetadataApi,
  retagTrackInPlaceApi,
  searchMetadataEditions,
  uploadReleaseCoverFile,
} from '../../services/musicApi';
import { useMusicStore } from '../../store/useMusicStore';
import type { MusicRecording, MusicReleaseEdition } from '../../types/musicLab';

interface MusicMetadataFixModalProps {
  open: boolean;
  onClose: () => void;
  release: MusicReleaseEdition | null;
  recording?: MusicRecording | null;
  labels: Record<string, string>;
}

export const MusicMetadataFixModal: React.FC<MusicMetadataFixModalProps> = ({
  open,
  onClose,
  release,
  recording = null,
  labels,
}) => {
  const { upsertReleaseLocal, upsertRecordingLocal, cacheReleaseCoverOffline } = useMusicStore();

  const [tab, setTab] = useState<'search' | 'edition' | 'track'>('search');
  const [queryAlbum, setQueryAlbum] = useState(release?.album_title || '');
  const [queryArtist, setQueryArtist] = useState(release?.album_artist || '');
  const [candidates, setCandidates] = useState<MusicReleaseEdition[]>([]);
  const [searching, setSearching] = useState(false);

  const [albumTitle, setAlbumTitle] = useState(release?.album_title || '');
  const [editionLabel, setEditionLabel] = useState(release?.edition_label || '');
  const [albumArtist, setAlbumArtist] = useState(release?.album_artist || '');
  const [releaseYear, setReleaseYear] = useState(release?.release_year ? String(release.release_year) : '');
  const [allowManualCrop, setAllowManualCrop] = useState(false);

  const [trackTitle, setTrackTitle] = useState(recording?.title || '');
  const [versionTag, setVersionTag] = useState(recording?.version_tag || '');
  const [featArtists, setFeatArtists] = useState((recording?.featuring_artists || []).join(', '));
  const [isrc, setIsrc] = useState(recording?.isrc || '');

  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (!open || !release) return null;

  const handleSearch = async () => {
    setSearching(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await searchMetadataEditions({
        album_title: queryAlbum,
        album_artist: queryArtist,
        track_count: release.total_tracks,
        limit: 5,
      });
      setCandidates(res.candidates);
      if (res.candidates.length === 0) {
        setStatusMsg(labels.noEditionCandidates || 'No matching editions found.');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'search_failed');
    } finally {
      setSearching(false);
    }
  };

  const handleApplyCandidate = async (candidate: MusicReleaseEdition) => {
    setSaving(true);
    setErrorMsg(null);
    try {
      const updated = await patchReleaseApi(release.release_id, { apply_candidate: candidate });
      await upsertReleaseLocal(updated);
      if (updated.cover_art) await cacheReleaseCoverOffline(updated.release_id, updated.cover_art);
      setStatusMsg(labels.editionApplied || 'Edition updated and locked.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'apply_failed');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveEdition = async () => {
    setSaving(true);
    setErrorMsg(null);
    try {
      const updated = await patchReleaseApi(release.release_id, {
        album_title: albumTitle.trim() || undefined,
        edition_label: editionLabel.trim() || null,
        album_artist: albumArtist.trim() || undefined,
        release_year: releaseYear.trim() ? Number(releaseYear) : null,
      });
      await upsertReleaseLocal(updated);
      setStatusMsg(labels.metadataSaved || 'Metadata saved (manual override locked).');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'save_failed');
    } finally {
      setSaving(false);
    }
  };

  const handleUploadCover = async (file: File | undefined) => {
    if (!file) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      const updated = await uploadReleaseCoverFile(release.release_id, file, allowManualCrop);
      await upsertReleaseLocal(updated);
      if (updated.cover_art) await cacheReleaseCoverOffline(updated.release_id, updated.cover_art);
      setStatusMsg(labels.coverUpdated || 'Front cover validated and saved.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'cover_rejected');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveTrack = async () => {
    if (!recording) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      const updated = await patchTrackMetadataApi(recording.recording_id, {
        title: trackTitle.trim() || undefined,
        version_tag: versionTag.trim() || null,
        featuring_artists: featArtists
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        isrc: isrc.trim() || null,
      });
      await upsertRecordingLocal(updated);
      setStatusMsg(labels.metadataSaved || 'Track metadata saved.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'track_save_failed');
    } finally {
      setSaving(false);
    }
  };

  const handleRetagLocal = async () => {
    if (!recording?.track_id) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      await retagTrackInPlaceApi({
        track_id: recording.track_id,
        recording_id: recording.recording_id,
        release_id: release.release_id,
      });
      setStatusMsg(labels.retagSuccess || 'Tags and cover re-applied in-place without re-encoding.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'retag_failed');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-md p-4">
      <div className="w-full max-w-xl rounded-2xl bg-slate-950 border border-white/10 shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/10">
          <h2 className="text-base font-bold text-white">
            {labels.fixMetadataTitle || 'Fix Metadata & Cover'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={labels.close || 'Close'}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/10"
          >
            <X size={18} />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex border-b border-white/10 px-5 gap-2 pt-2 text-xs font-semibold">
          {(['search', 'edition', ...(recording ? ['track'] : [])] as const).map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key as 'search' | 'edition' | 'track')}
              className={`px-3 py-2 rounded-t-lg border-b-2 transition-colors ${
                tab === key
                  ? 'border-brand-500 text-white bg-white/5'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              {key === 'search'
                ? labels.tabSearchEditions || 'Search Editions'
                : key === 'edition'
                  ? labels.tabEditEdition || 'Edition & Cover'
                  : labels.tabEditTrack || 'Track'}
            </button>
          ))}
        </div>

        <div className="p-5 overflow-y-auto space-y-4">
          {errorMsg && (
            <div className="flex items-center gap-2 rounded-xl bg-rose-500/15 border border-rose-500/30 p-3 text-xs text-rose-200">
              <AlertCircle size={15} className="shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}
          {statusMsg && (
            <div className="flex items-center gap-2 rounded-xl bg-emerald-500/15 border border-emerald-500/30 p-3 text-xs text-emerald-200">
              <Check size={15} className="shrink-0" />
              <span>{statusMsg}</span>
            </div>
          )}

          {tab === 'search' && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input
                  value={queryAlbum}
                  onChange={(e) => setQueryAlbum(e.target.value)}
                  placeholder={labels.albumTitleLabel || 'Album title'}
                  className="rounded-xl bg-slate-900 border border-white/10 px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-brand-500"
                />
                <input
                  value={queryArtist}
                  onChange={(e) => setQueryArtist(e.target.value)}
                  placeholder={labels.albumArtistLabel || 'Album artist'}
                  className="rounded-xl bg-slate-900 border border-white/10 px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-brand-500"
                />
              </div>
              <button
                type="button"
                onClick={handleSearch}
                disabled={searching}
                className="inline-flex items-center gap-2 rounded-xl bg-brand-600 hover:bg-brand-500 disabled:opacity-50 px-4 py-2 text-xs font-semibold text-white transition-colors"
              >
                <Search size={14} />
                {searching ? labels.searching || 'Searching...' : labels.searchEditionsBtn || 'Search MusicBrainz Editions'}
              </button>

              <div className="space-y-2 pt-2">
                {candidates.map((cand) => (
                  <div
                    key={cand.release_id}
                    className="flex items-center justify-between gap-3 rounded-xl bg-slate-900/80 border border-white/10 p-3"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-white truncate">
                        {cand.album_title}
                        {cand.edition_label ? ` (${cand.edition_label})` : ''}
                      </p>
                      <p className="text-xs text-slate-400">
                        {cand.album_artist} • {cand.release_year || '—'} • {cand.total_tracks || cand.tracks.length}{' '}
                        {labels.tracksUnit || 'tracks'} • {Math.round(cand.match_confidence * 100)}%
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => handleApplyCandidate(cand)}
                      className="rounded-lg bg-white/10 hover:bg-white/20 px-3 py-1.5 text-xs font-semibold text-white shrink-0"
                    >
                      {labels.applyEdition || 'Apply'}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'edition' && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="space-y-1 text-xs text-slate-300">
                  <span>{labels.albumTitleLabel || 'Album title'}</span>
                  <input
                    value={albumTitle}
                    onChange={(e) => setAlbumTitle(e.target.value)}
                    className="w-full rounded-xl bg-slate-900 border border-white/10 px-3 py-2 text-sm text-white"
                  />
                </label>
                <label className="space-y-1 text-xs text-slate-300">
                  <span>{labels.editionLabel || 'Edition'}</span>
                  <input
                    value={editionLabel}
                    onChange={(e) => setEditionLabel(e.target.value)}
                    placeholder="Deluxe"
                    className="w-full rounded-xl bg-slate-900 border border-white/10 px-3 py-2 text-sm text-white"
                  />
                </label>
                <label className="space-y-1 text-xs text-slate-300">
                  <span>{labels.albumArtistLabel || 'Album artist'}</span>
                  <input
                    value={albumArtist}
                    onChange={(e) => setAlbumArtist(e.target.value)}
                    className="w-full rounded-xl bg-slate-900 border border-white/10 px-3 py-2 text-sm text-white"
                  />
                </label>
                <label className="space-y-1 text-xs text-slate-300">
                  <span>{labels.releaseYearLabel || 'Year'}</span>
                  <input
                    value={releaseYear}
                    onChange={(e) => setReleaseYear(e.target.value)}
                    placeholder="2014"
                    className="w-full rounded-xl bg-slate-900 border border-white/10 px-3 py-2 text-sm text-white"
                  />
                </label>
              </div>

              <div className="rounded-xl bg-slate-900/70 border border-white/10 p-3 space-y-2">
                <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={allowManualCrop}
                    onChange={(e) => setAllowManualCrop(e.target.checked)}
                    className="rounded accent-brand-500"
                  />
                  <span>{labels.allowSquareCrop || 'Allow automatic 1:1 center crop for rectangular images'}</span>
                </label>
                <label className="inline-flex items-center gap-2 rounded-xl bg-white/10 hover:bg-white/15 px-3 py-2 text-xs font-semibold text-white cursor-pointer">
                  <Upload size={14} />
                  <span>{labels.uploadCoverBtn || 'Upload front cover (JPEG/PNG)'}</span>
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    onChange={(e) => handleUploadCover(e.target.files?.[0])}
                    className="hidden"
                  />
                </label>
              </div>

              <button
                type="button"
                disabled={saving}
                onClick={handleSaveEdition}
                className="rounded-xl bg-brand-600 hover:bg-brand-500 px-4 py-2 text-xs font-semibold text-white"
              >
                {labels.saveChanges || 'Save changes'}
              </button>
            </div>
          )}

          {tab === 'track' && recording && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="space-y-1 text-xs text-slate-300">
                  <span>{labels.trackTitleLabel || 'Track title'}</span>
                  <input
                    value={trackTitle}
                    onChange={(e) => setTrackTitle(e.target.value)}
                    className="w-full rounded-xl bg-slate-900 border border-white/10 px-3 py-2 text-sm text-white"
                  />
                </label>
                <label className="space-y-1 text-xs text-slate-300">
                  <span>{labels.versionTagLabel || 'Version tag'}</span>
                  <input
                    value={versionTag}
                    onChange={(e) => setVersionTag(e.target.value)}
                    placeholder="Original Version"
                    className="w-full rounded-xl bg-slate-900 border border-white/10 px-3 py-2 text-sm text-white"
                  />
                </label>
                <label className="space-y-1 text-xs text-slate-300">
                  <span>{labels.featuringArtistsLabel || 'Featuring artists (comma-separated)'}</span>
                  <input
                    value={featArtists}
                    onChange={(e) => setFeatArtists(e.target.value)}
                    placeholder="Justin Timberlake"
                    className="w-full rounded-xl bg-slate-900 border border-white/10 px-3 py-2 text-sm text-white"
                  />
                </label>
                <label className="space-y-1 text-xs text-slate-300">
                  <span>ISRC</span>
                  <input
                    value={isrc}
                    onChange={(e) => setIsrc(e.target.value)}
                    placeholder="USSM11402312"
                    className="w-full rounded-xl bg-slate-900 border border-white/10 px-3 py-2 text-sm text-white uppercase"
                  />
                </label>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={handleSaveTrack}
                  className="rounded-xl bg-brand-600 hover:bg-brand-500 px-4 py-2 text-xs font-semibold text-white"
                >
                  {labels.saveChanges || 'Save changes'}
                </button>
                {recording.track_id && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={handleRetagLocal}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-white/10 hover:bg-white/15 px-4 py-2 text-xs font-semibold text-white"
                  >
                    <RefreshCw size={13} />
                    {labels.retagInPlaceBtn || 'Re-tag file (no re-encode)'}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
