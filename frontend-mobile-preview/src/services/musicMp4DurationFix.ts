/**
 * Client-side defense-in-depth for the iOS Safari / CoreMedia 2x duration bug
 * on YouTube DASH fragmented M4A (`ftyp=dash`, `mvex` + empty `stbl` + non-zero
 * `mvhd`/`tkhd`/`mdhd` durations).
 *
 * 1. `patchFragmentedMp4BlobIfNeeded`: patches the first <=64 KB of any already-saved
 *    IndexedDB offline Blob in memory (zero re-download required) without changing
 *    byte offsets or file size.
 * 2. `resolveEffectiveDurationSec`: detects when WebKit still reports ~2x the known
 *    track duration and caps playback/UI duration so the player never sits in silence.
 */

const MAX_HEADER_PROBE_BYTES = 65_536;

function readUint32(view: DataView, offset: number): number {
  return view.getUint32(offset, false);
}

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

function writeZeroBytes(bytes: Uint8Array, offset: number, count: number): void {
  for (let i = 0; i < count; i += 1) {
    bytes[offset + i] = 0;
  }
}

/**
 * Inspect a byte prefix (<= 64 KB) of an MP4/M4A file.
 * If it is a fragmented MP4 (`mvex` present and `stbl/stts` has 0 entries) with
 * non-zero `mvhd`/`tkhd`/`mdhd` durations, zeroes those duration fields in-place
 * and returns `true`. Otherwise returns `false` without mutating `bytes`.
 */
export function patchDashMoovDurationsInPlace(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 24) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let pos = 0;
  let hasFtyp = false;
  let moovStart = -1;
  let moovEnd = -1;

  while (pos + 8 <= bytes.byteLength) {
    let size = readUint32(view, pos);
    const type = readFourCC(bytes, pos + 4);
    if (size === 1) {
      // 64-bit extended size not expected for ftyp/moov prefix
      return false;
    }
    if (size < 8) return false;
    if (type === 'ftyp') {
      hasFtyp = true;
    } else if (type === 'moov') {
      if (pos + size > bytes.byteLength) return false;
      moovStart = pos;
      moovEnd = pos + size;
      break;
    }
    pos += size;
  }

  if (!hasFtyp || moovStart < 0 || moovEnd < 0) return false;

  let hasMvex = false;
  let hasNonEmptyStts = false;
  const durationFields: Array<{ offset: number; length: 4 | 8 }> = [];

  const scanContainer = (start: number, end: number): void => {
    let p = start;
    while (p + 8 <= end) {
      const size = readUint32(view, p);
      if (size < 8 || p + size > end) break;
      const type = readFourCC(bytes, p + 4);
      const boxEnd = p + size;

      if (type === 'mvex') {
        hasMvex = true;
      } else if (type === 'stts') {
        if (p + 16 <= boxEnd && readUint32(view, p + 12) > 0) {
          hasNonEmptyStts = true;
        }
      } else if (type === 'mvhd' || type === 'mdhd') {
        if (p + 9 <= boxEnd) {
          const ver = bytes[p + 8];
          if (ver === 0 && p + 28 <= boxEnd) {
            if (readUint32(view, p + 24) !== 0) {
              durationFields.push({ offset: p + 24, length: 4 });
            }
          } else if (ver === 1 && p + 40 <= boxEnd) {
            if (readUint32(view, p + 32) !== 0 || readUint32(view, p + 36) !== 0) {
              durationFields.push({ offset: p + 32, length: 8 });
            }
          }
        }
      } else if (type === 'tkhd') {
        if (p + 9 <= boxEnd) {
          const ver = bytes[p + 8];
          if (ver === 0 && p + 32 <= boxEnd) {
            if (readUint32(view, p + 28) !== 0) {
              durationFields.push({ offset: p + 28, length: 4 });
            }
          } else if (ver === 1 && p + 44 <= boxEnd) {
            if (readUint32(view, p + 36) !== 0 || readUint32(view, p + 40) !== 0) {
              durationFields.push({ offset: p + 36, length: 8 });
            }
          }
        }
      } else if (
        type === 'trak' ||
        type === 'mdia' ||
        type === 'minf' ||
        type === 'stbl'
      ) {
        scanContainer(p + 8, boxEnd);
      }
      p = boxEnd;
    }
  };

  scanContainer(moovStart + 8, moovEnd);

  if (!hasMvex || hasNonEmptyStts || durationFields.length === 0) {
    return false;
  }

  for (const field of durationFields) {
    writeZeroBytes(bytes, field.offset, field.length);
  }
  return true;
}

/**
 * Normalizes an already-saved IndexedDB Blob in-memory if it is a fragmented MP4
 * affected by the iOS Safari 2x duration bug. Non-affected blobs are returned as-is.
 */
export async function patchFragmentedMp4BlobIfNeeded(blob: Blob): Promise<Blob> {
  try {
    const mime = (blob.type || '').toLowerCase();
    if (mime && !mime.includes('mp4') && !mime.includes('m4a') && !mime.includes('aac') && mime !== 'application/octet-stream') {
      return blob;
    }
    const probeLen = Math.min(blob.size, MAX_HEADER_PROBE_BYTES);
    if (probeLen < 24) return blob;
    const headBuf = await blob.slice(0, probeLen).arrayBuffer();
    const headBytes = new Uint8Array(headBuf);
    if (!patchDashMoovDurationsInPlace(headBytes)) {
      return blob;
    }
    return new Blob([headBytes, blob.slice(probeLen)], { type: blob.type || 'audio/mp4' });
  } catch {
    return blob;
  }
}

export interface EffectiveDurationResult {
  durationSec: number | null;
  isDoubledAnomaly: boolean;
}

/**
 * Guard against iOS WebKit reporting ~2x the actual duration of a track.
 * Only triggers when `isIos` is true, `expectedDurationMs` is known (>= 10s),
 * and `rawDurationSec` is within [1.90x, 2.10x] of `expectedDurationSec`.
 */
export function resolveEffectiveDurationSec(
  rawDurationSec: number,
  expectedDurationMs: number | null | undefined,
  isIos: boolean,
): EffectiveDurationResult {
  const validRaw = Number.isFinite(rawDurationSec) && rawDurationSec > 0 ? rawDurationSec : null;
  const expectedSec =
    typeof expectedDurationMs === 'number' && Number.isFinite(expectedDurationMs) && expectedDurationMs > 0
      ? expectedDurationMs / 1000
      : null;

  if (validRaw === null) {
    return { durationSec: expectedSec, isDoubledAnomaly: false };
  }

  if (isIos && expectedSec !== null && expectedSec >= 10) {
    const ratio = validRaw / expectedSec;
    if (ratio >= 1.9 && ratio <= 2.1) {
      return { durationSec: expectedSec, isDoubledAnomaly: true };
    }
  }

  return { durationSec: validRaw, isDoubledAnomaly: false };
}
