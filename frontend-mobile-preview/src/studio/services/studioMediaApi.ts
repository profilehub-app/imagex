/**
 * Typed same-origin API client for IMAGEX Studio Sprint 1 (Workstream 3):
 * - Server capabilities & codec catalog/install/rollback (`/api/studio/capabilities*`, `/api/studio/codecs/*`)
 * - Media Bin assets, duplicates & proxy generation (`/api/studio/assets*`)
 * - Resumable chunked uploads (`/api/studio/uploads/init`, `/{sessionId}/chunk`, `/{sessionId}/status`, `/{sessionId}/complete`)
 *
 * Auth: Uses same-origin `credentials: 'include'` (Basic Auth / `album_agent_auth` cookie).
 * Never passes `?auth=` on POST/PUT/PATCH/DELETE (FOR-04).
 */

const STUDIO_API_BASE = '/api/studio';

export class StudioApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(message: string, status: number, code = 'STUDIO_API_ERROR', details?: unknown) {
    super(message);
    this.name = 'StudioApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// ============================================================================
// Server Capabilities & Codecs Types (Section 44)
// ============================================================================

export type FfmpegProfile =
  | 'bundled_essentials'
  | 'ffmpeg_full'
  | 'env'
  | 'system_path'
  | 'imageio_ffmpeg';

export type GpuVendor = 'amd' | 'nvidia' | 'intel' | 'apple' | 'unknown';

export interface GpuAdapterInfo {
  name: string;
  driverVersion: string;
  vendor: GpuVendor;
}

export interface HwEncoderProbeResult {
  encoder: string;
  vendor: GpuVendor;
  codec: 'h264' | 'hevc' | 'av1';
  available: boolean;
  supports10Bit: boolean;
  failureReason?: string | null;
}

export interface ServerStudioCapabilities {
  ffmpeg: {
    version: string;
    activeProfile: FfmpegProfile;
    source: string;
    binPathSanitized?: string;
  };
  gpuAdapters: GpuAdapterInfo[];
  hwEncoders: Record<string, HwEncoderProbeResult>;
  swEncoders: Record<string, boolean>;
  filters: {
    zscaleTonemap: boolean;
    libass: boolean;
    librubberband: boolean;
    arnndn: boolean;
    afftdn: boolean;
    vidstab: boolean;
    ebur128: boolean;
    loudnorm: boolean;
    minterpolate: boolean;
    xfade: boolean;
    acrossfade: boolean;
    sidechaincompress: boolean;
    despill: boolean;
    chromakey: boolean;
    [key: string]: boolean;
  };
  imageDecoders: {
    pillowHeif: boolean;
    ffmpegHeicFallback: boolean;
    rawpy: boolean;
    ffmpegDngFallback: boolean;
    pillowIcc: boolean;
  };
  probeCached: boolean;
  probeDurationMs?: number;
  probedAt: string;
}

export type CodecComponentType =
  | 'in_app_download'
  | 'bundled_status'
  | 'driver_assistant'
  | 'os_store_optional';

export type CodecComponentStatus =
  | 'installed'
  | 'available'
  | 'active'
  | 'installing'
  | 'driver_warning'
  | 'optional_os'
  | 'failed';

export interface CodecCatalogItem {
  componentId: string;
  name: string;
  type: CodecComponentType;
  status: CodecComponentStatus;
  version?: string;
  description?: string;
  sha256?: string;
  downloadSizeBytes?: number;
  diskRequiredBytes?: number;
  officialUrl?: string | null;
  canRollback?: boolean;
  vendor?: GpuVendor;
}

export interface CodecCatalogResponse {
  activeProfile: FfmpegProfile;
  components: CodecCatalogItem[];
}

export interface CodecInstallRequest {
  componentId: string;
  expectedSha256?: string;
  archivePath?: string;
  downloadUrl?: string;
}

export interface CodecInstallResponse {
  jobId: string;
  componentId: string;
  status: 'queued' | 'running' | 'completed';
  eventsUrl: string;
}

export interface CodecRollbackRequest {
  componentId?: string;
  targetProfile?: 'bundled_essentials' | 'ffmpeg_full';
  removeFiles?: boolean;
}

export interface CodecRollbackResponse {
  activeProfile: FfmpegProfile;
  activeJobsUnaffected: number;
  capabilities?: ServerStudioCapabilities;
}

export interface StudioJobEventPayload {
  jobId: string;
  stage?: 'downloading' | 'verifying_sha256' | 'extracting' | 'probing' | 'activating' | 'done' | 'failed' | string;
  status?: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  progress?: number;
  bytesDownloaded?: number;
  totalBytes?: number;
  message?: string;
  errorCode?: string;
  errorMessage?: string;
}

// ============================================================================
// Media Bin & Proxy Manager Types (Section 37 — F17a)
// ============================================================================

export type AssetColorLabel =
  | 'none'
  | 'red'
  | 'orange'
  | 'yellow'
  | 'green'
  | 'cyan'
  | 'blue'
  | 'purple';

export type StudioMediaType = 'video' | 'image' | 'audio' | 'subtitle';

export type ProxyTier = '1080p' | '720p' | '540p';

export type PreviewProxyMode = 'original' | ProxyTier;

export type SmartFolderKey =
  | 'all'
  | 'video'
  | 'image'
  | 'audio'
  | 'hdr_vfr'
  | 'alpha'
  | 'duplicates';

export interface StudioAssetProxyState {
  tier: ProxyTier;
  ready: boolean;
  generating?: boolean;
  url?: string | null;
  sizeBytes?: number;
  stackedAlpha?: boolean;
}

export interface StudioMediaAsset {
  id: string;
  projectId?: string;
  filename: string;
  originalName?: string;
  displayName?: string;
  mediaType: StudioMediaType;
  container: string;
  codec: string;
  audioCodec?: string | null;
  width?: number;
  height?: number;
  fps?: number;
  isVfr?: boolean;
  isHdr?: boolean;
  colorTransfer?: string;
  pixFmt?: string;
  bitDepth?: number;
  chromaSubsampling?: string;
  hasAlpha?: boolean;
  hasAudio?: boolean;
  durationUs?: number;
  sizeBytes?: number;
  contentHash?: string;
  perceptualHash?: string | null;
  browserPlayable?: boolean;
  mandatoryProxyLock?: boolean;
  mandatoryProxyReason?: string | null;
  stackedAlphaRequired?: boolean;
  mediaUrl?: string | null;
  thumbnailUrl?: string | null;
  filmstripUrl?: string | null;
  folderId?: string | null;
  colorLabel: AssetColorLabel;
  tags: string[];
  isFavorite?: boolean;
  usageCount: number;
  proxies: Partial<Record<ProxyTier, StudioAssetProxyState>>;
  createdAt: string;
}

export interface StudioAssetsListParams {
  projectId?: string;
  folderId?: string | null;
  smartFolder?: SmartFolderKey;
  search?: string;
  colorLabel?: AssetColorLabel;
  tag?: string;
  mediaType?: StudioMediaType;
}

export interface StudioAssetsListResponse {
  assets: StudioMediaAsset[];
  total: number;
  folders?: Array<{
    id: string;
    name: string;
    parentId?: string | null;
    colorLabel?: AssetColorLabel;
  }>;
  tags?: Array<{
    id: string;
    name: string;
    colorLabel: AssetColorLabel;
  }>;
}

export interface StudioDuplicateGroup {
  groupId: string;
  matchType: 'exact_sha256' | 'perceptual_dhash';
  similarity?: number;
  canonicalAssetId: string;
  assets: StudioMediaAsset[];
}

export interface StudioDuplicatesResponse {
  groups: StudioDuplicateGroup[];
  totalGroups: number;
}

export interface ProxyGenerateRequest {
  tiers: ProxyTier[];
  force?: boolean;
  reason?: string;
  mandatory?: boolean;
  stackedAlpha?: boolean;
}

export interface ProxyGenerateResponse {
  assetId: string;
  jobId?: string;
  tiers: ProxyTier[];
  status: 'queued' | 'running' | 'completed';
  eventsUrl?: string;
}

// ============================================================================
// Resumable Chunked Upload Types (RT-08)
// ============================================================================

export interface UploadInitRequest {
  filename: string;
  sizeBytes: number;
  mimeType: string;
  projectId?: string;
  folderId?: string | null;
  chunkSizeBytes?: number;
  fileFingerprint?: string;
  sha256Expected?: string;
}

export interface UploadInitResponse {
  uploadId: string;
  chunkSizeBytes: number;
  totalChunks: number;
  receivedChunks: number[];
  expiresAt?: string;
}

export interface UploadStatusResponse {
  uploadId: string;
  filename: string;
  sizeBytes: number;
  chunkSizeBytes: number;
  totalChunks: number;
  receivedChunks: number[];
  bytesReceived: number;
  completed: boolean;
}

export interface UploadChunkResponse {
  uploadId: string;
  chunkIndex: number;
  receivedBytes: number;
  receivedChunksCount: number;
  totalChunks: number;
}

export interface UploadCompleteResponse {
  uploadId: string;
  asset?: StudioMediaAsset;
  filePath?: string;
}

export interface ResumableUploadProgress {
  uploadId: string;
  filename: string;
  loadedBytes: number;
  totalBytes: number;
  percent: number;
  chunkIndex: number;
  totalChunks: number;
  attempt: number;
  status:
    | 'initializing'
    | 'uploading'
    | 'retrying'
    | 'completing'
    | 'completed'
    | 'aborted'
    | 'error';
  errorMessage?: string;
}

export interface ResumableUploadOptions {
  projectId?: string;
  folderId?: string | null;
  chunkSizeBytes?: number;
  maxRetriesPerChunk?: number;
  signal?: AbortSignal;
  onProgress?: (progress: ResumableUploadProgress) => void;
}

// ============================================================================
// Core HTTP Helper
// ============================================================================

async function studioFetchJson<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const url = path.startsWith('http') || path.startsWith('/api/')
    ? path
    : `${STUDIO_API_BASE}${path.startsWith('/') ? path : `/${path}`}`;

  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData) && !(init.body instanceof Blob) && !(init.body instanceof ArrayBuffer)) {
    if (!headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
  }
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers,
      credentials: 'include',
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new StudioApiError('Request aborted', 0, 'ABORTED', err);
    }
    throw new StudioApiError(
      err instanceof Error ? err.message : 'Network error',
      0,
      'NETWORK_ERROR',
      err,
    );
  }

  const contentType = response.headers.get('content-type') || '';
  let payload: unknown = null;
  if (contentType.includes('application/json')) {
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
  } else {
    try {
      payload = await response.text();
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    const obj = (payload && typeof payload === 'object') ? (payload as Record<string, unknown>) : null;
    const detailObj =
      obj?.detail && typeof obj.detail === 'object'
        ? (obj.detail as Record<string, unknown>)
        : null;
    const code =
      (typeof detailObj?.errorCode === 'string' && detailObj.errorCode) ||
      (typeof obj?.errorCode === 'string' && obj.errorCode) ||
      (typeof obj?.code === 'string' && obj.code) ||
      `HTTP_${response.status}`;
    const message =
      (typeof detailObj?.message === 'string' && detailObj.message) ||
      (typeof obj?.detail === 'string' && obj.detail) ||
      (typeof obj?.message === 'string' && obj.message) ||
      (typeof obj?.error === 'string' && obj.error) ||
      (typeof payload === 'string' && payload.trim()) ||
      `Studio API request failed (${response.status})`;
    throw new StudioApiError(message, response.status, code, payload);
  }

  return payload as T;
}

