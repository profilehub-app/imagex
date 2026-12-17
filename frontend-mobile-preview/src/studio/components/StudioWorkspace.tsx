/**
 * IMAGEX Studio — 100% Google Stitch Adaptive Workspace (Desktop & Mobile Safari PWA)
 *
 * - Default theme on open: Daylight Claro (`#F7F9FD` / `#0037B0`), with 1-click toggle
 *   to Estúdio Escuro (`#101417` / `#B7C4FF`) persisted in `localStorage`.
 * - Zero fake demo auto-loading: loads the real project from `/api/studio/projects` or
 *   starts a clean real project with `T1 Texto`, `V1 Vídeo`, and `A1 Voz`.
 * - Desktop (`>= 1024px`): 3-zone Stitch Header + 4-column Upper Workspace
 *   (`68px` Category Rail | `264px` Browser Drawer | Hero Video Stage | `288px` 3-Tab Inspector)
 *   + Clean Multi-Track Stitch Timeline at bottom.
 * - Mobile (`< 1024px`): Stitch 9:16 Mobile Editor with Header, Real-Time Stage,
 *   Transport, Compact Timeline, Contextual Pill Strip, and 4-Tab Bottom Navigation.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  Check,
  CheckCircle2,
  Copy,
  Crosshair,
  Download,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Moon,
  Music,
  Palette,
  Plus,
  Redo2,
  Save,
  Scissors,
  Search,
  Settings,
  Share,
  Sliders,
  Sparkles,
  Sun,
  Trash2,
  Type,
  Undo2,
  Upload,
  Video,
  Volume2,
  VolumeX,
  Wand2,
  X,
} from 'lucide-react';
import {
  tStudio,
  type StudioLanguage,
} from '../../i18n/studioTranslations';
import '../styles/studio-theme.css';
import { AudioMixerPanel } from './AudioMixerPanel';
import { CodecInstallCenter } from './CodecInstallCenter';
import { ColorGradingPanel } from './ColorGradingPanel';
import { StudioViewport } from './StudioViewport';
import { TimelinePanel } from './TimelinePanel';
import { TrackingStabilizePanel } from './TrackingStabilizePanel';
import { VideoScopesPanel } from './VideoScopesPanel';
import {
  createDefaultColorGradeSpec,
  createDefaultVideoScopeConfig,
  type ColorGradeSpec,
  type VideoScopeConfig,
} from '../types/colorGradingTypes';
import type { AudioTrackStripState } from '../engine/audioEngine';
import {
  listStudioAssets,
  uploadFileResumable,
  type StudioMediaAsset,
} from '../services/studioMediaApi';
import {
  getOfflineStorageStatus,
  saveProjectAutosave,
  type OfflineStorageStatus,
} from '../services/studioOfflineDb';
import {
  createTimelineStore,
  generateStudioId,
  getActiveSequence,
  getSequenceDurationUs,
  MIN_CLIP_DURATION_US,
  US_PER_SEC,
  useTimelineStore,
  type TimelineStore,
} from '../store/timelineStore';
import {
  createPerformancePreset,
  DEFAULT_CLIP_ADJUSTMENT,
  DEFAULT_CLIP_TRANSFORM,
  DEFAULT_PERFORMANCE_SETTINGS,
  STUDIO_SPEC_REVISION,
  type StudioClipSpec,
  type StudioPerformanceProfile,
  type StudioPerformanceSettings,
  type StudioProjectSpec,
  type StudioTrackSpec,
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
  lang: StudioLanguage;
}

export interface StudioPerformanceModalContext {
  settings: StudioPerformanceSettings;
  onUpdate: (next: StudioPerformanceSettings) => void;
  onClose: () => void;
  lang: StudioLanguage;
}

export interface StudioWorkspaceProps {
  lang?: StudioLanguage;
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

type LeftRailCategory = 'media' | 'audio' | 'text' | 'cuts' | 'filters' | 'effects';
type RightInspectorTab = 'video' | 'color' | 'audio';
type MobileModeTab = 'cut' | 'color' | 'stabilize' | 'audio';
type StudioThemeMode = 'light' | 'dark';
type ExportFormatKey = 'mp4_h265' | 'mp4_h264' | 'mov_prores' | 'wav_audio';
type ExportResKey = '720p' | '1080p' | '4K';
type ExportFpsKey = 24 | 30 | 60;

interface GalleryItemDto {
  rel_path: string;
  filename: string;
  album: string;
  media_type: 'video' | 'image' | 'audio';
  size_bytes: number;
}

interface RenderJobDto {
  id: string;
  status: 'queued' | 'preparing' | 'rendering' | 'finalizing' | 'completed' | 'failed' | 'cancelled';
  progress: number;
  currentStage?: string;
  errorMessage?: string;
  outputSizeBytes?: number;
}

const THEME_STORAGE_KEY = 'imagex-studio-theme';

function loadInitialTheme(): StudioThemeMode {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    // ignore
  }
  // Daylight Claro is ALWAYS the default theme on first open
  return 'light';
}

/** Creates a clean, real project with zero fake demo clips. */
function createCleanStudioProjectSpec(lang: StudioLanguage = 'pt-BR'): StudioProjectSpec {
  const now = new Date().toISOString();
  const projectId = `proj_${Date.now().toString(36)}`;
  const seqId = `seq_${Date.now().toString(36)}`;
  return {
    specRevision: STUDIO_SPEC_REVISION,
    id: projectId,
    name: lang === 'pt-BR' ? 'Novo Projeto' : 'Untitled Project',
    activeSequenceId: seqId,
    sequences: [
      {
        id: seqId,
        name: lang === 'pt-BR' ? 'Sequência Principal' : 'Main Sequence',
        isMain: true,
        width: 1920,
        height: 1080,
        fps: 30,
        sampleRate: 48000,
        tracks: [
          {
            id: 'track_t1',
            name: lang === 'pt-BR' ? 'T1 Texto' : 'T1 Text',
            kind: 'text',
            height: 'S',
            locked: false,
            muted: false,
            solo: false,
            hidden: false,
            autoSyncLock: false,
            order: 0,
            clips: [],
          },
          {
            id: 'track_v1',
            name: lang === 'pt-BR' ? 'V1 Vídeo' : 'V1 Video',
            kind: 'video',
            height: 'L',
            locked: false,
            muted: false,
            solo: false,
            hidden: false,
            autoSyncLock: true,
            order: 1,
            clips: [],
          },
          {
            id: 'track_a1',
            name: lang === 'pt-BR' ? 'A1 Voz' : 'A1 Voice',
            kind: 'audio',
            height: 'M',
            locked: false,
            muted: false,
            solo: false,
            hidden: false,
            autoSyncLock: true,
            order: 2,
            volume: 1,
            pan: 0,
            clips: [],
          },
        ],
        markers: [],
        inOutRange: { inUs: null, outUs: null, enabled: false },
        createdAt: now,
        updatedAt: now,
      },
    ],
    performance: { ...DEFAULT_PERFORMANCE_SETTINGS },
    createdAt: now,
    updatedAt: now,
    isDemo: false,
  };
}

