import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Film,
  Gauge,
  Loader2,
  Play,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  Wand2,
} from 'lucide-react';
import {
  tS3RestorationSpeed,
  type S3RestorationSpeedLanguage,
} from '../../i18n/studio_fragments/s3_restoration_speed';

export type SpeedRampPresetId =
  | 'montage'
  | 'hero'
  | 'bullet'
  | 'jump_cut'
  | 'flash_in'
  | 'flash_out'
  | 'custom';

export type OpticalFlowMode = 'none' | 'frame_blending' | 'optical_flow_mci' | 'rife_onnx';
export type DeflickerMode = 'am' | 'gm' | 'hm' | 'qmean' | 'cm' | 'pm' | 'median';
export type DenoiseMode = 'none' | 'hqdn3d' | 'nlmeans';
export type EnhancerMode = 'none' | 'fast' | 'hd_ai';

export interface SpeedRampPoint {
  timeUs: number;
  speed: number;
}

export interface SpeedRestorationConfig {
  speedRamp: {
    enabled: boolean;
    preset: SpeedRampPresetId;
    points: SpeedRampPoint[];
    preservePitch: boolean;
  };
  opticalFlow: {
    mode: OpticalFlowMode;
    targetFps: number;
    rifeModelId: string;
  };
  motionBlur: {
    enabled: boolean;
    shutterAngle: number;
    samples: number;
  };
  deflicker: {
    enabled: boolean;
    size: number;
    mode: DeflickerMode;
  };
  denoise: {
    mode: DenoiseMode;
    lumaSpatial: number;
    chromaSpatial: number;
    lumaTmp: number;
    chromaTmp: number;
    nlmeansStrength: number;
    nlmeansPatch: number;
    nlmeansResearch: number;
  };
  enhancer: {
    mode: EnhancerMode;
    lumaAmount: number;
    lumaRadius: number;
    denoiseStrength: number;
    microContrast: number;
    scaleFactor: number;
    modelId: string;
  };
}

export interface PreviewSampleResponse {
  sampleHash: string;
  previewUrl: string;
  cached: boolean;
  durationSec: number;
  filterChain: string;
  audioFilterChain?: string;
  fallbackNotes?: string[];
}

export interface SpeedRestorationPanelProps {
  lang?: S3RestorationSpeedLanguage;
  sourcePath?: string;
  sourceDurationUs?: number;
  startSec?: number;
  apiBaseUrl?: string;
  value?: SpeedRestorationConfig;
  onChange?: (next: SpeedRestorationConfig) => void;
  onPreviewGenerated?: (result: PreviewSampleResponse) => void;
  className?: string;
}

const PRESET_CURVES: Record<SpeedRampPresetId, Array<[number, number]>> = {
  montage: [
    [0.0, 0.5],
    [0.18, 2.5],
    [0.36, 0.5],
    [0.55, 3.0],
    [0.76, 0.55],
    [1.0, 1.0],
  ],
  hero: [
    [0.0, 1.0],
    [0.2, 4.0],
    [0.45, 0.35],
    [0.75, 0.35],
    [0.9, 3.5],
    [1.0, 1.0],
  ],
  bullet: [
    [0.0, 4.0],
    [0.25, 0.25],
    [0.75, 0.25],
    [1.0, 4.0],
  ],
  jump_cut: [
    [0.0, 1.0],
    [0.22, 5.0],
    [0.32, 0.8],
    [0.56, 5.0],
    [0.66, 0.8],
    [1.0, 1.0],
  ],
  flash_in: [
    [0.0, 5.0],
    [0.28, 1.0],
    [1.0, 1.0],
  ],
  flash_out: [
    [0.0, 1.0],
    [0.72, 1.0],
    [1.0, 5.0],
  ],
  custom: [
    [0.0, 1.0],
    [1.0, 1.0],
  ],
};

export function createDefaultSpeedRestorationConfig(
  sourceDurationUs = 3_000_000
): SpeedRestorationConfig {
  const dur = Math.max(250_000, Math.round(sourceDurationUs));
  return {
    speedRamp: {
      enabled: false,
      preset: 'custom',
      points: [
        { timeUs: 0, speed: 1.0 },
        { timeUs: dur, speed: 1.0 },
      ],
      preservePitch: true,
    },
    opticalFlow: {
      mode: 'none',
      targetFps: 60,
      rifeModelId: 'rife-v4.15-lite-onnx',
    },
    motionBlur: {
      enabled: false,
      shutterAngle: 180,
      samples: 4,
    },
    deflicker: {
      enabled: false,
      size: 5,
      mode: 'am',
    },
    denoise: {
      mode: 'none',
      lumaSpatial: 4.0,
      chromaSpatial: 3.0,
      lumaTmp: 6.0,
      chromaTmp: 4.5,
      nlmeansStrength: 1.5,
      nlmeansPatch: 7,
      nlmeansResearch: 15,
    },
    enhancer: {
      mode: 'none',
      lumaAmount: 0.85,
      lumaRadius: 5,
      denoiseStrength: 1.5,
      microContrast: 1.04,
      scaleFactor: 2,
      modelId: 'span-x2-fp16',
    },
  };
}

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, val));
}

