import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  ExternalLink,
  Film,
  HardDrive,
  Laptop,
  Monitor,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Tv,
  X,
  Zap,
} from 'lucide-react';
import {
  tStudio as tStudioS1,
  type StudioLanguage as S1StudioLang,
  type StudioTranslationKey as S1StudioTranslationKey,
} from '../../i18n/studioTranslations';
import {
  fetchAndMergeStudioCapabilities,
  mergeBrowserAndServerCapabilities,
  probeBrowserMediaCapabilities,
  type BrowserMediaCapabilities,
  type CodecDecodeSupport,
  type MergedStudioCapabilities,
} from '../services/mediaCapabilitiesProbe';
import {
  getCodecCatalog,
  installCodecComponent,
  refreshStudioCapabilities,
  rollbackCodecComponent,
  subscribeStudioJobEvents,
  type CodecCatalogItem,
  type GpuVendor,
  type HwEncoderProbeResult,
  type StudioJobEventPayload,
} from '../services/studioMediaApi';

// ============================================================================
// Just-in-Time (JIT) Assistant Card (Section 44.3.3)
// ============================================================================

export type CodecJitTrigger = 'rubberband' | 'proxy_required' | 'hw_unavailable';

export interface CodecJitCardProps {
  lang?: S1StudioLang;
  trigger: CodecJitTrigger;
  componentName?: string;
  filename?: string;
  formatLabel?: string;
  reasonLabel?: string;
  vendorLabel?: string;
  sizeMb?: number;
  installing?: boolean;
  onPrimaryAction?: () => void;
  onSecondaryAction?: () => void;
  onOpenCodecCenter?: () => void;
  onDismiss?: (dontAskAgain: boolean) => void;
  className?: string;
}

