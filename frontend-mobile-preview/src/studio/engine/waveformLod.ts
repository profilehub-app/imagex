/**
 * Waveform LOD Mipmaps `.wfm` v2 Parser, Generator & Fast Canvas2D Renderer (`RT-12`).
 *
 * Binary format (`.wfm` v2, little-endian):
 * - Header (20 bytes):
 *   - `0..3`   ASCII magic `'WFM2'`
 *   - `4..5`   uint16 version (`2`)
 *   - `6..7`   uint16 channels (`1` or `2`, peaks stored as mono-mixed min/max)
 *   - `8..11`  uint32 sampleRate (e.g. 48000)
 *   - `12..15` uint32 totalSamples
 *   - `16..17` uint16 levelCount (default 3: 256 / 1024 / 4096 samples per peak)
 *   - `18..19` uint16 reserved (`0`)
 * - Level Directory (`levelCount * 12` bytes):
 *   - uint32 `samplesPerPeak`
 *   - uint32 `peakCount`
 *   - uint32 `byteOffset` (from start of file)
 * - Peak Data:
 *   - Interleaved `Int16` `(min, max)` pairs per peak (`4` bytes/peak), mapped from `[-1, 1]`
 *     to `[-32768, 32767]`.
 */

export const WFM_V2_MAGIC = 'WFM2';
export const WFM_V2_VERSION = 2;
export const DEFAULT_LOD_SAMPLES_PER_PEAK = [256, 1024, 4096] as const;

export interface WaveformLodLevel {
  samplesPerPeak: number;
  peakCount: number;
  /** Interleaved Int16 pairs: `[min0, max0, min1, max1, ...]`. */
  peaks: Int16Array;
}

export interface WaveformLodData {
  version: number;
  channels: number;
  sampleRate: number;
  totalSamples: number;
  durationSec: number;
  levels: WaveformLodLevel[];
}

export interface WaveformRenderOptions {
  width: number;
  height: number;
  startTimeSec: number;
  endTimeSec: number;
  dpr?: number;
  fillColor?: string;
  rmsColor?: string;
  centerLineColor?: string;
  clipHighlightColor?: string;
  gainMultiplier?: number;
}

const HEADER_BYTES = 20;
const LEVEL_DIR_ENTRY_BYTES = 12;

function floatToInt16(sample: number): number {
  const clamped = Math.max(-1, Math.min(1, sample));
  return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
}

/**
 * Builds multi-level LOD mipmaps (256 / 1024 / 4096 samples per peak) from mono Float32 PCM.
 */
export function generateWaveformLodFromPcm(
  pcm: Float32Array,
  sampleRate: number,
  channels = 1,
  lodLevels: readonly number[] = DEFAULT_LOD_SAMPLES_PER_PEAK
): WaveformLodData {
  const sortedLevels = [...lodLevels]
    .filter((n) => Number.isFinite(n) && n >= 1)
    .map((n) => Math.round(n))
    .sort((a, b) => a - b);

  const totalSamples = pcm.length;
  const levels: WaveformLodLevel[] = [];

  for (const samplesPerPeak of sortedLevels) {
    const peakCount = Math.max(1, Math.ceil(totalSamples / samplesPerPeak));
    const peaks = new Int16Array(peakCount * 2);

    for (let p = 0; p < peakCount; p += 1) {
      const start = p * samplesPerPeak;
      const end = Math.min(totalSamples, start + samplesPerPeak);
      let minVal = 1;
      let maxVal = -1;

      if (start >= end) {
        minVal = 0;
        maxVal = 0;
      } else {
        for (let i = start; i < end; i += 1) {
          const s = pcm[i];
          if (s < minVal) minVal = s;
          if (s > maxVal) maxVal = s;
        }
      }

      peaks[p * 2] = floatToInt16(minVal);
      peaks[p * 2 + 1] = floatToInt16(maxVal);
    }

    levels.push({ samplesPerPeak, peakCount, peaks });
  }

  return {
    version: WFM_V2_VERSION,
    channels,
    sampleRate,
    totalSamples,
    durationSec: sampleRate > 0 ? totalSamples / sampleRate : 0,
    levels,
  };
}

/**
 * Generates Waveform LOD mipmaps directly from a Web Audio `AudioBuffer`
 * (downmixing multi-channel audio cleanly to mono envelope).
 */
