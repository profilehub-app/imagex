import { registerMusicSafetyCleanup } from './musicSafetyCleanup';

const MAX_ENTRIES = 16;
const MAX_TOTAL_CHARS = 1_500_000;
const MAX_SINGLE_ENTRY_CHARS = 600_000;
const MAX_HIDDEN_RAW_BYTES = 440 * 1024;
const FAST_SKIP_MAX_BYTES = 250 * 1024;
const BITMAP_DECODE_TIMEOUT_MS = 1500;
const DEFAULT_MAX_DIM = 512;
const EXTREME_ASPECT_THRESHOLD = 2.2;
const JPEG_QUALITY = 0.86;

export interface LockscreenArtEntry {
  dataUrl: string;
  mimeType: string;
  charLength: number;
  normalized: boolean;
  lastAccessed: number;
}

export interface LockscreenArtValue {
  dataUrl: string;
  mimeType: string;
  normalized: boolean;
}

export interface LockscreenCropRect {
  mode: 'cover' | 'contain';
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  outW: number;
  outH: number;
}

const entries = new Map<string, LockscreenArtEntry>();
const aliases = new Map<string, string>();
let cacheEpoch = 0;
let totalChars = 0;
let accessSeq = 0;

function normalizeMime(mime: string | undefined | null): string {
  const cleaned = (mime || '').trim().toLowerCase().split(';')[0];
  if (!cleaned) return 'image/jpeg';
  if (cleaned === 'image/jpg') return 'image/jpeg';
  return cleaned;
}

function nextAccessTick(): number {
  accessSeq += 1;
  return accessSeq;
}

function deleteAliasesForPrimary(primaryKey: string): void {
  for (const [alias, target] of aliases.entries()) {
    if (target === primaryKey) {
      aliases.delete(alias);
    }
  }
}

function touchEntry(primaryKey: string, entry: LockscreenArtEntry): void {
  entry.lastAccessed = nextAccessTick();
  entries.delete(primaryKey);
  entries.set(primaryKey, entry);
}

function evictIfNeeded(): void {
  while (entries.size > MAX_ENTRIES || totalChars > MAX_TOTAL_CHARS) {
    const oldest = entries.entries().next();
    if (oldest.done) break;
    const [oldestKey, oldestEntry] = oldest.value;
    entries.delete(oldestKey);
    totalChars = Math.max(0, totalChars - oldestEntry.charLength);
    deleteAliasesForPrimary(oldestKey);
  }
}

export function getLockscreenArtEpoch(): number {
  return cacheEpoch;
}

export function getLockscreenArtSync(
  keys: readonly (string | null | undefined)[],
): LockscreenArtValue | null {
  for (const rawKey of keys) {
    if (!rawKey) continue;

    const direct = entries.get(rawKey);
    if (direct) {
      touchEntry(rawKey, direct);
      return {
        dataUrl: direct.dataUrl,
        mimeType: direct.mimeType,
        normalized: direct.normalized,
      };
    }

    const aliasedPrimary = aliases.get(rawKey);
    if (aliasedPrimary) {
      const target = entries.get(aliasedPrimary);
      if (target) {
        touchEntry(aliasedPrimary, target);
        return {
          dataUrl: target.dataUrl,
          mimeType: target.mimeType,
          normalized: target.normalized,
        };
      }
      aliases.delete(rawKey);
    }
  }

  return null;
}

export function setLockscreenArt(
  key: string,
  entry: LockscreenArtValue,
  aliasKeys?: readonly (string | null | undefined)[],
  expectedEpoch?: number,
): boolean {
  if (expectedEpoch !== undefined && expectedEpoch !== cacheEpoch) {
    return false;
  }
  if (!key || !entry?.dataUrl) {
    return false;
  }

  const charLength = entry.dataUrl.length;
  // Never let a single oversized unnormalized data URL evict the entire LRU.
  if (charLength > MAX_SINGLE_ENTRY_CHARS) {
    return false;
  }

  const existing = entries.get(key);
  if (existing) {
    totalChars = Math.max(0, totalChars - existing.charLength);
    entries.delete(key);
  }

  const record: LockscreenArtEntry = {
    dataUrl: entry.dataUrl,
    mimeType: normalizeMime(entry.mimeType),
    charLength,
    normalized: entry.normalized,
    lastAccessed: nextAccessTick(),
  };

  entries.set(key, record);
  totalChars += charLength;

  if (aliasKeys) {
    for (const alias of aliasKeys) {
      if (!alias || alias === key) continue;
      aliases.set(alias, key);
    }
  }

  evictIfNeeded();
  return true;
}

export function clearLockscreenArtCache(): void {
  cacheEpoch += 1;
  entries.clear();
  aliases.clear();
  totalChars = 0;
}

export function getLockscreenArtCacheStats(): { entries: number; aliases: number; totalChars: number; epoch: number } {
  return { entries: entries.size, aliases: aliases.size, totalChars, epoch: cacheEpoch };
}

registerMusicSafetyCleanup(clearLockscreenArtCache);

/**
 * Pure framing calculation for iOS Lock Screen artwork.
 * - Normal aspect ratio (<= 2.2): square center-crop (`cover`), zero upscale.
 * - Extreme aspect ratio (> 2.2): centered `contain` over #000000, zero upscale.
 */
