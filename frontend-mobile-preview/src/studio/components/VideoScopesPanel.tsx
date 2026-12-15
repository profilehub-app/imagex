import React, { useCallback, useEffect, useRef } from 'react';
import { Activity, Grid2x2, Pause, Play, SlidersHorizontal, Zap } from 'lucide-react';
import {
  tS3ColorScopes,
  type S3ColorScopesLanguage,
  type S3ColorScopesTranslationKey,
} from '../../i18n/studio_fragments/s3_color_scopes';
import {
  createDefaultVideoScopeConfig,
  type ScopeViewMode,
  type VideoScopeConfig,
  type ZebraOverlayConfig,
} from '../types/colorGradingTypes';

export interface VideoScopesPanelProps {
  lang?: S3ColorScopesLanguage;
  /** Source canvas or video element to sample frames from. */
  sourceElement?: HTMLCanvasElement | HTMLVideoElement | null;
  /** Optional direct ImageData for deterministic or offscreen updates. */
  frameData?: ImageData | null;
  config?: VideoScopeConfig;
  onConfigChange?: (next: VideoScopeConfig) => void;
  onZebraChange?: (zebra: ZebraOverlayConfig) => void;
  /** Adaptive sampling stride on mobile (Desktop Full-Power uses 1). */
  isMobileAdaptive?: boolean;
  className?: string;
}

export interface ScopeBuffers {
  width: number;
  height: number;
  histR: Uint32Array;
  histG: Uint32Array;
  histB: Uint32Array;
  histL: Uint32Array;
  waveformLuma: Uint32Array; // binsX * 128
  waveformR: Uint32Array;
  waveformG: Uint32Array;
  waveformB: Uint32Array;
  vectorGrid: Uint32Array; // 128 * 128 (Cb x Cr)
  binsX: number;
}

const SCOPE_BINS_X = 160;
const SCOPE_BINS_Y = 128;
const VECTOR_GRID_SIZE = 128;

/**
 * Pure, deterministic scope computation from RGBA ImageData.
 */
export function computeScopeBuffers(
  imageData: ImageData,
  stride = 1
): ScopeBuffers {
  const { data, width, height } = imageData;
  const step = Math.max(1, Math.floor(stride));

  const histR = new Uint32Array(256);
  const histG = new Uint32Array(256);
  const histB = new Uint32Array(256);
  const histL = new Uint32Array(256);

  const waveformLuma = new Uint32Array(SCOPE_BINS_X * SCOPE_BINS_Y);
  const waveformR = new Uint32Array(SCOPE_BINS_X * SCOPE_BINS_Y);
  const waveformG = new Uint32Array(SCOPE_BINS_X * SCOPE_BINS_Y);
  const waveformB = new Uint32Array(SCOPE_BINS_X * SCOPE_BINS_Y);
  const vectorGrid = new Uint32Array(VECTOR_GRID_SIZE * VECTOR_GRID_SIZE);

  for (let y = 0; y < height; y += step) {
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x += step) {
      const idx = rowOffset + x * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];

      // BT.709 Luma
      const luma = Math.min(255, Math.max(0, Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b)));

      histR[r]++;
      histG[g]++;
      histB[b]++;
      histL[luma]++;

      const bx = Math.min(SCOPE_BINS_X - 1, Math.floor((x / Math.max(1, width)) * SCOPE_BINS_X));
      const ly = Math.min(SCOPE_BINS_Y - 1, luma >> 1);
      const ry = Math.min(SCOPE_BINS_Y - 1, r >> 1);
      const gy = Math.min(SCOPE_BINS_Y - 1, g >> 1);
      const by = Math.min(SCOPE_BINS_Y - 1, b >> 1);

      waveformLuma[ly * SCOPE_BINS_X + bx]++;
      waveformR[ry * SCOPE_BINS_X + bx]++;
      waveformG[gy * SCOPE_BINS_X + bx]++;
      waveformB[by * SCOPE_BINS_X + bx]++;

      // BT.709 Cb / Cr normalized to -0.5..+0.5
      const rn = r / 255;
      const gn = g / 255;
      const bn = b / 255;
      const cb = -0.1146 * rn - 0.3854 * gn + 0.5 * bn;
      const cr = 0.5 * rn - 0.4542 * gn - 0.0458 * bn;
      const vx = Math.min(
        VECTOR_GRID_SIZE - 1,
        Math.max(0, Math.floor((cb + 0.5) * (VECTOR_GRID_SIZE - 1)))
      );
      const vy = Math.min(
        VECTOR_GRID_SIZE - 1,
        Math.max(0, Math.floor((0.5 - cr) * (VECTOR_GRID_SIZE - 1)))
      );
      vectorGrid[vy * VECTOR_GRID_SIZE + vx]++;
    }
  }

  return {
    width,
    height,
    histR,
    histG,
    histB,
    histL,
    waveformLuma,
    waveformR,
    waveformG,
    waveformB,
    vectorGrid,
    binsX: SCOPE_BINS_X,
  };
}