export function generateWaveformLodFromAudioBuffer(
  buffer: AudioBuffer,
  lodLevels: readonly number[] = DEFAULT_LOD_SAMPLES_PER_PEAK
): WaveformLodData {
  const numChannels = Math.max(1, buffer.numberOfChannels);
  const length = buffer.length;
  const mono = new Float32Array(length);

  if (numChannels === 1) {
    mono.set(buffer.getChannelData(0));
  } else {
    const inv = 1 / numChannels;
    for (let ch = 0; ch < numChannels; ch += 1) {
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < length; i += 1) {
        mono[i] += data[i] * inv;
      }
    }
  }

  return generateWaveformLodFromPcm(mono, buffer.sampleRate, numChannels, lodLevels);
}

/**
 * Serializes `WaveformLodData` into a compact binary `.wfm` v2 `ArrayBuffer`.
 */
export function serializeWaveformWfmV2(data: WaveformLodData): ArrayBuffer {
  const levelCount = data.levels.length;
  const directoryBytes = levelCount * LEVEL_DIR_ENTRY_BYTES;
  let totalBytes = HEADER_BYTES + directoryBytes;

  for (const level of data.levels) {
    totalBytes += level.peakCount * 4;
  }

  const buffer = new ArrayBuffer(totalBytes);
  const view = new DataView(buffer);

  // Magic 'WFM2'
  view.setUint8(0, 0x57); // W
  view.setUint8(1, 0x46); // F
  view.setUint8(2, 0x4d); // M
  view.setUint8(3, 0x32); // 2
  view.setUint16(4, WFM_V2_VERSION, true);
  view.setUint16(6, data.channels, true);
  view.setUint32(8, data.sampleRate, true);
  view.setUint32(12, data.totalSamples, true);
  view.setUint16(16, levelCount, true);
  view.setUint16(18, 0, true);

  let dataOffset = HEADER_BYTES + directoryBytes;
  for (let idx = 0; idx < levelCount; idx += 1) {
    const level = data.levels[idx];
    const dirPos = HEADER_BYTES + idx * LEVEL_DIR_ENTRY_BYTES;
    view.setUint32(dirPos, level.samplesPerPeak, true);
    view.setUint32(dirPos + 4, level.peakCount, true);
    view.setUint32(dirPos + 8, dataOffset, true);

    for (let i = 0; i < level.peakCount * 2; i += 1) {
      view.setInt16(dataOffset + i * 2, level.peaks[i], true);
    }
    dataOffset += level.peakCount * 4;
  }

  return buffer;
}

/**
 * Parses a binary `.wfm` v2 `ArrayBuffer` into `WaveformLodData`.
 */
export function parseWaveformWfmV2(buffer: ArrayBuffer): WaveformLodData {
  if (buffer.byteLength < HEADER_BYTES) {
    throw new Error('Invalid .wfm v2 buffer: header truncated.');
  }

  const view = new DataView(buffer);
  const magic = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3)
  );
  if (magic !== WFM_V2_MAGIC) {
    throw new Error(`Invalid .wfm magic "${magic}", expected "${WFM_V2_MAGIC}".`);
  }

  const version = view.getUint16(4, true);
  if (version !== WFM_V2_VERSION) {
    throw new Error(`Unsupported .wfm version ${version}, expected ${WFM_V2_VERSION}.`);
  }

  const channels = view.getUint16(6, true);
  const sampleRate = view.getUint32(8, true);
  const totalSamples = view.getUint32(12, true);
  const levelCount = view.getUint16(16, true);

  const dirEnd = HEADER_BYTES + levelCount * LEVEL_DIR_ENTRY_BYTES;
  if (buffer.byteLength < dirEnd) {
    throw new Error('Invalid .wfm v2 buffer: level directory truncated.');
  }

  const levels: WaveformLodLevel[] = [];
  for (let idx = 0; idx < levelCount; idx += 1) {
    const dirPos = HEADER_BYTES + idx * LEVEL_DIR_ENTRY_BYTES;
    const samplesPerPeak = view.getUint32(dirPos, true);
    const peakCount = view.getUint32(dirPos + 4, true);
    const byteOffset = view.getUint32(dirPos + 8, true);
    const byteLength = peakCount * 4;

    if (byteOffset + byteLength > buffer.byteLength) {
      throw new Error(`Invalid .wfm v2 buffer: level ${idx} data out of bounds.`);
    }

    const peaks = new Int16Array(peakCount * 2);
    for (let i = 0; i < peakCount * 2; i += 1) {
      peaks[i] = view.getInt16(byteOffset + i * 2, true);
    }

    levels.push({ samplesPerPeak, peakCount, peaks });
  }

  levels.sort((a, b) => a.samplesPerPeak - b.samplesPerPeak);

  return {
    version,
    channels,
    sampleRate,
    totalSamples,
    durationSec: sampleRate > 0 ? totalSamples / sampleRate : 0,
    levels,
  };
}