export function computeLockscreenCropRect(
  w: number,
  h: number,
  maxDim = DEFAULT_MAX_DIM,
): LockscreenCropRect {
  const safeW = Math.max(1, Number.isFinite(w) ? Math.round(w) : 1);
  const safeH = Math.max(1, Number.isFinite(h) ? Math.round(h) : 1);
  const safeMax = Math.max(1, Number.isFinite(maxDim) ? Math.round(maxDim) : DEFAULT_MAX_DIM);
  const ratio = safeW / safeH;

  if (ratio > EXTREME_ASPECT_THRESHOLD || ratio < 1 / EXTREME_ASPECT_THRESHOLD) {
    const outSize = Math.min(safeMax, Math.max(safeW, safeH));
    const scale = Math.min(outSize / safeW, outSize / safeH, 1);
    const dw = Math.max(1, Math.round(safeW * scale));
    const dh = Math.max(1, Math.round(safeH * scale));
    return {
      mode: 'contain',
      sx: 0,
      sy: 0,
      sw: safeW,
      sh: safeH,
      dx: Math.round((outSize - dw) / 2),
      dy: Math.round((outSize - dh) / 2),
      dw,
      dh,
      outW: outSize,
      outH: outSize,
    };
  }

  const side = Math.min(safeW, safeH);
  const outSize = Math.min(safeMax, side);
  return {
    mode: 'cover',
    sx: Math.round((safeW - side) / 2),
    sy: Math.round((safeH - side) / 2),
    sw: side,
    sh: side,
    dx: 0,
    dy: 0,
    dw: outSize,
    dh: outSize,
    outW: outSize,
    outH: outSize,
  };
}

function createImageBitmapWithTimeout(
  blob: Blob,
  timeoutMs: number,
): Promise<ImageBitmap> {
  return new Promise<ImageBitmap>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`createImageBitmap timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    createImageBitmap(blob).then(
      (bitmap) => {
        clearTimeout(timer);
        if (settled) {
          try {
            bitmap.close();
          } catch {
            // noop
          }
          return;
        }
        settled = true;
        resolve(bitmap);
      },
      (err) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
  });
}

export async function normalizeCoverForLockscreen(
  blob: Blob,
  mimeType: string | undefined,
  fallbackToDataUrl: (b: Blob) => Promise<string>,
  opts?: { width?: number; height?: number },
): Promise<LockscreenArtValue> {
  const mime = normalizeMime(mimeType || blob.type);
  const maxOptDim = opts?.width ? Math.max(opts.width, opts.height || 0) : 0;

  if (
    (mime === 'image/jpeg' || (mime === 'image/png' && blob.size <= FAST_SKIP_MAX_BYTES)) &&
    blob.size <= FAST_SKIP_MAX_BYTES &&
    (!opts?.width || maxOptDim <= DEFAULT_MAX_DIM)
  ) {
    const dataUrl = await fallbackToDataUrl(blob);
    return {
      dataUrl,
      mimeType: mime || 'image/jpeg',
      normalized: true,
    };
  }

  if (
    typeof document === 'undefined' ||
    document.visibilityState === 'hidden' ||
    typeof createImageBitmap !== 'function'
  ) {
    // Guard iOS MediaRemote IPC: only drop unnormalized legacy blobs > 440 KB while hidden in background.
    // Normalized Layer 1 / Layer 2 covers (<= 440 KB) always return a compact data: URL without canvas.
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && blob.size > MAX_HIDDEN_RAW_BYTES) {
      return {
        dataUrl: '',
        mimeType: mime || 'image/jpeg',
        normalized: false,
      };
    }
    const dataUrl = await fallbackToDataUrl(blob);
    return {
      dataUrl,
      mimeType: mime || 'image/jpeg',
      normalized: false,
    };
  }

  let bitmap: ImageBitmap | null = null;
  let canvas: HTMLCanvasElement | null = null;

  try {
    bitmap = await createImageBitmapWithTimeout(blob, BITMAP_DECODE_TIMEOUT_MS);
    const rect = computeLockscreenCropRect(bitmap.width, bitmap.height, DEFAULT_MAX_DIM);

    canvas = document.createElement('canvas');
    canvas.width = rect.outW;
    canvas.height = rect.outH;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('2D canvas context unavailable');
    }

    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, rect.outW, rect.outH);
    ctx.drawImage(
      bitmap,
      rect.sx,
      rect.sy,
      rect.sw,
      rect.sh,
      rect.dx,
      rect.dy,
      rect.dw,
      rect.dh,
    );

    const dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
    if (!dataUrl || !dataUrl.startsWith('data:image/jpeg')) {
      throw new Error('Canvas toDataURL failed to produce image/jpeg');
    }

    return {
      dataUrl,
      mimeType: 'image/jpeg',
      normalized: true,
    };
  } catch {
    const dataUrl = await fallbackToDataUrl(blob);
    return {
      dataUrl,
      mimeType: mime || 'image/jpeg',
      normalized: false,
    };
  } finally {
    if (bitmap) {
      try {
        bitmap.close();
      } catch {
        // noop
      }
    }
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}