// ============================================================================
// Capabilities & Codecs Endpoints
// ============================================================================

export async function getStudioCapabilities(signal?: AbortSignal): Promise<ServerStudioCapabilities> {
  return studioFetchJson<ServerStudioCapabilities>('/capabilities', {
    method: 'GET',
    signal,
  });
}

export async function refreshStudioCapabilities(signal?: AbortSignal): Promise<ServerStudioCapabilities> {
  return studioFetchJson<ServerStudioCapabilities>('/capabilities/refresh', {
    method: 'POST',
    signal,
  });
}

export async function getCodecCatalog(signal?: AbortSignal): Promise<CodecCatalogResponse> {
  const raw = await studioFetchJson<Record<string, unknown>>('/codecs/catalog', {
    method: 'GET',
    signal,
  });
  const rawComponents = Array.isArray(raw.components) ? raw.components : [];
  const components: CodecCatalogItem[] = rawComponents.map((entry) => {
    const item = (entry ?? {}) as Record<string, unknown>;
    const rawStatus = String(item.status ?? 'available');
    const normalizedStatus = (rawStatus === 'not_installed' ? 'available' : rawStatus) as CodecCatalogItem['status'];
    return {
      ...(item as unknown as CodecCatalogItem),
      type: (item.type ?? item.kind ?? 'in_app_download') as CodecCatalogItem['type'],
      status: normalizedStatus,
    };
  });
  return {
    activeProfile: String(raw.activeProfile ?? 'bundled_essentials'),
    components,
  } as CodecCatalogResponse;
}