function estimateOutputDurationUs(points: SpeedRampPoint[], sourceDurationUs: number): number {
  const dur = Math.max(1, Math.round(sourceDurationUs));
  const sorted = [...points]
    .map((p) => ({
      timeUs: clamp(Math.round(p.timeUs), 0, dur),
      speed: clamp(p.speed, 0.1, 16.0),
    }))
    .sort((a, b) => a.timeUs - b.timeUs);

  if (sorted.length === 0) return dur;
  if (sorted[0].timeUs > 0) sorted.unshift({ timeUs: 0, speed: sorted[0].speed });
  if (sorted[sorted.length - 1].timeUs < dur) {
    sorted.push({ timeUs: dur, speed: sorted[sorted.length - 1].speed });
  }

  let acc = 0;
  for (let i = 0; i < sorted.length - 1; i++) {
    const p0 = sorted[i];
    const p1 = sorted[i + 1];
    const dt = p1.timeUs - p0.timeUs;
    if (dt <= 0) continue;
    if (Math.abs(p1.speed - p0.speed) < 1e-5) {
      acc += dt / p0.speed;
    } else {
      acc += (dt * Math.log(p1.speed / p0.speed)) / (p1.speed - p0.speed);
    }
  }
  return Math.max(1, Math.round(acc));
}