// 75% Rec.709 color bar targets (Cb, Cr) for Vectorscope
const VECTORSCOPE_TARGETS: Array<{ label: string; cb: number; cr: number; color: string }> = [
  { label: 'R', cb: -0.086, cr: 0.375, color: '#ef4444' },
  { label: 'Mg', cb: 0.289, cr: 0.341, color: '#ec4899' },
  { label: 'B', cb: 0.375, cr: -0.034, color: '#3b82f6' },
  { label: 'Cy', cb: 0.086, cr: -0.375, color: '#06b6d4' },
  { label: 'G', cb: -0.289, cr: -0.341, color: '#22c55e' },
  { label: 'Yl', cb: -0.375, cr: 0.034, color: '#eab308' },
];

function drawWaveformRect(
  ctx: CanvasRenderingContext2D,
  buffers: ScopeBuffers,
  x: number,
  y: number,
  w: number,
  h: number,
  rgbMode: boolean,
  brightness: number,
  showGraticule: boolean
): void {
  ctx.save();
  ctx.fillStyle = '#09090b';
  ctx.fillRect(x, y, w, h);

  if (showGraticule) {
    ctx.strokeStyle = 'rgba(113,113,122,0.28)';
    ctx.lineWidth = 1;
    ctx.font = '9px monospace';
    ctx.fillStyle = 'rgba(161,161,170,0.65)';
    for (const ire of [0, 25, 50, 75, 100]) {
      const gy = y + h - (ire / 100) * h;
      ctx.beginPath();
      ctx.moveTo(x, gy);
      ctx.lineTo(x + w, gy);
      ctx.stroke();
      ctx.fillText(`${ire}`, x + 3, Math.max(y + 9, gy - 2));
    }
  }

  const gain = brightness * 18;
  const colW = w / buffers.binsX;
  const rowH = h / SCOPE_BINS_Y;

  for (let by = 0; by < SCOPE_BINS_Y; by++) {
    const py = y + h - (by + 1) * rowH;
    const rowOff = by * buffers.binsX;
    for (let bx = 0; bx < buffers.binsX; bx++) {
      const idx = rowOff + bx;
      if (rgbMode) {
        const rv = buffers.waveformR[idx];
        const gv = buffers.waveformG[idx];
        const bv = buffers.waveformB[idx];
        if ((rv | gv | bv) === 0) continue;
        const r = Math.min(255, Math.round(Math.log1p(rv) * gain * 2.2));
        const g = Math.min(255, Math.round(Math.log1p(gv) * gain * 2.2));
        const b = Math.min(255, Math.round(Math.log1p(bv) * gain * 2.2));
        ctx.fillStyle = `rgb(${r},${g},${b})`;
        ctx.fillRect(x + bx * colW, py, Math.max(1, colW), Math.max(1, rowH));
      } else {
        const lv = buffers.waveformLuma[idx];
        if (lv === 0) continue;
        const alpha = Math.min(1, (Math.log1p(lv) * gain) / 140);
        ctx.fillStyle = `rgba(56, 224, 198, ${alpha.toFixed(3)})`;
        ctx.fillRect(x + bx * colW, py, Math.max(1, colW), Math.max(1, rowH));
      }
    }
  }
  ctx.restore();
}