export async function installCodecComponent(
  req: CodecInstallRequest,
  signal?: AbortSignal,
): Promise<CodecInstallResponse> {
  const raw = await studioFetchJson<Record<string, unknown>>('/codecs/install', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
  const rawStatus = String(raw.status ?? 'completed');
  const normalizedStatus = (rawStatus === 'active' ? 'completed' : rawStatus) as CodecInstallResponse['status'];
  return {
    jobId: String(raw.jobId ?? raw.job_id ?? ''),
    componentId: String(raw.componentId ?? raw.component_id ?? req.componentId),
    status: normalizedStatus,
    eventsUrl: String(raw.eventsUrl ?? raw.events_url ?? ''),
  };
}

export async function rollbackCodecComponent(
  req: CodecRollbackRequest = { componentId: 'ffmpeg_full', targetProfile: 'bundled_essentials' },
  signal?: AbortSignal,
): Promise<CodecRollbackResponse> {
  return studioFetchJson<CodecRollbackResponse>('/codecs/rollback', {
    method: 'POST',
    body: JSON.stringify({
      componentId: req.componentId ?? 'ffmpeg_full',
      targetProfile: req.targetProfile ?? 'bundled_essentials',
      removeFiles: req.removeFiles ?? false,
    }),
    signal,
  });
}

export function subscribeStudioJobEvents(
  jobId: string,
  handlers: {
    onEvent: (event: StudioJobEventPayload) => void;
    onError?: (err: Event) => void;
    eventsUrl?: string;
  },
): () => void {
  if (typeof EventSource === 'undefined' || !jobId) {
    return () => {};
  }
  const url = handlers.eventsUrl || `${STUDIO_API_BASE}/jobs/${encodeURIComponent(jobId)}/events`;
  const source = new EventSource(url, { withCredentials: true });

  const parseAndEmit = (ev: MessageEvent) => {
    try {
      const parsed = JSON.parse(ev.data) as StudioJobEventPayload;
      handlers.onEvent(parsed);
      if (parsed.status === 'completed' || parsed.status === 'failed' || parsed.status === 'cancelled' || parsed.stage === 'done') {
        source.close();
      }
    } catch {
      // Ignore non-JSON heartbeat frames
    }
  };

  source.onmessage = parseAndEmit;
  source.addEventListener('progress', parseAndEmit as EventListener);
  source.addEventListener('done', parseAndEmit as EventListener);
  source.addEventListener('failed', parseAndEmit as EventListener);
  source.onerror = (err) => {
    handlers.onError?.(err);
  };

  return () => {
    source.close();
  };
}

// ============================================================================
// Media Bin Assets, Duplicates & Proxies Endpoints
// ============================================================================

export function normalizeStudioAsset(raw: Record<string, unknown>): StudioMediaAsset {
  const meta = (raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {}) as Record<string, unknown>;
  const originalPath = String(raw.original_path ?? raw.originalPath ?? '');
  const fallbackFilename = originalPath.split(/[\\/]/).pop() || String(raw.source_ref ?? raw.id ?? 'media');
  const rawOriginalName =
    raw.original_filename ?? raw.originalFilename ?? raw.original_name ?? raw.originalName ?? meta.original_name ?? meta.originalName;
  const rawDisplayName =
    raw.display_name ?? raw.displayName ?? meta.display_name ?? meta.displayName;
  const originalName = rawOriginalName ? String(rawOriginalName) : undefined;
  const displayName = rawDisplayName ? String(rawDisplayName) : undefined;
  const filename = String(
    displayName ?? originalName ?? raw.filename ?? meta.filename ?? fallbackFilename,
  );
  const extFromName = filename.includes('.') ? filename.split('.').pop() || '' : '';
  const fpsNum = Number(raw.fps_num ?? raw.fpsNum ?? 0);
  const fpsDen = Number(raw.fps_den ?? raw.fpsDen ?? 1) || 1;
  const computedFps = typeof raw.fps === 'number' ? raw.fps : (fpsNum > 0 ? Math.round((fpsNum / fpsDen) * 1000) / 1000 : undefined);
  const existingProxies = (raw.proxies && typeof raw.proxies === 'object' ? raw.proxies : {}) as Record<string, unknown>;
  const p1080 = raw.proxy_1080p_path ?? raw.proxy1080pPath ?? existingProxies['1080p'];
  const p720 = raw.proxy_720p_path ?? raw.proxy720pPath ?? existingProxies['720p'];
  const p540 = raw.proxy_540p_path ?? raw.proxy540pPath ?? existingProxies['540p'];
  const pStacked = raw.proxy_stacked_alpha_path ?? raw.proxyStackedAlphaPath;
  const proxies: StudioMediaAsset['proxies'] = {
    '1080p': p1080 ? { tier: '1080p', ready: true, url: String(p1080) } : undefined,
    '720p': p720 ? { tier: '720p', ready: true, url: String(p720) } : undefined,
    '540p': p540 ? { tier: '540p', ready: true, url: String(p540) } : undefined,
  };
  const durationUs = Number(raw.duration_us ?? raw.durationUs ?? 0);
  return {
    id: String(raw.id ?? ''),
    projectId: String(raw.project_id ?? raw.projectId ?? 'default'),
    filename,
    originalName,
    displayName,
    mediaType: String(raw.media_type ?? raw.mediaType ?? 'video') as StudioMediaAsset['mediaType'],
    codec: String(raw.codec ?? meta.codecName ?? ''),
    container: String(raw.container ?? meta.formatName ?? extFromName),
    sizeBytes: Number(raw.sizeBytes ?? raw.size_bytes ?? meta.fileSizeBytes ?? 0),
    width: raw.width != null ? Number(raw.width) : undefined,
    height: raw.height != null ? Number(raw.height) : undefined,
    durationUs,
    durationSec: durationUs > 0 ? durationUs / 1_000_000 : undefined,
    fps: computedFps,
    pixFmt: (raw.pix_fmt ?? raw.pixFmt) as string | undefined,
    bitDepth: raw.bit_depth != null ? Number(raw.bit_depth) : (raw.bitDepth != null ? Number(raw.bitDepth) : undefined),
    chromaSubsampling: (raw.chroma_subsampling ?? raw.chromaSubsampling) as string | undefined,
    isVfr: Boolean(raw.is_vfr ?? raw.isVfr ?? raw.vfr_detected ?? false),
    isHdr: Boolean(raw.is_hdr ?? raw.isHdr ?? false),
    hasAlpha: Boolean(raw.has_alpha ?? raw.hasAlpha ?? false),
    hasStackedAlpha: Boolean(pStacked || raw.hasStackedAlpha),
    browserPlayable: Boolean(raw.browser_playable ?? raw.browserPlayable ?? true),
    requiresMandatoryProxy: Boolean(raw.requires_mandatory_proxy ?? raw.requiresMandatoryProxy ?? meta.requiresMandatoryProxy ?? false),
    colorLabel: String(raw.color_label ?? raw.colorLabel ?? 'none') as StudioMediaAsset['colorLabel'],
    folderId: (raw.folder_id ?? raw.folderId ?? null) as string | null,
    isFavorite: Boolean(raw.is_favorite ?? raw.isFavorite ?? false),
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
    usageCount: Number(raw.usageCount ?? raw.usage_count ?? 0),
    contentHash: (raw.content_hash ?? raw.contentHash) as string | undefined,
    mediaUrl: (raw.media_url ?? raw.mediaUrl ?? (raw.id ? `/api/studio/assets/${String(raw.id)}/media` : null)) as string | null,
    thumbnailUrl: (raw.thumbnail_url ?? raw.thumbnailUrl ?? (raw.id && (raw.media_type ?? raw.mediaType ?? 'video') !== 'audio' ? `/api/studio/assets/${String(raw.id)}/thumbnail` : null)) as string | null,
    proxies,
    createdAt: String(raw.created_at ?? raw.createdAt ?? ''),
  } as StudioMediaAsset;
}

export async function listStudioAssets(
  params: StudioAssetsListParams = {},
  signal?: AbortSignal,
): Promise<StudioAssetsListResponse> {
  const qs = new URLSearchParams();
  if (params.projectId) qs.set('project_id', params.projectId);
  if (params.folderId) qs.set('folder_id', params.folderId);
  if (params.smartFolder && params.smartFolder !== 'all') qs.set('smart_folder', params.smartFolder);
  if (params.search?.trim()) qs.set('search', params.search.trim());
  if (params.colorLabel && params.colorLabel !== 'none') qs.set('color_label', params.colorLabel);
  if (params.tag) qs.set('tag', params.tag);
  if (params.mediaType) qs.set('media_type', params.mediaType);

  const query = qs.toString();
  const raw = await studioFetchJson<Record<string, unknown>>(
    query ? `/assets?${query}` : '/assets',
    { method: 'GET', signal },
  );
  const rawAssets = Array.isArray(raw.assets) ? raw.assets : [];
  const assets = rawAssets.map((item) => normalizeStudioAsset((item ?? {}) as Record<string, unknown>));
  return {
    total: Number(raw.total ?? assets.length),
    assets,
    folders: Array.isArray(raw.folders) ? (raw.folders as StudioAssetsListResponse['folders']) : [],
    tags: Array.isArray(raw.tags) ? (raw.tags as StudioAssetsListResponse['tags']) : [],
  } as StudioAssetsListResponse;
}

export async function getStudioAssetDuplicates(
  projectId?: string,
  signal?: AbortSignal,
): Promise<StudioDuplicatesResponse> {
  const qs = projectId ? `?project_id=${encodeURIComponent(projectId)}` : '';
  const raw = await studioFetchJson<Record<string, unknown>>(`/assets/duplicates${qs}`, {
    method: 'GET',
    signal,
  });
  const rawGroups = Array.isArray(raw.groups) ? raw.groups : [];
  const groups = rawGroups.map((entry, idx) => {
    const g = (entry ?? {}) as Record<string, unknown>;
    const rawAssets = Array.isArray(g.assets) ? g.assets : [];
    const assets = rawAssets.map((a) => normalizeStudioAsset((a ?? {}) as Record<string, unknown>));
    const contentHash = String(g.content_hash ?? g.contentHash ?? idx);
    return {
      groupId: String(g.groupId ?? `sha256:${contentHash.slice(0, 16)}`),
      matchType: (g.matchType ?? 'exact_sha256') as 'exact_sha256' | 'visual_dhash',
      canonicalAssetId: String(g.canonicalAssetId ?? assets[0]?.id ?? ''),
      assets,
    };
  });
  return {
    totalGroups: Number(raw.totalGroups ?? groups.length),
    groups,
  } as StudioDuplicatesResponse;
}

export async function generateAssetProxy(
  assetId: string,
  req: ProxyGenerateRequest,
  signal?: AbortSignal,
): Promise<ProxyGenerateResponse> {
  const profile = req.tiers[0] ?? '720p';
  const raw = await studioFetchJson<Record<string, unknown>>(
    `/assets/${encodeURIComponent(assetId)}/proxy/generate`,
    {
      method: 'POST',
      body: JSON.stringify({
        profile,
        stacked_alpha: req.stackedAlpha ?? null,
        tiers: req.tiers,
        force: req.force ?? false,
        reason: req.reason,
        mandatory: req.mandatory ?? false,
      }),
      signal,
    },
  );
  return {
    assetId: String(raw.assetId ?? raw.asset_id ?? assetId),
    jobId: typeof raw.jobId === 'string' ? raw.jobId : typeof raw.job_id === 'string' ? raw.job_id : undefined,
    tiers: req.tiers,
    status: (raw.status as ProxyGenerateResponse['status']) ?? 'completed',
    eventsUrl: typeof raw.eventsUrl === 'string' ? raw.eventsUrl : undefined,
  };
}

export async function generateBatchAssetProxies(
  assetIds: string[],
  tiers: ProxyTier[],
  options: {
    concurrency?: number;
    force?: boolean;
    reason?: string;
    signal?: AbortSignal;
    onProgress?: (completed: number, total: number, lastAssetId: string) => void;
  } = {},
): Promise<{ succeeded: ProxyGenerateResponse[]; failed: Array<{ assetId: string; error: string }> }> {
  const uniqueIds = Array.from(new Set(assetIds));
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 2, 4));
  const succeeded: ProxyGenerateResponse[] = [];
  const failed: Array<{ assetId: string; error: string }> = [];
  let cursor = 0;
  let completed = 0;

  async function worker() {
    while (cursor < uniqueIds.length) {
      if (options.signal?.aborted) break;
      const currentIndex = cursor++;
      const assetId = uniqueIds[currentIndex];
      try {
        const res = await generateAssetProxy(
          assetId,
          { tiers, force: options.force, reason: options.reason },
          options.signal,
        );
        succeeded.push(res);
      } catch (err) {
        failed.push({
          assetId,
          error: err instanceof Error ? err.message : 'Proxy generation failed',
        });
      } finally {
        completed++;
        options.onProgress?.(completed, uniqueIds.length, assetId);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, uniqueIds.length) }, () => worker()));
  return { succeeded, failed };
}