export const SpeedRestorationPanel: React.FC<SpeedRestorationPanelProps> = ({
  lang = 'pt-BR',
  sourcePath,
  sourceDurationUs = 3_000_000,
  startSec = 0,
  apiBaseUrl = '/api/studio',
  value,
  onChange,
  onPreviewGenerated,
  className = '',
}) => {
  const [internalConfig, setInternalConfig] = useState<SpeedRestorationConfig>(() =>
    createDefaultSpeedRestorationConfig(sourceDurationUs)
  );
  const [activeTab, setActiveTab] = useState<'speed' | 'restoration'>('speed');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewResult, setPreviewResult] = useState<PreviewSampleResponse | null>(null);

  const config = value ?? internalConfig;

  const updateConfig = (updater: (prev: SpeedRestorationConfig) => SpeedRestorationConfig) => {
    const next = updater(config);
    if (!value) {
      setInternalConfig(next);
    }
    onChange?.(next);
  };

  const durationStats = useMemo(() => {
    const outUs = config.speedRamp.enabled
      ? estimateOutputDurationUs(config.speedRamp.points, sourceDurationUs)
      : sourceDurationUs;
    const avg = clamp(sourceDurationUs / Math.max(1, outUs), 0.1, 16.0);
    return {
      sourceSec: (sourceDurationUs / 1_000_000).toFixed(2),
      outputSec: (outUs / 1_000_000).toFixed(2),
      avgSpeed: avg.toFixed(2),
    };
  }, [config.speedRamp.enabled, config.speedRamp.points, sourceDurationUs]);

  const handleSelectPreset = (preset: SpeedRampPresetId) => {
    const normalized = PRESET_CURVES[preset] ?? PRESET_CURVES.custom;
    const nextPoints: SpeedRampPoint[] = normalized.map(([tNorm, speed]) => ({
      timeUs: Math.round(tNorm * sourceDurationUs),
      speed,
    }));
    updateConfig((prev) => ({
      ...prev,
      speedRamp: {
        ...prev.speedRamp,
        enabled: true,
        preset,
        points: nextPoints,
      },
    }));
  };

  const handleUpdatePoint = (index: number, patch: Partial<SpeedRampPoint>) => {
    updateConfig((prev) => {
      const nextPoints = prev.speedRamp.points.map((pt, idx) =>
        idx === index
          ? {
              timeUs: clamp(Math.round(patch.timeUs ?? pt.timeUs), 0, sourceDurationUs),
              speed: clamp(patch.speed ?? pt.speed, 0.1, 16.0),
            }
          : pt
      );
      nextPoints.sort((a, b) => a.timeUs - b.timeUs);
      return {
        ...prev,
        speedRamp: {
          ...prev.speedRamp,
          enabled: true,
          preset: 'custom',
          points: nextPoints,
        },
      };
    });
  };

  const handleAddPoint = () => {
    updateConfig((prev) => {
      const midUs = Math.round(sourceDurationUs * 0.5);
      const nextPoints = [...prev.speedRamp.points, { timeUs: midUs, speed: 2.0 }].sort(
        (a, b) => a.timeUs - b.timeUs
      );
      return {
        ...prev,
        speedRamp: {
          ...prev.speedRamp,
          enabled: true,
          preset: 'custom',
          points: nextPoints,
        },
      };
    });
  };

  const handleRemovePoint = (index: number) => {
    updateConfig((prev) => {
      if (prev.speedRamp.points.length <= 2) return prev;
      return {
        ...prev,
        speedRamp: {
          ...prev.speedRamp,
          preset: 'custom',
          points: prev.speedRamp.points.filter((_, idx) => idx !== index),
        },
      };
    });
  };

  const handleReset = () => {
    const fresh = createDefaultSpeedRestorationConfig(sourceDurationUs);
    if (!value) setInternalConfig(fresh);
    onChange?.(fresh);
    setPreviewError(null);
  };

  const handleGeneratePreview = async () => {
    if (!sourcePath) {
      setPreviewError(tS3RestorationSpeed(lang, 'studio.s3.previewMissingSource'));
      return;
    }
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const response = await fetch(`${apiBaseUrl}/restoration/preview-sample`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourcePath,
          startSec,
          durationSec: Math.min(3.0, Math.max(0.5, sourceDurationUs / 1_000_000)),
          speedRamp: config.speedRamp,
          opticalFlow: config.opticalFlow,
          motionBlur: config.motionBlur,
          deflicker: config.deflicker,
          denoise: config.denoise,
          enhancer: config.enhancer,
        }),
      });
      if (!response.ok) {
        const text = await response.text();
        throw new Error(text || `HTTP ${response.status}`);
      }
      const data = (await response.json()) as PreviewSampleResponse;
      setPreviewResult(data);
      onPreviewGenerated?.(data);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setPreviewError(tS3RestorationSpeed(lang, 'studio.s3.previewError', { message }));
    } finally {
      setPreviewLoading(false);
    }
  };

  const presetItems: Array<{ id: SpeedRampPresetId; label: string }> = [
    { id: 'montage', label: tS3RestorationSpeed(lang, 'studio.s3.presetMontage') },
    { id: 'hero', label: tS3RestorationSpeed(lang, 'studio.s3.presetHero') },
    { id: 'bullet', label: tS3RestorationSpeed(lang, 'studio.s3.presetBullet') },
    { id: 'jump_cut', label: tS3RestorationSpeed(lang, 'studio.s3.presetJumpCut') },
    { id: 'flash_in', label: tS3RestorationSpeed(lang, 'studio.s3.presetFlashIn') },
    { id: 'flash_out', label: tS3RestorationSpeed(lang, 'studio.s3.presetFlashOut') },
    { id: 'custom', label: tS3RestorationSpeed(lang, 'studio.s3.presetCustom') },
  ];

  return (
    <section
      className={`flex flex-col gap-3 rounded-xl border border-slate-800 bg-slate-950/90 p-3 text-slate-100 ${className}`}
      aria-label={tS3RestorationSpeed(lang, 'studio.s3.panelTitle')}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2 border-b border-slate-800 pb-2.5">
        <div className="min-w-0">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-100">
            <Gauge className="h-4 w-4 text-sky-400" />
            <span className="truncate">{tS3RestorationSpeed(lang, 'studio.s3.panelTitle')}</span>
          </h3>
          <p className="mt-0.5 text-[11px] text-slate-400">
            {tS3RestorationSpeed(lang, 'studio.s3.panelSubtitle')}
          </p>
        </div>
        <button
          type="button"
          onClick={handleReset}
          className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-300 hover:border-slate-600 hover:text-white"
        >
          <RotateCcw className="h-3 w-3" />
          {tS3RestorationSpeed(lang, 'studio.s3.resetDefaults')}
        </button>
      </div>

      {/* Mode Tabs */}
      <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-900 p-1">
        <button
          type="button"
          onClick={() => setActiveTab('speed')}
          className={`flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition ${
            activeTab === 'speed'
              ? 'bg-sky-600 text-white shadow-sm'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <Film className="h-3.5 w-3.5" />
          {tS3RestorationSpeed(lang, 'studio.s3.tabSpeed')}
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('restoration')}
          className={`flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition ${
            activeTab === 'restoration'
              ? 'bg-emerald-600 text-white shadow-sm'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <Sparkles className="h-3.5 w-3.5" />
          {tS3RestorationSpeed(lang, 'studio.s3.tabRestoration')}
        </button>
      </div>

      {/* TAB 1: Speed Ramp, Optical Flow & Motion Blur */}
      {activeTab === 'speed' && (
        <div className="flex flex-col gap-3">
          {/* Speed Ramp Card */}
          <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-200">
                {tS3RestorationSpeed(lang, 'studio.s3.speedRampTitle')}
              </span>
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-300">
                <input
                  type="checkbox"
                  checked={config.speedRamp.enabled}
                  onChange={(e) =>
                    updateConfig((prev) => ({
                      ...prev,
                      speedRamp: { ...prev.speedRamp, enabled: e.target.checked },
                    }))
                  }
                  className="h-3.5 w-3.5 accent-sky-500"
                />
                {tS3RestorationSpeed(lang, 'studio.s3.speedRampEnabled')}
              </label>
            </div>

            {/* Presets */}
            <div className="mt-2">
              <div className="mb-1 text-[11px] text-slate-400">
                {tS3RestorationSpeed(lang, 'studio.s3.presetLabel')}
              </div>
              <div className="flex flex-wrap gap-1">
                {presetItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleSelectPreset(item.id)}
                    className={`rounded-md border px-2 py-1 text-[11px] transition ${
                      config.speedRamp.preset === item.id && config.speedRamp.enabled
                        ? 'border-sky-500 bg-sky-500/20 text-sky-200'
                        : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-600'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Pitch preservation */}
            <label className="mt-2.5 inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-300">
              <input
                type="checkbox"
                checked={config.speedRamp.preservePitch}
                onChange={(e) =>
                  updateConfig((prev) => ({
                    ...prev,
                    speedRamp: { ...prev.speedRamp, preservePitch: e.target.checked },
                  }))
                }
                className="h-3.5 w-3.5 accent-sky-500"
              />
              {tS3RestorationSpeed(lang, 'studio.s3.preservePitch')}
            </label>

            {/* Linear Points Editor */}
            <div className="mt-2.5 flex items-center justify-between">
              <span className="text-[11px] font-medium text-slate-300">
                {tS3RestorationSpeed(lang, 'studio.s3.pointsTitle', {
                  count: config.speedRamp.points.length,
                })}
              </span>
              <button
                type="button"
                onClick={handleAddPoint}
                className="inline-flex items-center gap-1 rounded bg-slate-800 px-2 py-0.5 text-[11px] text-sky-300 hover:bg-slate-700"
              >
                <Plus className="h-3 w-3" />
                {tS3RestorationSpeed(lang, 'studio.s3.addPoint')}
              </button>
            </div>

            <div className="mt-1.5 flex max-h-40 flex-col gap-1.5 overflow-y-auto pr-1">
              {config.speedRamp.points.map((pt, idx) => (
                <div
                  key={`${idx}-${pt.timeUs}`}
                  className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-1.5 rounded border border-slate-800 bg-slate-950/70 px-2 py-1"
                >
                  <label className="flex min-w-0 flex-col text-[10px] text-slate-400">
                    <span className="truncate">{tS3RestorationSpeed(lang, 'studio.s3.timeLabel')}</span>
                    <input
                      type="number"
                      min={0}
                      max={Number((sourceDurationUs / 1_000_000).toFixed(2))}
                      step={0.05}
                      value={Number((pt.timeUs / 1_000_000).toFixed(2))}
                      onChange={(e) =>
                        handleUpdatePoint(idx, {
                          timeUs: Math.round(Number(e.target.value) * 1_000_000),
                        })
                      }
                      className="mt-0.5 w-full min-w-0 rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-xs text-slate-100"
                    />
                  </label>
                  <label className="flex min-w-0 flex-col text-[10px] text-slate-400">
                    <span className="truncate">
                      {tS3RestorationSpeed(lang, 'studio.s3.speedLabel', {
                        speed: pt.speed.toFixed(2),
                      })}
                    </span>
                    <input
                      type="range"
                      min={0.1}
                      max={16.0}
                      step={0.05}
                      value={pt.speed}
                      onChange={(e) =>
                        handleUpdatePoint(idx, { speed: Number(e.target.value) })
                      }
                      className="mt-1 w-full min-w-0 studio-slider"
                    />
                  </label>
                  <button
                    type="button"
                    disabled={config.speedRamp.points.length <= 2}
                    onClick={() => handleRemovePoint(idx)}
                    title={tS3RestorationSpeed(lang, 'studio.s3.removePoint')}
                    className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-red-400 disabled:opacity-30"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>

            {/* Duration summary */}
            <div className="mt-2 flex flex-wrap items-center justify-between gap-1 rounded bg-slate-950 px-2 py-1 text-[11px] text-slate-300">
              <span>
                {tS3RestorationSpeed(lang, 'studio.s3.sourceDuration', {
                  sec: durationStats.sourceSec,
                })}
              </span>
              <span className="font-medium text-sky-300">
                {tS3RestorationSpeed(lang, 'studio.s3.outputDuration', {
                  sec: durationStats.outputSec,
                })}
              </span>
              <span>
                {tS3RestorationSpeed(lang, 'studio.s3.avgSpeed', {
                  speed: durationStats.avgSpeed,
                })}
              </span>
            </div>
            <p className="mt-1 text-[10px] text-slate-500">
              {tS3RestorationSpeed(lang, 'studio.s3.bezierHint')}
            </p>
          </div>

          {/* Optical Flow Card */}
          <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
            <div className="text-xs font-semibold text-slate-200">
              {tS3RestorationSpeed(lang, 'studio.s3.opticalFlowTitle')}
            </div>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <label className="flex flex-col gap-1 text-[11px] text-slate-400">
                {tS3RestorationSpeed(lang, 'studio.s3.opticalFlowMode')}
                <select
                  value={config.opticalFlow.mode}
                  onChange={(e) =>
                    updateConfig((prev) => ({
                      ...prev,
                      opticalFlow: {
                        ...prev.opticalFlow,
                        mode: e.target.value as OpticalFlowMode,
                      },
                    }))
                  }
                  className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
                >
                  <option value="none">{tS3RestorationSpeed(lang, 'studio.s3.ofNone')}</option>
                  <option value="frame_blending">
                    {tS3RestorationSpeed(lang, 'studio.s3.ofBlend')}
                  </option>
                  <option value="optical_flow_mci">
                    {tS3RestorationSpeed(lang, 'studio.s3.ofMci')}
                  </option>
                  <option value="rife_onnx">{tS3RestorationSpeed(lang, 'studio.s3.ofRife')}</option>
                </select>
              </label>

              <label className="flex flex-col gap-1 text-[11px] text-slate-400">
                {tS3RestorationSpeed(lang, 'studio.s3.targetFps', {
                  fps: config.opticalFlow.targetFps,
                })}
                <input
                  type="range"
                  min={24}
                  max={120}
                  step={6}
                  disabled={config.opticalFlow.mode === 'none'}
                  value={config.opticalFlow.targetFps}
                  onChange={(e) =>
                    updateConfig((prev) => ({
                      ...prev,
                      opticalFlow: {
                        ...prev.opticalFlow,
                        targetFps: Number(e.target.value),
                      },
                    }))
                  }
                  className="mt-1 accent-sky-500 disabled:opacity-40"
                />
              </label>
            </div>
            {config.opticalFlow.mode === 'rife_onnx' && (
              <p className="mt-1.5 text-[10px] text-amber-300/90">
                {tS3RestorationSpeed(lang, 'studio.s3.rifeFallbackHint')}
              </p>
            )}
          </div>

          {/* Motion Blur Card */}
          <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-200">
                {tS3RestorationSpeed(lang, 'studio.s3.motionBlurTitle')}
              </span>
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-300">
                <input
                  type="checkbox"
                  checked={config.motionBlur.enabled}
                  onChange={(e) =>
                    updateConfig((prev) => ({
                      ...prev,
                      motionBlur: { ...prev.motionBlur, enabled: e.target.checked },
                    }))
                  }
                  className="h-3.5 w-3.5 accent-sky-500"
                />
                {tS3RestorationSpeed(lang, 'studio.s3.motionBlurEnabled')}
              </label>
            </div>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <label className="flex flex-col gap-1 text-[11px] text-slate-400">
                {tS3RestorationSpeed(lang, 'studio.s3.shutterAngle', {
                  angle: config.motionBlur.shutterAngle,
                })}
                <input
                  type="range"
                  min={0}
                  max={360}
                  step={15}
                  disabled={!config.motionBlur.enabled}
                  value={config.motionBlur.shutterAngle}
                  onChange={(e) =>
                    updateConfig((prev) => ({
                      ...prev,
                      motionBlur: {
                        ...prev.motionBlur,
                        shutterAngle: Number(e.target.value),
                      },
                    }))
                  }
                  className="accent-sky-500 disabled:opacity-40"
                />
              </label>
              <label className="flex flex-col gap-1 text-[11px] text-slate-400">
                {tS3RestorationSpeed(lang, 'studio.s3.samplesLabel', {
                  samples: config.motionBlur.samples,
                })}
                <input
                  type="range"
                  min={2}
                  max={16}
                  step={1}
                  disabled={!config.motionBlur.enabled}
                  value={config.motionBlur.samples}
                  onChange={(e) =>
                    updateConfig((prev) => ({
                      ...prev,
                      motionBlur: { ...prev.motionBlur, samples: Number(e.target.value) },
                    }))
                  }
                  className="accent-sky-500 disabled:opacity-40"
                />
              </label>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: Deflicker, Denoise & Video Enhancer */}
      {activeTab === 'restoration' && (
        <div className="flex flex-col gap-3">
          {/* Deflicker */}
          <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-200">
                {tS3RestorationSpeed(lang, 'studio.s3.deflickerTitle')}
              </span>
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-300">
                <input
                  type="checkbox"
                  checked={config.deflicker.enabled}
                  onChange={(e) =>
                    updateConfig((prev) => ({
                      ...prev,
                      deflicker: { ...prev.deflicker, enabled: e.target.checked },
                    }))
                  }
                  className="h-3.5 w-3.5 accent-emerald-500"
                />
                {tS3RestorationSpeed(lang, 'studio.s3.deflickerEnabled')}
              </label>
            </div>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <label className="flex flex-col gap-1 text-[11px] text-slate-400">
                {tS3RestorationSpeed(lang, 'studio.s3.deflickerSize', {
                  frames: config.deflicker.size,
                })}
                <input
                  type="range"
                  min={2}
                  max={65}
                  step={1}
                  disabled={!config.deflicker.enabled}
                  value={config.deflicker.size}
                  onChange={(e) =>
                    updateConfig((prev) => ({
                      ...prev,
                      deflicker: { ...prev.deflicker, size: Number(e.target.value) },
                    }))
                  }
                  className="accent-emerald-500 disabled:opacity-40"
                />
              </label>
              <label className="flex flex-col gap-1 text-[11px] text-slate-400">
                {tS3RestorationSpeed(lang, 'studio.s3.deflickerMode')}
                <select
                  disabled={!config.deflicker.enabled}
                  value={config.deflicker.mode}
                  onChange={(e) =>
                    updateConfig((prev) => ({
                      ...prev,
                      deflicker: {
                        ...prev.deflicker,
                        mode: e.target.value as DeflickerMode,
                      },
                    }))
                  }
                  className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100 disabled:opacity-40"
                >
                  <option value="am">{tS3RestorationSpeed(lang, 'studio.s3.deflickerAm')}</option>
                  <option value="gm">{tS3RestorationSpeed(lang, 'studio.s3.deflickerGm')}</option>
                  <option value="hm">{tS3RestorationSpeed(lang, 'studio.s3.deflickerHm')}</option>
                  <option value="qmean">
                    {tS3RestorationSpeed(lang, 'studio.s3.deflickerQmean')}
                  </option>
                  <option value="cm">{tS3RestorationSpeed(lang, 'studio.s3.deflickerCm')}</option>
                  <option value="pm">{tS3RestorationSpeed(lang, 'studio.s3.deflickerPm')}</option>
                  <option value="median">
                    {tS3RestorationSpeed(lang, 'studio.s3.deflickerMedian')}
                  </option>
                </select>
              </label>
            </div>
          </div>

          {/* Denoise */}
          <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
            <div className="text-xs font-semibold text-slate-200">
              {tS3RestorationSpeed(lang, 'studio.s3.denoiseTitle')}
            </div>
            <label className="mt-2 flex flex-col gap-1 text-[11px] text-slate-400">
              {tS3RestorationSpeed(lang, 'studio.s3.denoiseMode')}
              <select
                value={config.denoise.mode}
                onChange={(e) =>
                  updateConfig((prev) => ({
                    ...prev,
                    denoise: { ...prev.denoise, mode: e.target.value as DenoiseMode },
                  }))
                }
                className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
              >
                <option value="none">{tS3RestorationSpeed(lang, 'studio.s3.denoiseNone')}</option>
                <option value="hqdn3d">
                  {tS3RestorationSpeed(lang, 'studio.s3.denoiseHqdn3d')}
                </option>
                <option value="nlmeans">
                  {tS3RestorationSpeed(lang, 'studio.s3.denoiseNlmeans')}
                </option>
              </select>
            </label>

            {config.denoise.mode === 'hqdn3d' && (
              <div className="mt-2 grid grid-cols-3 gap-2">
                <label className="flex flex-col gap-1 text-[10px] text-slate-400">
                  {tS3RestorationSpeed(lang, 'studio.s3.lumaSpatial', {
                    value: config.denoise.lumaSpatial.toFixed(1),
                  })}
                  <input
                    type="range"
                    min={0}
                    max={15}
                    step={0.5}
                    value={config.denoise.lumaSpatial}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        denoise: { ...prev.denoise, lumaSpatial: Number(e.target.value) },
                      }))
                    }
                    className="accent-emerald-500"
                  />
                </label>
                <label className="flex flex-col gap-1 text-[10px] text-slate-400">
                  {tS3RestorationSpeed(lang, 'studio.s3.chromaSpatial', {
                    value: config.denoise.chromaSpatial.toFixed(1),
                  })}
                  <input
                    type="range"
                    min={0}
                    max={15}
                    step={0.5}
                    value={config.denoise.chromaSpatial}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        denoise: { ...prev.denoise, chromaSpatial: Number(e.target.value) },
                      }))
                    }
                    className="accent-emerald-500"
                  />
                </label>
                <label className="flex flex-col gap-1 text-[10px] text-slate-400">
                  {tS3RestorationSpeed(lang, 'studio.s3.lumaTmp', {
                    value: config.denoise.lumaTmp.toFixed(1),
                  })}
                  <input
                    type="range"
                    min={0}
                    max={20}
                    step={0.5}
                    value={config.denoise.lumaTmp}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        denoise: { ...prev.denoise, lumaTmp: Number(e.target.value) },
                      }))
                    }
                    className="accent-emerald-500"
                  />
                </label>
              </div>
            )}

            {config.denoise.mode === 'nlmeans' && (
              <div className="mt-2 grid grid-cols-3 gap-2">
                <label className="flex flex-col gap-1 text-[10px] text-slate-400">
                  {tS3RestorationSpeed(lang, 'studio.s3.nlmeansStrength', {
                    value: config.denoise.nlmeansStrength.toFixed(1),
                  })}
                  <input
                    type="range"
                    min={1}
                    max={15}
                    step={0.5}
                    value={config.denoise.nlmeansStrength}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        denoise: { ...prev.denoise, nlmeansStrength: Number(e.target.value) },
                      }))
                    }
                    className="accent-emerald-500"
                  />
                </label>
                <label className="flex flex-col gap-1 text-[10px] text-slate-400">
                  {tS3RestorationSpeed(lang, 'studio.s3.nlmeansPatch', {
                    value: config.denoise.nlmeansPatch,
                  })}
                  <input
                    type="range"
                    min={3}
                    max={13}
                    step={2}
                    value={config.denoise.nlmeansPatch}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        denoise: { ...prev.denoise, nlmeansPatch: Number(e.target.value) },
                      }))
                    }
                    className="accent-emerald-500"
                  />
                </label>
                <label className="flex flex-col gap-1 text-[10px] text-slate-400">
                  {tS3RestorationSpeed(lang, 'studio.s3.nlmeansResearch', {
                    value: config.denoise.nlmeansResearch,
                  })}
                  <input
                    type="range"
                    min={5}
                    max={25}
                    step={2}
                    value={config.denoise.nlmeansResearch}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        denoise: { ...prev.denoise, nlmeansResearch: Number(e.target.value) },
                      }))
                    }
                    className="accent-emerald-500"
                  />
                </label>
              </div>
            )}
          </div>

          {/* Video Enhancer (Fast vs HD AI) */}
          <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
              <Wand2 className="h-3.5 w-3.5 text-emerald-400" />
              {tS3RestorationSpeed(lang, 'studio.s3.enhancerTitle')}
            </div>

            <label className="mt-2 flex flex-col gap-1 text-[11px] text-slate-400">
              {tS3RestorationSpeed(lang, 'studio.s3.enhancerMode')}
              <select
                value={config.enhancer.mode}
                onChange={(e) =>
                  updateConfig((prev) => ({
                    ...prev,
                    enhancer: { ...prev.enhancer, mode: e.target.value as EnhancerMode },
                  }))
                }
                className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
              >
                <option value="none">{tS3RestorationSpeed(lang, 'studio.s3.enhancerNone')}</option>
                <option value="fast">{tS3RestorationSpeed(lang, 'studio.s3.enhancerFast')}</option>
                <option value="hd_ai">{tS3RestorationSpeed(lang, 'studio.s3.enhancerHdAi')}</option>
              </select>
            </label>

            {config.enhancer.mode === 'fast' && (
              <div className="mt-2 grid grid-cols-2 gap-2">
                <label className="flex flex-col gap-1 text-[10px] text-slate-400">
                  {tS3RestorationSpeed(lang, 'studio.s3.lumaSharpen', {
                    value: config.enhancer.lumaAmount.toFixed(2),
                  })}
                  <input
                    type="range"
                    min={0}
                    max={2.5}
                    step={0.05}
                    value={config.enhancer.lumaAmount}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        enhancer: { ...prev.enhancer, lumaAmount: Number(e.target.value) },
                      }))
                    }
                    className="accent-emerald-500"
                  />
                </label>
                <label className="flex flex-col gap-1 text-[10px] text-slate-400">
                  {tS3RestorationSpeed(lang, 'studio.s3.microContrast', {
                    value: config.enhancer.microContrast.toFixed(2),
                  })}
                  <input
                    type="range"
                    min={0.9}
                    max={1.2}
                    step={0.01}
                    value={config.enhancer.microContrast}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        enhancer: { ...prev.enhancer, microContrast: Number(e.target.value) },
                      }))
                    }
                    className="accent-emerald-500"
                  />
                </label>
              </div>
            )}

            {config.enhancer.mode === 'hd_ai' && (
              <div className="mt-2 flex flex-col gap-2">
                <div className="grid grid-cols-2 gap-2">
                  <label className="flex flex-col gap-1 text-[10px] text-slate-400">
                    {tS3RestorationSpeed(lang, 'studio.s3.aiModelLabel')}
                    <select
                      value={config.enhancer.modelId}
                      onChange={(e) =>
                        updateConfig((prev) => ({
                          ...prev,
                          enhancer: { ...prev.enhancer, modelId: e.target.value },
                        }))
                      }
                      className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
                    >
                      <option value="span-x2-fp16">2x-SPAN (FP16)</option>
                      <option value="realesrgan-compact-x2-int8">Real-ESRGAN Compact 2x</option>
                      <option value="swinir-tiny-x2-fp16">SwinIR Tiny 2x</option>
                      <option value="realesrgan-x4plus-onnx">Real-ESRGAN 4x Plus</option>
                    </select>
                  </label>
                  <label className="flex flex-col gap-1 text-[10px] text-slate-400">
                    {tS3RestorationSpeed(lang, 'studio.s3.scaleFactorLabel', {
                      scale: config.enhancer.scaleFactor,
                    })}
                    <select
                      value={config.enhancer.scaleFactor}
                      onChange={(e) =>
                        updateConfig((prev) => ({
                          ...prev,
                          enhancer: { ...prev.enhancer, scaleFactor: Number(e.target.value) },
                        }))
                      }
                      className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
                    >
                      <option value={2}>2x</option>
                      <option value={4}>4x</option>
                    </select>
                  </label>
                </div>
                <p className="text-[10px] text-amber-300/90">
                  {tS3RestorationSpeed(lang, 'studio.s3.aiFallbackNotice')}
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Preview 3s Bar & Video Player */}
      <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-slate-200">
            {tS3RestorationSpeed(lang, 'studio.s3.previewTitle')}
          </span>
          <button
            type="button"
            disabled={previewLoading}
            onClick={handleGeneratePreview}
            className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
          >
            {previewLoading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Play className="h-3.5 w-3.5" />
            )}
            {previewLoading
              ? tS3RestorationSpeed(lang, 'studio.s3.generatingPreview')
              : tS3RestorationSpeed(lang, 'studio.s3.generatePreview')}
          </button>
        </div>

        {previewError && (
          <div className="mt-2 flex items-start gap-1.5 rounded border border-red-900/70 bg-red-950/50 p-2 text-[11px] text-red-200">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
            <span>{previewError}</span>
          </div>
        )}

        {previewResult && (
          <div className="mt-2 flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span className="rounded bg-slate-800 px-1.5 py-0.5 text-emerald-300">
                {previewResult.cached
                  ? tS3RestorationSpeed(lang, 'studio.s3.previewCached')
                  : tS3RestorationSpeed(lang, 'studio.s3.previewFresh', {
                      sec: previewResult.durationSec.toFixed(1),
                    })}
              </span>
              <code className="max-w-[160px] truncate text-[10px] text-slate-500">
                {previewResult.sampleHash.slice(0, 16)}
              </code>
            </div>
            <video
              key={previewResult.sampleHash}
              src={previewResult.previewUrl}
              controls
              playsInline
              preload="metadata"
              className="max-h-48 w-full rounded border border-slate-800 bg-black"
            />
            {previewResult.fallbackNotes && previewResult.fallbackNotes.length > 0 && (
              <div className="rounded border border-amber-900/60 bg-amber-950/40 px-2 py-1 text-[10px] text-amber-200">
                {previewResult.fallbackNotes.map((note, idx) => (
                  <div key={idx}>
                    {tS3RestorationSpeed(lang, 'studio.s3.fallbackWarning', { note })}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
};

export default SpeedRestorationPanel;
