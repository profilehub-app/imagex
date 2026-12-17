import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Film,
  Folder,
  FolderOpen,
  FolderPlus,
  Grid,
  Image as ImageIcon,
  Layers,
  List,
  Lock,
  Music,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Star,
  Tag,
  UploadCloud,
  X,
} from 'lucide-react';
import {
  tStudio as tStudioS1,
  type StudioLanguage as S1StudioLang,
  type StudioTranslationKey as S1StudioTranslationKey,
} from '../../i18n/studioTranslations';
import {
  evaluateAssetPlaybackCompat,
  probeBrowserMediaCapabilities,
  type BrowserMediaCapabilities,
} from '../services/mediaCapabilitiesProbe';
import {
  generateAssetProxy,
  generateBatchAssetProxies,
  getStudioAssetDuplicates,
  listStudioAssets,
  uploadFileResumable,
  type AssetColorLabel,
  type PreviewProxyMode,
  type ProxyTier,
  type ResumableUploadProgress,
  type SmartFolderKey,
  type StudioDuplicateGroup,
  type StudioMediaAsset,
} from '../services/studioMediaApi';
import { CodecJitCard } from './CodecInstallCenter';

export interface VirtualFolderItem {
  id: string;
  name: string;
  colorLabel: AssetColorLabel;
}

export interface MediaBinPanelProps {
  projectId?: string;
  lang?: S1StudioLang;
  initialAssets?: StudioMediaAsset[];
  activePreviewProxyMode?: PreviewProxyMode;
  onChangePreviewProxyMode?: (mode: PreviewProxyMode) => void;
  onSelectAsset?: (asset: StudioMediaAsset) => void;
  onAddAssetToTimeline?: (asset: StudioMediaAsset) => void;
  timelineUsageCounts?: Record<string, number>;
  onOpenCodecCenter?: () => void;
  compact?: boolean;
  className?: string;
}

interface UploadQueueEntry {
  localId: string;
  file: File;
  progress: ResumableUploadProgress;
  controller: AbortController;
}

type SortMode = 'recent' | 'name' | 'duration' | 'size';

const COLOR_LABELS: AssetColorLabel[] = [
  'none',
  'red',
  'orange',
  'yellow',
  'green',
  'cyan',
  'blue',
  'purple',
];

const COLOR_DOT_CLASSES: Record<AssetColorLabel, string> = {
  none: 'bg-slate-600',
  red: 'bg-rose-500',
  orange: 'bg-orange-500',
  yellow: 'bg-amber-400',
  green: 'bg-emerald-500',
  cyan: 'bg-cyan-400',
  blue: 'bg-blue-500',
  purple: 'bg-violet-500',
};

const PROXY_TIERS: ProxyTier[] = ['1080p', '720p', '540p'];

const SMART_FOLDERS: Array<{
  key: SmartFolderKey;
  labelKey: S1StudioTranslationKey;
  icon: React.FC<{ className?: string }>;
}> = [
  { key: 'all', labelKey: 'studio.mediabin.smart.all', icon: Layers },
  { key: 'video', labelKey: 'studio.mediabin.smart.video', icon: Film },
  { key: 'image', labelKey: 'studio.mediabin.smart.image', icon: ImageIcon },
  { key: 'audio', labelKey: 'studio.mediabin.smart.audio', icon: Music },
  { key: 'hdr_vfr', labelKey: 'studio.mediabin.smart.hdr_vfr', icon: Sparkles },
  { key: 'alpha', labelKey: 'studio.mediabin.smart.alpha', icon: SlidersHorizontal },
  { key: 'duplicates', labelKey: 'studio.mediabin.smart.duplicates', icon: Copy },
];