// ============================================================================
// Resumable Chunked Upload Endpoints & Orchestrator (RT-08)
// ============================================================================

const DEFAULT_CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB chunks (>= 1 MiB backend floor)
const UPLOAD_SESSION_PREFIX = 'imagex_studio_upload_v1:';

function buildFileFingerprint(file: File, projectId?: string): string {
  return `${projectId || 'default'}:${file.name}:${file.size}:${file.lastModified}`;
}

function loadStoredUploadId(fingerprint: string): string | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    return sessionStorage.getItem(`${UPLOAD_SESSION_PREFIX}${fingerprint}`);
  } catch {
    return null;
  }
}

function saveStoredUploadId(fingerprint: string, uploadId: string): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    sessionStorage.setItem(`${UPLOAD_SESSION_PREFIX}${fingerprint}`, uploadId);
  } catch {
    // Non-fatal in private browsing / quota constrained contexts
  }
}

function clearStoredUploadId(fingerprint: string): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    sessionStorage.removeItem(`${UPLOAD_SESSION_PREFIX}${fingerprint}`);
  } catch {
    // Non-fatal
  }
}

function normalizeReceivedChunks(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n >= 0);
}

export async function initResumableUpload(
  req: UploadInitRequest,
  signal?: AbortSignal,
): Promise<UploadInitResponse> {
  const chunkSize = Math.max(1_048_576, req.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE_BYTES);
  const raw = await studioFetchJson<Record<string, unknown>>('/uploads/init', {
    method: 'POST',
    body: JSON.stringify({
      project_id: req.projectId || 'default',
      filename: req.filename,
      total_bytes: req.sizeBytes,
      chunk_size: chunkSize,
      mime_type: req.mimeType || 'application/octet-stream',
      client_fingerprint: req.fileFingerprint || '',
      sha256_expected: req.sha256Expected ?? null,
    }),
    signal,
  });

  const resolvedChunkSize = Number(raw.chunk_size ?? raw.chunkSizeBytes ?? chunkSize);
  const totalChunks = Number(
    raw.total_chunks ?? raw.totalChunks ?? Math.max(1, Math.ceil(req.sizeBytes / resolvedChunkSize)),
  );

  return {
    uploadId: String(raw.session_id ?? raw.uploadId ?? raw.id ?? ''),
    chunkSizeBytes: resolvedChunkSize,
    totalChunks,
    receivedChunks: normalizeReceivedChunks(raw.received_chunks ?? raw.receivedChunks),
    expiresAt: typeof raw.expires_at === 'string' ? raw.expires_at : typeof raw.expiresAt === 'string' ? raw.expiresAt : undefined,
  };
}

