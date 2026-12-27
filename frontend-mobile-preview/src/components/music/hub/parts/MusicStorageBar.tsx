/**
 * Stacked Storage Quota Bar, Offline Cover Diagnostics & Independent Cleanup Actions.
 *
 * Displays real measured segments:
 * - Offline Audio (`offline_index` + offline podcast episodes)
 * - Covers & Lyrics / Metadata
 * - Free browser quota
 *
 * Displays Layer 1 (permanent offline covers in IDB `cover_blobs`) and Layer 2
 * (bounded LRU persistent cover cache `imagex-music-cover-cache-v1`) diagnostics
 * with independent actions:
 * - Repair offline covers (runs backfill v3 + foreground JPEG normalization)
 * - Clear temporary cover cache (Layer 2 only — never deletes Layer 1 offline covers)
 * - Clear discovery cache (never deletes offline music)
 * - Remove offline copies (requires confirmation)
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, HardDrive, Image as ImageIcon, RefreshCw, Trash2, Wrench, X } from 'lucide-react';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { translations } from '../../../../i18n/translations';
import { clearMusicCatalogCache } from '../../../../services/musicCatalogCache';
import {
  clearPersistentCoverCache,
  getPersistentCoverCacheStats,
  PERSISTENT_COVER_MAX_BYTES,
  PERSISTENT_COVER_MAX_ENTRIES,
} from '../../../../services/musicPersistentCoverCache';
import {
  getOfflineCoverDiagnostics,
  type OfflineCoverDiagnostics,
} from '../../../../services/musicOfflineDb';
import { repairOfflineCoversNow } from '../../../../services/musicEditionCover';
import { MusicActionButton } from './MusicActionButton';

interface PersistentCoverStats {
  count: number;
  totalBytes: number;
  maxEntries: number;
  maxBytes: number;
}

const DEFAULT_CACHE_STATS: PersistentCoverStats = {
  count: 0,
  totalBytes: 0,
  maxEntries: PERSISTENT_COVER_MAX_ENTRIES,
  maxBytes: PERSISTENT_COVER_MAX_BYTES,
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const MusicStorageBar: React.FC = () => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const st = t.storage;

  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const podcastEpisodes = useMusicStore((s) => s.podcastEpisodes);
  const storageQuota = useMusicStore((s) => s.storageQuota);
  const removeOffline = useMusicStore((s) => s.removeOffline);
  const removeOfflineEpisode = useMusicStore((s) => s.removeOfflineEpisode);

  const [busy, setBusy] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [clearingCoverCache, setClearingCoverCache] = useState(false);
  const [confirmClearOffline, setConfirmClearOffline] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [statusTone, setStatusTone] = useState<'success' | 'error'>('success');

  const [coverDiag, setCoverDiag] = useState<OfflineCoverDiagnostics | null>(null);
  const [coverCacheStats, setCoverCacheStats] = useState<PersistentCoverStats>(DEFAULT_CACHE_STATS);
  const [loadingDiag, setLoadingDiag] = useState(true);

  const offlineTrackCount = Object.keys(offlineIndex).length;

  const refreshCoverDiagnostics = useCallback(async (isActive?: () => boolean) => {
    try {
      const [diag, cacheStats] = await Promise.all([
        getOfflineCoverDiagnostics(),
        getPersistentCoverCacheStats(),
      ]);
      if (isActive && !isActive()) return;
      setCoverDiag(diag);
      setCoverCacheStats(cacheStats);
    } catch {
      if (isActive && !isActive()) return;
      setCoverDiag(null);
      setCoverCacheStats(DEFAULT_CACHE_STATS);
    } finally {
      if (!isActive || isActive()) {
        setLoadingDiag(false);
      }
    }
  }, []);

  useEffect(() => {
    let alive = true;
    setLoadingDiag(true);
    void refreshCoverDiagnostics(() => alive);
    return () => {
      alive = false;
    };
  }, [offlineTrackCount, refreshCoverDiagnostics]);

  const stats = useMemo(() => {
    const songBytes = Object.values(offlineIndex).reduce((acc, o) => acc + (o.byte_size || 0), 0);
    const epBytes = Object.values(podcastEpisodes).reduce(
      (acc, ep) => acc + (ep.offline_blob_key ? ep.offline_byte_size || 0 : 0),
      0,
    );
    const audioBytes = songBytes + epBytes;
    const totalUsed = Math.max(audioBytes, storageQuota?.usageBytes || audioBytes);
    const otherBytes = Math.max(0, totalUsed - audioBytes);
    const quota = storageQuota?.quotaBytes || Math.max(totalUsed * 2, 512 * 1024 * 1024);
    const freeBytes = Math.max(0, quota - totalUsed);
    return {
      audioBytes,
      otherBytes,
      freeBytes,
      quota,
      audioPct: Math.min(100, (audioBytes / Math.max(1, quota)) * 100),
      otherPct: Math.min(100, (otherBytes / Math.max(1, quota)) * 100),
      offlineCount:
        offlineTrackCount +
        Object.values(podcastEpisodes).filter((e) => Boolean(e.offline_blob_key)).length,
    };
  }, [offlineIndex, offlineTrackCount, podcastEpisodes, storageQuota]);

  const cacheCountPct = Math.min(
    100,
    (coverCacheStats.count / Math.max(1, coverCacheStats.maxEntries)) * 100,
  );
  const cacheBytesPct = Math.min(
    100,
    (coverCacheStats.totalBytes / Math.max(1, coverCacheStats.maxBytes)) * 100,
  );
  const cacheBarPct = Math.max(cacheCountPct, cacheBytesPct);

  const hasCoverIssues = Boolean(
    coverDiag && (coverDiag.missingLocalCover > 0 || coverDiag.oversizedCovers > 0),
  );
  const anyBusy = busy || repairing || clearingCoverCache;

  const setFeedback = (message: string, tone: 'success' | 'error' = 'success') => {
    setStatusTone(tone);
    setStatusMsg(message);
  };

  const handleClearDiscoveryCache = async () => {
    setBusy(true);
    try {
      await clearMusicCatalogCache();
      setFeedback(st.cacheClearedMsg, 'success');
    } finally {
      setBusy(false);
    }
  };

  const handleRepairOfflineCovers = async () => {
    setRepairing(true);
    try {
      const result = await repairOfflineCoversNow(language);
      const [diag, cacheStats] = await Promise.all([
        getOfflineCoverDiagnostics(),
        getPersistentCoverCacheStats(),
      ]);
      setCoverDiag(diag);
      setCoverCacheStats(cacheStats);
      if (result.aborted) {
        setFeedback(st.repairOfflineCoversErrorMsg, 'error');
      } else {
        setFeedback(
          st.repairOfflineCoversDoneMsg
            .replace('{withCover}', String(diag.withLocalCover))
            .replace('{total}', String(diag.totalOfflineTracks)),
          'success',
        );
      }
    } catch {
      setFeedback(st.repairOfflineCoversErrorMsg, 'error');
    } finally {
      setRepairing(false);
    }
  };

  const handleClearTempCoverCache = async () => {
    setClearingCoverCache(true);
    try {
      await clearPersistentCoverCache();
      await refreshCoverDiagnostics();
      setFeedback(st.tempCoverCacheClearedMsg, 'success');
    } finally {
      setClearingCoverCache(false);
    }
  };

  const handleRemoveAllOffline = async () => {
    setBusy(true);
    try {
      for (const recId of Object.keys(offlineIndex)) {
        await removeOffline(recId);
      }
      for (const ep of Object.values(podcastEpisodes)) {
        if (ep.offline_blob_key) {
          await removeOfflineEpisode(ep.episode_id);
        }
      }
      setConfirmClearOffline(false);
      await refreshCoverDiagnostics();
      setFeedback(st.offlineClearedMsg, 'success');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-2xl p-4 sm:p-5 bg-[var(--tl-surface-elevated)] border border-[var(--tl-border)] space-y-5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-bold text-[var(--tl-text-primary)] inline-flex items-center gap-2">
          <HardDrive size={16} className="text-[var(--music-accent-strong)] shrink-0" />
          {st.title}
        </span>
        <span className="text-xs font-mono tabular-nums text-[var(--tl-text-secondary)] shrink-0">
          {formatBytes(stats.audioBytes + stats.otherBytes)} / {formatBytes(stats.quota)}
        </span>
      </div>

      {/* Stacked Segmented Bar */}
      <div className="h-3 w-full rounded-full overflow-hidden bg-[var(--tl-bg)] border border-[var(--tl-border)] flex">
        <div
          className="h-full bg-emerald-400 transition-all"
          style={{ width: `${Math.max(stats.audioBytes > 0 ? 2 : 0, stats.audioPct)}%` }}
          title={st.segmentOfflineAudio}
        />
        <div
          className="h-full bg-sky-400 transition-all"
          style={{ width: `${Math.max(stats.otherBytes > 0 ? 1 : 0, stats.otherPct)}%` }}
          title={st.segmentCacheMeta}
        />
      </div>

      {/* Legend */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs font-mono tabular-nums">
        <div className="flex items-center gap-2">
          <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 shrink-0" />
          <span className="text-[var(--tl-text-secondary)] whitespace-nowrap">
            {st.segmentOfflineAudio}:{' '}
            <strong className="text-[var(--tl-text-primary)]">{formatBytes(stats.audioBytes)}</strong>
          </span>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-2.5 h-2.5 rounded-full bg-sky-400 shrink-0" />
          <span className="text-[var(--tl-text-secondary)] whitespace-nowrap">
            {st.segmentCacheMeta}:{' '}
            <strong className="text-[var(--tl-text-primary)]">{formatBytes(stats.otherBytes)}</strong>
          </span>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-2.5 h-2.5 rounded-full bg-[var(--tl-border-strong)] shrink-0" />
          <span className="text-[var(--tl-text-secondary)] whitespace-nowrap">
            {st.segmentFree}:{' '}
            <strong className="text-[var(--tl-text-primary)]">{formatBytes(stats.freeBytes)}</strong>
          </span>
        </div>
      </div>

      {/* Offline Covers (Layer 1) & Persistent Cover Cache (Layer 2) Diagnostics */}
      <div className="rounded-xl p-3.5 sm:p-4 bg-[var(--tl-surface)] border border-[var(--tl-border)] space-y-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-bold uppercase tracking-wider text-[var(--tl-text-secondary)] inline-flex items-center gap-1.5">
            <ImageIcon size={14} className="text-[var(--music-accent-strong)] shrink-0" />
            {st.coverDiagnosticsTitle}
          </span>
          {loadingDiag && (
            <span className="text-[11px] text-[var(--tl-text-muted)] font-medium">
              {st.loadingDiagnostics}
            </span>
          )}
        </div>

        {/* Layer 1: Permanent Offline Covers */}
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span className="text-xs font-semibold text-[var(--tl-text-primary)]">
              {st.offlineCoversLabel}
            </span>
            <span className="text-xs font-mono tabular-nums text-[var(--tl-text-secondary)]">
              {coverDiag && coverDiag.totalOfflineTracks > 0
                ? st.offlineCoversSummary
                    .replace('{withCover}', String(coverDiag.withLocalCover))
                    .replace('{total}', String(coverDiag.totalOfflineTracks))
                : loadingDiag
                  ? st.loadingDiagnostics
                  : st.offlineCoversEmpty}
            </span>
          </div>

          {coverDiag && coverDiag.totalOfflineTracks > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-[11px] font-medium">
              {!hasCoverIssues ? (
                <span className="inline-flex items-center gap-1 text-emerald-400">
                  <CheckCircle2 size={13} className="shrink-0" />
                  {st.offlineCoversAllOk}
                </span>
              ) : (
                <>
                  {coverDiag.missingLocalCover > 0 && (
                    <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/30 text-amber-300 tabular-nums">
                      {st.offlineCoversMissing.replace(
                        '{count}',
                        String(coverDiag.missingLocalCover),
                      )}
                    </span>
                  )}
                  {coverDiag.oversizedCovers > 0 && (
                    <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-[var(--tl-accent-soft)] border border-[var(--tl-accent-border)] text-[var(--music-accent-strong)] tabular-nums">
                      {st.offlineCoversOversized.replace(
                        '{count}',
                        String(coverDiag.oversizedCovers),
                      )}
                    </span>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        <div className="h-px bg-[var(--tl-border)]" />

        {/* Layer 2: Bounded LRU Temporary Cover Cache */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span className="text-xs font-semibold text-[var(--tl-text-primary)]">
              {st.tempCoverCacheLabel}
            </span>
            <span className="text-xs font-mono tabular-nums text-[var(--tl-text-secondary)]">
              {st.tempCoverCacheUsage
                .replace('{count}', String(coverCacheStats.count))
                .replace('{maxCount}', String(coverCacheStats.maxEntries))
                .replace('{used}', formatBytes(coverCacheStats.totalBytes))
                .replace('{maxSize}', formatBytes(coverCacheStats.maxBytes))}
            </span>
          </div>

          <div className="h-2 w-full rounded-full overflow-hidden bg-[var(--tl-bg)] border border-[var(--tl-border)]">
            <div
              className="h-full bg-[var(--tl-accent)] transition-all"
              style={{ width: `${coverCacheStats.count > 0 ? Math.max(2, cacheBarPct) : 0}%` }}
            />
          </div>

          <p className="text-[11px] leading-snug text-[var(--tl-text-muted)]">
            {st.tempCoverCacheHint}
          </p>
        </div>

        {/* Cover Repair & Temporary Cache Cleanup Actions (Layer 2 Híbrida Viva) */}
        <div
          data-music-wave-host="true"
          className="relative flex flex-wrap items-center gap-2.5 pt-1"
        >
          <span className="music-slot-wrap">
            <MusicActionButton
              icon={<Wrench size={15} />}
              iconSize={15}
              busy={repairing}
              disabled={anyBusy}
              primary={hasCoverIssues}
              sound="save"
              label={repairing ? st.repairingOfflineCovers : st.repairOfflineCovers}
              onClick={() => void handleRepairOfflineCovers()}
              className="h-[44px]"
              shellClassName="px-4 text-xs font-semibold"
            />
          </span>

          <span className="music-slot-wrap">
            <MusicActionButton
              icon={<RefreshCw size={15} />}
              iconSize={15}
              busy={clearingCoverCache}
              disabled={anyBusy}
              sound="save"
              label={st.clearTempCoverCache}
              onClick={() => void handleClearTempCoverCache()}
              className="h-[44px]"
              shellClassName="px-4 text-xs font-semibold text-[var(--tl-text-primary)]"
            />
          </span>
        </div>
      </div>

      {/* Independent General Storage Action Buttons */}
      <div
        data-music-wave-host="true"
        className="relative flex flex-wrap items-center gap-2.5 pt-1"
      >
        <span className="music-slot-wrap">
          <MusicActionButton
            icon={<RefreshCw size={15} />}
            iconSize={15}
            disabled={anyBusy}
            sound="save"
            label={st.clearDiscoveryCache}
            onClick={() => void handleClearDiscoveryCache()}
            className="h-[44px]"
            shellClassName="px-4 text-xs font-semibold text-[var(--tl-text-primary)]"
          />
        </span>

        {stats.offlineCount > 0 && !confirmClearOffline && (
          <span className="music-slot-wrap">
            <MusicActionButton
              icon={<Trash2 size={15} />}
              iconSize={15}
              disabled={anyBusy}
              label={`${st.removeOfflineCopies} (${stats.offlineCount})`}
              onClick={() => setConfirmClearOffline(true)}
              className="h-[44px]"
              shellClassName="px-4 text-xs font-semibold bg-rose-500/10 border-rose-500/35 text-rose-400"
            />
          </span>
        )}

        {confirmClearOffline && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="music-slot-wrap">
              <MusicActionButton
                icon={<Trash2 size={15} />}
                iconSize={15}
                busy={busy}
                disabled={anyBusy}
                label={st.confirmRemoveOffline}
                onClick={() => void handleRemoveAllOffline()}
                className="h-[44px]"
                shellClassName="px-4 text-xs font-bold bg-rose-500 text-white"
              />
            </span>
            <span className="music-slot-wrap">
              <MusicActionButton
                icon={<X size={15} />}
                iconSize={15}
                disabled={anyBusy}
                label={t.close}
                onClick={() => setConfirmClearOffline(false)}
                className="h-[44px]"
                shellClassName="px-4 text-xs font-semibold text-[var(--tl-text-secondary)]"
              />
            </span>
          </div>
        )}
      </div>

      {statusMsg && (
        <p
          role="status"
          className={`text-xs font-medium ${
            statusTone === 'error' ? 'music-download-error-text' : 'text-emerald-400'
          }`}
        >
          {statusMsg}
        </p>
      )}
    </div>
  );
};