function formatDuration(durationUs?: number): string {
  if (!durationUs || durationUs <= 0) return '—';
  const totalSec = Math.floor(durationUs / 1_000_000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function formatFileSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function isMandatoryProxyAsset(
  asset: StudioMediaAsset,
  browserCaps: BrowserMediaCapabilities | null,
): { locked: boolean; stackedAlpha: boolean; reason: string } {
  const is10Bit422 =
    asset.chromaSubsampling === '4:2:2' ||
    (asset.pixFmt || '').toLowerCase().includes('422p10');
  const stackedAlpha = Boolean(asset.stackedAlphaRequired || (asset.mediaType === 'video' && asset.hasAlpha));

  if (stackedAlpha) {
    return { locked: true, stackedAlpha: true, reason: 'video_with_alpha_channel' };
  }
  if (asset.mandatoryProxyLock || is10Bit422) {
    return {
      locked: true,
      stackedAlpha: false,
      reason: asset.mandatoryProxyReason || 'incompatible_10bit_422',
    };
  }
  if (browserCaps && asset.mediaType === 'video') {
    const decision = evaluateAssetPlaybackCompat(
      {
        codec: asset.codec,
        container: asset.container,
        pixFmt: asset.pixFmt,
        bitDepth: asset.bitDepth,
        chromaSubsampling: asset.chromaSubsampling,
        hasAlpha: asset.hasAlpha,
        colorTransfer: asset.colorTransfer,
      },
      browserCaps,
    );
    if (decision.playbackMode === 'mandatory_proxy_stacked_alpha') {
      return { locked: true, stackedAlpha: true, reason: decision.reasonCode };
    }
    if (decision.playbackMode === 'mandatory_proxy_h264') {
      return { locked: true, stackedAlpha: false, reason: decision.reasonCode };
    }
  }
  return { locked: false, stackedAlpha: false, reason: 'compatible' };
}

export const MediaBinPanel: React.FC<MediaBinPanelProps> = ({
  projectId,
  lang = 'pt-BR',
  initialAssets,
  activePreviewProxyMode = 'original',
  onChangePreviewProxyMode,
  onSelectAsset,
  onAddAssetToTimeline,
  timelineUsageCounts,
  onOpenCodecCenter,
  compact = false,
  className = '',
}) => {
  const [assets, setAssets] = useState<StudioMediaAsset[]>(initialAssets ?? []);
  const [folders, setFolders] = useState<VirtualFolderItem[]>([]);
  const [duplicateGroups, setDuplicateGroups] = useState<StudioDuplicateGroup[]>([]);
  const [browserCaps, setBrowserCaps] = useState<BrowserMediaCapabilities | null>(null);

  const [loading, setLoading] = useState<boolean>(!initialAssets);
  const [loadingDuplicates, setLoadingDuplicates] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Filters & view state
  const [activeSmartFolder, setActiveSmartFolder] = useState<SmartFolderKey>('all');
  const [activeFolderId, setActiveFolderId] = useState<string>('__all__');
  const [activeColorFilter, setActiveColorFilter] = useState<AssetColorLabel>('none');
  const [activeTagFilter, setActiveTagFilter] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortMode, setSortMode] = useState<SortMode>('recent');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');

  // Creation inputs (folders & tags)
  const [creatingFolder, setCreatingFolder] = useState<boolean>(false);
  const [newFolderName, setNewFolderName] = useState<string>('');
  const [newFolderColor, setNewFolderColor] = useState<AssetColorLabel>('blue');
  const [newTagInput, setNewTagInput] = useState<string>('');

  // Selection & Proxy Manager state
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [targetProxyTier, setTargetProxyTier] = useState<ProxyTier>('720p');
  const [previewMode, setPreviewMode] = useState<PreviewProxyMode>(activePreviewProxyMode);
  const [showProxyControls, setShowProxyControls] = useState<boolean>(!compact);
  const [showGalleryPicker, setShowGalleryPicker] = useState(false);
  const [galleryItems, setGalleryItems] = useState<
    Array<{ rel_path: string; filename: string; album: string; media_type: string; size_bytes: number }>
  >([]);
  const [galleryLoading, setGalleryLoading] = useState(false);
  const [galleryQuery, setGalleryQuery] = useState('');
  const [importingGalleryPath, setImportingGalleryPath] = useState<string | null>(null);

  const loadGalleryItems = useCallback(async (queryText = '') => {
    setGalleryLoading(true);
    try {
      const qs = new URLSearchParams({ limit: '80' });
      if (queryText.trim()) qs.set('q', queryText.trim());
      const res = await fetch(`/api/studio/media/gallery-items?${qs.toString()}`, {
        credentials: 'include',
      });
      if (res.ok) {
        const data = await res.json();
        setGalleryItems(Array.isArray(data.items) ? data.items : []);
      }
    } finally {
      setGalleryLoading(false);
    }
  }, []);

  const [generatingAssetIds, setGeneratingAssetIds] = useState<Set<string>>(new Set());
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const [proxyNotice, setProxyNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  // Just-in-time proxy notice for newly imported incompatible media
  const [jitAsset, setJitAsset] = useState<{ asset: StudioMediaAsset; reason: string } | null>(null);

  // Resumable upload queue state
  const [isDragOver, setIsDragOver] = useState<boolean>(false);
  const [uploads, setUploads] = useState<UploadQueueEntry[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const t = useCallback(
    (key: S1StudioTranslationKey, vars?: Record<string, string | number>) => tStudioS1(lang, key, vars),
    [lang],
  );

  useEffect(() => {
    setPreviewMode(activePreviewProxyMode);
  }, [activePreviewProxyMode]);

  useEffect(() => {
    void probeBrowserMediaCapabilities(false).then(setBrowserCaps);
  }, []);

  const fetchAssets = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await listStudioAssets({ projectId });
      setAssets(res.assets || []);
      if (res.folders) {
        setFolders(
          res.folders.map((f) => ({
            id: f.id,
            name: f.name,
            colorLabel: f.colorLabel || 'none',
          })),
        );
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'unknown');
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  const fetchDuplicates = useCallback(async () => {
    setLoadingDuplicates(true);
    try {
      const res = await getStudioAssetDuplicates(projectId);
      setDuplicateGroups(res.groups || []);
    } catch {
      setDuplicateGroups([]);
    } finally {
      setLoadingDuplicates(false);
    }
  }, [projectId]);

  useEffect(() => {
    if (!initialAssets) {
      void fetchAssets();
    }
  }, [fetchAssets, initialAssets]);

  useEffect(() => {
    if (activeSmartFolder === 'duplicates') {
      void fetchDuplicates();
    }
  }, [activeSmartFolder, fetchDuplicates]);

  // Derived tag catalog from assets
  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const a of assets) {
      for (const tg of a.tags || []) set.add(tg);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [assets]);

  // Smart folder counters
  const smartCounts = useMemo(() => {
    const counts: Record<SmartFolderKey, number> = {
      all: assets.length,
      video: 0,
      image: 0,
      audio: 0,
      hdr_vfr: 0,
      alpha: 0,
      duplicates: duplicateGroups.length,
    };
    for (const a of assets) {
      if (a.mediaType === 'video') counts.video++;
      if (a.mediaType === 'image') counts.image++;
      if (a.mediaType === 'audio') counts.audio++;
      if (a.isHdr || a.isVfr) counts.hdr_vfr++;
      if (a.hasAlpha || a.stackedAlphaRequired) counts.alpha++;
    }
    return counts;
  }, [assets, duplicateGroups.length]);

  // Filtered & sorted assets
  const filteredAssets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = assets.filter((a) => {
      if (activeSmartFolder === 'video' && a.mediaType !== 'video') return false;
      if (activeSmartFolder === 'image' && a.mediaType !== 'image') return false;
      if (activeSmartFolder === 'audio' && a.mediaType !== 'audio') return false;
      if (activeSmartFolder === 'hdr_vfr' && !(a.isHdr || a.isVfr)) return false;
      if (activeSmartFolder === 'alpha' && !(a.hasAlpha || a.stackedAlphaRequired)) return false;

      if (activeFolderId === '__unfiled__' && a.folderId) return false;
      if (activeFolderId !== '__all__' && activeFolderId !== '__unfiled__' && a.folderId !== activeFolderId) {
        return false;
      }

      if (activeColorFilter !== 'none' && a.colorLabel !== activeColorFilter) return false;
      if (activeTagFilter && !(a.tags || []).includes(activeTagFilter)) return false;

      if (q) {
        const hay = `${a.filename} ${a.codec} ${a.container} ${(a.tags || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const sorted = [...list];
    sorted.sort((a, b) => {
      if (sortMode === 'name') return a.filename.localeCompare(b.filename);
      if (sortMode === 'duration') return (b.durationUs || 0) - (a.durationUs || 0);
      if (sortMode === 'size') return (b.sizeBytes || 0) - (a.sizeBytes || 0);
      return (b.createdAt || '').localeCompare(a.createdAt || '');
    });
    return sorted;
  }, [
    assets,
    activeSmartFolder,
    activeFolderId,
    activeColorFilter,
    activeTagFilter,
    searchQuery,
    sortMode,
  ]);

  const missingProxyAssetIds = useMemo(() => {
    return filteredAssets
      .filter((a) => a.mediaType === 'video' && !a.proxies?.[targetProxyTier]?.ready)
      .map((a) => a.id);
  }, [filteredAssets, targetProxyTier]);

  // Resumable upload handler
  const startUploadFile = useCallback(
    (file: File, existingLocalId?: string) => {
      const localId = existingLocalId || `up_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const controller = new AbortController();
      const initialProgress: ResumableUploadProgress = {
        uploadId: '',
        filename: file.name,
        loadedBytes: 0,
        totalBytes: file.size,
        percent: 0,
        chunkIndex: 0,
        totalChunks: 1,
        attempt: 1,
        status: 'initializing',
      };

      setUploads((prev) => {
        const idx = prev.findIndex((u) => u.localId === localId);
        const entry: UploadQueueEntry = { localId, file, progress: initialProgress, controller };
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = entry;
          return copy;
        }
        return [entry, ...prev];
      });

      const targetFolder =
        activeFolderId !== '__all__' && activeFolderId !== '__unfiled__' ? activeFolderId : null;

      void uploadFileResumable(file, {
        projectId,
        folderId: targetFolder,
        signal: controller.signal,
        onProgress: (progress) => {
          setUploads((prev) =>
            prev.map((u) => (u.localId === localId ? { ...u, progress } : u)),
          );
        },
      })
        .then((res) => {
          const uploadedAsset = res.asset;
          if (uploadedAsset) {
            setAssets((prev) => [uploadedAsset, ...prev.filter((a) => a.id !== uploadedAsset.id)]);
            const compat = isMandatoryProxyAsset(uploadedAsset, browserCaps);
            if (compat.locked) {
              setJitAsset({ asset: uploadedAsset, reason: compat.reason });
            }
          }
        })
        .catch(() => {
          // Error state already surfaced via onProgress
        });
    },
    [activeFolderId, browserCaps, projectId],
  );

  const handleFilesSelected = useCallback(
    (files: FileList | File[]) => {
      Array.from(files).forEach((f) => startUploadFile(f));
    },
    [startUploadFile],
  );

  const handleDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setIsDragOver(false);
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        handleFilesSelected(e.dataTransfer.files);
      }
    },
    [handleFilesSelected],
  );

  // Virtual folder creation (local state synced with UI)
  const handleCreateFolder = useCallback(() => {
    const trimmed = newFolderName.trim();
    if (!trimmed) return;
    const id = `mfol_${Date.now().toString(36)}`;
    setFolders((prev) => [...prev, { id, name: trimmed, colorLabel: newFolderColor }]);
    setActiveFolderId(id);
    setNewFolderName('');
    setCreatingFolder(false);
  }, [newFolderColor, newFolderName]);

  const handleMoveAssetToFolder = useCallback((assetId: string, folderId: string | null) => {
    setAssets((prev) => prev.map((a) => (a.id === assetId ? { ...a, folderId } : a)));
  }, []);

  const handleSetAssetColor = useCallback((assetId: string, colorLabel: AssetColorLabel) => {
    setAssets((prev) => prev.map((a) => (a.id === assetId ? { ...a, colorLabel } : a)));
  }, []);

  const handleToggleFavorite = useCallback((assetId: string) => {
    setAssets((prev) =>
      prev.map((a) => (a.id === assetId ? { ...a, isFavorite: !a.isFavorite } : a)),
    );
  }, []);

  const handleAddTagToSelected = useCallback(() => {
    const tag = newTagInput.trim();
    if (!tag || selectedIds.size === 0) return;
    setAssets((prev) =>
      prev.map((a) =>
        selectedIds.has(a.id)
          ? { ...a, tags: Array.from(new Set([...(a.tags || []), tag])) }
          : a,
      ),
    );
    setNewTagInput('');
  }, [newTagInput, selectedIds]);

  const toggleSelect = useCallback((assetId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(assetId)) next.delete(assetId);
      else next.add(assetId);
      return next;
    });
  }, []);

  // Single proxy generation
  const handleGenerateSingleProxy = useCallback(
    async (asset: StudioMediaAsset, tier: ProxyTier) => {
      const compat = isMandatoryProxyAsset(asset, browserCaps);
      setProxyNotice(null);
      setGeneratingAssetIds((prev) => new Set(prev).add(asset.id));
      try {
        await generateAssetProxy(asset.id, {
          tiers: [tier],
          mandatory: compat.locked,
          stackedAlpha: compat.stackedAlpha,
          reason: compat.locked ? compat.reason : undefined,
        });
        setAssets((prev) =>
          prev.map((a) =>
            a.id === asset.id
              ? {
                  ...a,
                  proxies: {
                    ...a.proxies,
                    [tier]: {
                      tier,
                      ready: true,
                      generating: false,
                      stackedAlpha: compat.stackedAlpha,
                    },
                  },
                }
              : a,
          ),
        );
        setProxyNotice({
          kind: 'success',
          text: t('studio.proxy.ready', { tier }),
        });
      } catch (err) {
        setProxyNotice({
          kind: 'error',
          text: t('studio.proxy.batch.error', {
            reason: err instanceof Error ? err.message : 'unknown',
          }),
        });
      } finally {
        setGeneratingAssetIds((prev) => {
          const next = new Set(prev);
          next.delete(asset.id);
          return next;
        });
      }
    },
    [browserCaps, t],
  );

  // Batch proxy generation
  const handleBatchProxyGenerate = useCallback(
    async (assetIds: string[]) => {
      if (assetIds.length === 0) return;
      setProxyNotice(null);
      setBatchProgress({ done: 0, total: assetIds.length });
      try {
        const result = await generateBatchAssetProxies(assetIds, [targetProxyTier], {
          concurrency: 2,
          onProgress: (done, total) => setBatchProgress({ done, total }),
        });
        const okIds = new Set(result.succeeded.map((r) => r.assetId));
        if (okIds.size > 0) {
          setAssets((prev) =>
            prev.map((a) =>
              okIds.has(a.id)
                ? {
                    ...a,
                    proxies: {
                      ...a.proxies,
                      [targetProxyTier]: {
                        tier: targetProxyTier,
                        ready: true,
                        generating: false,
                      },
                    },
                  }
                : a,
            ),
          );
        }
        if (result.failed.length > 0) {
          setProxyNotice({
            kind: 'error',
            text: t('studio.proxy.batch.error', { reason: result.failed[0].error }),
          });
        } else {
          setProxyNotice({
            kind: 'success',
            text: t('studio.proxy.batch.done', { done: result.succeeded.length }),
          });
        }
      } finally {
        setBatchProgress(null);
      }
    },
    [t, targetProxyTier],
  );

  const handleImportFromGallery = useCallback(
    async (relPath: string) => {
      setImportingGalleryPath(relPath);
      try {
        const res = await fetch('/api/studio/media/import-gallery', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rel_path: relPath, project_id: projectId }),
        });
        if (res.ok) {
          await fetchAssets();
        }
      } finally {
        setImportingGalleryPath(null);
      }
    },
    [fetchAssets, projectId],
  );

  const handlePreviewModeChange = useCallback(
    (mode: PreviewProxyMode) => {
      setPreviewMode(mode);
      onChangePreviewProxyMode?.(mode);
    },
    [onChangePreviewProxyMode],
  );

  return (
    <section
      aria-label={t('studio.mediabin.title')}
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setIsDragOver(false);
        }
      }}
      onDrop={handleDrop}
      className={`relative flex flex-col ${compact ? 'gap-2.5 p-3 overflow-y-auto' : 'gap-4 rounded-2xl border border-border p-3.5 sm:p-5'} bg-background/95 text-slate-100 transition-colors ${
        isDragOver ? 'ring-2 ring-inset ring-blue-500/70 bg-blue-500/5' : ''
      } ${className}`}
    >
      {/* Hidden File Input (always mounted for + Importar button & dropzone) */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="video/*,image/*,audio/*,.heic,.heif,.avif,.dng,.mkv,.mov,.mxf"
        onChange={(e) => {
          if (e.target.files) {
            handleFilesSelected(e.target.files);
            e.target.value = '';
          }
        }}
        className="hidden"
      />

      {/* Top Toolbar */}
      <header className={`flex flex-col gap-2 border-b border-border ${compact ? 'pb-2.5' : 'pb-3.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between'}`}>
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="studio-font-display text-sm font-bold tracking-tight text-slate-50 truncate">
                {compact ? t('studio.mediabin.compactTitle') : t('studio.mediabin.title')}
              </h2>
              <span className="rounded-full bg-surface-elevated px-2 py-0.5 studio-font-mono text-[10px] font-semibold text-slate-300 shrink-0">
                {assets.length}
              </span>
            </div>
            {!compact && (
              <p className="mt-0.5 text-[11px] text-slate-400">
                {t('studio.proxy.exportAlwaysOriginal')}
              </p>
            )}
          </div>

          {compact && (
            <button
              type="button"
              onClick={() => void fetchAssets()}
              aria-label={t('studio.mediabin.refresh')}
              title={t('studio.mediabin.refresh')}
              className="studio-pebble-btn flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-slate-300 transition hover:bg-surface-hover hover:text-white"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {compact && (
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="studio-pebble-btn studio-cta-primary inline-flex min-h-[32px] items-center gap-1.5 rounded-full bg-blue-700 px-3 py-1 text-xs font-semibold text-white shadow-sm transition hover:bg-blue-600"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t('studio.mediabin.importBtn')}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              setShowGalleryPicker(true);
              void loadGalleryItems(galleryQuery);
            }}
            className="studio-pebble-btn inline-flex min-h-[32px] items-center gap-1.5 rounded-full border border-border bg-surface-elevated px-3 py-1 text-[11px] font-semibold text-slate-200 hover:border-blue-500/50 transition"
          >
            <FolderOpen className="h-3.5 w-3.5 studio-accent-text" />
            <span>{t('studio.mediabin.galleryBtn')}</span>
          </button>

          {compact && (
            <button
              type="button"
              onClick={() => setShowProxyControls((v) => !v)}
              title={t('studio.mediabin.filtersToggle')}
              className={`studio-pebble-btn inline-flex min-h-[32px] items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                showProxyControls
                  ? 'studio-pill-active font-semibold'
                  : 'border-border bg-surface text-slate-300 hover:text-white'
              }`}
            >
              <SlidersHorizontal className="h-3 w-3" />
              <span>{t('studio.mediabin.filtersToggle')}</span>
            </button>
          )}

          {!compact && (
            <button
              type="button"
              onClick={() => void fetchAssets()}
              aria-label={t('studio.mediabin.refresh')}
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface text-slate-300 transition hover:bg-surface-hover hover:text-white"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          )}

          {(!compact || showProxyControls) && (
            <>
              {/* Preview Proxy Mode Toggle (Original / 1080p / 720p / 540p) */}
              <div
                role="group"
                aria-label={t('studio.proxy.activePreview')}
                className="inline-flex items-center rounded-full border border-border bg-surface p-0.5"
              >
                {(['original', '1080p', '720p', '540p'] as PreviewProxyMode[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => handlePreviewModeChange(mode)}
                    className={`min-h-[26px] rounded-full px-2 py-0.5 text-[10px] font-semibold transition ${
                      previewMode === mode
                        ? 'studio-pill-active'
                        : 'text-slate-300 hover:bg-surface-hover hover:text-white'
                    }`}
                  >
                    {t(`studio.proxy.tier.${mode}` as S1StudioTranslationKey)}
                  </button>
                ))}
              </div>

              {onOpenCodecCenter && (
                <button
                  type="button"
                  onClick={onOpenCodecCenter}
                  className="inline-flex min-h-[30px] items-center gap-1.5 rounded-full border border-border bg-surface-elevated px-2.5 py-1 text-[11px] font-medium studio-accent-text transition hover:bg-surface-hover"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  <span>{t('studio.codecs.openCenter')}</span>
                </button>
              )}
            </>
          )}
        </div>
      </header>

      {/* Just-in-Time Card for Imported Asset Requiring Proxy */}
      {jitAsset && (
        <CodecJitCard
          lang={lang}
          trigger="proxy_required"
          componentName={t('studio.mediabin.badge.mandatoryProxy')}
          filename={jitAsset.asset.filename}
          formatLabel={`${jitAsset.asset.codec.toUpperCase()} / ${jitAsset.asset.container.toUpperCase()}`}
          reasonLabel={jitAsset.reason}
          onPrimaryAction={() => {
            void handleGenerateSingleProxy(jitAsset.asset, targetProxyTier);
            setJitAsset(null);
          }}
          onSecondaryAction={() => setJitAsset(null)}
          onOpenCodecCenter={onOpenCodecCenter}
          onDismiss={() => setJitAsset(null)}
        />
      )}

      {/* Resumable Chunked Upload Dropzone (full box only in standalone mode; compact uses whole-panel drag + header button) */}
      {(!compact || uploads.length > 0) && (
      <div
        className={`rounded-[16px] ${
          !compact
            ? `border border-dashed p-4 transition ${
                isDragOver
                  ? 'border-blue-500 bg-blue-500/10'
                  : 'border-slate-700 bg-slate-900/60 hover:border-blue-500/60'
              }`
            : 'border border-border bg-surface p-2.5'
        }`}
      >
        {!compact && (
          <div className="flex flex-col items-center justify-between gap-3 sm:flex-row">
            <div className="flex items-center gap-3">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-blue-500/15 text-blue-400">
                <UploadCloud className="h-5 w-5" />
              </div>
              <div>
                <p className="text-xs font-semibold text-slate-100 sm:text-sm">
                  {t('studio.mediabin.upload.dropTitle')}
                </p>
                <p className="text-[11px] text-slate-400">
                  {t('studio.mediabin.upload.dropSubtitle')}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex min-h-[40px] shrink-0 items-center gap-2 rounded-full studio-cta-primary bg-blue-700 px-4 py-2 text-xs font-semibold text-white transition hover:bg-blue-600"
            >
              <Plus className="h-4 w-4" />
              <span>{t('studio.mediabin.upload.selectFiles')}</span>
            </button>
          </div>
        )}

        {/* Active Resumable Upload Queue */}
        {uploads.length > 0 && (
          <div className="mt-3 space-y-2 border-t border-border pt-3">
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() =>
                  setUploads((prev) =>
                    prev.filter(
                      (u) =>
                        u.progress.status !== 'completed' &&
                        u.progress.status !== 'aborted',
                    ),
                  )
                }
                className="text-[11px] font-medium text-slate-400 hover:text-slate-200"
              >
                {t('studio.mediabin.upload.clearDone')}
              </button>
            </div>
            {uploads.map((item) => {
              const p = item.progress;
              const statusLabel =
                p.status === 'initializing'
                  ? t('studio.mediabin.upload.initializing')
                  : p.status === 'uploading'
                    ? t('studio.mediabin.upload.uploading', {
                        percent: p.percent,
                        chunk: p.chunkIndex,
                        total: p.totalChunks,
                      })
                    : p.status === 'retrying'
                      ? t('studio.mediabin.upload.retrying', {
                          chunk: p.chunkIndex,
                          attempt: p.attempt,
                        })
                      : p.status === 'completing'
                        ? t('studio.mediabin.upload.completing')
                        : p.status === 'completed'
                          ? t('studio.mediabin.upload.completed')
                          : p.status === 'aborted'
                            ? t('studio.mediabin.upload.aborted')
                            : t('studio.mediabin.upload.failed', {
                                reason: p.errorMessage || 'unknown',
                              });

              return (
                <div
                  key={item.localId}
                  className="rounded-xl border border-border bg-surface-elevated/70 p-2.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium text-slate-100">{p.filename}</span>
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[11px] text-slate-300">{p.percent}%</span>
                      {(p.status === 'uploading' || p.status === 'retrying' || p.status === 'initializing') && (
                        <button
                          type="button"
                          onClick={() => item.controller.abort()}
                          className="rounded-md bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-700"
                        >
                          {t('studio.mediabin.upload.cancel')}
                        </button>
                      )}
                      {(p.status === 'error' || p.status === 'aborted') && (
                        <button
                          type="button"
                          onClick={() => startUploadFile(item.file, item.localId)}
                          className="rounded-md studio-cta-primary bg-blue-700 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-blue-600"
                        >
                          {t('studio.mediabin.upload.retry')}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                    <div
                      className={`h-full rounded-full transition-all duration-200 ${
                        p.status === 'error'
                          ? 'bg-rose-500'
                          : p.status === 'completed'
                            ? 'bg-emerald-500'
                            : p.status === 'retrying'
                              ? 'bg-amber-400'
                              : 'bg-brand-500'
                      }`}
                      style={{ width: `${p.percent}%` }}
                    />
                  </div>
                  <p className="mt-1 text-[11px] text-slate-400">{statusLabel}</p>
                </div>
              );
            })}
          </div>
        )}
      </div>
      )}

      {/* Compact Stitch Category Pills (Todos, Vídeo, Foto, Áudio, etc.) */}
      {compact && (
        <div className="flex flex-wrap items-center gap-1.5">
          {SMART_FOLDERS.slice(0, 5).map((sf) => {
            const active = activeSmartFolder === sf.key;
            return (
              <button
                key={sf.key}
                type="button"
                onClick={() => setActiveSmartFolder(sf.key)}
                className={`studio-pebble-btn inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                  active
                    ? 'studio-pill-active font-semibold'
                    : 'border-border bg-surface text-slate-300 hover:bg-surface-elevated hover:text-white'
                }`}
              >
                <span>{t(sf.labelKey)}</span>
                <span className="studio-font-mono text-[10px] opacity-80">{smartCounts[sf.key]}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Main Split Layout: Sidebar (Smart Folders + Virtual Folders + Tags) & Content */}
      <div className={compact ? 'flex flex-col gap-3 min-w-0' : 'grid grid-cols-1 gap-4 lg:grid-cols-[240px_1fr]'}>
        {/* Left Sidebar (always shown in standalone; toggleable via Pastas e Proxies in compact) */}
        {(!compact || showProxyControls) && (
        <aside className="flex flex-col gap-4 rounded-[16px] border border-border bg-surface p-3">
          {/* Smart Folders */}
          <div>
            <h3 className="px-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              {t('studio.mediabin.smart.title')}
            </h3>
            <div className="mt-1.5 flex flex-wrap gap-1 lg:flex-col">
              {SMART_FOLDERS.map((sf) => {
                const Icon = sf.icon;
                const active = activeSmartFolder === sf.key;
                return (
                  <button
                    key={sf.key}
                    type="button"
                    onClick={() => setActiveSmartFolder(sf.key)}
                    className={`flex min-h-[36px] items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                      active
                        ? 'studio-cta-primary bg-blue-700/20 text-blue-300'
                        : 'text-slate-300 hover:bg-surface-hover hover:text-white'
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <Icon className="h-3.5 w-3.5" />
                      <span>{t(sf.labelKey)}</span>
                    </span>
                    <span className="rounded-full bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                      {smartCounts[sf.key]}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Virtual Folders */}
          <div className="border-t border-border pt-3">
            <div className="flex items-center justify-between px-1.5">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                {t('studio.mediabin.folders.title')}
              </h3>
              <button
                type="button"
                onClick={() => setCreatingFolder((v) => !v)}
                aria-label={t('studio.mediabin.folders.new')}
                className="rounded-md p-1 text-slate-400 hover:bg-surface-hover hover:text-white"
              >
                <FolderPlus className="h-3.5 w-3.5" />
              </button>
            </div>

            {creatingFolder && (
              <div className="mt-2 space-y-2 rounded-lg border border-border bg-surface-elevated p-2">
                <input
                  type="text"
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleCreateFolder();
                  }}
                  placeholder={t('studio.mediabin.folders.newPlaceholder')}
                  className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs text-slate-100 placeholder:text-slate-500 focus:border-brand-500 focus:outline-none"
                />
                <div className="flex items-center gap-1">
                  {COLOR_LABELS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      aria-label={t(`studio.mediabin.color.${c}` as S1StudioTranslationKey)}
                      onClick={() => setNewFolderColor(c)}
                      className={`h-4 w-4 rounded-full ${COLOR_DOT_CLASSES[c]} ${
                        newFolderColor === c ? 'ring-2 ring-white ring-offset-1 ring-offset-slate-900' : ''
                      }`}
                    />
                  ))}
                </div>
                <div className="flex justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => setCreatingFolder(false)}
                    className="rounded-md px-2 py-1 text-[11px] text-slate-400 hover:text-white"
                  >
                    {t('studio.mediabin.folders.cancel')}
                  </button>
                  <button
                    type="button"
                    onClick={handleCreateFolder}
                    className="rounded-md studio-cta-primary bg-blue-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-600"
                  >
                    {t('studio.mediabin.folders.create')}
                  </button>
                </div>
              </div>
            )}

            <div className="mt-1.5 space-y-1">
              <button
                type="button"
                onClick={() => setActiveFolderId('__all__')}
                className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs ${
                  activeFolderId === '__all__'
                    ? 'bg-surface-elevated font-semibold text-white'
                    : 'text-slate-300 hover:bg-surface-hover'
                }`}
              >
                <Folder className="h-3.5 w-3.5 text-slate-400" />
                <span>{t('studio.mediabin.folders.all')}</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveFolderId('__unfiled__')}
                className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs ${
                  activeFolderId === '__unfiled__'
                    ? 'bg-surface-elevated font-semibold text-white'
                    : 'text-slate-300 hover:bg-surface-hover'
                }`}
              >
                <Folder className="h-3.5 w-3.5 text-slate-500" />
                <span>{t('studio.mediabin.folders.unfiled')}</span>
              </button>
              {folders.map((folder) => (
                <button
                  key={folder.id}
                  type="button"
                  onClick={() => setActiveFolderId(folder.id)}
                  className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs ${
                    activeFolderId === folder.id
                      ? 'bg-surface-elevated font-semibold text-white'
                      : 'text-slate-300 hover:bg-surface-hover'
                  }`}
                >
                  <span className={`h-2.5 w-2.5 rounded-full ${COLOR_DOT_CLASSES[folder.colorLabel]}`} />
                  <span className="truncate">{folder.name}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Color Labels & Tags Filter */}
          <div className="border-t border-border pt-3">
            <h3 className="px-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              {t('studio.mediabin.tags.title')}
            </h3>
            <div className="mt-2 flex flex-wrap gap-1.5 px-1">
              {COLOR_LABELS.map((c) => (
                <button
                  key={c}
                  type="button"
                  title={t(`studio.mediabin.color.${c}` as S1StudioTranslationKey)}
                  aria-label={t(`studio.mediabin.color.${c}` as S1StudioTranslationKey)}
                  onClick={() => setActiveColorFilter((prev) => (prev === c ? 'none' : c))}
                  className={`h-5 w-5 rounded-full ${COLOR_DOT_CLASSES[c]} transition ${
                    activeColorFilter === c
                      ? 'scale-110 ring-2 ring-white ring-offset-1 ring-offset-slate-900'
                      : 'opacity-80 hover:opacity-100'
                  }`}
                />
              ))}
            </div>

            {allTags.length > 0 && (
              <div className="mt-2.5 flex flex-wrap gap-1 px-1">
                <button
                  type="button"
                  onClick={() => setActiveTagFilter('')}
                  className={`rounded-full px-2 py-0.5 text-[11px] ${
                    activeTagFilter === ''
                      ? 'studio-cta-primary bg-blue-700 text-white'
                      : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                  }`}
                >
                  {t('studio.mediabin.tags.all')}
                </button>
                {allTags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => setActiveTagFilter((prev) => (prev === tag ? '' : tag))}
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ${
                      activeTagFilter === tag
                        ? 'studio-cta-primary bg-blue-700 text-white'
                        : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    <Tag className="h-2.5 w-2.5" />
                    <span>{tag}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </aside>
        )}

        {/* Right Main Content */}
        <div className="flex min-w-0 flex-col gap-3">
          {/* Search + Sort + Proxy Batch Bar */}
          <div className={`flex flex-wrap items-center justify-between gap-2 ${compact ? '' : 'rounded-xl border border-border bg-surface p-2.5'}`}>
            <div className={`relative ${compact ? 'min-w-[140px]' : 'min-w-[200px]'} flex-1`}>
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('studio.mediabin.searchPlaceholder')}
                className="w-full rounded-full border border-border bg-surface py-1.5 pl-8 pr-8 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label={t('studio.mediabin.clearSearch')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value as SortMode)}
                className="min-h-[34px] rounded-lg border border-border bg-background px-2.5 py-1 text-xs text-slate-200 focus:border-brand-500 focus:outline-none"
              >
                <option value="recent">{t('studio.mediabin.sortRecent')}</option>
                <option value="name">{t('studio.mediabin.sortName')}</option>
                <option value="duration">{t('studio.mediabin.sortDuration')}</option>
                <option value="size">{t('studio.mediabin.sortSize')}</option>
              </select>

              <div className="inline-flex rounded-lg border border-border bg-background p-0.5">
                <button
                  type="button"
                  onClick={() => setViewMode('grid')}
                  aria-label={t('studio.mediabin.viewGrid')}
                  className={`rounded-md p-1.5 ${
                    viewMode === 'grid' ? 'bg-surface-elevated text-white' : 'text-slate-400'
                  }`}
                >
                  <Grid className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('list')}
                  aria-label={t('studio.mediabin.viewList')}
                  className={`rounded-md p-1.5 ${
                    viewMode === 'list' ? 'bg-surface-elevated text-white' : 'text-slate-400'
                  }`}
                >
                  <List className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>

          {/* Visual Proxy Manager Batch Bar (shown when expanded or items selected) */}
          {(!compact || showProxyControls || selectedIds.size > 0) && (
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-[14px] border border-border bg-surface-elevated/50 px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-slate-200">
                {t('studio.proxy.title')}
              </span>
              <div className="inline-flex rounded-lg border border-border bg-surface p-0.5">
                {PROXY_TIERS.map((tier) => (
                  <button
                    key={tier}
                    type="button"
                    onClick={() => setTargetProxyTier(tier)}
                    className={`rounded-md px-2 py-0.5 text-[11px] font-semibold transition ${
                      targetProxyTier === tier
                        ? 'bg-cyan-600 text-white'
                        : 'text-slate-300 hover:text-white'
                    }`}
                  >
                    {t(`studio.proxy.tier.${tier}` as S1StudioTranslationKey)}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {selectedIds.size > 0 && (
                <>
                  <div className="flex items-center gap-1">
                    <input
                      type="text"
                      value={newTagInput}
                      onChange={(e) => setNewTagInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handleAddTagToSelected();
                      }}
                      placeholder={t('studio.mediabin.tags.addPlaceholder')}
                      className="w-28 rounded-lg border border-border bg-background px-2 py-1 text-[11px] text-slate-100 placeholder:text-slate-500 focus:border-brand-500 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={handleAddTagToSelected}
                      className="rounded-lg border border-border bg-surface px-2 py-1 text-[11px] font-medium text-slate-200 hover:bg-surface-hover"
                    >
                      {t('studio.mediabin.tags.add')}
                    </button>
                  </div>

                  <button
                    type="button"
                    disabled={Boolean(batchProgress)}
                    onClick={() => void handleBatchProxyGenerate(Array.from(selectedIds))}
                    className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg studio-cta-primary bg-blue-700 px-3 py-1 text-xs font-semibold text-white transition hover:bg-blue-600 disabled:opacity-50"
                  >
                    <span>
                      {batchProgress
                        ? t('studio.proxy.batch.running', {
                            done: batchProgress.done,
                            total: batchProgress.total,
                          })
                        : t('studio.proxy.batch.selected', { count: selectedIds.size })}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setSelectedIds(new Set())}
                    className="text-[11px] text-slate-400 hover:text-white"
                  >
                    {t('studio.mediabin.clearSelection')}
                  </button>
                </>
              )}

              {selectedIds.size === 0 && missingProxyAssetIds.length > 0 && (
                <button
                  type="button"
                  disabled={Boolean(batchProgress)}
                  onClick={() => void handleBatchProxyGenerate(missingProxyAssetIds)}
                  className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/15 px-3 py-1 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/25 disabled:opacity-50"
                >
                  <span>
                    {batchProgress
                      ? t('studio.proxy.batch.running', {
                          done: batchProgress.done,
                          total: batchProgress.total,
                        })
                      : t('studio.proxy.batch.missing', { count: missingProxyAssetIds.length })}
                  </span>
                </button>
              )}
            </div>
          </div>
          )}

          {proxyNotice && (
            <div
              className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${
                proxyNotice.kind === 'success'
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                  : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
              }`}
            >
              <span className="flex items-center gap-2">
                {proxyNotice.kind === 'success' ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                ) : (
                  <AlertTriangle className="h-4 w-4 text-rose-400" />
                )}
                <span>{proxyNotice.text}</span>
              </span>
              <button type="button" onClick={() => setProxyNotice(null)}>
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Duplicates Smart Folder View */}
          {activeSmartFolder === 'duplicates' ? (
            <div className="rounded-xl border border-border bg-surface p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-slate-100">
                    {t('studio.mediabin.duplicates.title')}
                  </h3>
                  <p className="text-[11px] text-slate-400">
                    {t('studio.mediabin.duplicates.safeNote')}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={loadingDuplicates}
                  onClick={() => void fetchDuplicates()}
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-border bg-surface-elevated px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-surface-hover"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loadingDuplicates ? 'animate-spin' : ''}`} />
                  <span>
                    {loadingDuplicates
                      ? t('studio.mediabin.duplicates.scanning')
                      : t('studio.mediabin.duplicates.scan')}
                  </span>
                </button>
              </div>

              {duplicateGroups.length === 0 ? (
                <p className="mt-4 text-xs text-slate-400">
                  {t('studio.mediabin.duplicates.none')}
                </p>
              ) : (
                <div className="mt-3 space-y-3">
                  <p className="text-xs font-medium text-amber-300">
                    {t('studio.mediabin.duplicates.found', { count: duplicateGroups.length })}
                  </p>
                  {duplicateGroups.map((group) => (
                    <div
                      key={group.groupId}
                      className="rounded-xl border border-border bg-surface-elevated/60 p-3"
                    >
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-slate-100">
                          {group.matchType === 'exact_sha256'
                            ? t('studio.mediabin.duplicates.exact')
                            : t('studio.mediabin.duplicates.perceptual')}
                        </span>
                        <span className="font-mono text-[11px] text-slate-400">
                          {group.assets.length}x
                        </span>
                      </div>
                      <ul className="mt-2 space-y-1">
                        {group.assets.map((dup) => (
                          <li
                            key={dup.id}
                            className="flex items-center justify-between rounded-lg bg-surface px-2.5 py-1.5 text-xs"
                          >
                            <span className="truncate text-slate-200">{dup.filename}</span>
                            <span className="font-mono text-[11px] text-slate-400">
                              {formatFileSize(dup.sizeBytes)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : loading ? (
            <div className="flex items-center justify-center rounded-xl border border-border bg-surface p-10 text-xs text-slate-400">
              {t('studio.mediabin.loading')}
            </div>
          ) : loadError ? (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-200">
              {t('studio.mediabin.errorLoad', { reason: loadError })}
            </div>
          ) : filteredAssets.length === 0 ? (
            <div className={`studio-card flex flex-col items-center justify-center text-center ${compact ? 'p-5' : 'p-10'}`}>
              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-blue-500/15 studio-accent-text">
                <UploadCloud className="h-5 w-5" />
              </div>
              <p className="mt-2.5 text-xs font-semibold text-slate-200">
                {t('studio.mediabin.emptyTitle')}
              </p>
              <p className="mt-1 text-[11px] text-slate-400">
                {compact ? t('studio.mediabin.dropHint') : t('studio.mediabin.emptyDesc')}
              </p>
              {compact && (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="studio-pebble-btn studio-cta-primary mt-3 inline-flex items-center gap-1.5 rounded-full bg-blue-700 px-3.5 py-1.5 text-xs font-semibold text-white"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>{t('studio.mediabin.importBtn')}</span>
                </button>
              )}
            </div>
          ) : (
            /* Asset Grid or List */
            <div
              className={
                compact
                  ? 'flex flex-col gap-2'
                  : viewMode === 'grid'
                    ? 'grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3'
                    : 'flex flex-col gap-2'
              }
            >
              {filteredAssets.map((asset) => {
                const selected = selectedIds.has(asset.id);
                const compat = isMandatoryProxyAsset(asset, browserCaps);
                const isGenerating = generatingAssetIds.has(asset.id);

                return (
                  <article
                    key={asset.id}
                    onClick={() => onSelectAsset?.(asset)}
                    className={`group flex flex-col justify-between rounded-xl border p-3 transition ${
                      selected
                        ? 'border-brand-500 bg-brand-500/10'
                        : 'border-border bg-surface hover:border-slate-600'
                    }`}
                  >
                    <div>
                      {/* Card Header */}
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <button
                            type="button"
                            aria-label={t('studio.mediabin.action.select')}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleSelect(asset.id);
                            }}
                            className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border transition ${
                              selected
                                ? 'border-brand-500 studio-cta-primary bg-blue-700 text-white'
                                : 'border-slate-600 bg-background text-transparent hover:border-slate-400'
                            }`}
                          >
                            <Check className="h-3 w-3" />
                          </button>
                          <span
                            className={`h-2.5 w-2.5 shrink-0 rounded-full ${COLOR_DOT_CLASSES[asset.colorLabel]}`}
                          />
                          <h4
                            title={asset.displayName || asset.originalName || asset.filename}
                            className="truncate text-xs font-semibold text-slate-100"
                          >
                            {asset.displayName || asset.originalName || asset.filename}
                          </h4>
                        </div>

                        <button
                          type="button"
                          aria-label={t('studio.mediabin.action.favorite')}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleToggleFavorite(asset.id);
                          }}
                          className={`shrink-0 rounded p-1 transition ${
                            asset.isFavorite
                              ? 'text-amber-400'
                              : 'text-slate-500 hover:text-slate-300'
                          }`}
                        >
                          <Star className={`h-3.5 w-3.5 ${asset.isFavorite ? 'fill-amber-400' : ''}`} />
                        </button>
                      </div>

                      {/* Technical Meta Row */}
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-slate-400">
                        <span className="uppercase">{asset.codec}</span>
                        {asset.width && asset.height && (
                          <span>
                            {asset.width}×{asset.height}
                          </span>
                        )}
                        {asset.durationUs ? <span>{formatDuration(asset.durationUs)}</span> : null}
                        {asset.sizeBytes ? <span>{formatFileSize(asset.sizeBytes)}</span> : null}
                      </div>

                      {/* Critical Capability Badges: Mandatory Proxy Lock, Stacked Alpha, HDR, VFR, Usage */}
                      <div className="mt-2 flex flex-wrap gap-1">
                        {compat.locked && !compat.stackedAlpha && (
                          <span
                            title={t('studio.mediabin.badge.mandatoryProxyHint')}
                            className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200"
                          >
                            <Lock className="h-2.5 w-2.5" />
                            <span>{t('studio.mediabin.badge.mandatoryProxy')}</span>
                          </span>
                        )}
                        {compat.stackedAlpha && (
                          <span
                            title={t('studio.mediabin.badge.stackedAlphaHint')}
                            className="inline-flex items-center gap-1 rounded-md border border-purple-500/40 bg-purple-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-purple-200"
                          >
                            <Layers className="h-2.5 w-2.5" />
                            <span>{t('studio.mediabin.badge.stackedAlpha')}</span>
                          </span>
                        )}
                        {asset.isHdr && (
                          <span className="rounded-md bg-cyan-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-cyan-300">
                            {t('studio.mediabin.badge.hdr')}
                          </span>
                        )}
                        {asset.isVfr && (
                          <span className="rounded-md bg-orange-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-orange-300">
                            {t('studio.mediabin.badge.vfr')}
                          </span>
                        )}
                        <span
                          className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                            Math.max(asset.usageCount || 0, timelineUsageCounts?.[asset.id] || 0) > 0
                              ? 'bg-emerald-500/15 text-emerald-300'
                              : 'bg-slate-800 text-slate-400'
                          }`}
                        >
                          {Math.max(asset.usageCount || 0, timelineUsageCounts?.[asset.id] || 0) > 0
                            ? t('studio.mediabin.usage.badge', {
                                count: Math.max(
                                  asset.usageCount || 0,
                                  timelineUsageCounts?.[asset.id] || 0,
                                ),
                              })
                            : t('studio.mediabin.usage.unused')}
                        </span>
                      </div>

                      {/* Asset Tags */}
                      {asset.tags && asset.tags.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1">
                          {asset.tags.map((tg) => (
                            <span
                              key={tg}
                              className="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] text-slate-300"
                            >
                              #{tg}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Footer: Proxy Tiers + Folder/Color + Add to Timeline */}
                    <div
                      className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {asset.mediaType === 'video' ? (
                        <div className="flex flex-wrap items-center gap-1">
                          {PROXY_TIERS.map((tier) => {
                            const ready = Boolean(asset.proxies?.[tier]?.ready);
                            return (
                              <button
                                key={tier}
                                type="button"
                                disabled={isGenerating}
                                title={
                                  ready
                                    ? t('studio.proxy.ready', { tier })
                                    : t('studio.proxy.generateSingle', { tier })
                                }
                                onClick={() => void handleGenerateSingleProxy(asset, tier)}
                                className={`rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold transition ${
                                  ready
                                    ? 'bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                                    : 'border border-border bg-surface-elevated text-slate-300 hover:border-cyan-500/50 hover:text-cyan-200'
                                }`}
                              >
                                {isGenerating ? '...' : tier}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <span className="text-[10px] uppercase text-slate-500">
                          {asset.mediaType}
                        </span>
                      )}

                      <div className="flex items-center gap-1.5">
                        {folders.length > 0 && (
                          <select
                            aria-label={t('studio.mediabin.folders.moveTo')}
                            value={asset.folderId || ''}
                            onChange={(e) =>
                              handleMoveAssetToFolder(asset.id, e.target.value || null)
                            }
                            className="max-w-[100px] rounded-md border border-border bg-background px-1.5 py-0.5 text-[10px] text-slate-300"
                          >
                            <option value="">{t('studio.mediabin.folders.unfiled')}</option>
                            {folders.map((f) => (
                              <option key={f.id} value={f.id}>
                                {f.name}
                              </option>
                            ))}
                          </select>
                        )}

                        <select
                          aria-label={t('studio.mediabin.tags.title')}
                          value={asset.colorLabel}
                          onChange={(e) =>
                            handleSetAssetColor(asset.id, e.target.value as AssetColorLabel)
                          }
                          className="rounded-md border border-border bg-background px-1.5 py-0.5 text-[10px] text-slate-300"
                        >
                          {COLOR_LABELS.map((c) => (
                            <option key={c} value={c}>
                              {t(`studio.mediabin.color.${c}` as S1StudioTranslationKey)}
                            </option>
                          ))}
                        </select>

                        {onAddAssetToTimeline && (
                          <button
                            type="button"
                            onClick={() => onAddAssetToTimeline(asset)}
                            className="inline-flex items-center gap-1 rounded-md studio-cta-primary bg-blue-700 px-2 py-1 text-[10px] font-semibold text-white hover:bg-blue-600"
                          >
                            <Plus className="h-3 w-3" />
                            <span>{t('studio.mediabin.action.addToTimeline')}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>
      {showGalleryPicker && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-3">
          <div className="w-full max-w-xl max-h-[82dvh] flex flex-col rounded-2xl border border-slate-700 bg-slate-950 text-slate-100 shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-slate-800 bg-slate-900">
              <div className="flex items-center gap-2">
                <FolderOpen className="h-4 w-4 text-cyan-400" />
                <h3 className="text-sm font-semibold">
                  {lang === 'pt-BR' ? 'Importar da Galeria IMAGEX (somente leitura)' : 'Import from IMAGEX Gallery (read-only)'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowGalleryPicker(false)}
                className="p-1.5 rounded-lg bg-slate-800 text-slate-300 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-3 border-b border-slate-800 flex items-center gap-2">
              <input
                type="text"
                value={galleryQuery}
                onChange={(e) => setGalleryQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void loadGalleryItems(galleryQuery);
                }}
                placeholder={lang === 'pt-BR' ? 'Buscar fotos ou vídeos na galeria...' : 'Search gallery photos or videos...'}
                className="flex-1 px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100 outline-none focus:border-cyan-500"
              />
              <button
                type="button"
                onClick={() => void loadGalleryItems(galleryQuery)}
                className="px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold"
              >
                {lang === 'pt-BR' ? 'Buscar' : 'Search'}
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-3 space-y-1.5">
              {galleryLoading ? (
                <div className="py-10 text-center text-xs text-slate-400">
                  {lang === 'pt-BR' ? 'Carregando galeria IMAGEX...' : 'Loading IMAGEX gallery...'}
                </div>
              ) : galleryItems.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-400">
                  {lang === 'pt-BR'
                    ? 'Nenhum arquivo encontrado em data/albums/.'
                    : 'No media files found in data/albums/.'}
                </div>
              ) : (
                galleryItems.map((item) => (
                  <div
                    key={item.rel_path}
                    className="flex items-center justify-between gap-2 p-2.5 rounded-xl border border-slate-800 bg-slate-900/70"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-slate-100 truncate">{item.filename}</div>
                      <div className="text-[10px] text-slate-400 truncate">
                        {item.album} · {item.media_type} · {(item.size_bytes / (1024 * 1024)).toFixed(2)} MB
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={importingGalleryPath === item.rel_path}
                      onClick={() => void handleImportFromGallery(item.rel_path)}
                      className="px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-[11px] font-semibold shrink-0"
                    >
                      {importingGalleryPath === item.rel_path
                        ? (lang === 'pt-BR' ? 'Importando...' : 'Importing...')
                        : (lang === 'pt-BR' ? 'Importar' : 'Import')}
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
};

export default MediaBinPanel;