function drawParadeRect(
  ctx: CanvasRenderingContext2D,
  buffers: ScopeBuffers,
  x: number,
  y: number,
  w: number,
  h: number,
  brightness: number,
  showGraticule: boolean
): void {
  ctx.save();
  ctx.fillStyle = '#09090b';
  ctx.fillRect(x, y, w, h);

  const third = w / 3;
  const channels: Array<{ buf: Uint32Array; rgb: string; label: string }> = [
    { buf: buffers.waveformR, rgb: '248,113,113', label: 'R' },
    { buf: buffers.waveformG, rgb: '74,222,128', label: 'G' },
    { buf: buffers.waveformB, rgb: '96,165,250', label: 'B' },
  ];

  if (showGraticule) {
    ctx.strokeStyle = 'rgba(113,113,122,0.28)';
    ctx.lineWidth = 1;
    for (const ire of [25, 50, 75]) {
      const gy = y + h - (ire / 100) * h;
      ctx.beginPath();
      ctx.moveTo(x, gy);
      ctx.lineTo(x + w, gy);
      ctx.stroke();
    }
  }

  const gain = brightness * 18;
  const colW = third / buffers.binsX;
  const rowH = h / SCOPE_BINS_Y;

  channels.forEach((ch, chIdx) => {
    const ox = x + chIdx * third;
    for (let by = 0; by < SCOPE_BINS_Y; by++) {
      const py = y + h - (by + 1) * rowH;
      const rowOff = by * buffers.binsX;
      for (let bx = 0; bx < buffers.binsX; bx++) {
        const v = ch.buf[rowOff + bx];
        if (v === 0) continue;
        const alpha = Math.min(1, (Math.log1p(v) * gain) / 140);
        ctx.fillStyle = `rgba(${ch.rgb}, ${alpha.toFixed(3)})`;
        ctx.fillRect(ox + bx * colW, py, Math.max(1, colW), Math.max(1, rowH));
      }
    }
    ctx.fillStyle = `rgba(${ch.rgb}, 0.9)`;
    ctx.font = 'bold 10px monospace';
    ctx.fillText(ch.label, ox + 4, y + 12);
  });

  ctx.restore();
}

function drawVectorscopeRect(
  ctx: CanvasRenderingContext2D,
  buffers: ScopeBuffers,
  x: number,
  y: number,
  w: number,
  h: number,
  brightness: number,
  showGraticule: boolean,
  showSkinToneLine: boolean
): void {
  ctx.save();
  ctx.fillStyle = '#09090b';
  ctx.fillRect(x, y, w, h);

  const cx = x + w / 2;
  const cy = y + h / 2;
  const radius = Math.min(w, h) * 0.44;

  if (showGraticule) {
    ctx.strokeStyle = 'rgba(113,113,122,0.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, radius * 0.75, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx - radius, cy);
    ctx.lineTo(cx + radius, cy);
    ctx.moveTo(cx, cy - radius);
    ctx.lineTo(cx, cy + radius);
    ctx.stroke();

    // 75% Rec.709 color target boxes (R, Mg, B, Cy, G, Yl)
    ctx.font = 'bold 9px monospace';
    for (const target of VECTORSCOPE_TARGETS) {
      const tx = cx + target.cb * 2 * radius;
      const ty = cy - target.cr * 2 * radius;
      ctx.strokeStyle = target.color;
      ctx.strokeRect(tx - 4, ty - 4, 8, 8);
      ctx.fillStyle = target.color;
      ctx.fillText(target.label, tx + 6, ty + 3);
    }
  }

  // Skin-Tone Line (I-Line ~ 123 deg in Cb/Cr plane)
  if (showSkinToneLine) {
    const skinAngleRad = (123 * Math.PI) / 180;
    const sx = cx + Math.cos(skinAngleRad) * radius;
    const sy = cy - Math.sin(skinAngleRad) * radius;
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.85)';
    ctx.setLineDash([4, 3]);
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(sx, sy);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Plot Cb/Cr trace
  const gain = brightness * 24;
  for (let vy = 0; vy < VECTOR_GRID_SIZE; vy++) {
    const rowOff = vy * VECTOR_GRID_SIZE;
    for (let vx = 0; vx < VECTOR_GRID_SIZE; vx++) {
      const count = buffers.vectorGrid[rowOff + vx];
      if (count === 0) continue;
      const cb = vx / (VECTOR_GRID_SIZE - 1) - 0.5;
      const cr = 0.5 - vy / (VECTOR_GRID_SIZE - 1);
      const px = cx + cb * 2 * radius;
      const py = cy - cr * 2 * radius;
      const alpha = Math.min(1, (Math.log1p(count) * gain) / 140);
      ctx.fillStyle = `rgba(34, 211, 238, ${alpha.toFixed(3)})`;
      ctx.fillRect(px, py, 1.8, 1.8);
    }
  }
  ctx.restore();
}