export async function getResumableUploadStatus(
  uploadId: string,
  signal?: AbortSignal,
): Promise<UploadStatusResponse> {
  const raw = await studioFetchJson<Record<string, unknown>>(
    `/uploads/${encodeURIComponent(uploadId)}/status`,
    { method: 'GET', signal },
  );
  const statusStr = String(raw.status ?? '');
  return {
    uploadId: String(raw.session_id ?? raw.uploadId ?? uploadId),
    filename: String(raw.filename ?? ''),
    sizeBytes: Number(raw.total_bytes ?? raw.sizeBytes ?? 0),
    chunkSizeBytes: Number(raw.chunk_size ?? raw.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE_BYTES),
    totalChunks: Number(raw.total_chunks ?? raw.totalChunks ?? 1),
    receivedChunks: normalizeReceivedChunks(raw.received_chunks ?? raw.receivedChunks),
    bytesReceived: Number(raw.bytes_received ?? raw.bytesReceived ?? 0),
    completed: Boolean(raw.completed ?? statusStr === 'completed'),
  };
}

export async function uploadResumableChunk(
  uploadId: string,
  chunkIndex: number,
  chunkBlob: Blob,
  signal?: AbortSignal,
): Promise<UploadChunkResponse> {
  const qs = new URLSearchParams({ chunk_index: String(chunkIndex) });
  const raw = await studioFetchJson<Record<string, unknown>>(
    `/uploads/${encodeURIComponent(uploadId)}/chunk?${qs.toString()}`,
    {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Chunk-Index': String(chunkIndex),
      },
      body: chunkBlob,
      signal,
    },
  );
  return {
    uploadId: String(raw.session_id ?? raw.uploadId ?? uploadId),
    chunkIndex: Number(raw.chunk_index ?? raw.chunkIndex ?? chunkIndex),
    receivedBytes: Number(raw.bytes_received ?? raw.receivedBytes ?? chunkBlob.size),
    receivedChunksCount: Array.isArray(raw.received_chunks) ? raw.received_chunks.length : Number(raw.received_chunks_count ?? raw.receivedChunksCount ?? 0),
    totalChunks: Number(raw.total_chunks ?? raw.totalChunks ?? 1),
  };
}