/**
 * Picks the optimal LOD mipmap level for the current timeline zoom so rendering stays
 * O(viewportWidthPx) even on multi-hour audio tracks.
 */
export function selectWaveformLodLevel(
  data: WaveformLodData,
  visibleDurationSec: number,
  viewportWidthPx: number
): WaveformLodLevel {
  if (data.levels.length === 0) {
    return { samplesPerPeak: 256, peakCount: 0, peaks: new Int16Array(0) };
  }

  const safeWidth = Math.max(1, viewportWidthPx);
  const samplesVisible = Math.max(1, visibleDurationSec * data.sampleRate);
  const samplesPerPixel = samplesVisible / safeWidth;

  // Choose the coarsest LOD whose samplesPerPeak <= samplesPerPixel
  let selected = data.levels[0];
  for (const level of data.levels) {
    if (level.samplesPerPeak <= samplesPerPixel) {
      selected = level;
    } else {
      break;
    }
  }
  return selected;
}

/**
 * Fast Canvas2D waveform renderer using the selected `.wfm` v2 LOD level.
 */
export function renderWaveformToCanvas(
  ctx: CanvasRenderingContext2D,
  data: WaveformLodData,
  options: WaveformRenderOptions
): WaveformLodLevel {
  const {
    width,
    height,
    startTimeSec,
    endTimeSec,
    dpr = 1,
    fillColor = '#38bdf8',
    rmsColor = '#0284c7',
    centerLineColor = 'rgba(148, 163, 184, 0.25)',
    clipHighlightColor = '#ef4444',
    gainMultiplier = 1,
  } = options;

  const visibleDuration = Math.max(0.001, endTimeSec - startTimeSec);
  const level = selectWaveformLodLevel(data, visibleDuration, width);

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  const midY = height / 2;
  const halfH = Math.max(1, height / 2 - 2);

  // Center baseline
  ctx.fillStyle = centerLineColor;
  ctx.fillRect(0, Math.floor(midY), width, 1);

  if (level.peakCount === 0 || data.sampleRate <= 0) {
    ctx.restore();
    return level;
  }

  const peaksPerSec = data.sampleRate / level.samplesPerPeak;
  const startPeakFloat = startTimeSec * peaksPerSec;
  const peaksPerPixel = (visibleDuration * peaksPerSec) / Math.max(1, width);

  for (let x = 0; x < width; x += 1) {
    const pStart = Math.floor(startPeakFloat + x * peaksPerPixel);
    const pEnd = Math.max(pStart + 1, Math.ceil(startPeakFloat + (x + 1) * peaksPerPixel));

    if (pEnd <= 0 || pStart >= level.peakCount) continue;

    const clampedStart = Math.max(0, pStart);
    const clampedEnd = Math.min(level.peakCount, pEnd);

    let minNorm = 0;
    let maxNorm = 0;

    for (let p = clampedStart; p < clampedEnd; p += 1) {
      const lo = level.peaks[p * 2] / 32768;
      const hi = level.peaks[p * 2 + 1] / 32767;
      if (lo < minNorm) minNorm = lo;
      if (hi > maxNorm) maxNorm = hi;
    }

    const scaledMin = Math.max(-1, minNorm * gainMultiplier);
    const scaledMax = Math.min(1, maxNorm * gainMultiplier);
    const isClipping =
      Math.abs(minNorm * gainMultiplier) >= 0.944 || Math.abs(maxNorm * gainMultiplier) >= 0.944;

    const topY = midY - scaledMax * halfH;
    const bottomY = midY - scaledMin * halfH;
    const barH = Math.max(1, bottomY - topY);

    ctx.fillStyle = isClipping ? clipHighlightColor : fillColor;
    ctx.fillRect(x, topY, 1, barH);

    // Inner core shading for readability
    if (!isClipping && barH > 4) {
      const innerH = barH * 0.52;
      ctx.fillStyle = rmsColor;
      ctx.fillRect(x, midY - innerH / 2, 1, innerH);
    }
  }

  ctx.restore();
  return level;
}