function drawHistogramRect(
  ctx: CanvasRenderingContext2D,
  buffers: ScopeBuffers,
  x: number,
  y: number,
  w: number,
  h: number,
  showGraticule: boolean
): void {
  ctx.save();
  ctx.fillStyle = '#09090b';
  ctx.fillRect(x, y, w, h);

  if (showGraticule) {
    ctx.strokeStyle = 'rgba(113,113,122,0.25)';
    ctx.lineWidth = 1;
    for (const pct of [0.25, 0.5, 0.75]) {
      const gx = x + w * pct;
      ctx.beginPath();
      ctx.moveTo(gx, y);
      ctx.lineTo(gx, y + h);
      ctx.stroke();
    }
  }

  let maxBin = 1;
  for (let i = 1; i < 255; i++) {
    maxBin = Math.max(
      maxBin,
      buffers.histR[i],
      buffers.histG[i],
      buffers.histB[i],
      buffers.histL[i]
    );
  }

  const drawCurve = (hist: Uint32Array, fill: string, stroke: string) => {
    ctx.beginPath();
    ctx.moveTo(x, y + h);
    for (let i = 0; i < 256; i++) {
      const px = x + (i / 255) * w;
      const norm = Math.min(1, hist[i] / maxBin);
      const py = y + h - norm * (h - 6);
      ctx.lineTo(px, py);
    }
    ctx.lineTo(x + w, y + h);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1;
    ctx.stroke();
  };

  drawCurve(buffers.histL, 'rgba(228,228,231,0.16)', 'rgba(228,228,231,0.55)');
  drawCurve(buffers.histR, 'rgba(239,68,68,0.22)', 'rgba(248,113,113,0.85)');
  drawCurve(buffers.histG, 'rgba(34,197,94,0.22)', 'rgba(74,222,128,0.85)');
  drawCurve(buffers.histB, 'rgba(59,130,246,0.22)', 'rgba(96,165,250,0.85)');
  ctx.restore();
}

