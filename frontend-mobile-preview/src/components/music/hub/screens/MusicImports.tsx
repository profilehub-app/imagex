/**
 * Imports screen (`screen=imports`) — Plan 3 §5.6 & Plan 2 §8 I1.
 *
 * Hosts the 2-tab `MusicImportWizard` (Public Spotify/YouTube Music links + local audio/.m3u/.csv),
 * live `MusicImportReport`, side-by-side `MusicMatchReview`, and previous import jobs history.
 */

import React, { useState } from 'react';
import { playMusicUiSound } from '../parts/musicLivingMotion';
import { CheckCircle2, History } from 'lucide-react';
import type { MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { translations } from '../../../../i18n/translations';
import {
  cancelMusicImportApi,
  getMusicImportJobApi,
  patchMusicImportEntryApi,
  previewMusicImportApi,
  resumeMusicImportApi,
  startMusicImportApi,
  type MusicImportJobEntry,
  type MusicImportJobResponse,
  type MusicImportPreviewResponse,
} from '../../../../services/musicApi';
import { parsePlaylistText } from '../../../../services/musicPlaylistParser';
import { normalizeImportSourceKey } from '../../../../services/musicPlaylistSync';
import { addPodcastFeed, isRssFeedUrl, MusicCatalogApiError } from '../../../../services/musicCatalogApi';
import { fetchTrackChaptersApi } from '../../../../services/musicLyricsService';
import { MusicImportWizard } from '../parts/MusicImportWizard';
import { MusicImportReport } from '../parts/MusicImportReport';
import { MusicMatchReview } from '../parts/MusicMatchReview';
import { findLocalRecordingIdForSong } from '../../../../services/musicActions';

export interface MusicImportsProps {
  initialUrl?: string;
  onNavigate: (next: MusicRouteState) => void;
  onLanAuthRequired?: () => void;
}

export const MusicImports: React.FC<MusicImportsProps> = ({
  initialUrl = '',
  onNavigate,
  onLanAuthRequired,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const it = t.imports;
  const lt = t.library;

  const importLinks = useMusicStore((s) => s.importLinks);
  const playlists = useMusicStore((s) => s.playlists);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const recordings = useMusicStore((s) => s.recordings);
  const entityAliases = useMusicStore((s) => s.entityAliases);
  const createPlaylist = useMusicStore((s) => s.createPlaylist);
  const upsertRecordingLocal = useMusicStore((s) => s.upsertRecordingLocal);
  const addToPlaylist = useMusicStore((s) => s.addToPlaylist);
  const bulkImportPlaylistTracks = useMusicStore((s) => s.bulkImportPlaylistTracks);
  const replacePlaylistSnapshot = useMusicStore((s) => s.replacePlaylistSnapshot);
  const upsertImportLinkLocal = useMusicStore((s) => s.upsertImportLinkLocal);
  const upsertPodcastShowLocal = useMusicStore((s) => s.upsertPodcastShowLocal);
  const upsertPodcastEpisodesLocal = useMusicStore((s) => s.upsertPodcastEpisodesLocal);
  const togglePodcastSubscription = useMusicStore((s) => s.togglePodcastSubscription);
  const podcastSubscriptions = useMusicStore((s) => s.podcastSubscriptions);
  const saveAudiobook = useMusicStore((s) => s.saveAudiobook);

  const [preview, setPreview] = useState<MusicImportPreviewResponse | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [startingJob, setStartingJob] = useState(false);
  const [activeJob, setActiveJob] = useState<MusicImportJobResponse | null>(null);
  const [createdPlaylistId, setCreatedPlaylistId] = useState<string | null>(null);
  const [reviewEntry, setReviewEntry] = useState<MusicImportJobEntry | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [localSuccessMsg, setLocalSuccessMsg] = useState<string | null>(null);
  const [lastPreviewUrl, setLastPreviewUrl] = useState(initialUrl);

  const handleRequestPreview = async (url: string) => {
    setErrorMsg(null);
    setPreview(null);
    let source: URL;
    try {
      source = new URL(url);
    } catch {
      setErrorMsg(it.invalidImportLink);
      return;
    }
    if (source.hostname === 'music.youtube.com' && source.pathname === '/' && !source.searchParams.get('list')) {
      setErrorMsg(it.invalidImportLink);
      return;
    }

    setLoadingPreview(true);
    setLastPreviewUrl(url);
    try {
      // Auto-detected public Podcast RSS feed -> index directly & open Podcast screen (Phase 7 / P1)
      if (isRssFeedUrl(url)) {
        const res = await addPodcastFeed(url);
        const p = res.data.show;
        await upsertPodcastShowLocal({
          podcast_id: p.ref.id,
          provider: p.ref.provider,
          title: p.title,
          publisher: p.publisher,
          description: p.description,
          category: p.category,
          language: p.language,
          art: p.art,
          feed_url: url.trim(),
          updated_at: Date.now(),
        });
        await upsertPodcastEpisodesLocal(
          res.data.episodes.items.map((ep) => ({
            episode_id: ep.ref.id,
            podcast_id: p.ref.id,
            provider: ep.ref.provider,
            title: ep.title,
            published_at: ep.published_at,
            duration_ms: ep.duration_ms,
            description: ep.description,
            explicit: ep.explicit,
            art: ep.art,
            chapters: ep.chapters,
            can_stream: ep.can_stream,
            can_save_offline: ep.can_save_offline,
            updated_at: Date.now(),
          })),
        );
        if (!podcastSubscriptions[p.ref.id]) {
          await togglePodcastSubscription(p.ref.id, p.ref.provider);
        }
        onNavigate({ screen: 'podcast', provider: p.ref.provider, id: p.ref.id });
        return;
      }
      const res = await previewMusicImportApi(url);
      setPreview(res);
    } catch (err) {
      if (err instanceof MusicCatalogApiError) {
        if (err.requiresLanPairing) {
          onLanAuthRequired?.();
        } else {
          setErrorMsg(t.podcasts.rssErrorInvalid);
        }
        return;
      }
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('401') || msg.includes('lan_token_required')) {
        onLanAuthRequired?.();
      } else if (msg.includes('403') || msg.includes('source_not_public')) {
        setErrorMsg(it.sourceNotPublic);
      } else if (msg === 'invalid_import_url' || msg === 'invalid_spotify_link') {
        setErrorMsg(it.invalidImportLink);
      } else {
        setErrorMsg(t.states.errorDesc);
      }
    } finally {
      setLoadingPreview(false);
    }
  };

  const handleConfirmImport = async () => {
    if (!preview || startingJob) return;
    setStartingJob(true);
    setErrorMsg(null);
    setCreatedPlaylistId(null);
    try {
      const requestId = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      const started = await startMusicImportApi(preview.preview_id, requestId);

      // Fetch ALL paginated batches from the import job (supports 100+, 300+, 1000+ tracks!)
      const firstPage = await getMusicImportJobApi(started.job_id, null, 200);
      const allEntries: MusicImportJobEntry[] = [...firstPage.items];
      let nextCursor = firstPage.next_cursor;
      let pageGuard = 0;
      while (nextCursor && pageGuard < 30) {
        pageGuard += 1;
        const nextPage = await getMusicImportJobApi(started.job_id, nextCursor, 200);
        if (!nextPage.items.length) break;
        allEntries.push(...nextPage.items);
        nextCursor = nextPage.next_cursor;
      }
      allEntries.sort((a, b) => a.position - b.position);

      const fullJob: MusicImportJobResponse = {
        ...firstPage,
        items: allEntries,
        next_cursor: null,
      };
      setActiveJob(fullJob);

      const playlistDescription =
        (fullJob.description || preview.description || '').trim();
      const playlistCoverUrl =
        fullJob.cover_url ||
        preview.cover_url ||
        allEntries.find((e) => typeof e.metadata?.cover_url === 'string' && e.metadata.cover_url)?.metadata?.cover_url ||
        null;

      // Smart deduplication: if this exact source link already has a saved playlist, update it IN PLACE!
      const normalizedKey = normalizeImportSourceKey(lastPreviewUrl);
      const existingLink = normalizedKey
        ? importLinks.find(
            (l) =>
              normalizeImportSourceKey(l.source_url) === normalizedKey &&
              playlists.some((p) => p.playlist_id === l.playlist_id),
          )
        : undefined;

      const targetPlaylistId = existingLink
        ? existingLink.playlist_id
        : (
            await createPlaylist(
              fullJob.title || preview.title,
              playlistDescription,
              typeof playlistCoverUrl === 'string' ? playlistCoverUrl : null,
            )
          ).playlist_id;
      setCreatedPlaylistId(targetPlaylistId);

      // Persist EVERY track in exact sequential order (1..N) with its cover_url & playable source_ref
      const recordingsToUpsert = [];
      const orderedRefs: Array<{ recording_id: string; release_id: string | null }> = [];
      for (const entry of allEntries) {
        if (entry.kind === 'unavailable') continue;
        const selected = entry.selected_ref;
        const recId = selected
          ? selected.provider === 'device'
            ? selected.id
            : `rec:${selected.provider}:${selected.id}`
          : `rec:import:${targetPlaylistId}:${entry.position}`;
        const metaCover =
          typeof entry.metadata.cover_url === 'string' && entry.metadata.cover_url
            ? entry.metadata.cover_url
            : null;
        recordingsToUpsert.push({
          recording_id: recId,
          track_id: null,
          title: String(entry.metadata.title || recId),
          version_tag: (entry.metadata.version_tag as string | null) ?? null,
          recording_type: 'unknown' as const,
          track_artists: Array.isArray(entry.metadata.artists) ? entry.metadata.artists : [],
          featuring_artists: [],
          duration_ms: typeof entry.metadata.duration_ms === 'number' ? entry.metadata.duration_ms : null,
          recording_year: null,
          isrc: null,
          source_ref:
            selected?.provider === 'youtube_music'
              ? { provider: 'youtube', external_id: selected.id, source_url: null }
              : null,
          cover_url: metaCover,
          manual_override_fields: [],
        });
        orderedRefs.push({ recording_id: recId, release_id: null });
      }

      if (existingLink) {
        await replacePlaylistSnapshot(targetPlaylistId, {
          name: fullJob.title || preview.title,
          description: playlistDescription,
          cover_url: typeof playlistCoverUrl === 'string' ? playlistCoverUrl : null,
          recordingsToUpsert,
          orderedRefs,
        });
      } else {
        await bulkImportPlaylistTracks(targetPlaylistId, recordingsToUpsert, orderedRefs);
      }

      await upsertImportLinkLocal({
        import_id: existingLink?.import_id || started.import_id,
        job_id: started.job_id,
        playlist_id: targetPlaylistId,
        provider: fullJob.provider,
        source_url: lastPreviewUrl,
        last_cursor: null,
        revision: fullJob.revision,
        state: fullJob.state,
        updated_at: Date.now(),
      });
      setPreview(null);
      playMusicUiSound('save', true);
    } catch {
      setErrorMsg(t.states.errorDesc);
    } finally {
      setStartingJob(false);
    }
  };

  const handleSelectLocalFiles = async (files: FileList | File[]) => {
    setErrorMsg(null);
    setLocalSuccessMsg(null);
    const list = Array.from(files);
    let imported = false;
    for (const file of list) {
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.m3u') || lower.endsWith('.m3u8') || lower.endsWith('.csv')) {
        try {
          const text = await file.text();
          const parsed = parsePlaylistText(file.name, text);
          const plName = file.name.replace(/\.[^.]+$/, '') || 'Imported Playlist';
          const pl = await createPlaylist(plName, `Imported ${parsed.format.toUpperCase()}`);
          for (const row of parsed.rows) {
            const recId = `rec:local_list:${pl.playlist_id}:${row.position}`;
            await upsertRecordingLocal({
              recording_id: recId,
              track_id: null,
              title: row.title,
              version_tag: null,
              recording_type: 'unknown',
              track_artists: row.artist ? [row.artist] : [],
              featuring_artists: [],
              duration_ms: row.duration_ms,
              recording_year: null,
              isrc: null,
              source_ref: null,
              manual_override_fields: [],
            });
            await addToPlaylist(pl.playlist_id, recId, null);
          }
          setLocalSuccessMsg(it.parsedListSuccess.replace('{count}', String(parsed.rows.length)));
          imported = true;
        } catch (err) {
          setErrorMsg(err instanceof Error ? err.message : t.states.errorDesc);
        }
      } else if (lower.endsWith('.m4b')) {
        try {
          const uploadRes = await fetch('/api/music/tracks', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'x-imagex-filename': encodeURIComponent(file.name) },
            body: file,
          });
          if (uploadRes.status === 401) {
            onLanAuthRequired?.();
            return;
          }
          if (!uploadRes.ok) {
            throw new Error(`upload_failed_${uploadRes.status}`);
          }
          const track = await uploadRes.json();
          const chapters = await fetchTrackChaptersApi(track.id);
          await saveAudiobook({
            audiobook_id: track.id,
            track_id: track.id,
            title: track.title || file.name.replace(/\.m4b$/i, ''),
            author: track.artist || track.album_artist || '',
            duration_ms: track.duration_ms ?? null,
            art: null,
            chapters,
            last_position_ms: 0,
            updated_at: Date.now(),
          });
          playMusicUiSound('save', true);
          onNavigate({ screen: 'audiobook', id: track.id });
          return;
        } catch (err) {
          setErrorMsg(err instanceof Error ? err.message : t.states.errorDesc);
        }
      }
    }
    if (imported) playMusicUiSound('save', true);
  };

  const handleSelectReviewCandidate = async (
    entry: MusicImportJobEntry,
    ref: { provider: string; kind: string; id: string } | null,
  ) => {
    if (!activeJob) return;
    try {
      await patchMusicImportEntryApi(activeJob.job_id, entry.entry_id, {
        selected_ref: ref,
        expected_revision: activeJob.revision,
      });
      const refreshed = await getMusicImportJobApi(activeJob.job_id);
      setActiveJob(refreshed);
    } catch {
      // On 409 revision conflict, reload latest job state
      const refreshed = await getMusicImportJobApi(activeJob.job_id).catch(() => null);
      if (refreshed) setActiveJob(refreshed);
    }
  };

  const savedOnDeviceCount = activeJob
    ? activeJob.items.filter((e) => {
        if (!e.selected_ref || e.selected_ref.kind !== 'song') return false;
        const recId = findLocalRecordingIdForSong(
          { ref: { provider: e.selected_ref.provider, kind: 'song', id: e.selected_ref.id } },
          recordings,
          entityAliases,
        );
        return Boolean(recId && offlineIndex[recId]);
      }).length
    : 0;

  return (
    <div className="max-w-2xl mx-auto space-y-6 pb-8">
      <h1 className="text-2xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)]">
        {t.screens.importsTitle}
      </h1>

      <MusicImportWizard
        initialUrl={initialUrl}
        preview={preview}
        loadingPreview={loadingPreview}
        startingJob={startingJob}
        errorMsg={errorMsg}
        labels={{
          tabLink: it.tabLink,
          tabFiles: it.tabFiles,
          linkPlaceholder: it.linkPlaceholder,
          previewBtn: it.previewBtn,
          providerSpotify: it.providerSpotify,
          providerYoutube: it.providerYoutube,
          providerRss: it.providerRss,
          partialWindowNotice: it.partialWindowNotice,
          destinationLabel: it.destinationLabel,
          alsoSaveOffline: it.alsoSaveOffline,
          startImportBtn: it.startImportBtn,
          dropFilesTitle: it.dropFilesTitle,
          dropFilesHint: it.dropFilesHint,
          chooseFilesBtn: it.chooseFilesBtn,
          loading: t.loading,
        }}
        onRequestPreview={(url) => void handleRequestPreview(url)}
        onConfirmImport={() => void handleConfirmImport()}
        onSelectLocalFiles={(files) => void handleSelectLocalFiles(files)}
      />

      {localSuccessMsg && (
        <div className="flex items-center gap-2.5 p-3.5 rounded-xl bg-emerald-500/[0.12] border border-emerald-400/30 text-xs font-semibold text-emerald-200">
          <CheckCircle2 size={16} className="shrink-0" />
          <span>{localSuccessMsg}</span>
        </div>
      )}

      {createdPlaylistId && activeJob && (
        <div className="flex flex-wrap items-center justify-between gap-3 p-4 rounded-2xl bg-emerald-500/[0.12] border border-emerald-400/35">
          <div className="flex items-center gap-2.5 text-sm font-bold text-emerald-200 min-w-0">
            <CheckCircle2 size={18} className="shrink-0" />
            <span className="truncate">
              {activeJob.title} ({activeJob.items.length})
            </span>
          </div>
          <button
            type="button"
            onClick={() => onNavigate({ screen: 'playlist', scope: 'device', id: createdPlaylistId })}
            className="min-h-[40px] px-4 rounded-full text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] shrink-0"
          >
            {language === 'pt-BR' ? 'Abrir playlist na biblioteca' : 'Open playlist in library'}
          </button>
        </div>
      )}

      {activeJob && (
        <MusicImportReport
          job={activeJob}
          savedOnDeviceCount={savedOnDeviceCount}
          labels={{
            progressSummary: it.progressSummary,
            filterAll: it.filterAll,
            filterReview: it.filterReview,
            filterUnavailable: it.filterUnavailable,
            resumeBtn: it.resumeBtn,
            cancelBtn: it.cancelBtn,
            reviewBadge: lt.reviewBadge,
            noAudioBadge: lt.noAudioBadge,
          }}
          onOpenReview={setReviewEntry}
          onResume={async () => {
            const next = await resumeMusicImportApi(activeJob.job_id);
            setActiveJob(next);
          }}
          onCancel={async () => {
            const next = await cancelMusicImportApi(activeJob.job_id);
            setActiveJob(next);
          }}
        />
      )}

      {/* Previous import jobs */}
      {importLinks.length > 0 && (
        <section className="space-y-2.5">
          <h2 className="text-sm font-bold text-[var(--tl-text-secondary,#cbd5e1)] inline-flex items-center gap-1.5">
            <History size={15} />
            {it.previousImports}
          </h2>
          <div className="space-y-1.5">
            {importLinks.map((link) => (
              <button
                key={link.import_id}
                type="button"
                onClick={() => onNavigate({ screen: 'playlist', scope: 'device', id: link.playlist_id })}
                className="w-full p-3 rounded-xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.14))] flex items-center justify-between gap-3 text-left"
              >
                <div className="min-w-0">
                  <p className="text-xs font-bold uppercase text-[var(--music-accent-strong)]">
                    {link.provider}
                  </p>
                  <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                    {link.source_url}
                  </p>
                </div>
                <span className="text-xs font-mono text-[var(--tl-text-secondary,#cbd5e1)] shrink-0">
                  {link.state}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      <MusicMatchReview
        open={Boolean(reviewEntry)}
        entry={reviewEntry}
        labels={{
          reviewTitle: it.reviewTitle,
          listenPreview: it.listenPreview,
          stopPreview: it.stopPreview,
          chooseCandidate: it.chooseCandidate,
          skipReview: it.skipReview,
          keepWithoutAudio: it.keepWithoutAudio,
          close: t.close,
          dragHandle: t.sheet.dragHandle,
        }}
        onClose={() => setReviewEntry(null)}
        onSelectCandidate={handleSelectReviewCandidate}
      />
    </div>
  );
};