export const CodecJitCard: React.FC<CodecJitCardProps> = ({
  lang = 'pt-BR',
  trigger,
  componentName = 'FFmpeg Full',
  filename = '',
  formatLabel = '',
  reasonLabel = '',
  vendorLabel = 'GPU',
  sizeMb = 145,
  installing = false,
  onPrimaryAction,
  onSecondaryAction,
  onOpenCodecCenter,
  onDismiss,
  className = '',
}) => {
  const [dontAskAgain, setDontAskAgain] = useState(false);

  const t = useCallback(
    (key: S1StudioTranslationKey, vars?: Record<string, string | number>) => tStudioS1(lang, key, vars),
    [lang],
  );

  const bodyText = useMemo(() => {
    if (trigger === 'rubberband') {
      return t('studio.codecs.jit.rubberbandPrompt');
    }
    if (trigger === 'hw_unavailable') {
      return t('studio.codecs.jit.hwPrompt', { vendor: vendorLabel });
    }
    return t('studio.codecs.jit.proxyPrompt', {
      filename,
      format: formatLabel,
      reason: reasonLabel,
    });
  }, [trigger, t, vendorLabel, filename, formatLabel, reasonLabel]);

  const primaryLabel = useMemo(() => {
    if (trigger === 'rubberband') {
      return installing
        ? t('studio.codecs.status.installing')
        : t('studio.codecs.ffmpeg.installOneClick', { sizeMb });
    }
    if (trigger === 'proxy_required') {
      return t('studio.codecs.jit.generateProxyNow');
    }
    return t('studio.codecs.jit.continueAuto');
  }, [trigger, installing, sizeMb, t]);

  return (
    <div
      role="status"
      className={`rounded-xl border border-amber-500/30 bg-surface-elevated/95 p-3.5 text-slate-100 shadow-card-elevated backdrop-blur-md ${className}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-400">
            <Sparkles className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-slate-100">
              {t('studio.codecs.jit.missingTitle', { componentName })}
            </p>
            <p className="mt-1 text-xs leading-relaxed text-slate-300">{bodyText}</p>
          </div>
        </div>
        {onDismiss && (
          <button
            type="button"
            onClick={() => onDismiss(dontAskAgain)}
            aria-label={t('studio.codecs.close')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 transition hover:bg-surface-hover hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {onPrimaryAction && (
          <button
            type="button"
            disabled={installing}
            onClick={onPrimaryAction}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-brand-500 disabled:opacity-60"
          >
            <Download className="h-3.5 w-3.5" />
            <span>{primaryLabel}</span>
          </button>
        )}
        {onSecondaryAction && (
          <button
            type="button"
            onClick={onSecondaryAction}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-surface-hover"
          >
            <span>{t('studio.codecs.jit.continueAuto')}</span>
          </button>
        )}
        {onOpenCodecCenter && (
          <button
            type="button"
            onClick={onOpenCodecCenter}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-brand-400 transition hover:bg-brand-500/10"
          >
            <span>{t('studio.codecs.openCenter')}</span>
          </button>
        )}
      </div>

      {onDismiss && (
        <label className="mt-2.5 inline-flex cursor-pointer items-center gap-2 text-[11px] text-slate-400">
          <input
            type="checkbox"
            checked={dontAskAgain}
            onChange={(e) => setDontAskAgain(e.target.checked)}
            className="h-3.5 w-3.5 rounded border-border bg-surface text-brand-500 focus:ring-brand-500"
          />
          <span>{t('studio.codecs.jit.dontAskAgain')}</span>
        </label>
      )}
    </div>
  );
};

// ============================================================================
// Codec Install Center Main Component (Section 44.5)
// ============================================================================

export interface CodecInstallCenterProps {
  lang?: S1StudioLang;
  initialCapabilities?: MergedStudioCapabilities | null;
  onCapabilitiesUpdated?: (merged: MergedStudioCapabilities) => void;
  onClose?: () => void;
  className?: string;
}

const OFFICIAL_DRIVER_URLS: Partial<Record<GpuVendor, string>> = {
  amd: 'https://www.amd.com/en/support',
  nvidia: 'https://www.nvidia.com/Download/index.aspx',
  intel: 'https://www.intel.com/content/www/us/en/download-center/home.html',
};

function formatTimeShort(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function bytesToMb(bytes?: number, fallbackMb = 145): number {
  if (!bytes || bytes <= 0) return fallbackMb;
  return Math.max(1, Math.round(bytes / (1024 * 1024)));
}

export const CodecInstallCenter: React.FC<CodecInstallCenterProps> = ({
  lang = 'pt-BR',
  initialCapabilities = null,
  onCapabilitiesUpdated,
  onClose,
  className = '',
}) => {
  const [merged, setMerged] = useState<MergedStudioCapabilities | null>(initialCapabilities);
  const [catalog, setCatalog] = useState<CodecCatalogItem[]>([]);
  const [loading, setLoading] = useState<boolean>(!initialCapabilities);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [installEvent, setInstallEvent] = useState<StudioJobEventPayload | null>(null);
  const [rollingBack, setRollingBack] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [jitDismissed, setJitDismissed] = useState<boolean>(false);

  const sseCleanupRef = useRef<(() => void) | null>(null);

  const t = useCallback(
    (key: S1StudioTranslationKey, vars?: Record<string, string | number>) => tStudioS1(lang, key, vars),
    [lang],
  );

  const loadAll = useCallback(
    async (forceBrowser = false) => {
      setLoading(true);
      try {
        const [capsResult, catalogResult] = await Promise.all([
          fetchAndMergeStudioCapabilities({ forceBrowserRefresh: forceBrowser }),
          getCodecCatalog().catch(() => null),
        ]);
        setMerged(capsResult);
        onCapabilitiesUpdated?.(capsResult);
        if (catalogResult?.components) {
          setCatalog(catalogResult.components);
        }
      } finally {
        setLoading(false);
      }
    },
    [onCapabilitiesUpdated],
  );

  useEffect(() => {
    if (!initialCapabilities) {
      void loadAll(false);
    } else {
      void getCodecCatalog()
        .then((res) => setCatalog(res.components || []))
        .catch(() => {});
    }
    return () => {
      sseCleanupRef.current?.();
    };
  }, [initialCapabilities, loadAll]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    setFeedback(null);
    try {
      const [browser, server, cat] = await Promise.all([
        probeBrowserMediaCapabilities(true),
        refreshStudioCapabilities().catch(() => null),
        getCodecCatalog().catch(() => null),
      ]);
      const next = mergeBrowserAndServerCapabilities(
        browser,
        server,
        server ? null : 'Server unreachable',
      );
      setMerged(next);
      onCapabilitiesUpdated?.(next);
      if (cat?.components) {
        setCatalog(cat.components);
      }
    } finally {
      setRefreshing(false);
    }
  }, [onCapabilitiesUpdated]);

  const ffmpegCatalogItem = useMemo(
    () => catalog.find((c) => c.componentId === 'ffmpeg_full') ?? null,
    [catalog],
  );

  const isFfmpegFullActive = merged?.server?.ffmpeg.activeProfile === 'ffmpeg_full';
  const ffmpegVersion = merged?.server?.ffmpeg.version || ffmpegCatalogItem?.version || '9.0.2';
  const ffmpegSizeMb = bytesToMb(ffmpegCatalogItem?.downloadSizeBytes, 145);
  const isMobilePwa =
    merged?.deviceClass === 'ios_safari_pwa' || merged?.deviceClass === 'android_pwa';

  const handleInstallFfmpegFull = useCallback(async () => {
    setFeedback(null);
    setInstallingId('ffmpeg_full');
    setInstallEvent({
      jobId: 'pending',
      stage: 'downloading',
      status: 'queued',
      progress: 0,
    });
    sseCleanupRef.current?.();

    try {
      const res = await installCodecComponent({
        componentId: 'ffmpeg_full',
        expectedSha256: ffmpegCatalogItem?.sha256,
      });

      if (res.status === 'completed' || (res.status as string) === 'active' || !res.jobId) {
        setInstallingId(null);
        setInstallEvent(null);
        setFeedback({
          kind: 'success',
          text: t('studio.codecs.progress.done', { componentName: 'FFmpeg Full' }),
        });
        await handleRefresh();
        return;
      }

      sseCleanupRef.current = subscribeStudioJobEvents(res.jobId, {
        eventsUrl: res.eventsUrl,
        onEvent: (ev) => {
          setInstallEvent(ev);
          if (ev.status === 'completed' || ev.stage === 'done') {
            setInstallingId(null);
            setFeedback({
              kind: 'success',
              text: t('studio.codecs.progress.done', { componentName: 'FFmpeg Full' }),
            });
            void handleRefresh();
          } else if (ev.status === 'failed' || ev.stage === 'failed') {
            setInstallingId(null);
            setFeedback({
              kind: 'error',
              text: t('studio.codecs.ffmpeg.installError', {
                reason: ev.errorMessage || ev.errorCode || 'unknown',
              }),
            });
          }
        },
        onError: () => {
          // Allow graceful refresh check if SSE closes after completion
          setInstallingId(null);
          void handleRefresh();
        },
      });
    } catch (err) {
      setInstallingId(null);
      setInstallEvent(null);
      setFeedback({
        kind: 'error',
        text: t('studio.codecs.ffmpeg.installError', {
          reason: err instanceof Error ? err.message : 'unknown',
        }),
      });
    }
  }, [ffmpegCatalogItem?.sha256, handleRefresh, t]);

  const handleRollback = useCallback(async () => {
    setRollingBack(true);
    setFeedback(null);
    try {
      const res = await rollbackCodecComponent({
        componentId: 'ffmpeg_full',
        targetProfile: 'bundled_essentials',
      });
      if (res.capabilities && merged) {
        const next = mergeBrowserAndServerCapabilities(merged.browser, res.capabilities, null);
        setMerged(next);
        onCapabilitiesUpdated?.(next);
      } else {
        await handleRefresh();
      }
      setFeedback({
        kind: 'success',
        text: t('studio.codecs.ffmpeg.rollbackSuccess'),
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: t('studio.codecs.ffmpeg.rollbackError', {
          reason: err instanceof Error ? err.message : 'unknown',
        }),
      });
    } finally {
      setRollingBack(false);
    }
  }, [handleRefresh, merged, onCapabilitiesUpdated, t]);

  const hwFamilies = useMemo(() => {
    const encoders = Object.values(merged?.server?.hwEncoders || {});
    const groups: Array<{
      vendor: GpuVendor;
      labelKey: S1StudioTranslationKey;
      encoders: HwEncoderProbeResult[];
    }> = [
      { vendor: 'amd', labelKey: 'studio.codecs.gpu.vendorAmd', encoders: [] },
      { vendor: 'nvidia', labelKey: 'studio.codecs.gpu.vendorNvidia', encoders: [] },
      { vendor: 'intel', labelKey: 'studio.codecs.gpu.vendorIntel', encoders: [] },
    ];
    for (const enc of encoders) {
      const target = groups.find((g) => g.vendor === enc.vendor);
      if (target) target.encoders.push(enc);
    }
    return groups;
  }, [merged?.server?.hwEncoders]);

  const activeHwCount = useMemo(
    () =>
      Object.values(merged?.server?.hwEncoders || {}).filter((e) => e.available).length,
    [merged?.server?.hwEncoders],
  );

  const installProgressPercent = useMemo(() => {
    const raw = installEvent?.progress ?? 0;
    return raw <= 1 && raw > 0 ? Math.round(raw * 100) : Math.min(100, Math.max(0, Math.round(raw)));
  }, [installEvent?.progress]);

  const installStageText = useMemo(() => {
    if (!installEvent) return '';
    switch (installEvent.stage) {
      case 'verifying_sha256':
        return t('studio.codecs.progress.verifying');
      case 'extracting':
        return t('studio.codecs.progress.extracting');
      case 'probing':
        return t('studio.codecs.progress.probing');
      case 'activating':
        return t('studio.codecs.progress.activating');
      case 'done':
        return t('studio.codecs.progress.done', { componentName: 'FFmpeg Full' });
      default:
        return t('studio.codecs.progress.downloading', { percent: installProgressPercent });
    }
  }, [installEvent, installProgressPercent, t]);

  const browserCodecRows = useMemo(() => {
    const b: BrowserMediaCapabilities | undefined = merged?.browser;
    if (!b) return [];
    const items: Array<{ label: string; support: CodecDecodeSupport }> = [
      { label: 'H.264 (8-bit)', support: b.h264_8bit },
      { label: 'HEVC (8-bit)', support: b.hevc_8bit },
      { label: 'HEVC (10-bit)', support: b.hevc_10bit },
      { label: 'VP9 (8-bit)', support: b.vp9_8bit },
      { label: 'AV1 (8-bit)', support: b.av1_8bit },
      { label: 'AV1 (10-bit)', support: b.av1_10bit },
    ];
    return items;
  }, [merged?.browser]);

  const deviceLabel = merged
    ? t(`studio.codecs.device.${merged.deviceClass}` as S1StudioTranslationKey)
    : t('studio.codecs.device.desktop');

  const showRubberbandJit =
    !jitDismissed &&
    Boolean(merged?.serverOnline) &&
    merged?.server?.filters?.librubberband === false &&
    !installingId;

  return (
    <section
      aria-label={t('studio.codecs.tabTitle')}
      className={`flex flex-col gap-5 rounded-2xl border border-border bg-background/95 p-4 text-slate-100 sm:p-6 ${className}`}
    >
      {/* Header */}
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-500/15 text-brand-400">
              <Cpu className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-bold tracking-tight text-slate-50 sm:text-lg">
                {t('studio.codecs.tabTitle')}
              </h2>
              <p className="text-xs text-slate-400">{t('studio.codecs.subtitle')}</p>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={refreshing || loading}
            onClick={() => void handleRefresh()}
            className="inline-flex min-h-[40px] items-center gap-2 rounded-xl border border-border bg-surface-elevated px-3.5 py-2 text-xs font-semibold text-slate-100 transition hover:bg-surface-hover disabled:opacity-60"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>
              {refreshing ? t('studio.codecs.refreshing') : t('studio.codecs.refreshButton')}
            </span>
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label={t('studio.codecs.close')}
              className="flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-surface text-slate-300 transition hover:bg-surface-hover hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </header>

      {/* Offline Banner */}
      {merged && !merged.serverOnline && (
        <div className="flex items-center gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
          <span>{t('studio.codecs.offlineFallback')}</span>
        </div>
      )}

      {/* Action Feedback */}
      {feedback && (
        <div
          role="alert"
          className={`flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-xs ${
            feedback.kind === 'success'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
              : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
          }`}
        >
          <div className="flex items-center gap-2">
            {feedback.kind === 'success' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            ) : (
              <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
            )}
            <span>{feedback.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            aria-label={t('studio.codecs.close')}
            className="rounded p-1 hover:bg-white/10"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 1. Quick Health Strip */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-xl border border-border bg-surface p-3.5">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>{t('studio.codecs.health.ffmpeg')}</span>
            <Film className="h-4 w-4 text-brand-400" />
          </div>
          <p className="mt-1.5 text-sm font-semibold text-slate-100">
            {isFfmpegFullActive
              ? t('studio.codecs.ffmpeg.fullLabel', { version: ffmpegVersion })
              : t('studio.codecs.ffmpeg.essentialsLabel', { version: ffmpegVersion })}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-400">
            {merged?.server?.probeCached
              ? t('studio.codecs.probedCached', { time: formatTimeShort(merged.server.probedAt) })
              : t('studio.codecs.probedLive', { time: formatTimeShort(merged?.mergedAtIso) })}
          </p>
        </div>

        <div className="rounded-xl border border-border bg-surface p-3.5">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>{t('studio.codecs.health.gpu')}</span>
            <Zap className="h-4 w-4 text-emerald-400" />
          </div>
          <p className="mt-1.5 text-sm font-semibold text-slate-100">
            {activeHwCount > 0
              ? `${activeHwCount} ${t('studio.codecs.status.active')}`
              : t('studio.codecs.status.cpuFallback')}
          </p>
          <p className="mt-0.5 truncate text-[11px] text-slate-400">
            {merged?.server?.gpuAdapters?.[0]?.name || 'libx264 / libx265'}
          </p>
        </div>

        <div className="rounded-xl border border-border bg-surface p-3.5">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>{t('studio.codecs.health.formats')}</span>
            <Tv className="h-4 w-4 text-cyan-400" />
          </div>
          <p className="mt-1.5 text-sm font-semibold text-slate-100">
            {merged?.server?.imageDecoders?.pillowHeif
              ? t('studio.codecs.images.nativeReady')
              : t('studio.codecs.images.ffmpegFallback')}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-400">
            HEIC · HEVC · VP9 · AV1 · MKV
          </p>
        </div>

        <div className="rounded-xl border border-border bg-surface p-3.5">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>{t('studio.codecs.health.browser')}</span>
            {isMobilePwa ? (
              <Smartphone className="h-4 w-4 text-purple-400" />
            ) : (
              <Monitor className="h-4 w-4 text-purple-400" />
            )}
          </div>
          <p className="mt-1.5 text-sm font-semibold text-slate-100">{deviceLabel}</p>
          <p className="mt-0.5 text-[11px] text-slate-400">
            {merged?.browser.webgl2.supported
              ? t('studio.codecs.health.webglSize', {
                  size: merged.browser.webgl2.maxTextureSize,
                })
              : t('studio.codecs.health.webglUnavailable')}
          </p>
        </div>
      </div>

      {/* Just-in-Time Recommendation Card when Rubber Band is absent */}
      {showRubberbandJit && (
        <CodecJitCard
          lang={lang}
          trigger="rubberband"
          componentName="FFmpeg Full"
          sizeMb={ffmpegSizeMb}
          installing={installingId === 'ffmpeg_full'}
          onPrimaryAction={() => void handleInstallFfmpegFull()}
          onSecondaryAction={() => setJitDismissed(true)}
          onDismiss={() => setJitDismissed(true)}
        />
      )}

      {/* 2. Server PC Section: FFmpeg Full 1-Click + Rollback */}
      <div className="rounded-2xl border border-border bg-surface p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Laptop className="h-4 w-4 text-brand-400" />
            <h3 className="text-sm font-semibold text-slate-100">
              {isMobilePwa
                ? t('studio.codecs.section.serverPc')
                : t('studio.codecs.ffmpeg.title')}
            </h3>
          </div>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300">
            <ShieldCheck className="h-3.5 w-3.5" />
            {t('studio.codecs.ffmpeg.sha256Badge')}
          </span>
        </div>

        <p className="mt-2 text-xs leading-relaxed text-slate-300">
          {t('studio.codecs.ffmpeg.fullDescription')}
        </p>

        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
          <span
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 font-medium ${
              merged?.server?.filters?.librubberband
                ? 'bg-emerald-500/15 text-emerald-300'
                : 'bg-slate-800 text-slate-300'
            }`}
          >
            {merged?.server?.filters?.librubberband ? (
              <CheckCircle2 className="h-3.5 w-3.5" />
            ) : (
              <HardDrive className="h-3.5 w-3.5" />
            )}
            <span>
              {merged?.server?.filters?.librubberband
                ? t('studio.codecs.ffmpeg.rubberbandReady')
                : t('studio.codecs.ffmpeg.rubberbandFallback')}
            </span>
          </span>
          <span className="text-[11px] text-slate-400">
            {t('studio.codecs.ffmpeg.activeJobsSafe')}
          </span>
        </div>

        {/* Live SSE Progress Bar */}
        {installingId === 'ffmpeg_full' && installEvent && (
          <div className="mt-4 rounded-xl border border-brand-500/30 bg-brand-500/10 p-3">
            <div className="flex items-center justify-between text-xs font-medium text-brand-200">
              <span>{installStageText}</span>
              <span className="font-mono">{installProgressPercent}%</span>
            </div>
            <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className="h-full rounded-full bg-brand-500 transition-all duration-300"
                style={{ width: `${installProgressPercent}%` }}
              />
            </div>
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-2.5">
          {!isFfmpegFullActive && (
            <button
              type="button"
              disabled={Boolean(installingId) || !merged?.serverOnline}
              onClick={() => void handleInstallFfmpegFull()}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-brand-600 px-4 py-2 text-xs font-semibold text-white shadow-glow-brand transition hover:bg-brand-500 disabled:opacity-50"
            >
              <Download className="h-4 w-4" />
              <span>
                {installingId === 'ffmpeg_full'
                  ? t('studio.codecs.status.installing')
                  : t('studio.codecs.ffmpeg.installOneClick', { sizeMb: ffmpegSizeMb })}
              </span>
            </button>
          )}

          {isFfmpegFullActive && (
            <button
              type="button"
              disabled={rollingBack || Boolean(installingId)}
              onClick={() => void handleRollback()}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-border bg-surface-elevated px-4 py-2 text-xs font-semibold text-slate-100 transition hover:bg-surface-hover disabled:opacity-50"
            >
              <RotateCcw className={`h-4 w-4 ${rollingBack ? 'animate-spin' : ''}`} />
              <span>
                {rollingBack
                  ? t('studio.codecs.ffmpeg.rollingBack')
                  : t('studio.codecs.ffmpeg.rollbackButton')}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* 3. Hardware Encoders (AMF / NVENC / QSV) */}
      <div className="rounded-2xl border border-border bg-surface p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">
              {t('studio.codecs.gpu.title')}
            </h3>
            <p className="text-xs text-slate-400">{t('studio.codecs.gpu.subtitle')}</p>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
          {hwFamilies.map((family) => {
            const anyAvailable = family.encoders.some((e) => e.available);
            const any10Bit = family.encoders.some((e) => e.available && e.supports10Bit);
            const failedEncoder = family.encoders.find((e) => !e.available && e.failureReason);
            const driverUrl = OFFICIAL_DRIVER_URLS[family.vendor];

            return (
              <div
                key={family.vendor}
                className="flex flex-col justify-between rounded-xl border border-border bg-surface-elevated/60 p-3.5"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-100">
                      {t(family.labelKey)}
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                        anyAvailable
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : failedEncoder
                            ? 'bg-amber-500/15 text-amber-300'
                            : 'bg-slate-800 text-slate-400'
                      }`}
                    >
                      {anyAvailable
                        ? t('studio.codecs.status.active')
                        : failedEncoder
                          ? t('studio.codecs.status.driverWarning')
                          : t('studio.codecs.status.unavailable')}
                    </span>
                  </div>

                  <div className="mt-2.5 flex flex-wrap gap-1.5 text-[11px]">
                    <span
                      className={`rounded-md px-2 py-0.5 ${
                        anyAvailable
                          ? 'bg-emerald-500/10 text-emerald-300'
                          : 'bg-slate-800/80 text-slate-400'
                      }`}
                    >
                      {t('studio.codecs.gpu.encoder8bit')}: {anyAvailable ? '✓' : '—'}
                    </span>
                    <span
                      className={`rounded-md px-2 py-0.5 ${
                        any10Bit
                          ? 'bg-cyan-500/10 text-cyan-300'
                          : 'bg-slate-800/80 text-slate-400'
                      }`}
                    >
                      {t('studio.codecs.gpu.encoder10bit')}: {any10Bit ? '✓' : '—'}
                    </span>
                  </div>

                  {failedEncoder && !anyAvailable && (
                    <p className="mt-2 text-[11px] leading-relaxed text-amber-300/90">
                      {t('studio.codecs.gpu.driverWarning', {
                        gpuName: merged?.server?.gpuAdapters?.[0]?.name || family.vendor.toUpperCase(),
                        encoder: failedEncoder.encoder,
                      })}
                    </p>
                  )}
                </div>

                {!isMobilePwa && driverUrl && !anyAvailable && (
                  <a
                    href={driverUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-3 inline-flex min-h-[36px] items-center justify-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-[11px] font-medium text-brand-400 transition hover:bg-surface-hover"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    <span>
                      {t('studio.codecs.gpu.openOfficialDriver', {
                        vendor: family.vendor.toUpperCase(),
                      })}
                    </span>
                  </a>
                )}
              </div>
            );
          })}
        </div>

        {activeHwCount === 0 && (
          <p className="mt-3 text-xs text-slate-400">{t('studio.codecs.gpu.noneDetected')}</p>
        )}
      </div>

      {/* 4. iPhone & YouTube Compatibility + Layer-2 Browser Probe */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* iPhone & YouTube Matrix */}
        <div className="rounded-2xl border border-border bg-surface p-4 sm:p-5">
          <h3 className="text-sm font-semibold text-slate-100">
            {t('studio.codecs.compat.title')}
          </h3>

          <div className="mt-3 space-y-3">
            <div className="rounded-xl border border-border bg-surface-elevated/60 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-100">
                  {t('studio.codecs.compat.iphoneTitle')}
                </span>
                <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                  {merged?.iphoneCompat.mode === 'native'
                    ? t('studio.codecs.status.native')
                    : t('studio.codecs.status.proxyAuto')}
                </span>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                {t('studio.codecs.compat.iphoneDesc')}
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {(merged?.iphoneCompat.details || []).map((item) => (
                  <span
                    key={item}
                    className="rounded-md bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-slate-200"
                  >
                    {item}
                  </span>
                ))}
              </div>
            </div>

            <div className="rounded-xl border border-border bg-surface-elevated/60 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-100">
                  {t('studio.codecs.compat.youtubeTitle')}
                </span>
                <span className="rounded-full bg-cyan-500/15 px-2 py-0.5 text-[10px] font-semibold text-cyan-300">
                  {merged?.youtubeCompat.mode === 'native'
                    ? t('studio.codecs.status.native')
                    : t('studio.codecs.status.proxyAuto')}
                </span>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                {t('studio.codecs.compat.youtubeDesc')}
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {(merged?.youtubeCompat.details || []).map((item) => (
                  <span
                    key={item}
                    className="rounded-md bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-slate-200"
                  >
                    {item}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Layer-2 Local Browser Decoding Probe */}
        <div className="rounded-2xl border border-border bg-surface p-4 sm:p-5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">
                {t('studio.codecs.section.thisDevice', { device: deviceLabel })}
              </h3>
              <p className="text-xs text-slate-400">{t('studio.codecs.browser.subtitle')}</p>
            </div>
            <span className="font-mono text-[11px] text-slate-400">
              {merged?.browser.webgl2.supported
                ? `GL2 ${merged.browser.webgl2.maxTextureSize}px`
                : 'GL2 —'}
            </span>
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2">
            {browserCodecRows.map((row) => (
              <div
                key={row.label}
                className="flex items-center justify-between rounded-lg border border-border bg-surface-elevated/60 px-2.5 py-2 text-xs"
              >
                <span className="font-mono text-[11px] text-slate-200">{row.label}</span>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                    row.support.supported
                      ? 'bg-emerald-500/15 text-emerald-300'
                      : 'bg-amber-500/15 text-amber-300'
                  }`}
                >
                  {row.support.supported
                    ? t('studio.codecs.status.native')
                    : t('studio.codecs.status.proxyRequired')}
                </span>
              </div>
            ))}
          </div>

          {merged && (
            <p className="mt-2.5 text-[11px] text-slate-400">
              {t('studio.codecs.browser.hdrSupport', {
                hlg: merged.browser.hdr_hlg
                  ? t('studio.codecs.browser.yes')
                  : t('studio.codecs.browser.no'),
                pq: merged.browser.hdr_pq
                  ? t('studio.codecs.browser.yes')
                  : t('studio.codecs.browser.no'),
              })}
            </p>
          )}

          {!isMobilePwa && merged && !merged.browser.hevc_8bit.supported && (
            <div className="mt-3 rounded-xl border border-border bg-surface-elevated/50 p-3 text-[11px] text-slate-300">
              <p>
                {t('studio.codecs.browser.winStoreHint', { codec: 'HEVC (H.265)' })}
              </p>
            </div>
          )}
        </div>
      </div>
    </section>
  );
};

export default CodecInstallCenter;
