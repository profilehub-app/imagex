/**
 * IMAGEX Studio Adaptive Workspace Shell (Sprint 2 — Workstream 1)
 *
 * - Desktop Full-Power (`>= 1024px`): MediaBinPanel + Viewport slot + Inspector/Mixer
 *   + TimelinePanel + CodecInstallCenter + PerformanceSettings + Export MP4 + Demo/Onboarding
 *   + Offline Media, Crash Recovery & Quota Guard (`RT-17`) banners.
 * - Mobile Adaptive (`< 1024px` / iPhone & Android PWA): dedicated touch-first layout
 *   with Viewport stage + expandable Bottom Drawer tabs (never squishes desktop layout).
 * - Optional slots for WS2 components (`viewportSlot`, `audioMixerSlot`, `performanceModalSlot`)
 *   for frictionless Phase B integration.
 * - Server API sync via `/api/studio/projects` & `/api/studio/projects/{id}/render`
 *   using `fetch(..., { credentials: 'include' })` + local IndexedDB autosave (`studioOfflineDb`).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  ClipboardPaste,
  Cpu,
  Download,
  FolderOpen,
  Gauge,
  HardDrive,
  Layers,
  MoreHorizontal,
  Save,
  Sliders,
  Palette,
  Activity,
  Crosshair,
  Sparkles,
  Volume2,
  X,
} from 'lucide-react';
import {
  tStudio as tStudioS2,
  type StudioLanguage as S2StudioLanguage,
  type StudioTranslationKey as S2StudioTranslationKey,
} from '../../i18n/studioTranslations';
import { AudioMixerPanel } from './AudioMixerPanel';
import { CodecInstallCenter } from './CodecInstallCenter';
import { MediaBinPanel } from './MediaBinPanel';
import { PerformanceSettingsModal } from './PerformanceSettingsModal';
import { StudioViewport } from './StudioViewport';
import { ColorGradingPanel } from './ColorGradingPanel';
import { SpeedRestorationPanel, createDefaultSpeedRestorationConfig, type SpeedRestorationConfig } from './SpeedRestorationPanel';
import { TimelinePanel } from './TimelinePanel';
import { TrackingStabilizePanel } from './TrackingStabilizePanel';
import { VideoScopesPanel } from './VideoScopesPanel';
import { ViewportOverlays } from './ViewportOverlays';
import {
  createDefaultColorGradeSpec,
  createDefaultVideoScopeConfig,
  createDefaultViewportOverlaysConfig,
  type ColorGradeSpec,
  type VideoScopeConfig,
  type ViewportOverlaysConfig,
} from '../types/colorGradingTypes';
import { StudioAudioEngine, type AudioTrackStripState } from '../engine/audioEngine';
import {
  detectMobileAdaptiveMode,
  type DiskCacheCap,
  type PreviewResolutionScale,
  type StudioPerformanceSettings as Ws2PerformanceSettings,
} from '../services/performanceProfiles';
import type { PreviewProxyMode, StudioMediaAsset } from '../services/studioMediaApi';
import {
  clearCrashSnapshots,
  getLatestCrashSnapshot,
  getOfflineStorageStatus,
  loadPerformancePreferences,
  loadProjectAutosave,
  saveCrashSnapshot,
  savePerformancePreferences,
  saveProjectAutosave,
  type CrashSnapshotRecord,
  type OfflineStorageStatus,
} from '../services/studioOfflineDb';
import {
  createDemoProjectSpec,
  createEmptyProjectSpec,
  createTimelineStore,
  generateStudioId,
  getActiveSequence,
  US_PER_SEC,
  useTimelineStore,
  type TimelineStore,
} from '../store/timelineStore';
import {
  DEFAULT_CLIP_ADJUSTMENT,
  DEFAULT_CLIP_TRANSFORM,
  type StudioClipSpec,
  type StudioPasteAttributesMask,
  type StudioPerformanceSettings,
  type StudioProjectSpec,
} from '../types/StudioProjectSpec';

export interface StudioWorkspaceSlotContext {
  store: TimelineStore;
  spec: StudioProjectSpec;
  playheadUs: number;
  isPlaying: boolean;
  shuttleRate: number;
  selectedClip: StudioClipSpec | null;
  selectedTrackId: string | null;
  performance: StudioPerformanceSettings;
  lang: S2StudioLanguage;
}

export interface StudioPerformanceModalContext {
  settings: StudioPerformanceSettings;
  onUpdate: (next: StudioPerformanceSettings) => void;
  onClose: () => void;
  lang: S2StudioLanguage;
}

export interface StudioWorkspaceProps {
  lang?: S2StudioLanguage;
  initialProjectId?: string;
  initialSpec?: StudioProjectSpec;
  store?: TimelineStore;
  viewportSlot?: React.ReactNode | ((ctx: StudioWorkspaceSlotContext) => React.ReactNode);
  audioMixerSlot?: React.ReactNode | ((ctx: StudioWorkspaceSlotContext) => React.ReactNode);
  performanceModalSlot?:
    | React.ReactNode
    | ((ctx: StudioPerformanceModalContext) => React.ReactNode);
  onBackToApp?: () => void;
  className?: string;
}

type DesktopRightTab = 'inspector' | 'color' | 'scopes' | 'track' | 'speed' | 'mixer';
type MobileDrawerTab = 'timeline' | 'media' | 'inspector' | 'mixer' | 'more';

function toWs2PerformanceSettings(
  perf: StudioPerformanceSettings,
): Ws2PerformanceSettings {
  const previewResolution: PreviewResolutionScale =
    perf.previewResolutionScale >= 1
      ? '1/1'
      : perf.previewResolutionScale >= 0.5
        ? '1/2'
        : '1/4';
  const diskCacheCap: DiskCacheCap =
    perf.diskCacheBudgetMb <= 10240
      ? '10gb'
      : perf.diskCacheBudgetMb <= 25600
        ? '25gb'
        : perf.diskCacheBudgetMb <= 51200
          ? '50gb'
          : 'unlimited';
  return {
    profile: perf.profile,
    previewResolution,
    targetFps: perf.previewFpsCap >= 60 ? 60 : 30,
    proxyQuality: perf.proxyTier,
    realtimeEffects: perf.webglEffectsPreview,
    shadowsAndGlow: perf.webglEffectsPreview && !perf.mobileDisableLiveBlur,
    scopesEnabled: perf.waveformHighRes,
    dynamicScrubDegradation: perf.thumbnailScrubCache,
    aiThreads: perf.maxWorkerThreads,
    diskCacheCap,
  };
}

function fromWs2PerformanceSettings(
  ws2: Ws2PerformanceSettings,
  prev: StudioPerformanceSettings,
): StudioPerformanceSettings {
  const previewResolutionScale: StudioPerformanceSettings['previewResolutionScale'] =
    ws2.previewResolution === '1/1'
      ? 1
      : ws2.previewResolution === '1/2'
        ? 0.5
        : 0.25;
  const diskCacheBudgetMb =
    ws2.diskCacheCap === '10gb'
      ? 10240
      : ws2.diskCacheCap === '25gb'
        ? 25600
        : ws2.diskCacheCap === '50gb'
          ? 51200
          : 102400;
  return {
    ...prev,
    profile: ws2.profile,
    previewResolutionScale,
    previewFpsCap: ws2.targetFps,
    proxyTier: ws2.proxyQuality,
    webglEffectsPreview: ws2.realtimeEffects,
    waveformHighRes: ws2.scopesEnabled,
    thumbnailScrubCache: ws2.dynamicScrubDegradation,
    maxWorkerThreads: ws2.aiThreads,
    diskCacheBudgetMb,
    mobileDisableLiveBlur: !ws2.shadowsAndGlow,
  };
}

function linearGainToDb(gain: number): number {
  if (!Number.isFinite(gain) || gain <= 0.0001) return -60;
  return Math.max(-60, Math.min(12, 20 * Math.log10(gain)));
}

function dbToLinearGain(db: number): number {
  if (!Number.isFinite(db) || db <= -60) return 0;
  return Math.max(0, Math.min(2, Math.pow(10, db / 20)));
}

function computeSequenceDurationUs(spec: StudioProjectSpec): number {
  const seq = getActiveSequence(spec);
  let maxEnd = 0;
  for (const track of seq.tracks) {
    for (const clip of track.clips) {
      const end = clip.timelineStartUs + clip.durationUs;
      if (end > maxEnd) maxEnd = end;
    }
  }
  return maxEnd;
}

function formatShortClock(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '--:--';
  }
}

export const StudioWorkspace: React.FC<StudioWorkspaceProps> = ({
  lang = 'pt-BR',
  initialProjectId,
  initialSpec,
  store: externalStore,
  viewportSlot,
  audioMixerSlot,
  performanceModalSlot,
  onBackToApp,
  className = '',
}) => {
  const internalStoreRef = useRef<TimelineStore | null>(null);
  if (!externalStore && !internalStoreRef.current) {
    internalStoreRef.current = createTimelineStore(
      initialSpec ?? createDemoProjectSpec(),
    );
  }
  const store = externalStore ?? internalStoreRef.current!;
  const state = useTimelineStore(store);
  const sequence = getActiveSequence(state.spec);
  const fps = sequence.fps || 30;

  const t = useCallback(
    (key: S2StudioTranslationKey, params?: Record<string, string | number>) =>
      tStudioS2(lang, key, params),
    [lang],
  );

  // Responsive breakpoint: Desktop Full-Power (`>= 1024px`) vs Mobile PWA (`< 1024px`)
  const [isMobileLayout, setIsMobileLayout] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 1024 : false,
  );
  const [desktopRightTab, setDesktopRightTab] = useState<DesktopRightTab>('inspector');
  const [viewportOverlays, setViewportOverlays] = useState<ViewportOverlaysConfig>(() =>
    createDefaultViewportOverlaysConfig(),
  );
  const viewportContainerRef = useRef<HTMLDivElement | null>(null);
  const [scopeConfig, setScopeConfig] = useState<VideoScopeConfig>(() =>
    createDefaultVideoScopeConfig(),
  );
  const [mobileTab, setMobileTab] = useState<MobileDrawerTab>('timeline');
  const [mobileDrawerExpanded, setMobileDrawerExpanded] = useState(false);

  // Modals
  const [showCodecCenter, setShowCodecCenter] = useState(false);
  const [showPerformanceModal, setShowPerformanceModal] = useState(false);
  const [showExportModal, setShowExportModal] = useState(false);
  const [showOnboardingModal, setShowOnboardingModal] = useState(false);

  // Storage, Sync & Crash Recovery
  const [storageStatus, setStorageStatus] = useState<OfflineStorageStatus | null>(null);
  const [crashSnapshot, setCrashSnapshot] = useState<CrashSnapshotRecord | null>(null);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'local' | 'server'>('idle');
  const [lastSavedAtMs, setLastSavedAtMs] = useState<number | null>(null);
  const [previewProxyMode, setPreviewProxyMode] = useState<PreviewProxyMode>('720p');
  const [audioScrubEnabled, setAudioScrubEnabled] = useState<boolean>(true);
  const serverRevisionRef = useRef<number | null>(null);
  const existsOnServerRef = useRef<boolean>(false);
  const audioEngineRef = useRef<StudioAudioEngine | null>(null);
  const mobileAdaptive = useMemo(() => detectMobileAdaptiveMode(), []);

  useEffect(() => {
    const engine = new StudioAudioEngine();
    audioEngineRef.current = engine;
    return () => {
      void engine.dispose();
      audioEngineRef.current = null;
    };
  }, []);

  // Paste Attributes mask
  const [pasteMask, setPasteMask] = useState<StudioPasteAttributesMask>({
    transform: true,
    opacity: true,
    volume: true,
    speed: false,
    adjustment: true,
  });

  // Export MP4 modal state
  const [exportResolution, setExportResolution] = useState<'1080p' | '720p' | '4k'>('1080p');
  const [exportFps, setExportFps] = useState<number>(30);
  const [exportCodec, setExportCodec] = useState<'h264' | 'hevc'>('h264');
  const [exportUseInOut, setExportUseInOut] = useState<boolean>(false);
  const [exportSubmitting, setExportSubmitting] = useState(false);
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  // Listen to viewport resize
  useEffect(() => {
    const onResize = () => {
      setIsMobileLayout(window.innerWidth < 1024);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Hydrate offline preferences, storage quota status, crash recovery & server project
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [status, savedPerf] = await Promise.all([
        getOfflineStorageStatus(),
        loadPerformancePreferences(),
      ]);
      if (cancelled) return;
      setStorageStatus(status);
      if (savedPerf) {
        store.updatePerformanceSettings(savedPerf);
      }

      const targetId = initialProjectId ?? store.getState().spec.id;
      const [autosave, snap] = await Promise.all([
        loadProjectAutosave(targetId),
        getLatestCrashSnapshot(targetId),
      ]);
      if (cancelled) return;

      if (initialProjectId) {
        try {
          const res = await fetch(
            `/api/studio/projects/${encodeURIComponent(initialProjectId)}`,
            { credentials: 'include' },
          );
          if (res.ok) {
            const data = (await res.json()) as {
              spec?: StudioProjectSpec;
              project?: {
                revision?: number;
                projectJson?: StudioProjectSpec | Record<string, unknown>;
              };
            };
            const loadedSpec =
              (data?.project?.projectJson &&
              typeof data.project.projectJson === 'object' &&
              'sequences' in data.project.projectJson
                ? (data.project.projectJson as StudioProjectSpec)
                : null) ?? data?.spec;
            if (!cancelled && loadedSpec) {
              existsOnServerRef.current = true;
              serverRevisionRef.current = data?.project?.revision ?? null;
              store.setSpec(loadedSpec, true);
              setSaveState('server');
              setLastSavedAtMs(Date.now());
            }
          } else if (autosave?.spec) {
            store.setSpec(autosave.spec, true);
            setSaveState('local');
            setLastSavedAtMs(autosave.savedAtMs);
          }
        } catch {
          if (!cancelled && autosave?.spec) {
            store.setSpec(autosave.spec, true);
            setSaveState('local');
            setLastSavedAtMs(autosave.savedAtMs);
          }
        }
      }

      if (!cancelled && snap && snap.spec) {
        setCrashSnapshot(snap);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [initialProjectId, store]);

  // Debounced local IndexedDB autosave + crash snapshot on spec change
  useEffect(() => {
    const timer = window.setTimeout(async () => {
      const result = await saveProjectAutosave(state.spec, { dirty: true });
      setStorageStatus({ backend: result.backend, quota: result.quota });
      setLastSavedAtMs(result.record.savedAtMs);
      setSaveState((prev) => (prev === 'server' ? 'server' : 'local'));
      await saveCrashSnapshot(state.spec, 'debounced_autosave');
    }, 1200);

    return () => window.clearTimeout(timer);
  }, [state.spec]);

  // Save project to `/api/studio/projects` (`credentials: 'include'`) with local IndexedDB fallback
  const handleSaveProject = useCallback(async () => {
    setSaveState('saving');
    const currentSpec = store.getState().spec;
    const localRes = await saveProjectAutosave(currentSpec, { dirty: true });
    setStorageStatus({ backend: localRes.backend, quota: localRes.quota });

    const activeSeq = getActiveSequence(currentSpec);
    const aspectRatio =
      activeSeq.width > activeSeq.height
        ? '16:9'
        : activeSeq.width < activeSeq.height
          ? '9:16'
          : '1:1';
    const durationUs = computeSequenceDurationUs(currentSpec);
    const basePayload = {
      id: currentSpec.id,
      title: currentSpec.name || 'Untitled Project',
      width: activeSeq.width,
      height: activeSeq.height,
      fpsNum: activeSeq.fps || 30,
      fpsDen: 1,
      aspectRatio,
      durationUs,
      projectJson: currentSpec,
    };

    try {
      let res: Response;
      if (existsOnServerRef.current) {
        res = await fetch(
          `/api/studio/projects/${encodeURIComponent(currentSpec.id)}`,
          {
            method: 'PUT',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ...basePayload,
              baseRevision: serverRevisionRef.current ?? undefined,
            }),
          },
        );
        if (res.status === 409) {
          const conflictBody = (await res.json().catch(() => ({}))) as {
            detail?: { currentRevision?: number };
          };
          const freshRev = conflictBody?.detail?.currentRevision;
          if (typeof freshRev === 'number') {
            serverRevisionRef.current = freshRev;
            res = await fetch(
              `/api/studio/projects/${encodeURIComponent(currentSpec.id)}`,
              {
                method: 'PUT',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  ...basePayload,
                  baseRevision: freshRev,
                }),
              },
            );
          }
        } else if (res.status === 404) {
          res = await fetch('/api/studio/projects', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(basePayload),
          });
        }
      } else {
        res = await fetch('/api/studio/projects', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(basePayload),
        });
        if (res.status === 409) {
          res = await fetch(
            `/api/studio/projects/${encodeURIComponent(currentSpec.id)}`,
            {
              method: 'PUT',
              credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(basePayload),
            },
          );
        }
      }

      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as {
          project?: { revision?: number };
        };
        existsOnServerRef.current = true;
        if (typeof data?.project?.revision === 'number') {
          serverRevisionRef.current = data.project.revision;
        }
        const nowIso = new Date().toISOString();
        await saveProjectAutosave(currentSpec, {
          dirty: false,
          serverSyncedAt: nowIso,
        });
        await clearCrashSnapshots(currentSpec.id);
        setCrashSnapshot(null);
        setSaveState('server');
        setLastSavedAtMs(Date.now());
      } else {
        setSaveState('local');
        setLastSavedAtMs(Date.now());
      }
    } catch {
      setSaveState('local');
      setLastSavedAtMs(Date.now());
    }
  }, [store]);

  // Trigger Export MP4 via `/api/studio/projects/{id}/render` (`credentials: 'include'`)
  const handleStartExport = useCallback(async () => {
    setExportSubmitting(true);
    setExportMessage(null);
    setExportError(null);

    const currentSpec = store.getState().spec;
    const activeSeq = getActiveSequence(currentSpec);
    const resolutionMap = {
      '720p': { width: 1280, height: 720 },
      '1080p': { width: 1920, height: 1080 },
      '4k': { width: 3840, height: 2160 },
    };
    const dims = resolutionMap[exportResolution];

    try {
      // Ensure project exists and latest spec is persisted on server before starting render
      await handleSaveProject();

      const res = await fetch(
        `/api/studio/projects/${encodeURIComponent(currentSpec.id)}/render`,
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            preset: {
              sequenceId: activeSeq.id,
              format: 'mp4',
              codec: exportCodec,
              width: dims.width,
              height: dims.height,
              fps: exportFps,
              inOutRange:
                exportUseInOut && activeSeq.inOutRange.enabled
                  ? activeSeq.inOutRange
                  : null,
            },
            sync: false,
          }),
        },
      );

      if (!res.ok) {
        const errText = await res.text().catch(() => `HTTP ${res.status}`);
        setExportError(
          t('studio.s2.export.failed', { error: errText || `HTTP ${res.status}` }),
        );
      } else {
        const data = (await res.json().catch(() => ({}))) as {
          job?: { id?: string };
          job_id?: string;
          jobId?: string;
          id?: string;
        };
        const jobId =
          data.job?.id ?? data.job_id ?? data.jobId ?? data.id ?? 'pending';
        setExportMessage(t('studio.s2.export.queued', { jobId }));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setExportError(t('studio.s2.export.failed', { error: msg }));
    } finally {
      setExportSubmitting(false);
    }
  }, [exportCodec, exportFps, exportResolution, exportUseInOut, handleSaveProject, store, t]);

  // Add asset from Sprint 1 MediaBinPanel directly onto timeline
  const handleAddAssetToTimeline = useCallback(
    (asset: StudioMediaAsset) => {
      const activeSeq = getActiveSequence(store.getState().spec);
      const isAudio = asset.mediaType === 'audio';
      const targetKind = isAudio ? 'audio' : 'video';
      const targetTrack =
        activeSeq.tracks.find((tr) => tr.kind === targetKind && !tr.locked) ??
        activeSeq.tracks.find((tr) => !tr.locked);
      if (!targetTrack) return;

      const durationUs = Math.max(
        2 * US_PER_SEC,
        Math.round(asset.durationUs && asset.durationUs > 0 ? asset.durationUs : 5 * US_PER_SEC),
      );
      const newClip: StudioClipSpec = {
        id: generateStudioId('clip'),
        name: asset.filename || asset.id,
        clipKind: 'media',
        assetId: asset.id,
        timelineStartUs: store.getState().playheadUs,
        durationUs,
        sourceInUs: 0,
        sourceOutUs: durationUs,
        sourceDurationUs: durationUs,
        speed: 1,
        transform: { ...DEFAULT_CLIP_TRANSFORM },
        opacity: 1,
        volume: 1,
        keyframes: [],
      };

      if (
        store.dispatchOps(
          [{ op: 'clip_add', trackId: targetTrack.id, clip: newClip }],
          'Add Media to Timeline',
        )
      ) {
        store.selectClips([newClip.id], targetTrack.id);
      }
    },
    [store],
  );

  // Selected clip lookup
  const selectedClipInfo = useMemo(() => {
    if (state.selectedClipIds.length === 0) return null;
    const primaryId = state.selectedClipIds[0];
    for (const track of sequence.tracks) {
      const found = track.clips.find((c) => c.id === primaryId);
      if (found) return { track, clip: found };
    }
    return null;
  }, [sequence.tracks, state.selectedClipIds]);

  // Offline clips detection across active sequence
  const offlineClips = useMemo(() => {
    const matches: Array<{ trackId: string; clipId: string }> = [];
    for (const track of sequence.tracks) {
      for (const clip of track.clips) {
        if (clip.isOffline) {
          matches.push({ trackId: track.id, clipId: clip.id });
        }
      }
    }
    return matches;
  }, [sequence.tracks]);

  const slotContext: StudioWorkspaceSlotContext = useMemo(
    () => ({
      store,
      spec: state.spec,
      playheadUs: state.playheadUs,
      isPlaying: state.isPlaying,
      shuttleRate: state.shuttleRate,
      selectedClip: selectedClipInfo?.clip ?? null,
      selectedTrackId: selectedClipInfo?.track.id ?? state.selectedTrackId,
      performance: state.spec.performance,
      lang,
    }),
    [
      lang,
      selectedClipInfo,
      state.isPlaying,
      state.playheadUs,
      state.selectedTrackId,
      state.shuttleRate,
      state.spec,
      store,
    ],
  );

  const renderSlot = (
    slot:
      | React.ReactNode
      | ((ctx: StudioWorkspaceSlotContext) => React.ReactNode)
      | undefined,
    fallback: React.ReactNode,
  ): React.ReactNode => {
    if (typeof slot === 'function') return slot(slotContext);
    if (slot !== undefined && slot !== null) return slot;
    return fallback;
  };

  // Update selected clip helper
  const updateSelectedClip = (patch: Partial<Omit<StudioClipSpec, 'id'>>) => {
    if (!selectedClipInfo) return;
    store.dispatchOps(
      [
        {
          op: 'clip_update',
          trackId: selectedClipInfo.track.id,
          clipId: selectedClipInfo.clip.id,
          patch,
        },
      ],
      'Update Clip Properties',
    );
  };

  const sequenceDurationSec = useMemo(
    () => Math.max(1, computeSequenceDurationUs(state.spec) / US_PER_SEC),
    [state.spec],
  );

  const ws2PerfSettings = useMemo(
    () => toWs2PerformanceSettings(state.spec.performance),
    [state.spec.performance],
  );

  const mixerTrackStrips: AudioTrackStripState[] = useMemo(
    () =>
      sequence.tracks.map((tr) => ({
        trackId: tr.id,
        label: tr.name,
        gainDb: linearGainToDb(tr.volume ?? 1),
        pan: tr.pan ?? 0,
        muted: Boolean(tr.muted),
        solo: Boolean(tr.solo),
        peakDb: -96,
        rmsDb: -96,
        clipping: false,
      })),
    [sequence.tracks],
  );

  // Integrated WS2 WebGL2 Viewport + Sprint 3 ViewportOverlays (Safe Zones, Rulers, Before/After Wipe)
  const defaultViewport = (
    <div ref={viewportContainerRef} className="relative h-full w-full overflow-hidden">
    <StudioViewport
      lang={lang}
      currentTimeSec={state.playheadUs / US_PER_SEC}
      durationSec={sequenceDurationSec}
      fps={fps}
      isPlaying={state.isPlaying}
      playbackRate={state.shuttleRate}
      previewResolution={ws2PerfSettings.previewResolution}
      targetFps={ws2PerfSettings.targetFps}
      audioScrubEnabled={audioScrubEnabled}
      mobileAdaptive={mobileAdaptive}
      onTogglePlay={() => store.togglePlay()}
      onSeek={(timeSec) => store.setPlayheadUs(Math.max(0, Math.round(timeSec * US_PER_SEC)))}
      onStepFrame={(deltaFrames) => {
        const frameUs = Math.round(US_PER_SEC / Math.max(1, fps));
        store.setPlayheadUs(Math.max(0, state.playheadUs + deltaFrames * frameUs));
      }}
      enableGlobalHotkeys={false}
      onPlaybackRateChange={(rate) => {
        if (rate === 0) {
          store.handleShuttleKey('k');
        } else if (rate > 0) {
          store.handleShuttleKey('l');
        } else {
          store.handleShuttleKey('j');
        }
      }}
      onResolutionChange={(scale) => {
        const nextPerf = fromWs2PerformanceSettings(
          { ...ws2PerfSettings, profile: 'custom', previewResolution: scale },
          state.spec.performance,
        );
        store.updatePerformanceSettings(nextPerf);
        void savePerformancePreferences(nextPerf);
      }}
      onToggleAudioScrub={() => {
        setAudioScrubEnabled((v) => {
          const next = !v;
          audioEngineRef.current?.setAudioScrubEnabled(next);
          return next;
        });
      }}
      onOpenPerformanceModal={() => setShowPerformanceModal(true)}
      className="h-full"
    />
    <ViewportOverlays
      lang={lang}
      config={viewportOverlays}
      onChange={setViewportOverlays}
      contentWidth={sequence.width}
      contentHeight={sequence.height}
      showToolbar={true}
    />
    </div>
  );

  // Integrated WS2 Audio Mixer Panel (default when audioMixerSlot is not overridden)
  const defaultMixer = (
    <AudioMixerPanel
      lang={lang}
      audioEngine={audioEngineRef.current}
      tracks={mixerTrackStrips}
      audioScrubEnabled={audioScrubEnabled}
      onTrackGainChange={(trackId, gainDb) =>
        store.dispatchOps(
          [
            {
              op: 'track_update',
              trackId,
              patch: { volume: dbToLinearGain(gainDb) },
            },
          ],
          'Adjust Track Gain',
        )
      }
      onTrackPanChange={(trackId, pan) =>
        store.dispatchOps(
          [
            {
              op: 'track_update',
              trackId,
              patch: { pan: Math.max(-1, Math.min(1, pan)) },
            },
          ],
          'Adjust Track Pan',
        )
      }
      onTrackMuteToggle={(trackId, muted) =>
        store.dispatchOps(
          [{ op: 'track_update', trackId, patch: { muted } }],
          'Toggle Track Mute',
        )
      }
      onTrackSoloToggle={(trackId, solo) =>
        store.dispatchOps(
          [{ op: 'track_update', trackId, patch: { solo } }],
          'Toggle Track Solo',
        )
      }
      onToggleAudioScrub={() => {
        setAudioScrubEnabled((v) => {
          const next = !v;
          audioEngineRef.current?.setAudioScrubEnabled(next);
          return next;
        });
      }}
      className="h-full"
    />
  );

  // Built-in Inspector Panel
  const inspectorContent = selectedClipInfo ? (
    <div className="p-3 space-y-4 overflow-y-auto h-full text-xs">
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] uppercase tracking-wider text-slate-400">
            {t('studio.s2.inspector.clipName')}
          </span>
          <span className="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] text-cyan-300">
            {t(
              `studio.s2.inspector.kind.${selectedClipInfo.clip.clipKind}` as S2StudioTranslationKey,
            )}
          </span>
        </div>
        <input
          type="text"
          value={selectedClipInfo.clip.name}
          onChange={(e) => updateSelectedClip({ name: e.target.value })}
          className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-slate-100 outline-none focus:border-cyan-500"
        />
      </div>

      {selectedClipInfo.clip.clipKind === 'compound' &&
        selectedClipInfo.clip.nestedSequenceId && (
          <button
            type="button"
            onClick={() =>
              store.enterNestedSequence(selectedClipInfo.clip.nestedSequenceId!)
            }
            className="w-full py-1.5 px-3 rounded bg-cyan-500/20 border border-cyan-500/40 text-cyan-200 font-medium hover:bg-cyan-500/30"
          >
            {t('studio.s2.inspector.enterNested')}
          </button>
        )}

      {/* Transform Section */}
      <div className="space-y-2 border-t border-slate-800 pt-3">
        <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          {t('studio.s2.inspector.transform')}
        </div>
        <div className="grid grid-cols-2 gap-2">
          <label className="space-y-1">
            <span className="text-slate-400">{t('studio.s2.inspector.posX')}</span>
            <input
              type="number"
              value={selectedClipInfo.clip.transform.x}
              onChange={(e) =>
                updateSelectedClip({
                  transform: {
                    ...selectedClipInfo.clip.transform,
                    x: Number(e.target.value) || 0,
                  },
                })
              }
              className="w-full px-2 py-1 rounded bg-slate-950 border border-slate-700 text-slate-100"
            />
          </label>
          <label className="space-y-1">
            <span className="text-slate-400">{t('studio.s2.inspector.posY')}</span>
            <input
              type="number"
              value={selectedClipInfo.clip.transform.y}
              onChange={(e) =>
                updateSelectedClip({
                  transform: {
                    ...selectedClipInfo.clip.transform,
                    y: Number(e.target.value) || 0,
                  },
                })
              }
              className="w-full px-2 py-1 rounded bg-slate-950 border border-slate-700 text-slate-100"
            />
          </label>
          <label className="space-y-1">
            <span className="text-slate-400">{t('studio.s2.inspector.scale')}</span>
            <input
              type="number"
              min={10}
              max={400}
              value={Math.round(selectedClipInfo.clip.transform.scaleX * 100)}
              onChange={(e) => {
                const s = Math.max(0.1, (Number(e.target.value) || 100) / 100);
                updateSelectedClip({
                  transform: {
                    ...selectedClipInfo.clip.transform,
                    scaleX: s,
                    scaleY: s,
                  },
                });
              }}
              className="w-full px-2 py-1 rounded bg-slate-950 border border-slate-700 text-slate-100"
            />
          </label>
          <label className="space-y-1">
            <span className="text-slate-400">
              {t('studio.s2.inspector.rotation')}
            </span>
            <input
              type="number"
              value={selectedClipInfo.clip.transform.rotationDeg}
              onChange={(e) =>
                updateSelectedClip({
                  transform: {
                    ...selectedClipInfo.clip.transform,
                    rotationDeg: Number(e.target.value) || 0,
                  },
                })
              }
              className="w-full px-2 py-1 rounded bg-slate-950 border border-slate-700 text-slate-100"
            />
          </label>
        </div>

        <label className="block space-y-1">
          <div className="flex justify-between text-slate-400">
            <span>{t('studio.s2.inspector.opacity')}</span>
            <span className="font-mono">
              {Math.round(selectedClipInfo.clip.opacity * 100)}%
            </span>
          </div>
          <input
            type="range"
            min={0}
            max={100}
            value={Math.round(selectedClipInfo.clip.opacity * 100)}
            onChange={(e) =>
              updateSelectedClip({ opacity: Number(e.target.value) / 100 })
            }
            className="w-full accent-cyan-400"
          />
        </label>
      </div>

      {/* Audio & Speed */}
      <div className="space-y-2 border-t border-slate-800 pt-3">
        <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          {t('studio.s2.inspector.audioSpeed')}
        </div>
        <label className="block space-y-1">
          <div className="flex justify-between text-slate-400">
            <span>{t('studio.s2.inspector.volume')}</span>
            <span className="font-mono">
              {Math.round(selectedClipInfo.clip.volume * 100)}%
            </span>
          </div>
          <input
            type="range"
            min={0}
            max={200}
            value={Math.round(selectedClipInfo.clip.volume * 100)}
            onChange={(e) =>
              updateSelectedClip({ volume: Number(e.target.value) / 100 })
            }
            className="w-full accent-emerald-400"
          />
        </label>
        <label className="block space-y-1">
          <div className="flex justify-between text-slate-400">
            <span>{t('studio.s2.inspector.speed')}</span>
            <span className="font-mono">{selectedClipInfo.clip.speed}x</span>
          </div>
          <input
            type="range"
            min={25}
            max={400}
            step={5}
            value={Math.round(selectedClipInfo.clip.speed * 100)}
            onChange={(e) => {
              const nextSpeed = Number(e.target.value) / 100;
              const srcSpan = Math.max(
                100_000,
                selectedClipInfo.clip.sourceOutUs -
                  selectedClipInfo.clip.sourceInUs,
              );
              store.dispatchOps(
                [
                  {
                    op: 'clip_rate_stretch',
                    trackId: selectedClipInfo.track.id,
                    clipId: selectedClipInfo.clip.id,
                    newDurationUs: Math.round(srcSpan / nextSpeed),
                  },
                ],
                'Adjust Clip Speed',
              );
            }}
            className="w-full accent-amber-400"
          />
        </label>
      </div>

      {/* Adjustment Layer Controls (B-18) */}
      {selectedClipInfo.clip.clipKind === 'adjustment' && (
        <div className="space-y-2 border-t border-slate-800 pt-3">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-amber-300">
            {t('studio.s2.inspector.adjustment')}
          </div>
          {(['brightness', 'contrast', 'saturation'] as const).map((field) => {
            const adj = selectedClipInfo.clip.adjustment ?? DEFAULT_CLIP_ADJUSTMENT;
            return (
              <label key={field} className="block space-y-1">
                <div className="flex justify-between text-slate-400">
                  <span>
                    {t(
                      `studio.s2.inspector.${field}` as S2StudioTranslationKey,
                    )}
                  </span>
                  <span className="font-mono">{Math.round(adj[field] * 100)}</span>
                </div>
                <input
                  type="range"
                  min={-100}
                  max={100}
                  value={Math.round(adj[field] * 100)}
                  onChange={(e) =>
                    updateSelectedClip({
                      adjustment: {
                        ...adj,
                        [field]: Number(e.target.value) / 100,
                      },
                    })
                  }
                  className="w-full accent-amber-400"
                />
              </label>
            );
          })}
        </div>
      )}

      {/* Copy & Selective Paste Attributes */}
      <div className="space-y-2 border-t border-slate-800 pt-3">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() =>
              store.copyAttributesFromClip(
                selectedClipInfo.track.id,
                selectedClipInfo.clip.id,
              )
            }
            className="flex-1 flex items-center justify-center gap-1.5 py-1.5 px-2 rounded bg-slate-800 text-slate-200 hover:bg-slate-700"
          >
            <ClipboardCopy className="h-3.5 w-3.5" />
            <span>{t('studio.s2.inspector.copyAttributes')}</span>
          </button>
          <button
            type="button"
            disabled={!state.clipboardAttributes}
            onClick={() => store.pasteAttributesToSelection(pasteMask)}
            className="flex-1 flex items-center justify-center gap-1.5 py-1.5 px-2 rounded bg-indigo-600/30 border border-indigo-500/50 text-indigo-200 hover:bg-indigo-600/40 disabled:opacity-40"
          >
            <ClipboardPaste className="h-3.5 w-3.5" />
            <span>{t('studio.s2.inspector.pasteAttributes')}</span>
          </button>
        </div>

        {state.clipboardAttributes && (
          <div className="p-2 rounded bg-slate-900 border border-slate-800 space-y-1.5">
            <div className="text-[11px] text-cyan-300 truncate">
              {t('studio.s2.inspector.attributesCopied', {
                name: state.clipboardAttributes.sourceClipName,
              })}
            </div>
            <div className="flex flex-wrap gap-2 text-[11px] text-slate-300">
              {(['transform', 'opacity', 'volume', 'speed'] as const).map((k) => (
                <label key={k} className="flex items-center gap-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(pasteMask[k])}
                    onChange={(e) =>
                      setPasteMask((prev) => ({ ...prev, [k]: e.target.checked }))
                    }
                    className="accent-cyan-400"
                  />
                  <span className="capitalize">{k}</span>
                </label>
              ))}
            </div>
          </div>
        )}

        <label className="flex items-center gap-2 pt-1 text-[11px] text-slate-400 cursor-pointer">
          <input
            type="checkbox"
            checked={Boolean(selectedClipInfo.clip.isOffline)}
            onChange={(e) =>
              updateSelectedClip({ isOffline: e.target.checked })
            }
            className="accent-rose-500"
          />
          <span>{t('studio.s2.inspector.toggleOffline')}</span>
        </label>
      </div>
    </div>
  ) : (
    <div className="h-full flex items-center justify-center p-6 text-center text-xs text-slate-400">
      {t('studio.s2.inspector.noSelection')}
    </div>
  );

  // Status Banners (Offline Media, Crash Recovery, Storage Quota RT-17)
  const bannersBlock = (
    <div className="flex flex-col">
      {crashSnapshot && (
        <div className="flex items-center justify-between gap-2 px-2.5 py-1 bg-indigo-950/90 border-b border-indigo-500/40 text-[11px] text-indigo-100 shrink-0">
          <span>
            <strong>{t('studio.s2.banner.crashRecoveryTitle')}:</strong>{' '}
            {t('studio.s2.banner.crashRecoveryBody', {
              time: formatShortClock(crashSnapshot.createdAtMs),
            })}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                store.setSpec(crashSnapshot.spec, true);
                setCrashSnapshot(null);
              }}
              className="px-2.5 py-0.5 rounded bg-indigo-500 text-white font-medium hover:bg-indigo-400"
            >
              {t('studio.s2.banner.crashRecoveryRestore')}
            </button>
            <button
              type="button"
              onClick={async () => {
                await clearCrashSnapshots(state.spec.id);
                setCrashSnapshot(null);
              }}
              className="px-2 py-0.5 rounded bg-slate-800 text-slate-300 hover:text-white"
            >
              {t('studio.s2.banner.crashRecoveryDismiss')}
            </button>
          </div>
        </div>
      )}

      {offlineClips.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 bg-rose-950/80 border-b border-rose-500/40 text-xs text-rose-100">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-rose-400 shrink-0" />
            <span>
              <strong>
                {t('studio.s2.banner.offlineMediaTitle', {
                  count: offlineClips.length,
                })}
              </strong>{' '}
              — {t('studio.s2.banner.offlineMediaBody')}
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              const first = offlineClips[0];
              if (first) store.selectClips([first.clipId], first.trackId);
            }}
            className="px-2.5 py-0.5 rounded bg-rose-600 text-white font-medium hover:bg-rose-500 shrink-0"
          >
            {t('studio.s2.banner.offlineMediaAction')}
          </button>
        </div>
      )}

      {storageStatus && storageStatus.quota.level !== 'ok' && (
        <div
          className={`flex items-center gap-2 px-3 py-1.5 border-b text-xs ${
            storageStatus.quota.level === 'critical'
              ? 'bg-rose-950/80 border-rose-500/40 text-rose-200'
              : 'bg-amber-950/70 border-amber-500/40 text-amber-200'
          }`}
        >
          <HardDrive className="h-3.5 w-3.5 shrink-0" />
          <span>
            {storageStatus.quota.level === 'critical'
              ? t('studio.s2.banner.quotaCritical', {
                  percent: storageStatus.quota.usagePercent,
                })
              : t('studio.s2.banner.quotaWarning', {
                  percent: storageStatus.quota.usagePercent,
                  usedMb: Math.round(storageStatus.quota.usageBytes / (1024 * 1024)),
                  quotaMb: Math.round(storageStatus.quota.quotaBytes / (1024 * 1024)),
                })}
          </span>
        </div>
      )}
    </div>
  );

  const saveLabel =
    saveState === 'saving'
      ? t('studio.s2.workspace.saving')
      : saveState === 'server' && lastSavedAtMs
        ? t('studio.s2.workspace.savedServer', {
            time: formatShortClock(lastSavedAtMs),
          })
        : lastSavedAtMs
          ? t('studio.s2.workspace.savedLocal', {
              time: formatShortClock(lastSavedAtMs),
            })
          : t('studio.s2.workspace.offlineMode');

  // ==========================================================================
  // Modals (Codec Center, Performance Settings, Export MP4, Onboarding Demo)
  // ==========================================================================
  const modalsBlock = (
    <>
      {showCodecCenter && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-4xl max-h-[90vh] overflow-auto rounded-2xl border border-slate-700 bg-slate-950 shadow-2xl">
            <CodecInstallCenter
              lang={lang}
              onClose={() => setShowCodecCenter(false)}
            />
          </div>
        </div>
      )}

      {showPerformanceModal &&
        (performanceModalSlot ? (
          typeof performanceModalSlot === 'function' ? (
            performanceModalSlot({
              settings: state.spec.performance,
              onUpdate: async (next) => {
                store.updatePerformanceSettings(next);
                await savePerformancePreferences(next);
              },
              onClose: () => setShowPerformanceModal(false),
              lang,
            })
          ) : (
            performanceModalSlot
          )
        ) : (
          <PerformanceSettingsModal
            open={showPerformanceModal}
            lang={lang}
            settings={ws2PerfSettings}
            mobileAdaptive={mobileAdaptive}
            onChange={(nextWs2) => {
              const nextPerf = fromWs2PerformanceSettings(
                nextWs2,
                state.spec.performance,
              );
              store.updatePerformanceSettings(nextPerf);
              void savePerformancePreferences(nextPerf);
            }}
            onClose={() => setShowPerformanceModal(false)}
          />
        ))}
      {showExportModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-5 space-y-4 text-slate-100 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold">
                  {t('studio.s2.export.title')}
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  {t('studio.s2.export.subtitle')}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowExportModal(false)}
                className="p-1 rounded text-slate-400 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <label className="space-y-1">
                <span className="text-slate-400">
                  {t('studio.s2.export.resolution')}
                </span>
                <select
                  value={exportResolution}
                  onChange={(e) =>
                    setExportResolution(e.target.value as '720p' | '1080p' | '4k')
                  }
                  className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700"
                >
                  <option value="720p">1280×720 (HD)</option>
                  <option value="1080p">1920×1080 (Full HD)</option>
                  <option value="4k">3840×2160 (4K UHD)</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-slate-400">{t('studio.s2.export.fps')}</span>
                <select
                  value={exportFps}
                  onChange={(e) => setExportFps(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700"
                >
                  <option value={24}>24 fps</option>
                  <option value={30}>30 fps</option>
                  <option value={60}>60 fps</option>
                </select>
              </label>

              <label className="space-y-1 col-span-2">
                <span className="text-slate-400">{t('studio.s2.export.codec')}</span>
                <select
                  value={exportCodec}
                  onChange={(e) => setExportCodec(e.target.value as 'h264' | 'hevc')}
                  className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700"
                >
                  <option value="h264">H.264 (MP4 · Máxima compatibilidade)</option>
                  <option value="hevc">H.265 / HEVC (MP4)</option>
                </select>
              </label>
            </div>

            {sequence.inOutRange.enabled && (
              <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={exportUseInOut}
                  onChange={(e) => setExportUseInOut(e.target.checked)}
                  className="accent-cyan-400"
                />
                <span>{t('studio.s2.export.rangeInOut')}</span>
              </label>
            )}

            {exportMessage && (
              <div className="p-2.5 rounded-lg bg-emerald-950/70 border border-emerald-500/40 text-xs text-emerald-200">
                {exportMessage}
              </div>
            )}
            {exportError && (
              <div className="p-2.5 rounded-lg bg-rose-950/70 border border-rose-500/40 text-xs text-rose-200">
                {exportError}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowExportModal(false)}
                className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300 text-xs hover:text-white"
              >
                {t('studio.s2.export.close')}
              </button>
              <button
                type="button"
                disabled={exportSubmitting}
                onClick={handleStartExport}
                className="px-4 py-1.5 rounded-lg bg-indigo-600 text-white font-semibold text-xs hover:bg-indigo-500 disabled:opacity-50"
              >
                {exportSubmitting
                  ? t('studio.s2.export.exporting')
                  : t('studio.s2.export.start')}
              </button>
            </div>
          </div>
        </div>
      )}

      {showOnboardingModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-2xl border border-slate-700 bg-slate-900 p-5 space-y-4 text-slate-100 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2">
                <Sparkles className="h-5 w-5 text-cyan-400" />
                <h3 className="text-base font-semibold">
                  {t('studio.s2.onboarding.title')}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowOnboardingModal(false)}
                className="p-1 rounded text-slate-400 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">
              {t('studio.s2.onboarding.subtitle')}
            </p>
            <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-1">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-cyan-300">
                {t('studio.s2.onboarding.shortcutsTitle')}
              </div>
              <p className="text-xs text-slate-300 font-mono leading-relaxed">
                {t('studio.s2.onboarding.shortcutsList')}
              </p>
            </div>
            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  store.setSpec(
                    createEmptyProjectSpec(t('studio.s2.workspace.untitledProject')),
                    true,
                  );
                  setShowOnboardingModal(false);
                }}
                className="px-3.5 py-2 rounded-lg bg-slate-800 text-slate-200 text-xs font-medium hover:bg-slate-700"
              >
                {t('studio.s2.onboarding.newEmpty')}
              </button>
              <button
                type="button"
                onClick={() => {
                  store.setSpec(createDemoProjectSpec(), true);
                  setShowOnboardingModal(false);
                }}
                className="px-4 py-2 rounded-lg bg-cyan-500 text-slate-950 text-xs font-semibold hover:bg-cyan-400"
              >
                {t('studio.s2.onboarding.loadDemo')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );

  // ==========================================================================
  // MOBILE ADAPTIVE LAYOUT (iPhone / Android PWA — Touch + Bottom Drawer)
  // ==========================================================================
  if (isMobileLayout) {
    return (
      <div
        className={`flex flex-col h-[100dvh] w-full bg-slate-950 text-slate-100 overflow-hidden ${className}`}
      >
        {/* Compact Mobile Top Bar */}
        <header className="flex items-center justify-between gap-2 px-3 py-2 bg-slate-900 border-b border-slate-800 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            {onBackToApp && (
              <button
                type="button"
                onClick={onBackToApp}
                className="p-1.5 rounded-lg bg-slate-800 text-slate-300"
                title={t('studio.s2.workspace.back')}
              >
                <ArrowLeft className="h-4 w-4" />
              </button>
            )}
            <div className="min-w-0">
              <div className="text-xs font-bold truncate">{state.spec.name}</div>
              <div className="text-[10px] text-slate-400 truncate">{saveLabel}</div>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={handleSaveProject}
              className="p-2 rounded-lg bg-slate-800 text-slate-200"
              title={t('studio.s2.workspace.save')}
            >
              <Save className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => setShowExportModal(true)}
              className="px-2.5 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-semibold flex items-center gap-1"
            >
              <Download className="h-3.5 w-3.5" />
              <span>MP4</span>
            </button>
          </div>
        </header>

        {bannersBlock}

        {/* Mobile Viewport Stage */}
        <div
          className={`transition-all duration-200 shrink-0 ${
            mobileDrawerExpanded ? 'h-[24dvh]' : 'h-[42dvh]'
          }`}
        >
          {renderSlot(viewportSlot, defaultViewport)}
        </div>

        {/* Mobile Bottom Drawer */}
        <div className="flex-1 flex flex-col min-h-0 bg-slate-900 border-t border-slate-800 rounded-t-2xl overflow-hidden">
          <button
            type="button"
            onClick={() => setMobileDrawerExpanded((v) => !v)}
            className="flex items-center justify-center gap-1 py-1.5 bg-slate-900 border-b border-slate-800 text-[11px] text-slate-400"
          >
            {mobileDrawerExpanded ? (
              <>
                <ChevronDown className="h-3.5 w-3.5" />
                <span>{t('studio.s2.mobile.collapseDrawer')}</span>
              </>
            ) : (
              <>
                <ChevronUp className="h-3.5 w-3.5" />
                <span>{t('studio.s2.mobile.expandDrawer')}</span>
              </>
            )}
          </button>

          <div className="flex-1 min-h-0 overflow-auto">
            {mobileTab === 'timeline' && (
              <TimelinePanel store={store} lang={lang} compact className="h-full" />
            )}
            {mobileTab === 'media' && (
              <MediaBinPanel
                projectId={state.spec.id}
                lang={lang}
                compact
                activePreviewProxyMode={previewProxyMode}
                onChangePreviewProxyMode={setPreviewProxyMode}
                onAddAssetToTimeline={handleAddAssetToTimeline}
                onOpenCodecCenter={() => setShowCodecCenter(true)}
                className="h-full"
              />
            )}
            {mobileTab === 'inspector' && (
              <div className="flex flex-col h-full min-h-0">
                <div className="flex items-center gap-1 px-2 py-1.5 border-b border-slate-800 bg-slate-950/80 overflow-x-auto shrink-0">
                  {(
                    [
                      ['inspector', Sliders, t('studio.s2.panel.inspector')],
                      ['color', Palette, t('studio.color.title')],
                      ['scopes', Activity, t('studio.scopes.title')],
                      ['track', Crosshair, t('studio.tracking.panelTitle')],
                      ['speed', Gauge, t('studio.s3.panelTitle')],
                    ] as const
                  ).map(([tabKey, Icon, label]) => (
                    <button
                      key={tabKey}
                      type="button"
                      onClick={() => setDesktopRightTab(tabKey)}
                      className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-medium whitespace-nowrap shrink-0 transition ${
                        desktopRightTab === tabKey
                          ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/40'
                          : 'bg-slate-900 text-slate-400 border border-slate-800'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
                <div className="flex-1 min-h-0 overflow-y-auto">
                  {(desktopRightTab === 'inspector' || desktopRightTab === 'mixer') && inspectorContent}
                  {desktopRightTab === 'color' && (
                    <ColorGradingPanel
                      lang={lang}
                      grade={selectedClipInfo?.clip.colorGrade ?? createDefaultColorGradeSpec()}
                      onChange={(nextGrade: ColorGradeSpec) => updateSelectedClip({ colorGrade: nextGrade })}
                      className="h-full"
                    />
                  )}
                  {desktopRightTab === 'scopes' && (
                    <VideoScopesPanel
                      lang={lang}
                      sourceElement={viewportContainerRef.current?.querySelector('canvas') ?? null}
                      config={scopeConfig}
                      onConfigChange={setScopeConfig}
                      isMobileAdaptive={true}
                      className="h-full"
                    />
                  )}
                  {desktopRightTab === 'track' && (
                    <TrackingStabilizePanel
                      lang={lang}
                      assetId={selectedClipInfo?.clip.assetId ?? null}
                      onSeekToUs={(timeUs) => store.setPlayheadUs(Math.max(0, timeUs))}
                      onApplyStabilization={(res) =>
                        updateSelectedClip({
                          stabilize: { enabled: true, stabId: res.stabId, trfPath: res.trfPath },
                        })
                      }
                      onApplyMotionTrack={(res) =>
                        updateSelectedClip({
                          motionTrack: { trackId: res.trackId, mode: res.mode, keyframes: res.keyframes },
                        })
                      }
                      className="h-full"
                    />
                  )}
                  {desktopRightTab === 'speed' && (
                    <SpeedRestorationPanel
                      lang={lang}
                      sourceDurationUs={selectedClipInfo?.clip.durationUs ?? 5_000_000}
                      value={
                        (selectedClipInfo?.clip.restorationSpeed as SpeedRestorationConfig | undefined) ??
                        createDefaultSpeedRestorationConfig()
                      }
                      onChange={(nextCfg) =>
                        updateSelectedClip({ restorationSpeed: nextCfg as unknown as Record<string, unknown> })
                      }
                      className="h-full"
                    />
                  )}
                </div>
              </div>
            )}
            {mobileTab === 'mixer' && renderSlot(audioMixerSlot, defaultMixer)}
            {mobileTab === 'more' && (
              <div className="p-4 grid grid-cols-1 gap-2.5 text-xs">
                <button
                  type="button"
                  onClick={() => setShowCodecCenter(true)}
                  className="flex items-center gap-3 p-3 rounded-xl bg-slate-950 border border-slate-800 text-left"
                >
                  <Cpu className="h-4 w-4 text-cyan-400" />
                  <span>{t('studio.s2.workspace.codecsButton')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowPerformanceModal(true)}
                  className="flex items-center gap-3 p-3 rounded-xl bg-slate-950 border border-slate-800 text-left"
                >
                  <Gauge className="h-4 w-4 text-amber-400" />
                  <span>{t('studio.s2.workspace.performanceButton')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowOnboardingModal(true)}
                  className="flex items-center gap-3 p-3 rounded-xl bg-slate-950 border border-slate-800 text-left"
                >
                  <Sparkles className="h-4 w-4 text-indigo-400" />
                  <span>{t('studio.s2.workspace.onboardingButton')}</span>
                </button>
              </div>
            )}
          </div>

          {/* Mobile Bottom Navigation Tabs */}
          <nav className="grid grid-cols-5 border-t border-slate-800 bg-slate-950 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-0.5 shrink-0">
            {(
              [
                ['timeline', Layers, 'studio.s2.panel.timeline'],
                ['media', FolderOpen, 'studio.s2.panel.mediaBin'],
                ['inspector', Sliders, 'studio.s2.panel.inspector'],
                ['mixer', Volume2, 'studio.s2.panel.mixer'],
                ['more', MoreHorizontal, 'studio.s2.panel.more'],
              ] as const
            ).map(([id, Icon, labelKey]) => {
              const active = mobileTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setMobileTab(id)}
                  className={`flex flex-col items-center justify-center py-2 gap-0.5 text-[10px] font-medium ${
                    active ? 'text-cyan-400' : 'text-slate-400'
                  }`}
                >
                  <Icon className="h-4 w-4" />
                  <span>{t(labelKey)}</span>
                </button>
              );
            })}
          </nav>
        </div>

        {modalsBlock}
      </div>
    );
  }

  // ==========================================================================
  // DESKTOP FULL-POWER MULTI-PANEL LAYOUT
  // ==========================================================================
  return (
    <div
      className={`flex flex-col h-screen w-full bg-slate-950 text-slate-100 overflow-hidden ${className}`}
    >
      {/* Top Studio Header Bar */}
      <header className="flex items-center justify-between gap-3 px-4 py-2 bg-slate-900 border-b border-slate-800 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          {onBackToApp && (
            <button
              type="button"
              onClick={onBackToApp}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 text-slate-300 hover:text-white text-xs"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>{t('studio.s2.workspace.back')}</span>
            </button>
          )}
          <div className="flex items-center gap-2 min-w-0">
            <span className="px-2 py-0.5 rounded bg-gradient-to-r from-cyan-500 to-indigo-500 text-slate-950 text-[11px] font-bold shrink-0">
              {t('studio.s2.workspace.title')}
            </span>
            <span className="text-sm font-semibold truncate">
              {state.spec.name}
            </span>
            {state.spec.isDemo && (
              <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-400/40 text-amber-300 text-[10px] font-semibold">
                {t('studio.s2.workspace.demoBadge')}
              </span>
            )}
          </div>
          <span className="text-[11px] text-slate-400 hidden xl:inline">
            {saveLabel}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowOnboardingModal(true)}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800/90 border border-slate-700 text-slate-200 hover:bg-slate-800 text-xs"
          >
            <Sparkles className="h-3.5 w-3.5 text-cyan-400" />
            <span>{t('studio.s2.workspace.onboardingButton')}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowCodecCenter(true)}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800/90 border border-slate-700 text-slate-200 hover:bg-slate-800 text-xs"
          >
            <Cpu className="h-3.5 w-3.5 text-indigo-400" />
            <span>{t('studio.s2.workspace.codecsButton')}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowPerformanceModal(true)}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800/90 border border-slate-700 text-slate-200 hover:bg-slate-800 text-xs"
          >
            <Gauge className="h-3.5 w-3.5 text-amber-400" />
            <span>{t('studio.s2.workspace.performanceButton')}</span>
          </button>

          <button
            type="button"
            onClick={handleSaveProject}
            disabled={saveState === 'saving'}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-100 hover:bg-slate-700 text-xs font-medium"
          >
            <Save className="h-3.5 w-3.5" />
            <span>{t('studio.s2.workspace.save')}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowExportModal(true)}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold shadow-sm"
          >
            <Download className="h-3.5 w-3.5" />
            <span>{t('studio.s2.workspace.exportButton')}</span>
          </button>
        </div>
      </header>

      {bannersBlock}

      {/* Upper 3-Column Multi-Panel Split */}
      <div className="flex-1 min-h-0 grid grid-cols-12 overflow-hidden">
        {/* Left: Sprint 1 MediaBinPanel */}
        <section className="col-span-3 min-h-0 border-r border-slate-800 overflow-hidden flex flex-col bg-slate-950">
          <MediaBinPanel
            projectId={state.spec.id}
            lang={lang}
            compact
            activePreviewProxyMode={previewProxyMode}
            onChangePreviewProxyMode={setPreviewProxyMode}
            onAddAssetToTimeline={handleAddAssetToTimeline}
            onOpenCodecCenter={() => setShowCodecCenter(true)}
            className="h-full"
          />
        </section>

        {/* Center: Viewport Slot (WS2 WebGL2 or fallback) */}
        <section className="col-span-6 min-h-0 border-r border-slate-800 overflow-hidden flex flex-col">
          {renderSlot(viewportSlot, defaultViewport)}
        </section>

        {/* Right: Scalable Pro Tool Panel + Vertical Icon Rail (zero tab overflow across Sprints 3-9) */}
        <section className="col-span-3 min-h-0 overflow-hidden flex flex-row bg-slate-900/50">
          <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden">
            <div className="flex items-center justify-between gap-2 px-3 h-9 border-b border-slate-800 bg-slate-900 shrink-0">
              <span className="text-xs font-semibold text-slate-100 truncate">
                {desktopRightTab === 'inspector' && t('studio.s2.panel.inspector')}
                {desktopRightTab === 'color' && t('studio.color.title')}
                {desktopRightTab === 'scopes' && t('studio.scopes.title')}
                {desktopRightTab === 'track' && t('studio.tracking.panelTitle')}
                {desktopRightTab === 'speed' && t('studio.s3.panelTitle')}
                {desktopRightTab === 'mixer' && t('studio.s2.panel.mixer')}
              </span>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto">
            {desktopRightTab === 'inspector' && inspectorContent}
            {desktopRightTab === 'color' && (
              <ColorGradingPanel
                lang={lang}
                grade={selectedClipInfo?.clip.colorGrade ?? createDefaultColorGradeSpec()}
                onChange={(nextGrade: ColorGradeSpec) => {
                  updateSelectedClip({ colorGrade: nextGrade });
                }}
                onImportCubeLut={async (file) => {
                  const content = await file.text();
                  const res = await fetch('/api/studio/color/luts/import', {
                    method: 'POST',
                    credentials: 'include',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ filename: file.name, content, overwrite: true }),
                  });
                  if (res.ok) {
                    const data = await res.json();
                    return data.lut;
                  }
                }}
                onSelectLut={(lut) => {
                  if (!selectedClipInfo) return;
                  const baseGrade =
                    selectedClipInfo.clip.colorGrade ?? createDefaultColorGradeSpec();
                  updateSelectedClip({
                    colorGrade: {
                      ...baseGrade,
                      lut: lut
                        ? {
                            id: lut.id,
                            name: lut.title || lut.filename,
                            filename: lut.filename,
                            intensity: baseGrade.lut?.intensity ?? 1.0,
                            enabled: true,
                            size: lut.size,
                          }
                        : null,
                    },
                  });
                }}
                onRequestColorMatch={async (payload) => {
                  await fetch('/api/studio/color/match', {
                    method: 'POST',
                    credentials: 'include',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                  });
                }}
                className="h-full"
              />
            )}
            {desktopRightTab === 'scopes' && (
              <VideoScopesPanel
                lang={lang}
                sourceElement={viewportContainerRef.current?.querySelector('canvas') ?? null}
                config={scopeConfig}
                onConfigChange={setScopeConfig}
                isMobileAdaptive={mobileAdaptive.isMobileAdaptive}
                className="h-full"
              />
            )}
            {desktopRightTab === 'track' && (
              <TrackingStabilizePanel
                lang={lang}
                assetId={selectedClipInfo?.clip.assetId ?? null}
                onSeekToUs={(timeUs) => store.setPlayheadUs(Math.max(0, timeUs))}
                onApplyStabilization={(res) => {
                  updateSelectedClip({
                    stabilize: {
                      enabled: true,
                      stabId: res.stabId,
                      trfPath: res.trfPath,
                    },
                  });
                }}
                onApplyMotionTrack={(res) => {
                  updateSelectedClip({
                    motionTrack: {
                      trackId: res.trackId,
                      mode: res.mode,
                      keyframes: res.keyframes,
                    },
                  });
                }}
                className="h-full"
              />
            )}
            {desktopRightTab === 'speed' && (
              <SpeedRestorationPanel
                lang={lang}
                sourcePath={
                  typeof selectedClipInfo?.clip.metadata?.sourcePath === 'string'
                    ? selectedClipInfo.clip.metadata.sourcePath
                    : undefined
                }
                sourceDurationUs={selectedClipInfo?.clip.durationUs ?? 5_000_000}
                value={
                  (selectedClipInfo?.clip.restorationSpeed as
                    | SpeedRestorationConfig
                    | undefined) ?? createDefaultSpeedRestorationConfig()
                }
                onChange={(nextCfg) => {
                  updateSelectedClip({
                    restorationSpeed: nextCfg as unknown as Record<string, unknown>,
                  });
                }}
                className="h-full"
              />
            )}
            {desktopRightTab === 'mixer' && renderSlot(audioMixerSlot, defaultMixer)}
            </div>
          </div>

          {/* Vertical Pro Tool Icon Rail */}
          <aside
            aria-label="Studio Tools"
            className="w-11 shrink-0 border-l border-slate-800 bg-slate-950/95 flex flex-col items-center py-2 gap-1.5"
          >
            {(
              [
                ['inspector', Sliders, t('studio.s2.panel.inspector'), 'bg-cyan-500/20 text-cyan-300 border-cyan-400/50'],
                ['color', Palette, t('studio.color.title'), 'bg-amber-500/20 text-amber-300 border-amber-400/50'],
                ['scopes', Activity, t('studio.scopes.title'), 'bg-violet-500/20 text-violet-300 border-violet-400/50'],
                ['track', Crosshair, t('studio.tracking.panelTitle'), 'bg-sky-500/20 text-sky-300 border-sky-400/50'],
                ['speed', Gauge, t('studio.s3.panelTitle'), 'bg-rose-500/20 text-rose-300 border-rose-400/50'],
                ['mixer', Volume2, t('studio.s2.panel.mixer'), 'bg-emerald-500/20 text-emerald-300 border-emerald-400/50'],
              ] as const
            ).map(([tabKey, Icon, label, activeCls]) => {
              const active = desktopRightTab === tabKey;
              return (
                <button
                  key={tabKey}
                  type="button"
                  data-studio-tab={tabKey}
                  onClick={() => setDesktopRightTab(tabKey)}
                  title={label}
                  aria-label={label}
                  className={`w-8 h-8 rounded-lg border flex items-center justify-center transition ${
                    active
                      ? activeCls
                      : 'border-transparent text-slate-400 hover:text-slate-100 hover:bg-slate-800/80'
                  }`}
                >
                  <Icon className="h-4 w-4" />
                </button>
              );
            })}
          </aside>
        </section>
      </div>

      {/* Bottom Dock: Multi-Track TimelinePanel */}
      <div className="h-[38vh] min-h-[240px] max-h-[420px] shrink-0 overflow-hidden flex flex-col">
        <TimelinePanel store={store} lang={lang} className="h-full" />
      </div>

      {modalsBlock}
    </div>
  );
};
