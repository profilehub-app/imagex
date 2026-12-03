/**
 * Stacked Storage Quota Bar & Independent Cleanup Actions (Phase 9 / U5 — Plan 3 §5.8).
 *
 * Displays real measured segments:
 * - Offline Audio (`offline_index` + offline podcast episodes)
 * - Covers & Lyrics / Metadata
 * - Discovery Cache (`imagex_music_catalog_cache_v1`)
 * - Free browser quota
 * Provides independent buttons: Clear discovery cache (never deletes offline music) &
 * Remove offline copies (requires confirmation).
 */

import React, { useMemo, useState } from 'react';
import { HardDrive, Trash2 } from 'lucide-react';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { translations } from '../../../../i18n/translations';
import { clearMusicCatalogCache } from '../../../../services/musicCatalogCache';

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
  const [confirmClearOffline, setConfirmClearOffline] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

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
        Object.keys(offlineIndex).length +
        Object.values(podcastEpisodes).filter((e) => Boolean(e.offline_blob_key)).length,
    };
  }, [offlineIndex, podcastEpisodes, storageQuota]);

  const handleClearDiscoveryCache = async () => {
    setBusy(true);
    try {
      await clearMusicCatalogCache();
      setStatusMsg(st.cacheClearedMsg);
    } finally {
      setBusy(false);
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
      setStatusMsg(st.offlineClearedMsg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-2xl p-4 sm:p-5 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.16))] space-y-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-2">
          <HardDrive size={16} className="text-[var(--music-accent-strong)]" />
          {st.title}
        </span>
        <span className="text-xs font-mono tabular-nums text-[var(--tl-text-secondary,#94a3b8)]">
          {formatBytes(stats.audioBytes + stats.otherBytes)} / {formatBytes(stats.quota)}
        </span>
      </div>

      {/* Stacked Segmented Bar */}
      <div className="h-3 w-full rounded-full overflow-hidden bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border,rgba(148,163,184,0.16))] flex">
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
          <span className="text-[var(--tl-text-secondary,#94a3b8)] whitespace-nowrap">
            {st.segmentOfflineAudio}: <strong className="text-[var(--tl-text-primary,#f1f5f9)]">{formatBytes(stats.audioBytes)}</strong>
          </span>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-2.5 h-2.5 rounded-full bg-sky-400 shrink-0" />
          <span className="text-[var(--tl-text-secondary,#94a3b8)] whitespace-nowrap">
            {st.segmentCacheMeta}: <strong className="text-[var(--tl-text-primary,#f1f5f9)]">{formatBytes(stats.otherBytes)}</strong>
          </span>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-2.5 h-2.5 rounded-full bg-slate-600 shrink-0" />
          <span className="text-[var(--tl-text-secondary,#94a3b8)] whitespace-nowrap">
            {st.segmentFree}: <strong className="text-[var(--tl-text-primary,#f1f5f9)]">{formatBytes(stats.freeBytes)}</strong>
          </span>
        </div>
      </div>

      {/* Independent Action Buttons */}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleClearDiscoveryCache()}
          className="min-h-[40px] px-3.5 rounded-xl text-xs font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.26))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
        >
          {st.clearDiscoveryCache}
        </button>

        {stats.offlineCount > 0 && !confirmClearOffline && (
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirmClearOffline(true)}
            className="min-h-[40px] px-3.5 rounded-xl text-xs font-semibold border border-rose-500/35 text-rose-400 hover:bg-rose-500/10 inline-flex items-center gap-1.5"
          >
            <Trash2 size={13} />
            {st.removeOfflineCopies} ({stats.offlineCount})
          </button>
        )}

        {confirmClearOffline && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRemoveAllOffline()}
              className="min-h-[38px] px-3.5 rounded-xl text-xs font-bold bg-rose-500 text-white"
            >
              {st.confirmRemoveOffline}
            </button>
            <button
              type="button"
              onClick={() => setConfirmClearOffline(false)}
              className="min-h-[38px] px-3 rounded-xl text-xs font-semibold text-[var(--tl-text-secondary,#94a3b8)]"
            >
              {t.close}
            </button>
          </div>
        )}
      </div>

      {statusMsg && <p className="text-xs text-emerald-300 font-medium">{statusMsg}</p>}
    </div>
  );
};