export const VideoScopesPanel: React.FC<VideoScopesPanelProps> = ({
  lang = 'pt-BR',
  sourceElement = null,
  frameData = null,
  config: controlledConfig,
  onConfigChange,
  onZebraChange,
  isMobileAdaptive = false,
  className = '',
}) => {
  const t = useCallback(
    (key: S3ColorScopesTranslationKey, params?: Record<string, string | number>) =>
      tS3ColorScopes(lang, key, params),
    [lang]
  );

  const [internalConfig, setInternalConfig] = React.useState<VideoScopeConfig>(
    createDefaultVideoScopeConfig
  );
  const config = controlledConfig ?? internalConfig;

  const updateConfig = useCallback(
    (patch: Partial<VideoScopeConfig>) => {
      const next = { ...config, ...patch };
      if (!controlledConfig) setInternalConfig(next);
      onConfigChange?.(next);
    },
    [config, controlledConfig, onConfigChange]
  );

  const updateZebra = useCallback(
    (patch: Partial<ZebraOverlayConfig>) => {
      const nextZebra = { ...config.zebra, ...patch };
      updateConfig({ zebra: nextZebra });
      onZebraChange?.(nextZebra);
    },
    [config.zebra, onZebraChange, updateConfig]
  );

  const scopeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const sampleCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const renderBuffersToCanvas = useCallback(
    (buffers: ScopeBuffers) => {
      const canvas = scopeCanvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);

      if (config.mode === 'waveform_luma') {
        drawWaveformRect(ctx, buffers, 0, 0, w, h, false, config.brightness, config.showGraticule);
      } else if (config.mode === 'waveform_rgb') {
        drawWaveformRect(ctx, buffers, 0, 0, w, h, true, config.brightness, config.showGraticule);
      } else if (config.mode === 'parade') {
        drawParadeRect(ctx, buffers, 0, 0, w, h, config.brightness, config.showGraticule);
      } else if (config.mode === 'vectorscope') {
        drawVectorscopeRect(
          ctx,
          buffers,
          0,
          0,
          w,
          h,
          config.brightness,
          config.showGraticule,
          config.showSkinToneLine
        );
      } else if (config.mode === 'histogram') {
        drawHistogramRect(ctx, buffers, 0, 0, w, h, config.showGraticule);
      } else if (config.mode === 'quad') {
        const hw = Math.floor(w / 2);
        const hh = Math.floor(h / 2);
        drawWaveformRect(ctx, buffers, 0, 0, hw - 1, hh - 1, false, config.brightness, config.showGraticule);
        drawParadeRect(ctx, buffers, hw + 1, 0, w - hw - 1, hh - 1, config.brightness, config.showGraticule);
        drawVectorscopeRect(
          ctx,
          buffers,
          0,
          hh + 1,
          hw - 1,
          h - hh - 1,
          config.brightness,
          config.showGraticule,
          config.showSkinToneLine
        );
        drawHistogramRect(ctx, buffers, hw + 1, hh + 1, w - hw - 1, h - hh - 1, config.showGraticule);

        ctx.strokeStyle = '#27272a';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(hw, 0);
        ctx.lineTo(hw, h);
        ctx.moveTo(0, hh);
        ctx.lineTo(w, hh);
        ctx.stroke();
      }
    },
    [config.brightness, config.mode, config.showGraticule, config.showSkinToneLine]
  );

  // Direct ImageData update path
  useEffect(() => {
    if (config.paused || !frameData) return;
    const buffers = computeScopeBuffers(frameData, isMobileAdaptive ? 2 : 1);
    renderBuffersToCanvas(buffers);
  }, [config.paused, frameData, isMobileAdaptive, renderBuffersToCanvas]);

  // Live sampling loop from sourceElement (Desktop Full-Power vs Mobile adaptive)
  useEffect(() => {
    if (config.paused || !sourceElement || frameData) return;
    let rafId = 0;
    let lastTick = 0;
    const minIntervalMs = isMobileAdaptive ? 100 : 33; // 10fps mobile, 30fps desktop

    const sampleW = isMobileAdaptive ? 160 : 320;
    const sampleH = isMobileAdaptive ? 90 : 180;

    const tick = (now: number) => {
      rafId = requestAnimationFrame(tick);
      if (now - lastTick < minIntervalMs) return;
      lastTick = now;

      if (!sampleCanvasRef.current) {
        sampleCanvasRef.current = document.createElement('canvas');
      }
      const sc = sampleCanvasRef.current;
      if (sc.width !== sampleW || sc.height !== sampleH) {
        sc.width = sampleW;
        sc.height = sampleH;
      }
      const sctx = sc.getContext('2d', { willReadFrequently: true });
      if (!sctx) return;

      try {
        sctx.drawImage(sourceElement, 0, 0, sampleW, sampleH);
        const img = sctx.getImageData(0, 0, sampleW, sampleH);
        const buffers = computeScopeBuffers(img, 1);
        renderBuffersToCanvas(buffers);
      } catch {
        // Cross-origin tainted canvas or unready video frame — skip quietly
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [config.paused, frameData, isMobileAdaptive, renderBuffersToCanvas, sourceElement]);

  const modes: Array<{ id: ScopeViewMode; label: string }> = [
    { id: 'waveform_luma', label: t('studio.scopes.modeWaveformLuma') },
    { id: 'waveform_rgb', label: t('studio.scopes.modeWaveformRgb') },
    { id: 'parade', label: t('studio.scopes.modeParade') },
    { id: 'vectorscope', label: t('studio.scopes.modeVectorscope') },
    { id: 'histogram', label: t('studio.scopes.modeHistogram') },
    { id: 'quad', label: t('studio.scopes.modeQuad') },
  ];

  return (
    <section
      className={`flex flex-col bg-zinc-950 text-zinc-100 border border-zinc-800/90 rounded-2xl overflow-hidden select-none ${className}`}
      aria-label={t('studio.scopes.title')}
    >
      {/* Header */}
      <div className="px-3.5 py-2 border-b border-zinc-800/90 bg-zinc-900/70 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Activity className="w-4 h-4 text-cyan-400 shrink-0" />
          <div className="min-w-0">
            <h3 className="text-xs font-semibold text-zinc-100 truncate">
              {t('studio.scopes.title')}
            </h3>
            <p className="text-[10px] text-zinc-400 truncate">
              {t('studio.scopes.subtitle')}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => updateConfig({ paused: !config.paused })}
          className={`px-2 py-1 rounded-lg text-[11px] font-medium border flex items-center gap-1 ${
            config.paused
              ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
              : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
          }`}
        >
          {config.paused ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
          <span>{config.paused ? t('studio.scopes.paused') : t('studio.scopes.live')}</span>
        </button>
      </div>

      {/* Mode Selector */}
      <div className="flex items-center gap-1 px-2.5 py-1.5 border-b border-zinc-800/80 overflow-x-auto">
        {modes.map((m) => (
          <button
            key={m.id}
            type="button"
            onClick={() => updateConfig({ mode: m.id })}
            className={`px-2 py-1 rounded-md text-[11px] font-medium whitespace-nowrap flex items-center gap-1 transition-colors ${
              config.mode === m.id
                ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/40'
                : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 border border-transparent'
            }`}
          >
            {m.id === 'quad' && <Grid2x2 className="w-3 h-3" />}
            <span>{m.label}</span>
          </button>
        ))}
      </div>

      {/* Scope Canvas */}
      <div className="relative bg-zinc-950 p-2 flex-1 min-h-[180px] flex items-center justify-center">
        <canvas
          ref={scopeCanvasRef}
          width={480}
          height={260}
          className="w-full h-full max-h-[280px] rounded-lg border border-zinc-800/80 bg-black"
        />
        {!sourceElement && !frameData && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <span className="px-3 py-1.5 rounded-lg bg-zinc-900/90 border border-zinc-800 text-[11px] text-zinc-400">
              {t('studio.scopes.noFrame')}
            </span>
          </div>
        )}
      </div>

      {/* Footer Controls: Graticule, Skin-Tone Line, Brightness, Zebra */}
      <div className="px-3 py-2 border-t border-zinc-800/90 bg-zinc-900/50 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-1.5 text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={config.showGraticule}
                onChange={(e) => updateConfig({ showGraticule: e.target.checked })}
                className="accent-cyan-400"
              />
              {t('studio.scopes.graticule')}
            </label>
            <label className="flex items-center gap-1.5 text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={config.showSkinToneLine}
                onChange={(e) => updateConfig({ showSkinToneLine: e.target.checked })}
                className="accent-amber-400"
              />
              {t('studio.scopes.skinToneLine')}
            </label>
          </div>
          <div className="flex items-center gap-1.5">
            <SlidersHorizontal className="w-3 h-3 text-zinc-400" />
            <span className="text-zinc-400">{t('studio.scopes.traceBrightness')}</span>
            <input
              type="range"
              min={0.5}
              max={3}
              step={0.1}
              value={config.brightness}
              onChange={(e) => updateConfig({ brightness: Number(e.target.value) })}
              className="w-20 h-1.5 accent-cyan-400"
            />
          </div>
        </div>

        {/* Zebra Threshold Control */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-zinc-800/70 text-[11px]">
          <button
            type="button"
            onClick={() => updateZebra({ enabled: !config.zebra.enabled })}
            className={`px-2 py-1 rounded-md border flex items-center gap-1 font-medium transition-colors ${
              config.zebra.enabled
                ? 'bg-amber-500/20 border-amber-400/50 text-amber-200'
                : 'bg-zinc-900 border-zinc-700 text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Zap className="w-3 h-3" />
            <span>{t('studio.scopes.zebraEnable')}</span>
          </button>
          <div className="flex items-center gap-2 flex-1 max-w-[220px]">
            <span className="text-zinc-400 whitespace-nowrap font-mono text-[10px]">
              {t('studio.scopes.zebraThreshold', { percent: Math.round(config.zebra.thresholdPct) })}
            </span>
            <input
              type="range"
              min={70}
              max={100}
              step={1}
              value={config.zebra.thresholdPct}
              onChange={(e) => updateZebra({ thresholdPct: Number(e.target.value) })}
              className="w-full h-1.5 accent-amber-400"
            />
          </div>
        </div>
      </div>
    </section>
  );
};

export default VideoScopesPanel;