export async function completeResumableUpload(
  uploadId: string,
  signal?: AbortSignal,
): Promise<UploadCompleteResponse> {
  const raw = await studioFetchJson<Record<string, unknown>>(
    `/uploads/${encodeURIComponent(uploadId)}/complete`,
    {
      method: 'POST',
      body: JSON.stringify({ auto_ingest: true }),
      signal,
    },
  );
  return {
    uploadId: String(raw.session_id ?? raw.uploadId ?? uploadId),
    asset: raw.asset && typeof raw.asset === 'object' ? normalizeStudioAsset(raw.asset as Record<string, unknown>) : undefined,
    filePath: typeof raw.file_path === 'string' ? raw.file_path : undefined,
  };
}

async function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new StudioApiError('Upload aborted', 0, 'ABORTED');
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onOnline);
      }
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };
    const onOnline = () => finish();
    const onAbort = () => finish(new StudioApiError('Upload aborted', 0, 'ABORTED'));
    const timer = setTimeout(() => finish(), ms);
    if (typeof window !== 'undefined' && typeof navigator !== 'undefined' && navigator.onLine === false) {
      window.addEventListener('online', onOnline, { once: true });
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isRetryableUploadError(err: unknown): boolean {
  if (err instanceof StudioApiError) {
    if (err.code === 'ABORTED') return false;
    if (err.status === 0) return true; // Network drop
    if (err.status === 408 || err.status === 429 || err.status >= 500) return true;
    return false;
  }
  return true;
}

/**
 * Resumable chunked upload orchestrator:
 * 1. Reuses an existing `uploadId` from `sessionStorage` if available and queries `/uploads/{id}/status`.
 * 2. Skips already-received chunks automatically.
 * 3. Retries transient network drops / 5xx with exponential backoff and online-event resume.
 * 4. Calls `/uploads/{id}/complete` to finalize and ingest the asset.
 */
export async function uploadFileResumable(
  file: File,
  options: ResumableUploadOptions = {},
): Promise<UploadCompleteResponse> {
  const { projectId, folderId, signal, onProgress } = options;
  const requestedChunkSize = Math.max(1_048_576, options.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE_BYTES);
  const maxRetries = Math.max(1, options.maxRetriesPerChunk ?? 4);
  const fingerprint = buildFileFingerprint(file, projectId);

  let uploadId = loadStoredUploadId(fingerprint) || '';
  let chunkSizeBytes = requestedChunkSize;
  let totalChunks = Math.max(1, Math.ceil(file.size / chunkSizeBytes));
  let receivedSet = new Set<number>();

  const emit = (
    status: ResumableUploadProgress['status'],
    chunkIndex: number,
    attempt: number,
    loadedBytes: number,
    errorMessage?: string,
  ) => {
    const percent =
      file.size <= 0
        ? (status === 'completed' ? 100 : 0)
        : Math.min(100, Math.round((loadedBytes / file.size) * 100));
    onProgress?.({
      uploadId,
      filename: file.name,
      loadedBytes,
      totalBytes: file.size,
      percent,
      chunkIndex,
      totalChunks,
      attempt,
      status,
      errorMessage,
    });
  };

  try {
    emit('initializing', 0, 1, 0);

    // Try resuming an interrupted session via /uploads/{id}/status
    let resumed = false;
    if (uploadId) {
      try {
        const statusRes = await getResumableUploadStatus(uploadId, signal);
        if (!statusRes.completed && statusRes.sizeBytes === file.size) {
          chunkSizeBytes = statusRes.chunkSizeBytes || requestedChunkSize;
          totalChunks = statusRes.totalChunks || Math.max(1, Math.ceil(file.size / chunkSizeBytes));
          receivedSet = new Set(statusRes.receivedChunks || []);
          resumed = true;
        }
      } catch (err) {
        if (err instanceof StudioApiError && err.code === 'ABORTED') throw err;
        clearStoredUploadId(fingerprint);
        uploadId = '';
      }
    }

    if (!resumed) {
      const initRes = await initResumableUpload(
        {
          filename: file.name,
          sizeBytes: file.size,
          mimeType: file.type || 'application/octet-stream',
          projectId,
          folderId: folderId ?? null,
          chunkSizeBytes: requestedChunkSize,
          fileFingerprint: fingerprint,
        },
        signal,
      );
      uploadId = initRes.uploadId;
      chunkSizeBytes = initRes.chunkSizeBytes || requestedChunkSize;
      totalChunks = initRes.totalChunks || Math.max(1, Math.ceil(file.size / chunkSizeBytes));
      receivedSet = new Set(initRes.receivedChunks || []);
      saveStoredUploadId(fingerprint, uploadId);
    }

    const computeLoadedBytes = (): number => {
      let sum = 0;
      for (const idx of receivedSet) {
        const start = idx * chunkSizeBytes;
        const end = Math.min(file.size, start + chunkSizeBytes);
        sum += Math.max(0, end - start);
      }
      return sum;
    };

    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
      if (signal?.aborted) {
        throw new StudioApiError('Upload aborted', 0, 'ABORTED');
      }
      if (receivedSet.has(chunkIndex)) {
        emit('uploading', chunkIndex + 1, 1, computeLoadedBytes());
        continue;
      }

      const start = chunkIndex * chunkSizeBytes;
      const end = Math.min(file.size, start + chunkSizeBytes);
      const blob = file.slice(start, end);

      let attempt = 0;
      while (true) {
        attempt++;
        try {
          emit(attempt > 1 ? 'retrying' : 'uploading', chunkIndex + 1, attempt, computeLoadedBytes());
          await uploadResumableChunk(uploadId, chunkIndex, blob, signal);
          receivedSet.add(chunkIndex);
          emit('uploading', chunkIndex + 1, attempt, computeLoadedBytes());
          break;
        } catch (err) {
          if (!isRetryableUploadError(err) || attempt >= maxRetries) {
            throw err;
          }
          const backoffMs = Math.min(8000, 600 * Math.pow(2, attempt - 1));
          emit('retrying', chunkIndex + 1, attempt + 1, computeLoadedBytes());
          await waitWithAbort(backoffMs, signal);

          try {
            const statusAfterDrop = await getResumableUploadStatus(uploadId, signal);
            for (const r of statusAfterDrop.receivedChunks || []) {
              receivedSet.add(r);
            }
            if (receivedSet.has(chunkIndex)) {
              break;
            }
          } catch (statusErr) {
            if (statusErr instanceof StudioApiError && statusErr.code === 'ABORTED') {
              throw statusErr;
            }
          }
        }
      }
    }

    emit('completing', totalChunks, 1, file.size);
    const completed = await completeResumableUpload(uploadId, signal);
    clearStoredUploadId(fingerprint);
    emit('completed', totalChunks, 1, file.size);
    return completed;
  } catch (err) {
    if (err instanceof StudioApiError && err.code === 'ABORTED') {
      emit('aborted', 0, 1, 0);
      throw err;
    }
    const msg = err instanceof Error ? err.message : 'Upload failed';
    emit('error', 0, 1, 0, msg);
    throw err;
  }
}