function formatDurationShort(us?: number): string {
  const sec = Math.max(0, Math.round((us ?? 0) / US_PER_SEC));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function linearGainToDb(gain: number): number {
  if (!Number.isFinite(gain) || gain <= 0.0005) return -60;
  return Math.max(-60, Math.min(6, 20 * Math.log10(gain)));
}

function dbToLinearGain(db: number): number {
  if (!Number.isFinite(db) || db <= -60) return 0;
  return Math.max(0, Math.min(2, Math.pow(10, db / 20)));
}

function detectAspectRatio(w: number, h: number): '16:9' | '9:16' | '1:1' {
  if (Math.abs(w - h) < 20) return '1:1';
  return h > w ? '9:16' : '16:9';
}

const FILTER_PRESETS: Array<{
  id: string;
  label: string;
  lutId: string | null;
  exposure: number;
  contrast: number;
  saturation: number;
  temperature: number;
}> = [
  { id: 'original', label: 'Original', lutId: null, exposure: 0, contrast: 0, saturation: 0, temperature: 0 },
  { id: 'cine', label: 'Cine SP Dusk', lutId: 'Cine_SP_Dusk_v2.cube', exposure: 0.1, contrast: 12, saturation: 10, temperature: 15 },
  { id: 'daylight', label: 'Daylight Natural', lutId: 'Daylight_Natural_P3.cube', exposure: 0.15, contrast: 6, saturation: 8, temperature: 5 },
  { id: 'kodak', label: 'Kodak 2383', lutId: 'Kodak_2383_Rec709.cube', exposure: 0.05, contrast: 18, saturation: 6, temperature: 22 },
  { id: 'bw', label: 'Preto & Branco', lutId: 'Mono_Classic_BW.cube', exposure: 0, contrast: 20, saturation: -100, temperature: 0 },
  { id: 'sunset', label: 'Warm Sunset', lutId: 'Warm_Sunset.cube', exposure: 0.1, contrast: 8, saturation: 18, temperature: 35 },
];

export const StudioWorkspace: React.FC<StudioWorkspaceProps> = ({
  lang = 'pt-BR',
  initialProjectId,
  initialSpec,
  store: externalStore,
  onBackToApp,
  className = '',
}) => {
  const internalStoreRef = useRef<TimelineStore | null>(null);
  if (!externalStore && !internalStoreRef.current) {
    internalStoreRef.current = createTimelineStore(
      initialSpec ?? createCleanStudioProjectSpec(lang),
    );
  }
  const store = externalStore ?? internalStoreRef.current!;
  const state = useTimelineStore(store);
  const sequence = useMemo(() => getActiveSequence(state.spec), [state.spec]);
  const seqDurationUs = useMemo(() => getSequenceDurationUs(sequence), [sequence]);

  // Theme state (Daylight Claro by default)
  const [theme, setTheme] = useState<StudioThemeMode>(loadInitialTheme);
  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next: StudioThemeMode = prev === 'light' ? 'dark' : 'light';
      try {
        localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // ignore
      }
      return next;
    });
  }, []);
  const setExplicitTheme = useCallback((next: StudioThemeMode) => {
    setTheme(next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // ignore
    }
  }, []);

  // Viewport width tracking for Desktop vs Mobile Safari PWA
  const [isMobile, setIsMobile] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 1024 : false,
  );
  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth < 1024);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Left Rail & Right Inspector tabs
  const [leftCategory, setLeftCategory] = useState<LeftRailCategory>('media');
  const [inspectorTab, setInspectorTab] = useState<RightInspectorTab>('video');
  const [mobileMode, setMobileMode] = useState<MobileModeTab>('cut');
  const [mobileSheet, setMobileSheet] = useState<'none' | 'media' | 'inspector'>('none');

  // Media assets state (real backend)
  const [assets, setAssets] = useState<StudioMediaAsset[]>([]);
  const [assetsLoading, setAssetsLoading] = useState(false);
  const [mediaSearch, setMediaSearch] = useState('');
  const [uploadingLabel, setUploadingLabel] = useState<string | null>(null);
  const [uploadPercent, setUploadPercent] = useState(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const bootstrappedRef = useRef(false);

  // Project sync state
  const [projectRevision, setProjectRevision] = useState<number>(1);
  const [savingProject, setSavingProject] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(state.spec.name);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // Modals
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [codecsOpen, setCodecsOpen] = useState(false);
  const [scopesOpen, setScopesOpen] = useState(false);
  const [colorWheelsOpen, setColorWheelsOpen] = useState(false);
  const [trackingOpen, setTrackingOpen] = useState(false);
  const [mixerOpen, setMixerOpen] = useState(false);

  // Gallery bridge state
  const [galleryItems, setGalleryItems] = useState<GalleryItemDto[]>([]);
  const [galleryLoading, setGalleryLoading] = useState(false);
  const [gallerySearch, setGallerySearch] = useState('');
  const [importingGalleryPath, setImportingGalleryPath] = useState<string | null>(null);

  // Offline storage stats for Settings modal
  const [offlineStatus, setOfflineStatus] = useState<OfflineStorageStatus | null>(null);
  const [scopeConfig, setScopeConfig] = useState<VideoScopeConfig>(createDefaultVideoScopeConfig);

  // Export modal state
  const [exportFormat, setExportFormat] = useState<ExportFormatKey>('mp4_h265');
  const [exportRes, setExportRes] = useState<ExportResKey>('1080p');
  const [exportFps, setExportFps] = useState<ExportFpsKey>(30);
  const [renderJob, setRenderJob] = useState<RenderJobDto | null>(null);
  const [renderDownloadUrl, setRenderDownloadUrl] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [renderSubmitting, setRenderSubmitting] = useState(false);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const t = setTimeout(() => setToastMsg(null), 2600);
    return () => clearTimeout(t);
  }, [toastMsg]);

  const assetsById = useMemo(() => {
    const map: Record<string, StudioMediaAsset> = {};
    for (const a of assets) map[a.id] = a;
    return map;
  }, [assets]);

  const timelineAssetIds = useMemo(() => {
    const set = new Set<string>();
    for (const tr of sequence.tracks) {
      for (const c of tr.clips) {
        if (c.assetId) set.add(c.assetId);
      }
    }
    return set;
  }, [sequence.tracks]);

  // Selected clip & parent track
  const { selectedClip, selectedTrack } = useMemo(() => {
    const selId = state.selectedClipIds[0];
    if (!selId) return { selectedClip: null as StudioClipSpec | null, selectedTrack: null as StudioTrackSpec | null };
    for (const tr of sequence.tracks) {
      const found = tr.clips.find((c) => c.id === selId);
      if (found) return { selectedClip: found, selectedTrack: tr };
    }
    return { selectedClip: null as StudioClipSpec | null, selectedTrack: null as StudioTrackSpec | null };
  }, [sequence.tracks, state.selectedClipIds]);

  const aspectRatio = useMemo(
    () => detectAspectRatio(sequence.width, sequence.height),
    [sequence.width, sequence.height],
  );

  // Ensure project exists in backend SQLite
  const ensureBackendProject = useCallback(async (specToSave: StudioProjectSpec): Promise<void> => {
    const seq = getActiveSequence(specToSave);
    const ar = detectAspectRatio(seq.width, seq.height);
    const durationUs = getSequenceDurationUs(seq);
    try {
      const res = await fetch(`/api/studio/projects/${encodeURIComponent(specToSave.id)}`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: specToSave.name,
          width: seq.width,
          height: seq.height,
          fpsNum: seq.fps,
          fpsDen: 1,
          aspectRatio: ar,
          durationUs,
          projectJson: specToSave,
        }),
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data?.project?.revision) setProjectRevision(Number(data.project.revision));
        return;
      }
      if (res.status === 404) {
        const createRes = await fetch('/api/studio/projects', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: specToSave.id,
            title: specToSave.name,
            width: seq.width,
            height: seq.height,
            fpsNum: seq.fps,
            fpsDen: 1,
            aspectRatio: ar,
            durationUs,
            projectJson: specToSave,
          }),
        });
        if (createRes.ok) {
          const data = await createRes.json().catch(() => null);
          if (data?.project?.revision) setProjectRevision(Number(data.project.revision));
        }
      }
    } catch {
      // Offline / local fallback is handled silently
    }
  }, []);

  // Load real project & assets on mount (NEVER auto-load fake demo)
  const refreshAssets = useCallback(async (projectId?: string) => {
    setAssetsLoading(true);
    try {
      const res = await listStudioAssets(projectId ? { projectId } : {});
      if (res.assets.length > 0 || !projectId) {
        setAssets(res.assets);
      } else {
        // Also fetch global studio assets so previously imported files are visible
        const allRes = await listStudioAssets({});
        setAssets(allRes.assets);
      }
    } catch {
      // ignore if offline
    } finally {
      setAssetsLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function bootstrap() {
      let activeProjectId = store.getState().spec.id;
      if (!initialSpec) {
        try {
          if (initialProjectId) {
            const res = await fetch(`/api/studio/projects/${encodeURIComponent(initialProjectId)}`, {
              credentials: 'include',
            });
            if (res.ok) {
              const data = await res.json();
              const p = data?.project;
              if (!cancelled && p?.projectJson && Array.isArray(p.projectJson.sequences) && p.projectJson.sequences.length > 0 && !p.projectJson.isDemo) {
                store.setSpec(p.projectJson as StudioProjectSpec, true);
                setTitleDraft(p.projectJson.name || p.title || 'Novo Projeto');
                setProjectRevision(Number(p.revision || 1));
                activeProjectId = p.id;
              }
            }
          } else {
            const listRes = await fetch('/api/studio/projects?limit=10', { credentials: 'include' });
            if (listRes.ok) {
              const data = await listRes.json();
              const projects = Array.isArray(data?.projects) ? data.projects : [];
              const realProject = projects.find(
                (p: Record<string, unknown>) =>
                  p?.projectJson &&
                  typeof p.projectJson === 'object' &&
                  Array.isArray((p.projectJson as Record<string, unknown>).sequences) &&
                  ((p.projectJson as Record<string, unknown>).sequences as unknown[]).length > 0 &&
                  !(p.projectJson as Record<string, unknown>).isDemo,
              );
              if (!cancelled && realProject) {
                const loadedSpec = realProject.projectJson as StudioProjectSpec;
                store.setSpec(loadedSpec, true);
                setTitleDraft(loadedSpec.name || String(realProject.title || 'Novo Projeto'));
                setProjectRevision(Number(realProject.revision || 1));
                activeProjectId = String(realProject.id);
              }
            }
          }
        } catch {
          // start clean if backend unavailable
        }
      }
      if (!cancelled) {
        await ensureBackendProject(store.getState().spec);
        await refreshAssets(activeProjectId);
        bootstrappedRef.current = true;
      }
    }
    bootstrap();
    return () => {
      cancelled = true;
    };
  }, [initialProjectId, initialSpec, store, ensureBackendProject, refreshAssets]);

  // Autosave to IndexedDB + resilient backend SQLite sync on spec changes
  useEffect(() => {
    const timer = setTimeout(() => {
      saveProjectAutosave(state.spec).catch(() => {});
      if (bootstrappedRef.current) {
        ensureBackendProject(state.spec).catch(() => {});
      }
    }, 1200);
    return () => clearTimeout(timer);
  }, [state.spec, ensureBackendProject]);

  // Real-Time Playback RAF Loop
  useEffect(() => {
    if (!state.isPlaying) return;
    let rafId = 0;
    let lastTs = performance.now();

    const tick = (now: number) => {
      const dtMs = Math.min(100, Math.max(0, now - lastTs));
      lastTs = now;
      const cur = store.getState();
      if (!cur.isPlaying) return;

      const rate = cur.shuttleRate === 0 ? 1 : cur.shuttleRate;
      const seq = getActiveSequence(cur.spec);
      const maxDur = getSequenceDurationUs(seq);
      const nextUs = Math.max(0, cur.playheadUs + Math.round(dtMs * 1000 * rate));

      if (maxDur > 0 && nextUs >= maxDur && rate > 0) {
        store.setPlayheadUs(maxDur);
        store.setPlaying(false);
        return;
      }
      store.setPlayheadUs(nextUs);
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [state.isPlaying, store]);

  // Load offline storage stats when Settings modal opens
  useEffect(() => {
    if (!settingsOpen) return;
    getOfflineStorageStatus()
      .then((st) => setOfflineStatus(st))
      .catch(() => {});
  }, [settingsOpen]);

  // Load IMAGEX Gallery items when Gallery modal opens
  const fetchGalleryItems = useCallback(async (q: string) => {
    setGalleryLoading(true);
    try {
      const qs = new URLSearchParams({ limit: '60' });
      if (q.trim()) qs.set('q', q.trim());
      const res = await fetch(`/api/studio/media/gallery-items?${qs.toString()}`, {
        credentials: 'include',
      });
      if (res.ok) {
        const data = await res.json();
        setGalleryItems(Array.isArray(data?.items) ? data.items : []);
      }
    } catch {
      setGalleryItems([]);
    } finally {
      setGalleryLoading(false);
    }
  }, []);

  useEffect(() => {
    if (galleryOpen) fetchGalleryItems(gallerySearch);
  }, [galleryOpen, gallerySearch, fetchGalleryItems]);

  // Real chunked upload handler (snapshots live FileList synchronously before any await)
  const handleFileUpload = useCallback(
    async (files: FileList | File[] | null) => {
      const fileList = files ? Array.from(files) : [];
      if (fileList.length === 0) return;
      await ensureBackendProject(store.getState().spec);
      const projectId = store.getState().spec.id;

      for (const file of fileList) {
        setUploadingLabel(file.name);
        setUploadPercent(0);
        try {
          const completed = await uploadFileResumable(file, {
            projectId,
            onProgress: (p) => setUploadPercent(p.percent),
          });
          if (completed.asset) {
            setAssets((prev) => {
              const filtered = prev.filter((a) => a.id !== completed.asset!.id);
              return [completed.asset!, ...filtered];
            });
            showToast(
              lang === 'pt-BR'
                ? `${completed.asset.displayName || completed.asset.filename} importado`
                : `Imported ${completed.asset.displayName || completed.asset.filename}`,
            );
          } else {
            await refreshAssets(projectId);
          }
        } catch (err) {
          showToast(
            err instanceof Error
              ? err.message
              : lang === 'pt-BR'
                ? 'Erro ao importar arquivo'
                : 'Failed to import file',
          );
        }
      }
      setUploadingLabel(null);
      setUploadPercent(0);
    },
    [ensureBackendProject, store, refreshAssets, showToast, lang],
  );

  // Import from IMAGEX Gallery (read-only bridge)
  const handleImportGalleryItem = useCallback(
    async (item: GalleryItemDto) => {
      setImportingGalleryPath(item.rel_path);
      try {
        await ensureBackendProject(store.getState().spec);
        const res = await fetch('/api/studio/media/import-gallery', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            rel_path: item.rel_path,
            project_id: store.getState().spec.id,
          }),
        });
        if (res.ok) {
          await refreshAssets(store.getState().spec.id);
          showToast(`${item.filename} ${lang === 'pt-BR' ? 'adicionado à Mídia' : 'added to Media'}`);
        }
      } finally {
        setImportingGalleryPath(null);
      }
    },
    [ensureBackendProject, store, refreshAssets, showToast, lang],
  );

  // Add real media asset to timeline, select it, and jump playhead so preview shows IMMEDIATELY!
  const handleAddAssetToTimeline = useCallback(
    (asset: StudioMediaAsset) => {
      const seq = getActiveSequence(store.getState().spec);
      const targetKind = asset.mediaType === 'audio' ? 'audio' : 'video';
      let targetTrack = seq.tracks.find((tr) => tr.kind === targetKind && !tr.locked);

      if (!targetTrack) {
        store.addTrack(targetKind, targetKind === 'audio' ? 'A1 Voz' : 'V1 Vídeo');
        const nextSeq = getActiveSequence(store.getState().spec);
        targetTrack = nextSeq.tracks.find((tr) => tr.kind === targetKind && !tr.locked);
      }
      if (!targetTrack) return;

      // Place sequentially at the end of existing clips on this track
      let insertStartUs = 0;
      for (const c of targetTrack.clips) {
        const end = c.timelineStartUs + c.durationUs;
        if (end > insertStartUs) insertStartUs = end;
      }

      const defaultDurUs =
        asset.mediaType === 'image'
          ? 5 * US_PER_SEC
          : asset.durationUs && asset.durationUs > MIN_CLIP_DURATION_US
            ? asset.durationUs
            : 5 * US_PER_SEC;

      const clipId = generateStudioId('clip');
      const clipName = asset.displayName || asset.originalName || asset.filename;

      const newClip: StudioClipSpec = {
        id: clipId,
        name: clipName,
        clipKind: 'media',
        assetId: asset.id,
        timelineStartUs: insertStartUs,
        durationUs: defaultDurUs,
        sourceInUs: 0,
        sourceOutUs: defaultDurUs,
        sourceDurationUs: asset.durationUs && asset.durationUs > 0 ? asset.durationUs : defaultDurUs,
        speed: 1,
        transform: { ...DEFAULT_CLIP_TRANSFORM },
        opacity: 1,
        volume: 1,
        keyframes: [],
        adjustment: { ...DEFAULT_CLIP_ADJUSTMENT },
      };

      const ok = store.dispatchOps(
        [
          {
            op: 'clip_add',
            sequenceId: seq.id,
            trackId: targetTrack.id,
            clip: newClip,
          },
        ],
        `Add ${clipName}`,
      );

      if (ok) {
        store.selectClips([clipId], targetTrack.id);
        store.setPlayheadUs(insertStartUs);
        if (isMobile) setMobileSheet('none');
      }
    },
    [store, isMobile],
  );

  // Add real Text clip at playhead
  const handleAddTextClip = useCallback(
    (presetLabel: string, defaultText: string, fontSize: number) => {
      const seq = getActiveSequence(store.getState().spec);
      let textTrack = seq.tracks.find((tr) => tr.kind === 'text' && !tr.locked);
      if (!textTrack) {
        store.addTrack('text', 'T1 Texto');
        textTrack = getActiveSequence(store.getState().spec).tracks.find((tr) => tr.kind === 'text');
      }
      if (!textTrack) return;

      const startUs = store.getState().playheadUs;
      const clipId = generateStudioId('clip');
      const newClip: StudioClipSpec = {
        id: clipId,
        name: presetLabel,
        clipKind: 'text',
        timelineStartUs: startUs,
        durationUs: 4 * US_PER_SEC,
        sourceInUs: 0,
        sourceOutUs: 4 * US_PER_SEC,
        speed: 1,
        transform: { ...DEFAULT_CLIP_TRANSFORM },
        opacity: 1,
        volume: 1,
        keyframes: [],
        textStyle: {
          content: defaultText,
          fontFamily: 'Radio Canada Big',
          fontSize,
          color: '#EFF1F5',
          backgroundColor: 'rgba(24, 28, 31, 0.85)',
          align: 'center',
          bold: true,
        },
      };

      const ok = store.dispatchOps(
        [{ op: 'clip_add', sequenceId: seq.id, trackId: textTrack.id, clip: newClip }],
        `Add ${presetLabel}`,
      );
      if (ok) {
        store.selectClips([clipId], textTrack.id);
        setInspectorTab('video');
      }
    },
    [store],
  );

  // Aspect ratio switcher (16:9 | 9:16 | 1:1)
  const handleChangeAspectRatio = useCallback(
    (ratio: '16:9' | '9:16' | '1:1') => {
      const dims =
        ratio === '9:16'
          ? { width: 1080, height: 1920 }
          : ratio === '1:1'
            ? { width: 1080, height: 1080 }
            : { width: 1920, height: 1080 };
      store.dispatchOps(
        [
          {
            op: 'sequence_upsert',
            sequence: {
              ...sequence,
              width: dims.width,
              height: dims.height,
              updatedAt: new Date().toISOString(),
            },
            setActive: true,
          },
        ],
        `Aspect ratio ${ratio}`,
      );
    },
    [sequence, store],
  );

  // Patch selected clip helper
  const patchSelectedClip = useCallback(
    (patch: Partial<Omit<StudioClipSpec, 'id'>>, label: string) => {
      if (!selectedClip || !selectedTrack) return;
      store.dispatchOps(
        [
          {
            op: 'clip_update',
            sequenceId: sequence.id,
            trackId: selectedTrack.id,
            clipId: selectedClip.id,
            patch,
          },
        ],
        label,
      );
    },
    [selectedClip, selectedTrack, sequence.id, store],
  );

  // Split / Duplicate / Remove shortcuts for Cuts panel & Mobile
  const handleSplitSelected = useCallback(() => {
    const playheadUs = store.getState().playheadUs;
    const seq = getActiveSequence(store.getState().spec);
    let targetTrack = selectedTrack;
    let targetClip = selectedClip;
    if (
      !targetClip ||
      playheadUs <= targetClip.timelineStartUs + MIN_CLIP_DURATION_US ||
      playheadUs >= targetClip.timelineStartUs + targetClip.durationUs - MIN_CLIP_DURATION_US
    ) {
      targetTrack = null;
      targetClip = null;
      for (const tr of seq.tracks) {
        const found = tr.clips.find(
          (c) =>
            playheadUs > c.timelineStartUs + MIN_CLIP_DURATION_US &&
            playheadUs < c.timelineStartUs + c.durationUs - MIN_CLIP_DURATION_US,
        );
        if (found) {
          targetTrack = tr;
          targetClip = found;
          break;
        }
      }
    }
    if (!targetTrack || !targetClip) {
      showToast(lang === 'pt-BR' ? 'Posicione a agulha dentro de um clipe para dividir' : 'Move playhead inside a clip to split');
      return;
    }
    const newId = generateStudioId('clip');
    const ok = store.dispatchOps(
      [
        {
          op: 'clip_split',
          sequenceId: seq.id,
          trackId: targetTrack.id,
          clipId: targetClip.id,
          splitTimeUs: playheadUs,
          newClipId: newId,
        },
      ],
      'Split clip',
    );
    if (ok) {
      store.selectClips([newId], targetTrack.id);
      showToast(lang === 'pt-BR' ? 'Clipe dividido' : 'Clip split');
    }
  }, [selectedClip, selectedTrack, store, showToast, lang]);

  const handleDuplicateSelected = useCallback(() => {
    if (!selectedClip || !selectedTrack) return;
    const newId = generateStudioId('clip');
    const copy: StudioClipSpec = {
      ...selectedClip,
      id: newId,
      timelineStartUs: selectedClip.timelineStartUs + selectedClip.durationUs,
    };
    const ok = store.dispatchOps(
      [{ op: 'clip_add', sequenceId: sequence.id, trackId: selectedTrack.id, clip: copy }],
      'Duplicate clip',
    );
    if (ok) {
      store.selectClips([newId], selectedTrack.id);
      showToast(lang === 'pt-BR' ? 'Clipe duplicado' : 'Clip duplicated');
    }
  }, [selectedClip, selectedTrack, sequence.id, store, showToast, lang]);

  const handleRemoveSelected = useCallback(() => {
    if (!selectedClip || !selectedTrack) return;
    store.dispatchOps(
      [
        {
          op: 'clip_ripple_delete',
          sequenceId: sequence.id,
          trackId: selectedTrack.id,
          clipId: selectedClip.id,
          syncLockedTracks: false,
        },
      ],
      'Remove clip',
    );
    store.selectClips([], selectedTrack.id);
  }, [selectedClip, selectedTrack, sequence.id, store]);

  // Save project explicitly
  const handleSaveProject = useCallback(async () => {
    setSavingProject(true);
    try {
      await ensureBackendProject(store.getState().spec);
      await saveProjectAutosave(store.getState().spec);
      showToast(tStudio(lang, 'studio.header.saved'));
    } finally {
      setSavingProject(false);
    }
  }, [ensureBackendProject, store, showToast, lang]);

  // Commit title edit
  const handleCommitTitle = useCallback(() => {
    const clean = titleDraft.trim() || tStudio(lang, 'studio.header.newProjectTitle');
    setTitleDraft(clean);
    setEditingTitle(false);
    const cur = store.getState().spec;
    if (cur.name !== clean) {
      store.setSpec({ ...cur, name: clean, updatedAt: new Date().toISOString() }, false);
    }
  }, [titleDraft, lang, store]);

  // Real FFmpeg Export / Render flow
  const handleStartExport = useCallback(async () => {
    setRenderSubmitting(true);
    setRenderError(null);
    setRenderDownloadUrl(null);
    try {
      const currentSpec = store.getState().spec;
      await ensureBackendProject(currentSpec);

      const widthHeight =
        exportRes === '4K'
          ? aspectRatio === '9:16'
            ? { width: 2160, height: 3840 }
            : aspectRatio === '1:1'
              ? { width: 2160, height: 2160 }
              : { width: 3840, height: 2160 }
          : exportRes === '720p'
            ? aspectRatio === '9:16'
              ? { width: 720, height: 1280 }
              : aspectRatio === '1:1'
                ? { width: 720, height: 720 }
                : { width: 1280, height: 720 }
            : aspectRatio === '9:16'
              ? { width: 1080, height: 1920 }
              : aspectRatio === '1:1'
                ? { width: 1080, height: 1080 }
                : { width: 1920, height: 1080 };

      const codec =
        exportFormat === 'mp4_h265'
          ? 'hevc'
          : exportFormat === 'mov_prores'
            ? 'prores'
            : exportFormat === 'wav_audio'
              ? 'wav'
              : 'h264';

      const res = await fetch(`/api/studio/projects/${encodeURIComponent(currentSpec.id)}/render`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preset: {
            codec,
            width: widthHeight.width,
            height: widthHeight.height,
            fps: exportFps,
            crf: 20,
          },
          sync: false,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg =
          typeof data?.detail === 'string'
            ? data.detail
            : data?.detail?.message || `HTTP ${res.status}`;
        setRenderError(msg);
        return;
      }
      setRenderJob(data.job as RenderJobDto);
      if (data.downloadUrl) setRenderDownloadUrl(String(data.downloadUrl));
    } catch (err) {
      setRenderError(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setRenderSubmitting(false);
    }
  }, [store, ensureBackendProject, exportRes, aspectRatio, exportFormat, exportFps]);

  // Poll active render job
  useEffect(() => {
    if (!renderJob) return;
    if (
      renderJob.status === 'completed' ||
      renderJob.status === 'failed' ||
      renderJob.status === 'cancelled'
    ) {
      return;
    }
    const timer = setInterval(async () => {
      try {
        const res = await fetch(`/api/studio/render-jobs/${encodeURIComponent(renderJob.id)}`, {
          credentials: 'include',
        });
        if (!res.ok) return;
        const data = await res.json();
        if (data?.job) setRenderJob(data.job as RenderJobDto);
        if (data?.downloadUrl) setRenderDownloadUrl(String(data.downloadUrl));
      } catch {
        // ignore transient poll error
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [renderJob]);

  const handleCancelRender = useCallback(async () => {
    if (!renderJob) return;
    try {
      const res = await fetch(`/api/studio/render-jobs/${encodeURIComponent(renderJob.id)}/cancel`, {
        method: 'POST',
        credentials: 'include',
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.job) setRenderJob(data.job as RenderJobDto);
      }
    } catch {
      // ignore
    }
  }, [renderJob]);

  // Filtered assets for Media & Audio drawers
  const filteredAssets = useMemo(() => {
    const q = mediaSearch.trim().toLowerCase();
    return assets.filter((a) => {
      if (leftCategory === 'audio' && a.mediaType !== 'audio') return false;
      if (!q) return true;
      const name = (a.displayName || a.originalName || a.filename || '').toLowerCase();
      return name.includes(q) || (a.codec || '').toLowerCase().includes(q);
    });
  }, [assets, leftCategory, mediaSearch]);

  // AudioMixer strip mapping
  const mixerStrips = useMemo<AudioTrackStripState[]>(
    () =>
      sequence.tracks
        .filter((tr) => tr.kind === 'audio' || tr.kind === 'video')
        .map((tr) => ({
          trackId: tr.id,
          label: tr.name,
          gainDb: linearGainToDb(tr.volume ?? 1),
          pan: tr.pan ?? 0,
          muted: tr.muted,
          solo: tr.solo,
          peakDb: -60,
          rmsDb: -60,
          clipping: false,
        })),
    [sequence.tracks],
  );

  // Step frame helper
  const handleStepFrame = useCallback(
    (deltaFrames: number) => {
      const frameUs = Math.round(US_PER_SEC / Math.max(1, sequence.fps));
      store.setPlayheadUs(Math.max(0, state.playheadUs + deltaFrames * frameUs));
    },
    [sequence.fps, state.playheadUs, store],
  );

  // Reusable Media List Renderer (Desktop drawer + Mobile Media Sheet)
  const renderMediaDrawerContent = () => (
    <div className="flex flex-col gap-2.5 min-h-0 flex-1">
      {/* Header + Importar + Galeria */}
      <div className="flex items-center justify-between gap-1.5 shrink-0">
        <h2
          className="studio-font-display text-sm font-semibold truncate"
          style={{ color: 'var(--studio-on-surface)' }}
        >
          {leftCategory === 'audio'
            ? lang === 'pt-BR'
              ? 'Áudio & Música'
              : 'Audio & Music'
            : tStudio(lang, 'studio.mediabin.compactTitle')}
        </h2>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => setGalleryOpen(true)}
            title={tStudio(lang, 'studio.mediabin.galleryBtn')}
            className="studio-pebble-btn inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-semibold"
            style={{
              backgroundColor: 'var(--studio-surface-low)',
              color: 'var(--studio-on-surface-variant)',
            }}
          >
            <FolderOpen className="w-3.5 h-3.5" />
            <span>{tStudio(lang, 'studio.mediabin.galleryBtn')}</span>
          </button>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="studio-pebble-btn inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold shadow-sm"
            style={{
              backgroundColor: 'var(--studio-primary)',
              color: 'var(--studio-on-primary)',
            }}
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{tStudio(lang, 'studio.mediabin.importBtn')}</span>
          </button>
        </div>
      </div>

      {/* Search pill */}
      <div
        className="flex items-center rounded-full px-3 py-1.5 gap-2 shrink-0"
        style={{ backgroundColor: 'var(--studio-surface-low)' }}
      >
        <Search className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--studio-on-surface-variant)' }} />
        <input
          type="search"
          value={mediaSearch}
          onChange={(e) => setMediaSearch(e.target.value)}
          placeholder={tStudio(lang, 'studio.mediabin.searchPlaceholder')}
          className="w-full bg-transparent border-none p-0 text-xs focus:outline-none focus:ring-0"
          style={{ color: 'var(--studio-on-surface)' }}
        />
      </div>

      {/* Live Upload Progress Bar */}
      {uploadingLabel && (
        <div
          className="p-2 rounded-[12px] flex flex-col gap-1 shrink-0"
          style={{ backgroundColor: 'var(--studio-surface-low)' }}
        >
          <div className="flex items-center justify-between text-[11px]">
            <span className="truncate font-semibold" style={{ color: 'var(--studio-on-surface)' }}>
              {uploadingLabel}
            </span>
            <span className="studio-font-mono font-bold" style={{ color: 'var(--studio-primary)' }}>
              {uploadPercent}%
            </span>
          </div>
          <div
            className="h-1.5 rounded-full overflow-hidden"
            style={{ backgroundColor: 'var(--studio-surface-high)' }}
          >
            <div
              className="h-full rounded-full transition-all"
              style={{ width: `${uploadPercent}%`, backgroundColor: 'var(--studio-primary)' }}
            />
          </div>
        </div>
      )}

      {/* Vertical List of Clean Media Cards */}
      <div className="flex flex-col gap-2 overflow-y-auto flex-1 pr-0.5">
        {assetsLoading && assets.length === 0 ? (
          <div className="flex items-center justify-center py-8 gap-2 text-xs" style={{ color: 'var(--studio-on-surface-variant)' }}>
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>{lang === 'pt-BR' ? 'Carregando mídia...' : 'Loading media...'}</span>
          </div>
        ) : filteredAssets.length === 0 ? (
          <div
            className="p-4 rounded-[14px] border border-dashed flex flex-col items-center justify-center text-center gap-2 my-2"
            style={{
              borderColor: 'var(--studio-outline-variant)',
              backgroundColor: 'var(--studio-surface-low)',
            }}
          >
            <Upload className="w-5 h-5" style={{ color: 'var(--studio-primary)' }} />
            <p className="text-xs font-medium" style={{ color: 'var(--studio-on-surface-variant)' }}>
              {tStudio(lang, 'studio.mediabin.dropHint')}
            </p>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="studio-pebble-btn inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-xs font-semibold"
              style={{
                backgroundColor: 'var(--studio-primary)',
                color: 'var(--studio-on-primary)',
              }}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{tStudio(lang, 'studio.mediabin.importBtn')}</span>
            </button>
          </div>
        ) : (
          filteredAssets.map((asset) => {
            const inTimeline = timelineAssetIds.has(asset.id);
            const label = asset.displayName || asset.originalName || asset.filename;
            const thumb =
              asset.mediaType !== 'audio'
                ? asset.thumbnailUrl || `/api/studio/assets/${encodeURIComponent(asset.id)}/thumbnail`
                : null;
            const metaLine = inTimeline
              ? `${tStudio(lang, 'studio.mediabin.inTimeline')} · ${asset.height ? `${asset.height}p` : asset.mediaType.toUpperCase()}`
              : `${(asset.codec || asset.container || asset.mediaType).toUpperCase()}${asset.fps ? ` · ${Math.round(asset.fps)}fps` : ''}`;

            return (
              <div
                key={asset.id}
                className="p-1.5 rounded-[12px] flex items-center gap-2.5 transition-colors"
                style={{
                  backgroundColor: 'var(--studio-surface-low)',
                  boxShadow: inTimeline ? 'inset 0 0 0 1px var(--studio-primary)' : undefined,
                }}
              >
                {/* Thumbnail */}
                <div className="relative w-20 h-12 rounded-[8px] overflow-hidden bg-[#181C1F] shrink-0 flex items-center justify-center">
                  {thumb ? (
                    <img
                      src={thumb}
                      alt={label}
                      loading="lazy"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <Music className="w-5 h-5 text-[#B7C4FF]" />
                  )}
                  <span className="absolute bottom-0.5 right-0.5 px-1 rounded bg-[#181C1F]/85 text-[#EFF1F5] studio-font-mono text-[10px] font-bold">
                    {asset.mediaType === 'image' ? 'IMG' : formatDurationShort(asset.durationUs)}
                  </span>
                </div>

                {/* Info */}
                <div className="min-w-0 flex-1">
                  <p
                    className="text-xs font-semibold truncate"
                    title={label}
                    style={{ color: 'var(--studio-on-surface)' }}
                  >
                    {label}
                  </p>
                  <p
                    className="studio-font-mono text-[10px] font-bold truncate mt-0.5"
                    style={{
                      color: inTimeline ? 'var(--studio-primary)' : 'var(--studio-on-surface-variant)',
                    }}
                  >
                    {metaLine}
                  </p>
                </div>

                {/* Add (+) or Check button */}
                <button
                  type="button"
                  onClick={() => handleAddAssetToTimeline(asset)}
                  title={tStudio(lang, 'studio.mediabin.addToTimeline')}
                  aria-label={`${tStudio(lang, 'studio.mediabin.addToTimeline')}: ${label}`}
                  className="studio-pebble-btn inline-flex items-center justify-center w-7 h-7 rounded-full shadow-sm shrink-0"
                  style={{
                    backgroundColor: 'var(--studio-surface-lowest)',
                    color: 'var(--studio-primary)',
                  }}
                >
                  {inTimeline ? <CheckCircle2 className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
                </button>
              </div>
            );
          })
        )}

        {leftCategory === 'audio' && (
          <button
            type="button"
            onClick={() => store.addTrack('audio', `A${sequence.tracks.filter((tr) => tr.kind === 'audio').length + 1} Áudio`)}
            className="studio-pebble-btn mt-1 py-2 px-3 rounded-full border border-dashed text-xs font-semibold flex items-center justify-center gap-1.5"
            style={{
              borderColor: 'var(--studio-primary)',
              color: 'var(--studio-primary)',
            }}
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{lang === 'pt-BR' ? 'Nova faixa de áudio' : 'New audio track'}</span>
          </button>
        )}
      </div>
    </div>
  );

  // Reusable Contextual Right Inspector (Desktop & Mobile Sheet)
  const renderInspectorContent = () => {
    if (!selectedClip || !selectedTrack) {
      const firstClipEntry = (() => {
        for (const tr of sequence.tracks) {
          if (tr.clips.length > 0) return { clip: tr.clips[0], trackId: tr.id };
        }
        return null;
      })();

      return (
        <div className="flex-1 flex flex-col items-center justify-center text-center px-4 py-8 gap-2.5">
          <div
            className="w-10 h-10 rounded-full flex items-center justify-center"
            style={{
              backgroundColor: 'var(--studio-surface-low)',
              color: 'var(--studio-primary)',
            }}
          >
            <Sliders className="w-4 h-4" />
          </div>
          <p className="text-xs font-semibold" style={{ color: 'var(--studio-on-surface)' }}>
            {tStudio(lang, 'studio.inspector.emptyTitle')}
          </p>
          <p className="text-[11px] leading-relaxed" style={{ color: 'var(--studio-on-surface-variant)' }}>
            {tStudio(lang, 'studio.inspector.emptySubtitle')}
          </p>
          {firstClipEntry && (
            <button
              type="button"
              onClick={() => store.selectClips([firstClipEntry.clip.id], firstClipEntry.trackId)}
              className="studio-pebble-btn mt-1 px-3 py-1.5 rounded-full text-xs font-semibold"
              style={{
                backgroundColor: 'var(--studio-primary)',
                color: 'var(--studio-on-primary)',
              }}
            >
              {tStudio(lang, 'studio.inspector.selectFirstClip')}
            </button>
          )}
        </div>
      );
    }

    const adj = selectedClip.adjustment ?? DEFAULT_CLIP_ADJUSTMENT;
    const stabLevel = !selectedClip.stabilize?.enabled
      ? 'off'
      : (selectedClip.stabilize.smoothing ?? 10) >= 20
        ? 'strong'
        : 'smooth';

    return (
      <div className="flex flex-col gap-3 min-h-0 flex-1 overflow-y-auto">
        {/* Selected Clip Header */}
        <div
          className="flex items-center justify-between gap-2 pb-2 border-b shrink-0"
          style={{ borderColor: 'var(--studio-outline-variant)' }}
        >
          <div className="min-w-0">
            <p className="text-[11px] font-semibold truncate" style={{ color: 'var(--studio-primary)' }}>
              {tStudio(lang, 'studio.inspector.selectedClip')}
            </p>
            <h2
              className="studio-font-display text-sm font-semibold truncate"
              style={{ color: 'var(--studio-on-surface)' }}
            >
              {selectedClip.name}
            </h2>
          </div>
          <span
            className="px-2 py-0.5 rounded-full studio-font-mono text-[11px] font-bold shrink-0"
            style={{
              backgroundColor: 'var(--studio-surface-low)',
              color: 'var(--studio-on-surface-variant)',
            }}
          >
            {formatDurationShort(selectedClip.durationUs)}
          </span>
        </div>

        {/* 3 Horizontal Pill Tabs: Vídeo | Cor | Áudio */}
        <div
          className="grid grid-cols-3 gap-1 p-1 rounded-full shrink-0"
          style={{ backgroundColor: 'var(--studio-surface-low)' }}
          role="tablist"
        >
          {(
            [
              ['video', tStudio(lang, 'studio.inspector.tabVideo')],
              ['color', tStudio(lang, 'studio.inspector.tabColor')],
              ['audio', tStudio(lang, 'studio.inspector.tabAudio')],
            ] as const
          ).map(([key, label]) => {
            const active = inspectorTab === key;
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setInspectorTab(key)}
                className="studio-pebble-btn px-2 py-1 rounded-full text-[11px] font-semibold text-center"
                style={{
                  backgroundColor: active ? 'var(--studio-primary)' : 'transparent',
                  color: active ? 'var(--studio-on-primary)' : 'var(--studio-on-surface-variant)',
                }}
              >
                {label}
              </button>
            );
          })}
        </div>

        {/* Tab 1: Vídeo */}
        {inspectorTab === 'video' && (
          <>
            {/* Live Text Editor if text clip */}
            {selectedClip.clipKind === 'text' && (
              <div
                className="p-2.5 rounded-[14px] flex flex-col gap-2"
                style={{ backgroundColor: 'var(--studio-surface-low)' }}
              >
                <span className="text-xs font-semibold" style={{ color: 'var(--studio-on-surface)' }}>
                  {lang === 'pt-BR' ? 'Texto exibido' : 'Display text'}
                </span>
                <input
                  type="text"
                  value={selectedClip.textStyle?.content ?? selectedClip.name}
                  onChange={(e) =>
                    patchSelectedClip(
                      {
                        name: e.target.value || 'Texto',
                        textStyle: {
                          fontFamily: 'Radio Canada Big',
                          fontSize: 18,
                          color: '#EFF1F5',
                          backgroundColor: 'rgba(24, 28, 31, 0.85)',
                          align: 'center',
                          bold: true,
                          ...selectedClip.textStyle,
                          content: e.target.value,
                        },
                      },
                      'Edit text',
                    )
                  }
                  className="w-full rounded-[8px] px-2.5 py-1.5 text-xs border"
                  style={{
                    backgroundColor: 'var(--studio-surface-lowest)',
                    borderColor: 'var(--studio-outline-variant)',
                    color: 'var(--studio-on-surface)',
                  }}
                />
              </div>
            )}

            {/* Enquadramento & Ritmo Card */}
            <div
              className="p-3 rounded-[14px] flex flex-col gap-3"
              style={{ backgroundColor: 'var(--studio-surface-low)' }}
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold" style={{ color: 'var(--studio-on-surface)' }}>
                  {tStudio(lang, 'studio.inspector.framingTitle')}
                </span>
              </div>

              {/* Escala 10% - 300% */}
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span style={{ color: 'var(--studio-on-surface-variant)' }}>
                    {tStudio(lang, 'studio.inspector.scale')}
                  </span>
                  <span className="studio-font-mono font-bold" style={{ color: 'var(--studio-on-surface)' }}>
                    {Math.round((selectedClip.transform?.scaleX ?? 1) * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={10}
                  max={300}
                  value={Math.round((selectedClip.transform?.scaleX ?? 1) * 100)}
                  onChange={(e) => {
                    const s = Number(e.target.value) / 100;
                    patchSelectedClip(
                      { transform: { ...selectedClip.transform, scaleX: s, scaleY: s } },
                      'Scale clip',
                    );
                  }}
                  aria-label={tStudio(lang, 'studio.inspector.scale')}
                  className="studio-slider w-full"
                />
              </div>

              {/* Velocidade 0.25x - 4.0x */}
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span style={{ color: 'var(--studio-on-surface-variant)' }}>
                    {tStudio(lang, 'studio.inspector.speed')}
                  </span>
                  <span className="studio-font-mono font-bold" style={{ color: 'var(--studio-primary)' }}>
                    {(selectedClip.speed ?? 1).toFixed(2)}x
                  </span>
                </div>
                <input
                  type="range"
                  min={25}
                  max={400}
                  step={5}
                  value={Math.round((selectedClip.speed ?? 1) * 100)}
                  onChange={(e) =>
                    patchSelectedClip({ speed: Number(e.target.value) / 100 }, 'Speed clip')
                  }
                  aria-label={tStudio(lang, 'studio.inspector.speed')}
                  className="studio-slider w-full"
                />
              </div>

              {/* Opacidade 0% - 100% */}
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span style={{ color: 'var(--studio-on-surface-variant)' }}>
                    {tStudio(lang, 'studio.inspector.opacity')}
                  </span>
                  <span className="studio-font-mono font-bold" style={{ color: 'var(--studio-on-surface)' }}>
                    {Math.round((selectedClip.opacity ?? 1) * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={Math.round((selectedClip.opacity ?? 1) * 100)}
                  onChange={(e) =>
                    patchSelectedClip({ opacity: Number(e.target.value) / 100 }, 'Opacity clip')
                  }
                  aria-label={tStudio(lang, 'studio.inspector.opacity')}
                  className="studio-slider w-full"
                />
              </div>

              {/* Estabilização selector */}
              <div className="flex flex-col gap-1.5 pt-1">
                <span className="text-[11px] font-semibold" style={{ color: 'var(--studio-on-surface)' }}>
                  {tStudio(lang, 'studio.inspector.stabilization')}
                </span>
                <div className="grid grid-cols-3 gap-1">
                  {(
                    [
                      ['off', tStudio(lang, 'studio.inspector.stabOff'), false, 0],
                      ['smooth', tStudio(lang, 'studio.inspector.stabSmooth'), true, 12],
                      ['strong', tStudio(lang, 'studio.inspector.stabStrong'), true, 26],
                    ] as const
                  ).map(([key, lbl, enabled, smoothing]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() =>
                        patchSelectedClip(
                          { stabilize: { ...selectedClip.stabilize, enabled, smoothing } },
                          `Stabilize ${key}`,
                        )
                      }
                      className="studio-pebble-btn py-1 rounded-full text-[11px] font-semibold"
                      style={{
                        backgroundColor:
                          stabLevel === key ? 'var(--studio-surface-variant)' : 'var(--studio-surface-lowest)',
                        color: stabLevel === key ? 'var(--studio-primary)' : 'var(--studio-on-surface-variant)',
                      }}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>

              <button
                type="button"
                onClick={() => setTrackingOpen(true)}
                className="studio-pebble-btn w-full py-1.5 rounded-full text-xs font-semibold flex items-center justify-center gap-1.5 border"
                style={{
                  backgroundColor: 'var(--studio-surface-lowest)',
                  borderColor: 'var(--studio-outline-variant)',
                  color: 'var(--studio-primary)',
                }}
              >
                <Crosshair className="w-3.5 h-3.5" />
                <span>{tStudio(lang, 'studio.inspector.openTracking')}</span>
              </button>
            </div>
          </>
        )}

        {/* Tab 2: Cor */}
        {inspectorTab === 'color' && (
          <div
            className="p-3 rounded-[14px] flex flex-col gap-3"
            style={{ backgroundColor: 'var(--studio-surface-low)' }}
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold" style={{ color: 'var(--studio-on-surface)' }}>
                {tStudio(lang, 'studio.inspector.colorTitle')}
              </span>
              <button
                type="button"
                onClick={() => setScopesOpen(true)}
                className="text-[11px] font-semibold hover:underline"
                style={{ color: 'var(--studio-primary)' }}
              >
                {tStudio(lang, 'studio.inspector.openScopes')}
              </button>
            </div>

            {/* LUT .cube selector */}
            <select
              aria-label="Selecionar LUT"
              value={adj.lutId ?? ''}
              onChange={(e) =>
                patchSelectedClip(
                  { adjustment: { ...adj, lutId: e.target.value || null } },
                  'Select LUT',
                )
              }
              className="w-full rounded-[8px] border px-2.5 py-1.5 text-xs"
              style={{
                backgroundColor: 'var(--studio-surface-lowest)',
                borderColor: 'var(--studio-outline-variant)',
                color: 'var(--studio-on-surface)',
              }}
            >
              <option value="">{lang === 'pt-BR' ? 'Nenhum LUT (.cube)' : 'No LUT (.cube)'}</option>
              <option value="Cine_SP_Dusk_v2.cube">Cine_SP_Dusk_v2.cube</option>
              <option value="Daylight_Natural_P3.cube">Daylight_Natural_P3.cube</option>
              <option value="Kodak_2383_Rec709.cube">Kodak_2383_Rec709.cube</option>
              <option value="Mono_Classic_BW.cube">Mono_Classic_BW.cube</option>
            </select>

            {/* Exposição */}
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between text-[11px]">
                <span style={{ color: 'var(--studio-on-surface-variant)' }}>
                  {tStudio(lang, 'studio.inspector.exposure')}
                </span>
                <span className="studio-font-mono font-bold" style={{ color: 'var(--studio-on-surface)' }}>
                  {(adj.exposure ?? 0) >= 0 ? '+' : ''}
                  {(adj.exposure ?? 0).toFixed(2)}
                </span>
              </div>
              <input
                type="range"
                min={-200}
                max={200}
                value={Math.round((adj.exposure ?? 0) * 100)}
                onChange={(e) =>
                  patchSelectedClip(
                    { adjustment: { ...adj, exposure: Number(e.target.value) / 100 } },
                    'Exposure',
                  )
                }
                aria-label={tStudio(lang, 'studio.inspector.exposure')}
                className="studio-slider w-full"
              />
            </div>

            {/* Contraste */}
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between text-[11px]">
                <span style={{ color: 'var(--studio-on-surface-variant)' }}>
                  {tStudio(lang, 'studio.inspector.contrast')}
                </span>
                <span className="studio-font-mono font-bold" style={{ color: 'var(--studio-on-surface)' }}>
                  {Math.round(adj.contrast ?? 0) >= 0 ? '+' : ''}
                  {Math.round(adj.contrast ?? 0)}%
                </span>
              </div>
              <input
                type="range"
                min={-100}
                max={100}
                value={Math.round(adj.contrast ?? 0)}
                onChange={(e) =>
                  patchSelectedClip(
                    { adjustment: { ...adj, contrast: Number(e.target.value) } },
                    'Contrast',
                  )
                }
                aria-label={tStudio(lang, 'studio.inspector.contrast')}
                className="studio-slider w-full"
              />
            </div>

            {/* Saturação */}
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between text-[11px]">
                <span style={{ color: 'var(--studio-on-surface-variant)' }}>
                  {tStudio(lang, 'studio.inspector.saturation')}
                </span>
                <span className="studio-font-mono font-bold" style={{ color: 'var(--studio-on-surface)' }}>
                  {Math.round(adj.saturation ?? 0) >= 0 ? '+' : ''}
                  {Math.round(adj.saturation ?? 0)}%
                </span>
              </div>
              <input
                type="range"
                min={-100}
                max={100}
                value={Math.round(adj.saturation ?? 0)}
                onChange={(e) =>
                  patchSelectedClip(
                    { adjustment: { ...adj, saturation: Number(e.target.value) } },
                    'Saturation',
                  )
                }
                aria-label={tStudio(lang, 'studio.inspector.saturation')}
                className="studio-slider w-full"
              />
            </div>

            {/* Temperatura */}
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between text-[11px]">
                <span style={{ color: 'var(--studio-on-surface-variant)' }}>
                  {tStudio(lang, 'studio.inspector.temperature')}
                </span>
                <span className="studio-font-mono font-bold" style={{ color: 'var(--studio-on-surface)' }}>
                  {Math.round(adj.temperature ?? 0) >= 0 ? '+' : ''}
                  {Math.round(adj.temperature ?? 0)}
                </span>
              </div>
              <input
                type="range"
                min={-100}
                max={100}
                value={Math.round(adj.temperature ?? 0)}
                onChange={(e) =>
                  patchSelectedClip(
                    { adjustment: { ...adj, temperature: Number(e.target.value) } },
                    'Temperature',
                  )
                }
                aria-label={tStudio(lang, 'studio.inspector.temperature')}
                className="studio-slider w-full"
              />
            </div>

            <button
              type="button"
              onClick={() => setColorWheelsOpen(true)}
              className="studio-pebble-btn w-full py-1.5 rounded-full text-xs font-semibold flex items-center justify-center gap-1.5 border"
              style={{
                backgroundColor: 'var(--studio-surface-lowest)',
                borderColor: 'var(--studio-outline-variant)',
                color: 'var(--studio-primary)',
              }}
            >
              <Palette className="w-3.5 h-3.5" />
              <span>{tStudio(lang, 'studio.inspector.openColorWheels')}</span>
            </button>
          </div>
        )}

        {/* Tab 3: Áudio */}
        {inspectorTab === 'audio' && (
          <div
            className="p-3 rounded-[14px] flex flex-col gap-3"
            style={{ backgroundColor: 'var(--studio-surface-low)' }}
          >
            <span className="text-xs font-semibold" style={{ color: 'var(--studio-on-surface)' }}>
              {tStudio(lang, 'studio.inspector.audioTitle')}
            </span>

            {/* Volume dB */}
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between text-[11px]">
                <span style={{ color: 'var(--studio-on-surface-variant)' }}>
                  {tStudio(lang, 'studio.inspector.volume')}
                </span>
                <span className="studio-font-mono font-bold" style={{ color: 'var(--studio-on-surface)' }}>
                  {linearGainToDb(selectedClip.volume).toFixed(1)} dB
                </span>
              </div>
              <input
                type="range"
                min={-60}
                max={6}
                step={0.5}
                value={linearGainToDb(selectedClip.volume)}
                onChange={(e) =>
                  patchSelectedClip({ volume: dbToLinearGain(Number(e.target.value)) }, 'Clip volume')
                }
                aria-label={tStudio(lang, 'studio.inspector.volume')}
                className="studio-slider w-full"
              />
            </div>

            {/* Track Pan */}
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between text-[11px]">
                <span style={{ color: 'var(--studio-on-surface-variant)' }}>
                  {tStudio(lang, 'studio.inspector.pan')}
                </span>
                <span className="studio-font-mono font-bold" style={{ color: 'var(--studio-on-surface)' }}>
                  {Math.round((selectedTrack.pan ?? 0) * 100)}%
                </span>
              </div>
              <input
                type="range"
                min={-100}
                max={100}
                value={Math.round((selectedTrack.pan ?? 0) * 100)}
                onChange={(e) =>
                  store.dispatchOps(
                    [
                      {
                        op: 'track_update',
                        sequenceId: sequence.id,
                        trackId: selectedTrack.id,
                        patch: { pan: Number(e.target.value) / 100 },
                      },
                    ],
                    'Track pan',
                  )
                }
                aria-label={tStudio(lang, 'studio.inspector.pan')}
                className="studio-slider w-full"
              />
            </div>

            {/* Mudo & Solo */}
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() =>
                  store.dispatchOps(
                    [
                      {
                        op: 'track_update',
                        sequenceId: sequence.id,
                        trackId: selectedTrack.id,
                        patch: { muted: !selectedTrack.muted },
                      },
                    ],
                    'Toggle mute',
                  )
                }
                className="studio-pebble-btn py-1.5 rounded-full text-xs font-semibold flex items-center justify-center gap-1.5"
                style={{
                  backgroundColor: selectedTrack.muted
                    ? 'var(--studio-secondary-container)'
                    : 'var(--studio-surface-lowest)',
                  color: selectedTrack.muted ? '#FFFFFF' : 'var(--studio-on-surface)',
                }}
              >
                {selectedTrack.muted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
                <span>{tStudio(lang, 'studio.inspector.mute')}</span>
              </button>

              <button
                type="button"
                onClick={() =>
                  store.dispatchOps(
                    [
                      {
                        op: 'track_update',
                        sequenceId: sequence.id,
                        trackId: selectedTrack.id,
                        patch: { solo: !selectedTrack.solo },
                      },
                    ],
                    'Toggle solo',
                  )
                }
                className="studio-pebble-btn py-1.5 rounded-full text-xs font-semibold"
                style={{
                  backgroundColor: selectedTrack.solo
                    ? 'var(--studio-primary)'
                    : 'var(--studio-surface-lowest)',
                  color: selectedTrack.solo ? 'var(--studio-on-primary)' : 'var(--studio-on-surface)',
                }}
              >
                {tStudio(lang, 'studio.inspector.solo')}
              </button>
            </div>

            <button
              type="button"
              onClick={() => setMixerOpen(true)}
              className="studio-pebble-btn w-full py-1.5 rounded-full text-xs font-semibold flex items-center justify-center gap-1.5 border"
              style={{
                backgroundColor: 'var(--studio-surface-lowest)',
                borderColor: 'var(--studio-outline-variant)',
                color: 'var(--studio-primary)',
              }}
            >
              <Activity className="w-3.5 h-3.5" />
              <span>{tStudio(lang, 'studio.inspector.openMixer')}</span>
            </button>
          </div>
        )}
      </div>
    );
  };

  // Left Drawer contextual panel for Desktop
  const renderDesktopLeftDrawer = () => {
    if (leftCategory === 'media' || leftCategory === 'audio') {
      return renderMediaDrawerContent();
    }

    if (leftCategory === 'text') {
      return (
        <div className="flex flex-col gap-2.5 flex-1 overflow-y-auto">
          <h2 className="studio-font-display text-sm font-semibold" style={{ color: 'var(--studio-on-surface)' }}>
            {lang === 'pt-BR' ? 'Textos & Legendas' : 'Text & Captions'}
          </h2>
          {(
            [
              [lang === 'pt-BR' ? 'Título Central' : 'Center Title', lang === 'pt-BR' ? 'Seu Título Aqui' : 'Your Title Here', 26],
              [lang === 'pt-BR' ? 'Legenda Inferior' : 'Lower Third', 'Av. Paulista · 18h42', 16],
              [lang === 'pt-BR' ? 'Rótulo Minimal' : 'Minimal Label', 'IMAGEX Studio', 14],
            ] as const
          ).map(([title, sample, size]) => (
            <button
              key={title}
              type="button"
              onClick={() => handleAddTextClip(title, sample, size)}
              className="studio-pebble-btn p-3 rounded-[14px] text-left flex items-center justify-between gap-2"
              style={{ backgroundColor: 'var(--studio-surface-low)' }}
            >
              <div className="min-w-0">
                <p className="text-xs font-semibold truncate" style={{ color: 'var(--studio-on-surface)' }}>
                  {title}
                </p>
                <p className="text-[11px] truncate mt-0.5" style={{ color: 'var(--studio-on-surface-variant)' }}>
                  {sample}
                </p>
              </div>
              <span
                className="w-7 h-7 rounded-full flex items-center justify-center shrink-0"
                style={{ backgroundColor: 'var(--studio-surface-lowest)', color: 'var(--studio-primary)' }}
              >
                <Plus className="w-4 h-4" />
              </span>
            </button>
          ))}
        </div>
      );
    }

    if (leftCategory === 'cuts') {
      return (
        <div className="flex flex-col gap-2.5 flex-1 overflow-y-auto">
          <h2 className="studio-font-display text-sm font-semibold" style={{ color: 'var(--studio-on-surface)' }}>
            {lang === 'pt-BR' ? 'Cortes & Ritmo' : 'Cuts & Pacing'}
          </h2>
          <button
            type="button"
            onClick={handleSplitSelected}
            className="studio-pebble-btn p-2.5 rounded-[12px] flex items-center gap-2.5 text-xs font-semibold"
            style={{ backgroundColor: 'var(--studio-surface-low)', color: 'var(--studio-on-surface)' }}
          >
            <Scissors className="w-4 h-4" style={{ color: 'var(--studio-primary)' }} />
            <span>{lang === 'pt-BR' ? 'Dividir no Playhead (B)' : 'Split at Playhead (B)'}</span>
          </button>
          <button
            type="button"
            onClick={handleDuplicateSelected}
            disabled={!selectedClip}
            className="studio-pebble-btn p-2.5 rounded-[12px] flex items-center gap-2.5 text-xs font-semibold disabled:opacity-45"
            style={{ backgroundColor: 'var(--studio-surface-low)', color: 'var(--studio-on-surface)' }}
          >
            <Copy className="w-4 h-4" style={{ color: 'var(--studio-primary)' }} />
            <span>{lang === 'pt-BR' ? 'Duplicar Clipe' : 'Duplicate Clip'}</span>
          </button>
          <button
            type="button"
            onClick={handleRemoveSelected}
            disabled={!selectedClip}
            className="studio-pebble-btn p-2.5 rounded-[12px] flex items-center gap-2.5 text-xs font-semibold disabled:opacity-45"
            style={{ backgroundColor: 'var(--studio-surface-low)', color: 'var(--studio-secondary)' }}
          >
            <Trash2 className="w-4 h-4" />
            <span>{lang === 'pt-BR' ? 'Remover Clipe' : 'Remove Clip'}</span>
          </button>

          <div
            className="p-2.5 rounded-[12px] flex flex-col gap-2 mt-1"
            style={{ backgroundColor: 'var(--studio-surface-low)' }}
          >
            <span className="text-[11px] font-semibold" style={{ color: 'var(--studio-on-surface-variant)' }}>
              {tStudio(lang, 'studio.s3.panelTitle')}
            </span>
            <div className="grid grid-cols-4 gap-1">
              {[0.5, 1, 1.5, 2].map((spd) => (
                <button
                  key={spd}
                  type="button"
                  disabled={!selectedClip}
                  onClick={() => patchSelectedClip({ speed: spd }, `Speed ${spd}x`)}
                  className="studio-pebble-btn py-1 rounded-full studio-font-mono text-[11px] font-bold disabled:opacity-40"
                  style={{
                    backgroundColor:
                      selectedClip?.speed === spd ? 'var(--studio-primary)' : 'var(--studio-surface-lowest)',
                    color:
                      selectedClip?.speed === spd ? 'var(--studio-on-primary)' : 'var(--studio-on-surface)',
                  }}
                >
                  {spd}x
                </button>
              ))}
            </div>
          </div>
        </div>
      );
    }

    if (leftCategory === 'filters') {
      return (
        <div className="flex flex-col gap-2 flex-1 overflow-y-auto">
          <h2 className="studio-font-display text-sm font-semibold" style={{ color: 'var(--studio-on-surface)' }}>
            {lang === 'pt-BR' ? 'Filtros & LUTs' : 'Filters & LUTs'}
          </h2>
          {FILTER_PRESETS.map((preset) => {
            const active = (selectedClip?.adjustment?.lutId ?? null) === preset.lutId;
            return (
              <button
                key={preset.id}
                type="button"
                disabled={!selectedClip}
                onClick={() =>
                  patchSelectedClip(
                    {
                      adjustment: {
                        ...(selectedClip?.adjustment ?? DEFAULT_CLIP_ADJUSTMENT),
                        lutId: preset.lutId,
                        exposure: preset.exposure,
                        contrast: preset.contrast,
                        saturation: preset.saturation,
                        temperature: preset.temperature,
                      },
                    },
                    `Filter ${preset.label}`,
                  )
                }
                className="studio-pebble-btn p-2.5 rounded-[12px] flex items-center justify-between text-xs font-semibold disabled:opacity-45"
                style={{
                  backgroundColor: active ? 'var(--studio-surface-variant)' : 'var(--studio-surface-low)',
                  color: active ? 'var(--studio-primary)' : 'var(--studio-on-surface)',
                }}
              >
                <span>{preset.label}</span>
                {active && <Check className="w-3.5 h-3.5" />}
              </button>
            );
          })}
        </div>
      );
    }

    // Effects
    return (
      <div className="flex flex-col gap-2 flex-1 overflow-y-auto">
        <h2 className="studio-font-display text-sm font-semibold" style={{ color: 'var(--studio-on-surface)' }}>
          {lang === 'pt-BR' ? 'Ajustes & Efeitos' : 'Adjustments & Effects'}
        </h2>
        {(
          [
            [
              lang === 'pt-BR' ? 'Alto Contraste' : 'High Contrast',
              () =>
                patchSelectedClip(
                  { adjustment: { ...(selectedClip?.adjustment ?? DEFAULT_CLIP_ADJUSTMENT), contrast: 28, saturation: 12 } },
                  'High Contrast',
                ),
            ],
            [
              lang === 'pt-BR' ? 'Zoom Sutil (115%)' : 'Subtle Zoom (115%)',
              () =>
                patchSelectedClip(
                  { transform: { ...(selectedClip?.transform ?? DEFAULT_CLIP_TRANSFORM), scaleX: 1.15, scaleY: 1.15 } },
                  'Subtle Zoom',
                ),
            ],
            [
              lang === 'pt-BR' ? 'Transparência 80%' : 'Opacity 80%',
              () => patchSelectedClip({ opacity: 0.8 }, 'Opacity 80%'),
            ],
            [
              lang === 'pt-BR' ? 'Estabilização Suave' : 'Smooth Stabilize',
              () => patchSelectedClip({ stabilize: { enabled: true, smoothing: 12 } }, 'Smooth Stabilize'),
            ],
            [
              lang === 'pt-BR' ? 'Resetar Ajustes' : 'Reset Adjustments',
              () =>
                patchSelectedClip(
                  {
                    transform: { ...DEFAULT_CLIP_TRANSFORM },
                    opacity: 1,
                    speed: 1,
                    adjustment: { ...DEFAULT_CLIP_ADJUSTMENT },
                    stabilize: { enabled: false, smoothing: 0 },
                  },
                  'Reset clip',
                ),
            ],
          ] as const
        ).map(([label, handler]) => (
          <button
            key={label}
            type="button"
            disabled={!selectedClip}
            onClick={handler}
            className="studio-pebble-btn p-2.5 rounded-[12px] text-left text-xs font-semibold disabled:opacity-45"
            style={{ backgroundColor: 'var(--studio-surface-low)', color: 'var(--studio-on-surface)' }}
          >
            {label}
          </button>
        ))}
      </div>
    );
  };

  // Hidden file input shared by Desktop & Mobile
  const hiddenFileInput = (
    <input
      ref={fileInputRef}
      type="file"
      multiple
      accept="video/*,image/*,audio/*"
      className="hidden"
      onChange={(e) => {
        const selected = Array.from(e.target.files ?? []);
        e.target.value = '';
        if (selected.length > 0) {
          void handleFileUpload(selected);
        }
      }}
    />
  );

  // ============================================================================
  // SHARED MODALS (Settings, Export, IMAGEX Gallery, Deep Sprint 3 Panels)
  // ============================================================================
  const renderModals = () => (
    <>
      {/* 1. Ajustes & Desempenho Modal (`imagex_studio_ajustes/code.html`) */}
      {settingsOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
          onClick={() => setSettingsOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={tStudio(lang, 'studio.settings.title')}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-[20px] p-5 shadow-2xl border flex flex-col gap-4 max-h-[90vh] overflow-y-auto"
            style={{
              backgroundColor: 'var(--studio-surface)',
              borderColor: 'var(--studio-outline-variant)',
            }}
          >
            <div className="flex items-center justify-between">
              <h2 className="studio-font-display text-base font-bold" style={{ color: 'var(--studio-on-surface)' }}>
                {tStudio(lang, 'studio.settings.title')}
              </h2>
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                className="w-8 h-8 rounded-full flex items-center justify-center"
                style={{ backgroundColor: 'var(--studio-surface-low)', color: 'var(--studio-on-surface-variant)' }}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Aparência do Estúdio */}
            <section
              className="rounded-[16px] p-4 shadow-sm flex flex-col gap-3"
              style={{ backgroundColor: 'var(--studio-surface-lowest)' }}
            >
              <h3 className="text-xs font-semibold" style={{ color: 'var(--studio-on-surface)' }}>
                {tStudio(lang, 'studio.theme.appearance')}
              </h3>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setExplicitTheme('light')}
                  className="studio-pebble-btn py-2 rounded-full text-xs font-semibold"
                  style={{
                    backgroundColor: theme === 'light' ? 'var(--studio-primary)' : 'var(--studio-surface-low)',
                    color: theme === 'light' ? 'var(--studio-on-primary)' : 'var(--studio-on-surface)',
                  }}
                >
                  {tStudio(lang, 'studio.theme.light')}
                </button>
                <button
                  type="button"
                  onClick={() => setExplicitTheme('dark')}
                  className="studio-pebble-btn py-2 rounded-full text-xs font-semibold"
                  style={{
                    backgroundColor: theme === 'dark' ? 'var(--studio-primary)' : 'var(--studio-surface-low)',
                    color: theme === 'dark' ? 'var(--studio-on-primary)' : 'var(--studio-on-surface)',
                  }}
                >
                  {tStudio(lang, 'studio.theme.dark')}
                </button>
              </div>
            </section>

            {/* Perfil de Desempenho */}
            <section
              className="rounded-[16px] p-4 shadow-sm flex flex-col gap-3"
              style={{ backgroundColor: 'var(--studio-surface-lowest)' }}
            >
              <div>
                <h3 className="text-xs font-semibold" style={{ color: 'var(--studio-on-surface)' }}>
                  {tStudio(lang, 'studio.settings.perfTitle')}
                </h3>
                <p className="text-[11px] mt-0.5" style={{ color: 'var(--studio-on-surface-variant)' }}>
                  {tStudio(lang, 'studio.settings.perfSubtitle')}
                </p>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    ['ultra', 'Ultra (4K)'],
                    ['high', lang === 'pt-BR' ? 'Alto (Recomendado)' : 'High (Recommended)'],
                    ['balanced', lang === 'pt-BR' ? 'Equilibrado' : 'Balanced'],
                    ['performance', lang === 'pt-BR' ? 'Economia' : 'Economy'],
                  ] as Array<[Exclude<StudioPerformanceProfile, 'custom'>, string]>
                ).map(([prof, lbl]) => {
                  const active = state.spec.performance.profile === prof;
                  return (
                    <button
                      key={prof}
                      type="button"
                      onClick={() => store.updatePerformanceSettings(createPerformancePreset(prof))}
                      className="studio-pebble-btn py-2 px-3 rounded-[12px] text-xs font-semibold text-left"
                      style={{
                        backgroundColor: active ? 'var(--studio-primary)' : 'var(--studio-surface-low)',
                        color: active ? 'var(--studio-on-primary)' : 'var(--studio-on-surface)',
                      }}
                    >
                      {lbl}
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Armazenamento Offline & Central de Codecs */}
            <section
              className="rounded-[16px] p-4 shadow-sm flex flex-col gap-3"
              style={{ backgroundColor: 'var(--studio-surface-lowest)' }}
            >
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-xs font-semibold" style={{ color: 'var(--studio-on-surface)' }}>
                    {tStudio(lang, 'studio.settings.offlineTitle')}
                  </h3>
                  <p className="studio-font-mono text-[11px] mt-0.5" style={{ color: 'var(--studio-on-surface-variant)' }}>
                    {offlineStatus?.quota
                      ? `${Math.round((offlineStatus.quota.usageBytes ?? 0) / (1024 * 1024))} MB / ${Math.round(
                          (offlineStatus.quota.quotaBytes ?? 0) / (1024 * 1024),
                        )} MB`
                      : `Rev ${projectRevision}`}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSettingsOpen(false);
                  setCodecsOpen(true);
                }}
                className="studio-pebble-btn w-full py-2 px-3 rounded-[12px] text-xs font-semibold flex items-center justify-between border"
                style={{
                  backgroundColor: 'var(--studio-surface-low)',
                  borderColor: 'var(--studio-outline-variant)',
                  color: 'var(--studio-primary)',
                }}
              >
                <span>{tStudio(lang, 'studio.settings.openCodecs')}</span>
                <Settings className="w-3.5 h-3.5" />
              </button>
            </section>

            {/* Salvar Projeto */}
            <button
              type="button"
              disabled={savingProject}
              onClick={handleSaveProject}
              className="studio-pebble-btn w-full py-2.5 rounded-full text-xs font-semibold flex items-center justify-center gap-2 shadow-sm"
              style={{
                backgroundColor: 'var(--studio-primary)',
                color: 'var(--studio-on-primary)',
              }}
            >
              {savingProject ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
              <span>{tStudio(lang, 'studio.settings.saveProject')}</span>
            </button>
          </div>
        </div>
      )}

      {/* 2. Exportar Projeto Modal (`imagex_studio_exportar/code.html`) */}
      {exportOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
          onClick={() => setExportOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={tStudio(lang, 'studio.export.title')}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-[20px] p-5 shadow-2xl border flex flex-col gap-3.5 max-h-[90vh] overflow-y-auto"
            style={{
              backgroundColor: 'var(--studio-surface)',
              borderColor: 'var(--studio-outline-variant)',
            }}
          >
            <div className="flex items-center justify-between">
              <div>
                <h2 className="studio-font-display text-base font-bold" style={{ color: 'var(--studio-on-surface)' }}>
                  {tStudio(lang, 'studio.export.title')}
                </h2>
                <p className="studio-font-mono text-[11px]" style={{ color: 'var(--studio-on-surface-variant)' }}>
                  {state.spec.name} · {formatDurationShort(seqDurationUs)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setExportOpen(false)}
                className="w-8 h-8 rounded-full flex items-center justify-center"
                style={{ backgroundColor: 'var(--studio-surface-low)', color: 'var(--studio-on-surface-variant)' }}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Format & Codec */}
            <section
              className="rounded-[16px] p-4 shadow-sm flex flex-col gap-2.5"
              style={{ backgroundColor: 'var(--studio-surface-lowest)' }}
            >
              <h3 className="text-xs font-semibold" style={{ color: 'var(--studio-on-surface)' }}>
                {tStudio(lang, 'studio.export.formatCodec')}
              </h3>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    ['mp4_h265', 'MP4 · H.265', lang === 'pt-BR' ? 'Alta eficiência' : 'High efficiency'],
                    ['mp4_h264', 'MP4 · H.264', lang === 'pt-BR' ? 'Compatível' : 'Compatible'],
                    ['mov_prores', 'MOV · ProRes', 'Master 10-bit'],
                    ['wav_audio', 'Áudio · WAV', '48 kHz PCM'],
                  ] as const
                ).map(([key, title, sub]) => {
                  const active = exportFormat === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setExportFormat(key)}
                      className="studio-pebble-btn p-2.5 rounded-[12px] text-left"
                      style={{
                        backgroundColor: active ? 'var(--studio-primary)' : 'var(--studio-surface-low)',
                        color: active ? 'var(--studio-on-primary)' : 'var(--studio-on-surface)',
                      }}
                    >
                      <p className="text-xs font-semibold">{title}</p>
                      <p className="studio-font-mono text-[10px] opacity-80 mt-0.5">{sub}</p>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Resolution & Frame Rate */}
            <section
              className="rounded-[16px] p-4 shadow-sm flex flex-col gap-3"
              style={{ backgroundColor: 'var(--studio-surface-lowest)' }}
            >
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-semibold" style={{ color: 'var(--studio-on-surface)' }}>
                  {tStudio(lang, 'studio.export.resolution')}
                </span>
                <div className="grid grid-cols-3 gap-2">
                  {(['720p', '1080p', '4K'] as const).map((r) => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => setExportRes(r)}
                      className="studio-pebble-btn py-1.5 rounded-full studio-font-mono text-[11px] font-bold"
                      style={{
                        backgroundColor: exportRes === r ? 'var(--studio-primary)' : 'var(--studio-surface-low)',
                        color: exportRes === r ? 'var(--studio-on-primary)' : 'var(--studio-on-surface)',
                      }}
                    >
                      {r === '4K' ? '4K UHD' : r}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-semibold" style={{ color: 'var(--studio-on-surface)' }}>
                  {tStudio(lang, 'studio.export.framerate')}
                </span>
                <div className="grid grid-cols-3 gap-2">
                  {([24, 30, 60] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => setExportFps(f)}
                      className="studio-pebble-btn py-1.5 rounded-full studio-font-mono text-[11px] font-bold"
                      style={{
                        backgroundColor: exportFps === f ? 'var(--studio-primary)' : 'var(--studio-surface-low)',
                        color: exportFps === f ? 'var(--studio-on-primary)' : 'var(--studio-on-surface)',
                      }}
                    >
                      {f} fps
                    </button>
                  ))}
                </div>
              </div>
            </section>

            {/* Live Render Job Progress / Error / Download */}
            {renderError && (
              <div
                className="p-3 rounded-[12px] text-xs font-medium"
                style={{ backgroundColor: 'rgba(186, 0, 53, 0.12)', color: 'var(--studio-secondary)' }}
              >
                {renderError}
              </div>
            )}

            {renderJob && (
              <div
                className="p-3.5 rounded-[14px] flex flex-col gap-2"
                style={{ backgroundColor: 'var(--studio-surface-lowest)' }}
              >
                <div className="flex items-center justify-between text-xs font-semibold">
                  <span style={{ color: 'var(--studio-on-surface)' }}>
                    {renderJob.status === 'completed'
                      ? tStudio(lang, 'studio.export.jobCompleted')
                      : renderJob.status === 'failed'
                        ? tStudio(lang, 'studio.export.jobFailed')
                        : renderJob.status === 'cancelled'
                          ? tStudio(lang, 'studio.export.jobCancelled')
                          : tStudio(lang, 'studio.export.jobRunning')}
                  </span>
                  <span className="studio-font-mono font-bold" style={{ color: 'var(--studio-primary)' }}>
                    {Math.round((renderJob.progress ?? 0) * 100)}%
                  </span>
                </div>
                <div
                  className="h-2 rounded-full overflow-hidden"
                  style={{ backgroundColor: 'var(--studio-surface-high)' }}
                >
                  <div
                    className="h-full rounded-full transition-all"
                    style={{
                      width: `${Math.round((renderJob.progress ?? 0) * 100)}%`,
                      backgroundColor: 'var(--studio-primary)',
                    }}
                  />
                </div>
                {renderJob.errorMessage && (
                  <p className="text-[11px]" style={{ color: 'var(--studio-secondary)' }}>
                    {renderJob.errorMessage}
                  </p>
                )}
                <div className="flex items-center gap-2 pt-1">
                  {renderJob.status === 'completed' && renderDownloadUrl && (
                    <a
                      href={renderDownloadUrl}
                      download
                      className="studio-pebble-btn flex-1 py-2 rounded-full text-xs font-semibold flex items-center justify-center gap-1.5"
                      style={{
                        backgroundColor: 'var(--studio-primary)',
                        color: 'var(--studio-on-primary)',
                      }}
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>{tStudio(lang, 'studio.export.downloadMp4')}</span>
                    </a>
                  )}
                  {(renderJob.status === 'queued' ||
                    renderJob.status === 'preparing' ||
                    renderJob.status === 'rendering' ||
                    renderJob.status === 'finalizing') && (
                    <button
                      type="button"
                      onClick={handleCancelRender}
                      className="studio-pebble-btn flex-1 py-2 rounded-full text-xs font-semibold"
                      style={{
                        backgroundColor: 'var(--studio-surface-low)',
                        color: 'var(--studio-secondary)',
                      }}
                    >
                      {tStudio(lang, 'studio.export.cancelRender')}
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Primary Export CTA */}
            <button
              type="button"
              disabled={renderSubmitting}
              onClick={handleStartExport}
              className="studio-pebble-btn w-full py-3 rounded-full text-xs font-semibold flex items-center justify-center gap-2 shadow-md disabled:opacity-50"
              style={{
                backgroundColor: 'var(--studio-primary)',
                color: 'var(--studio-on-primary)',
              }}
            >
              {renderSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Share className="w-4 h-4" />}
              <span>{tStudio(lang, 'studio.export.renderAndExport')}</span>
            </button>
          </div>
        </div>
      )}

      {/* 3. IMAGEX Gallery Read-Only Import Modal */}
      {galleryOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
          onClick={() => setGalleryOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg rounded-[20px] p-5 shadow-2xl border flex flex-col gap-3 max-h-[82vh]"
            style={{
              backgroundColor: 'var(--studio-surface)',
              borderColor: 'var(--studio-outline-variant)',
            }}
          >
            <div className="flex items-center justify-between">
              <h2 className="studio-font-display text-base font-bold" style={{ color: 'var(--studio-on-surface)' }}>
                {lang === 'pt-BR' ? 'Galeria IMAGEX (Somente Leitura)' : 'IMAGEX Gallery (Read-Only)'}
              </h2>
              <button
                type="button"
                onClick={() => setGalleryOpen(false)}
                className="w-8 h-8 rounded-full flex items-center justify-center"
                style={{ backgroundColor: 'var(--studio-surface-low)', color: 'var(--studio-on-surface-variant)' }}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div
              className="flex items-center rounded-full px-3 py-1.5 gap-2"
              style={{ backgroundColor: 'var(--studio-surface-lowest)' }}
            >
              <Search className="w-3.5 h-3.5" style={{ color: 'var(--studio-on-surface-variant)' }} />
              <input
                type="search"
                value={gallerySearch}
                onChange={(e) => setGallerySearch(e.target.value)}
                placeholder={tStudio(lang, 'studio.mediabin.searchPlaceholder')}
                className="w-full bg-transparent border-none p-0 text-xs focus:outline-none focus:ring-0"
                style={{ color: 'var(--studio-on-surface)' }}
              />
            </div>
            <div className="flex flex-col gap-1.5 overflow-y-auto flex-1 min-h-[200px]">
              {galleryLoading ? (
                <div className="flex items-center justify-center py-10 gap-2 text-xs" style={{ color: 'var(--studio-on-surface-variant)' }}>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>{lang === 'pt-BR' ? 'Carregando galeria...' : 'Loading gallery...'}</span>
                </div>
              ) : galleryItems.length === 0 ? (
                <p className="text-center text-xs py-10" style={{ color: 'var(--studio-on-surface-variant)' }}>
                  {lang === 'pt-BR' ? 'Nenhum arquivo encontrado na galeria IMAGEX.' : 'No media found in IMAGEX Gallery.'}
                </p>
              ) : (
                galleryItems.map((item) => (
                  <div
                    key={item.rel_path}
                    className="p-2 rounded-[12px] flex items-center justify-between gap-2"
                    style={{ backgroundColor: 'var(--studio-surface-lowest)' }}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {item.media_type === 'video' ? (
                        <Video className="w-4 h-4 shrink-0" style={{ color: 'var(--studio-primary)' }} />
                      ) : item.media_type === 'audio' ? (
                        <Music className="w-4 h-4 shrink-0" style={{ color: 'var(--studio-primary)' }} />
                      ) : (
                        <ImageIcon className="w-4 h-4 shrink-0" style={{ color: 'var(--studio-primary)' }} />
                      )}
                      <div className="min-w-0">
                        <p className="text-xs font-semibold truncate" style={{ color: 'var(--studio-on-surface)' }}>
                          {item.filename}
                        </p>
                        <p className="studio-font-mono text-[10px]" style={{ color: 'var(--studio-on-surface-variant)' }}>
                          {item.album} · {(item.size_bytes / (1024 * 1024)).toFixed(1)} MB
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={importingGalleryPath === item.rel_path}
                      onClick={() => handleImportGalleryItem(item)}
                      className="studio-pebble-btn px-3 py-1 rounded-full text-[11px] font-semibold shrink-0"
                      style={{
                        backgroundColor: 'var(--studio-primary)',
                        color: 'var(--studio-on-primary)',
                      }}
                    >
                      {importingGalleryPath === item.rel_path ? '...' : tStudio(lang, 'studio.mediabin.importBtn')}
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* 4. Deep Tool Modals (Codecs, Scopes, Color Wheels, Tracking, Audio Mixer) */}
      {codecsOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs studio-modal-harmonize"
          onClick={() => setCodecsOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-[20px] shadow-2xl border"
            style={{ backgroundColor: 'var(--studio-surface)', borderColor: 'var(--studio-outline-variant)' }}
          >
            <CodecInstallCenter lang={lang} onClose={() => setCodecsOpen(false)} />
          </div>
        </div>
      )}

      {scopesOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs studio-modal-harmonize"
          onClick={() => setScopesOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-[20px] p-4 shadow-2xl border flex flex-col gap-2"
            style={{ backgroundColor: 'var(--studio-surface)', borderColor: 'var(--studio-outline-variant)' }}
          >
            <div className="flex items-center justify-between">
              <h2 className="studio-font-display text-sm font-bold" style={{ color: 'var(--studio-on-surface)' }}>
                {tStudio(lang, 'studio.scopes.title')}
              </h2>
              <button
                type="button"
                onClick={() => setScopesOpen(false)}
                className="w-7 h-7 rounded-full flex items-center justify-center"
                style={{ backgroundColor: 'var(--studio-surface-low)' }}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <VideoScopesPanel
              lang={lang}
              config={scopeConfig}
              onConfigChange={setScopeConfig}
              isMobileAdaptive={isMobile}
            />
          </div>
        </div>
      )}

      {colorWheelsOpen && selectedClip && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs studio-modal-harmonize"
          onClick={() => setColorWheelsOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-[20px] p-4 shadow-2xl border flex flex-col gap-2"
            style={{ backgroundColor: 'var(--studio-surface)', borderColor: 'var(--studio-outline-variant)' }}
          >
            <div className="flex items-center justify-between">
              <h2 className="studio-font-display text-sm font-bold" style={{ color: 'var(--studio-on-surface)' }}>
                {tStudio(lang, 'studio.color.title')}
              </h2>
              <button
                type="button"
                onClick={() => setColorWheelsOpen(false)}
                className="w-7 h-7 rounded-full flex items-center justify-center"
                style={{ backgroundColor: 'var(--studio-surface-low)' }}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <ColorGradingPanel
              lang={lang}
              grade={selectedClip.colorGrade ?? createDefaultColorGradeSpec()}
              onChange={(nextGrade: ColorGradeSpec) => patchSelectedClip({ colorGrade: nextGrade }, 'Color Grade')}
            />
          </div>
        </div>
      )}

      {trackingOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs studio-modal-harmonize"
          onClick={() => setTrackingOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-[20px] p-4 shadow-2xl border flex flex-col gap-2"
            style={{ backgroundColor: 'var(--studio-surface)', borderColor: 'var(--studio-outline-variant)' }}
          >
            <div className="flex items-center justify-between">
              <h2 className="studio-font-display text-sm font-bold" style={{ color: 'var(--studio-on-surface)' }}>
                {tStudio(lang, 'studio.tracking.panelTitle')}
              </h2>
              <button
                type="button"
                onClick={() => setTrackingOpen(false)}
                className="w-7 h-7 rounded-full flex items-center justify-center"
                style={{ backgroundColor: 'var(--studio-surface-low)' }}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <TrackingStabilizePanel
              lang={lang}
              assetId={selectedClip?.assetId ?? null}
              onSeekToUs={(us) => store.setPlayheadUs(us)}
            />
          </div>
        </div>
      )}

      {mixerOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs studio-modal-harmonize"
          onClick={() => setMixerOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-[20px] p-4 shadow-2xl border flex flex-col gap-2"
            style={{ backgroundColor: 'var(--studio-surface)', borderColor: 'var(--studio-outline-variant)' }}
          >
            <div className="flex items-center justify-between">
              <h2 className="studio-font-display text-sm font-bold" style={{ color: 'var(--studio-on-surface)' }}>
                Audio Mixer
              </h2>
              <button
                type="button"
                onClick={() => setMixerOpen(false)}
                className="w-7 h-7 rounded-full flex items-center justify-center"
                style={{ backgroundColor: 'var(--studio-surface-low)' }}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <AudioMixerPanel
              lang={lang}
              tracks={mixerStrips}
              onTrackGainChange={(trackId, db) =>
                store.dispatchOps(
                  [{ op: 'track_update', sequenceId: sequence.id, trackId, patch: { volume: dbToLinearGain(db) } }],
                  'Track gain',
                )
              }
              onTrackPanChange={(trackId, pan) =>
                store.dispatchOps(
                  [{ op: 'track_update', sequenceId: sequence.id, trackId, patch: { pan } }],
                  'Track pan',
                )
              }
              onTrackMuteToggle={(trackId, muted) =>
                store.dispatchOps(
                  [{ op: 'track_update', sequenceId: sequence.id, trackId, patch: { muted } }],
                  'Track mute',
                )
              }
              onTrackSoloToggle={(trackId, solo) =>
                store.dispatchOps(
                  [{ op: 'track_update', sequenceId: sequence.id, trackId, patch: { solo } }],
                  'Track solo',
                )
              }
            />
          </div>
        </div>
      )}
    </>
  );

  // ============================================================================
  // MOBILE SAFARI PWA LAYOUT (`< 1024px` — `imagex_studio_editor_de_v_deo/code.html`)
  // ============================================================================
  if (isMobile) {
    const mobileQuickPills =
      mobileMode === 'cut'
        ? [
            { label: lang === 'pt-BR' ? 'Mídia' : 'Media', onClick: () => setMobileSheet('media') },
            { label: lang === 'pt-BR' ? 'Dividir' : 'Split', onClick: handleSplitSelected },
            { label: lang === 'pt-BR' ? 'Duplicar' : 'Duplicate', onClick: handleDuplicateSelected },
            { label: lang === 'pt-BR' ? 'Velocidade' : 'Speed', onClick: () => { setInspectorTab('video'); setMobileSheet('inspector'); } },
            { label: lang === 'pt-BR' ? 'Remover' : 'Remove', onClick: handleRemoveSelected },
          ]
        : mobileMode === 'color'
          ? [
              { label: lang === 'pt-BR' ? 'Cor & LUT' : 'Color & LUT', onClick: () => { setInspectorTab('color'); setMobileSheet('inspector'); } },
              { label: 'Scopes', onClick: () => setScopesOpen(true) },
              { label: lang === 'pt-BR' ? 'Rodas HSL' : 'HSL Wheels', onClick: () => setColorWheelsOpen(true) },
            ]
          : mobileMode === 'stabilize'
            ? [
                { label: lang === 'pt-BR' ? 'Estabilizar' : 'Stabilize', onClick: () => { setInspectorTab('video'); setMobileSheet('inspector'); } },
                { label: 'Tracking', onClick: () => setTrackingOpen(true) },
                { label: lang === 'pt-BR' ? 'Ajustes' : 'Settings', onClick: () => setSettingsOpen(true) },
              ]
            : [
                { label: lang === 'pt-BR' ? 'Volume' : 'Volume', onClick: () => { setInspectorTab('audio'); setMobileSheet('inspector'); } },
                { label: 'Mixer', onClick: () => setMixerOpen(true) },
                { label: lang === 'pt-BR' ? 'Importar Áudio' : 'Import Audio', onClick: () => fileInputRef.current?.click() },
              ];

    return (
      <div
        data-studio-theme={theme}
        className={`imagex-studio-root h-[100dvh] w-full flex flex-col justify-between overflow-hidden ${className}`}
      >
        {hiddenFileInput}

        {/* Mobile Header */}
        <header
          className="px-3 pt-[max(8px,env(safe-area-inset-top))] pb-1.5 flex items-center justify-between gap-2 shrink-0 border-b"
          style={{
            backgroundColor: 'var(--studio-surface-lowest)',
            borderColor: 'var(--studio-outline-variant)',
          }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={onBackToApp}
              aria-label="Voltar"
              className="studio-pebble-btn w-8 h-8 rounded-full flex items-center justify-center shrink-0"
              style={{ backgroundColor: 'var(--studio-surface-low)', color: 'var(--studio-on-surface-variant)' }}
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            <div className="min-w-0">
              <h1 className="studio-font-display text-xs font-bold truncate" style={{ color: 'var(--studio-on-surface)' }}>
                {state.spec.name}
              </h1>
              <p className="studio-font-mono text-[10px]" style={{ color: 'var(--studio-on-surface-variant)' }}>
                {aspectRatio} · {sequence.fps}fps
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => store.undo()}
              disabled={!store.canUndo()}
              aria-label="Desfazer"
              className="w-8 h-8 rounded-full flex items-center justify-center disabled:opacity-35"
              style={{ backgroundColor: 'var(--studio-surface-low)', color: 'var(--studio-on-surface-variant)' }}
            >
              <Undo2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => store.redo()}
              disabled={!store.canRedo()}
              aria-label="Refazer"
              className="w-8 h-8 rounded-full flex items-center justify-center disabled:opacity-35"
              style={{ backgroundColor: 'var(--studio-surface-low)', color: 'var(--studio-on-surface-variant)' }}
            >
              <Redo2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              aria-label={tStudio(lang, 'studio.header.settingsBtn')}
              className="w-8 h-8 rounded-full flex items-center justify-center"
              style={{ backgroundColor: 'var(--studio-surface-low)', color: 'var(--studio-on-surface-variant)' }}
            >
              <Settings className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setExportOpen(true)}
              className="studio-pebble-btn px-3 py-1.5 rounded-full text-xs font-semibold shadow-sm"
              style={{ backgroundColor: 'var(--studio-primary)', color: 'var(--studio-on-primary)' }}
            >
              {tStudio(lang, 'studio.header.exportBtn')}
            </button>
          </div>
        </header>

        {/* Mobile Main: Video Stage + Compact Timeline */}
        <main className="flex-1 min-h-0 px-3 py-2 flex flex-col gap-2 overflow-hidden">
          <div className="flex-1 min-h-0">
            <StudioViewport
              sequence={sequence}
              assetsById={assetsById}
              playheadUs={state.playheadUs}
              durationUs={seqDurationUs}
              isPlaying={state.isPlaying}
              shuttleRate={state.shuttleRate}
              aspectRatio={aspectRatio}
              proxyLabel={`Proxy ${state.spec.performance.proxyTier}`}
              compactMobile
              snapEnabled={state.snapEnabled}
              lang={lang}
              onTogglePlay={() => store.togglePlay()}
              onSeekUs={(us) => store.setPlayheadUs(us)}
              onStepFrame={handleStepFrame}
              onToggleSnap={() => store.toggleSnap()}
            />
          </div>

          <TimelinePanel
            store={store}
            assetsById={assetsById}
            lang={lang}
            compact
            onRequestAddMedia={() => setMobileSheet('media')}
          />
        </main>

        {/* Mobile Bottom Dock: Contextual Pills + 4 Stitch Tabs */}
        <div
          className="shrink-0 border-t px-3 pt-2 pb-[max(8px,env(safe-area-inset-bottom))] flex flex-col gap-2"
          style={{
            backgroundColor: 'var(--studio-surface-lowest)',
            borderColor: 'var(--studio-outline-variant)',
          }}
        >
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            {mobileQuickPills.map((pill) => (
              <button
                key={pill.label}
                type="button"
                onClick={pill.onClick}
                className="studio-pebble-btn shrink-0 px-3 py-1.5 rounded-full text-xs font-semibold"
                style={{
                  backgroundColor: 'var(--studio-surface-low)',
                  color: 'var(--studio-on-surface)',
                }}
              >
                {pill.label}
              </button>
            ))}
          </div>

          <nav
            aria-label="Categorias mobile"
            className="grid grid-cols-4 gap-1 pt-1 border-t"
            style={{ borderColor: 'var(--studio-outline-variant)' }}
          >
            {(
              [
                ['cut', tStudio(lang, 'studio.mobile.tabCut'), Scissors],
                ['color', tStudio(lang, 'studio.mobile.tabColor'), Palette],
                ['stabilize', tStudio(lang, 'studio.mobile.tabStabilize'), Crosshair],
                ['audio', tStudio(lang, 'studio.mobile.tabAudio'), Volume2],
              ] as const
            ).map(([key, label, Icon]) => {
              const active = mobileMode === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setMobileMode(key)}
                  className="flex flex-col items-center justify-center gap-0.5 py-1 rounded-[10px]"
                  style={{
                    color: active ? 'var(--studio-primary)' : 'var(--studio-on-surface-variant)',
                  }}
                >
                  <Icon className="w-4 h-4" />
                  <span className="text-[10px] font-semibold">{label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        {/* Mobile Bottom Sheet for Media or Inspector */}
        {mobileSheet !== 'none' && (
          <div
            className="fixed inset-0 z-40 bg-black/45 flex items-end"
            onClick={() => setMobileSheet('none')}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="w-full max-h-[72vh] rounded-t-[24px] p-4 shadow-2xl flex flex-col gap-3 overflow-hidden"
              style={{ backgroundColor: 'var(--studio-surface-lowest)' }}
            >
              <div className="w-10 h-1 rounded-full mx-auto" style={{ backgroundColor: 'var(--studio-outline-variant)' }} />
              {mobileSheet === 'media' ? renderMediaDrawerContent() : renderInspectorContent()}
            </div>
          </div>
        )}

        {renderModals()}

        {toastMsg && (
          <div className="fixed top-14 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-full bg-[#2D3134] text-[#EFF1F5] text-xs font-semibold shadow-lg">
            {toastMsg}
          </div>
        )}
      </div>
    );
  }

  // ============================================================================
  // DESKTOP GOOGLE STITCH LAYOUT (`>= 1024px` — `1440x900` & `1280x720`)
  // ============================================================================
  const leftRailItems: Array<{ key: LeftRailCategory; label: string; Icon: React.FC<{ className?: string }> }> = [
    { key: 'media', label: tStudio(lang, 'studio.rail.media'), Icon: Film },
    { key: 'audio', label: tStudio(lang, 'studio.rail.audio'), Icon: Music },
    { key: 'text', label: tStudio(lang, 'studio.rail.text'), Icon: Type },
    { key: 'cuts', label: tStudio(lang, 'studio.rail.cuts'), Icon: Scissors },
    { key: 'filters', label: tStudio(lang, 'studio.rail.filters'), Icon: Sparkles },
    { key: 'effects', label: tStudio(lang, 'studio.rail.effects'), Icon: Wand2 },
  ];

  return (
    <div
      data-studio-theme={theme}
      className={`imagex-studio-root h-screen w-full flex flex-col overflow-hidden ${className}`}
    >
      {hiddenFileInput}

      {/* 1. Top Application Bar — 3 Clean Stitch Zones */}
      <header
        className="h-12 px-3 border-b flex items-center justify-between gap-4 shrink-0 z-20"
        style={{
          backgroundColor: 'var(--studio-surface-lowest)',
          borderColor: 'var(--studio-outline-variant)',
        }}
      >
        {/* Left Zone: Back + Project Title + Format Badge + Undo/Redo */}
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onBackToApp}
            aria-label="Voltar para Projetos"
            className="studio-pebble-btn inline-flex items-center justify-center w-9 h-9 rounded-full shrink-0"
            style={{
              backgroundColor: 'var(--studio-surface-low)',
              color: 'var(--studio-on-surface-variant)',
            }}
          >
            <ArrowLeft className="w-4 h-4" />
          </button>

          <div className="flex items-center gap-2 min-w-0">
            {editingTitle ? (
              <input
                type="text"
                autoFocus
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={handleCommitTitle}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleCommitTitle();
                  if (e.key === 'Escape') {
                    setTitleDraft(state.spec.name);
                    setEditingTitle(false);
                  }
                }}
                className="rounded-[8px] px-2 py-0.5 text-sm font-semibold border w-44"
                style={{
                  backgroundColor: 'var(--studio-surface-low)',
                  borderColor: 'var(--studio-primary)',
                  color: 'var(--studio-on-surface)',
                }}
              />
            ) : (
              <button
                type="button"
                onClick={() => {
                  setTitleDraft(state.spec.name);
                  setEditingTitle(true);
                }}
                title={lang === 'pt-BR' ? 'Clique para renomear' : 'Click to rename'}
                className="studio-font-display text-sm font-semibold truncate max-w-[200px] hover:underline text-left"
                style={{ color: 'var(--studio-on-surface)' }}
              >
                {state.spec.name}
              </button>
            )}
            <span
              className="px-2 py-0.5 rounded-full studio-font-mono text-[11px] font-bold shrink-0"
              style={{
                backgroundColor: 'var(--studio-surface-low)',
                color: 'var(--studio-on-surface-variant)',
              }}
            >
              {aspectRatio} · {sequence.fps}fps
            </span>
          </div>

          <div className="h-4 w-px mx-1 shrink-0" style={{ backgroundColor: 'var(--studio-outline-variant)' }} />

          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              onClick={() => store.undo()}
              disabled={!store.canUndo()}
              title={tStudio(lang, 'studio.header.undoTooltip')}
              aria-label="Desfazer"
              className="studio-pebble-btn inline-flex items-center justify-center w-8 h-8 rounded-full disabled:opacity-35"
              style={{ color: 'var(--studio-on-surface-variant)' }}
            >
              <Undo2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => store.redo()}
              disabled={!store.canRedo()}
              title={tStudio(lang, 'studio.header.redoTooltip')}
              aria-label="Refazer"
              className="studio-pebble-btn inline-flex items-center justify-center w-8 h-8 rounded-full disabled:opacity-35"
              style={{ color: 'var(--studio-on-surface-variant)' }}
            >
              <Redo2 className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Center Zone: Segmented 16:9 | 9:16 | 1:1 */}
        <div
          className="flex items-center gap-1 p-1 rounded-full shrink-0"
          style={{ backgroundColor: 'var(--studio-surface-low)' }}
          role="group"
          aria-label="Proporção do vídeo"
        >
          {(['16:9', '9:16', '1:1'] as const).map((ratio) => {
            const active = aspectRatio === ratio;
            return (
              <button
                key={ratio}
                type="button"
                onClick={() => handleChangeAspectRatio(ratio)}
                className={`studio-pebble-btn px-2.5 py-0.5 rounded-full studio-font-mono text-[11px] font-bold shrink-0 ${
                  active ? 'shadow-sm' : ''
                }`}
                style={{
                  backgroundColor: active ? 'var(--studio-surface-lowest)' : 'transparent',
                  color: active ? 'var(--studio-on-surface)' : 'var(--studio-on-surface-variant)',
                }}
              >
                {ratio}
              </button>
            );
          })}
        </div>

        {/* Right Zone: Daylight/Escuro Toggle + Settings Gear + Exportar CTA */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={toggleTheme}
            title={tStudio(lang, 'studio.theme.toggle')}
            className="studio-pebble-btn inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px] font-semibold shrink-0"
            style={{
              backgroundColor: 'var(--studio-surface-low)',
              color: 'var(--studio-on-surface-variant)',
            }}
          >
            {theme === 'light' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            <span>
              {theme === 'light'
                ? tStudio(lang, 'studio.theme.lightShort')
                : tStudio(lang, 'studio.theme.darkShort')}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            aria-label={tStudio(lang, 'studio.header.settingsBtn')}
            title={tStudio(lang, 'studio.header.settingsBtn')}
            className="studio-pebble-btn inline-flex items-center justify-center w-9 h-9 rounded-full shrink-0"
            style={{
              backgroundColor: 'var(--studio-surface-low)',
              color: 'var(--studio-on-surface-variant)',
            }}
          >
            <Settings className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => setExportOpen(true)}
            className="studio-pebble-btn inline-flex items-center justify-center gap-1.5 px-4 py-1.5 rounded-full text-xs font-semibold shadow-sm shrink-0"
            style={{
              backgroundColor: 'var(--studio-primary)',
              color: 'var(--studio-on-primary)',
            }}
          >
            <Share className="w-3.5 h-3.5" />
            <span>{tStudio(lang, 'studio.header.exportBtn')}</span>
          </button>
        </div>
      </header>

      {/* 2. Upper Workspace: 4-Column Google Stitch Grid */}
      <div className="grid grid-cols-[68px_264px_1fr_288px] flex-1 min-h-0 overflow-hidden">
        {/* Col 1: Left Vertical Category Rail (6 Stitch Categories) */}
        <nav
          aria-label="Ferramentas de criação"
          className="border-r flex flex-col items-center py-3 gap-2 shrink-0 overflow-y-auto"
          style={{
            backgroundColor: 'var(--studio-surface-lowest)',
            borderColor: 'var(--studio-outline-variant)',
          }}
        >
          {leftRailItems.map(({ key, label, Icon }) => {
            const active = leftCategory === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => setLeftCategory(key)}
                className="studio-pebble-btn w-13 py-2 rounded-[14px] flex flex-col items-center justify-center gap-1"
                style={{
                  width: '54px',
                  backgroundColor: active ? 'var(--studio-surface-variant)' : 'transparent',
                  color: active ? 'var(--studio-primary)' : 'var(--studio-on-surface-variant)',
                }}
              >
                <Icon className="w-4 h-4" />
                <span className="text-[10px] font-semibold leading-none">{label}</span>
              </button>
            );
          })}
        </nav>

        {/* Col 2: Contextual Left Browser Drawer (264px) */}
        <aside
          className="border-r p-3 flex flex-col min-h-0 overflow-hidden"
          style={{
            backgroundColor: 'var(--studio-surface-lowest)',
            borderColor: 'var(--studio-outline-variant)',
          }}
        >
          {renderDesktopLeftDrawer()}
        </aside>

        {/* Col 3: Hero Video Preview Stage + Minimalist Transport */}
        <main
          className="p-3 flex flex-col min-w-0 min-h-0 overflow-hidden"
          style={{ backgroundColor: 'var(--studio-surface)' }}
        >
          <StudioViewport
            sequence={sequence}
            assetsById={assetsById}
            playheadUs={state.playheadUs}
            durationUs={seqDurationUs}
            isPlaying={state.isPlaying}
            shuttleRate={state.shuttleRate}
            aspectRatio={aspectRatio}
            proxyLabel={`Proxy ${state.spec.performance.proxyTier}`}
            lang={lang}
            onTogglePlay={() => store.togglePlay()}
            onSeekUs={(us) => store.setPlayheadUs(us)}
            onStepFrame={handleStepFrame}
          />
        </main>

        {/* Col 4: Contextual Right Clip Inspector (288px — 3 Horizontal Pill Tabs) */}
        <aside
          className="border-l p-3 flex flex-col min-h-0 overflow-hidden"
          style={{
            backgroundColor: 'var(--studio-surface-lowest)',
            borderColor: 'var(--studio-outline-variant)',
          }}
        >
          {renderInspectorContent()}
        </aside>
      </div>

      {/* 3. Bottom Multi-Track Timeline (Google Stitch) */}
      <div className="h-[248px] xl:h-[268px] shrink-0 flex flex-col min-h-0">
        <TimelinePanel
          store={store}
          assetsById={assetsById}
          lang={lang}
          className="flex-1 min-h-0"
        />
      </div>

      {renderModals()}

      {/* Toast Feedback */}
      {toastMsg && (
        <div
          role="status"
          aria-live="polite"
          className="fixed top-14 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-full bg-[#2D3134] text-[#EFF1F5] text-xs font-semibold shadow-lg"
        >
          {toastMsg}
        </div>
      )}
    </div>
  );
};

export default StudioWorkspace;
