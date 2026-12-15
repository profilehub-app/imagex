import React, { useState } from 'react';
import {
  Crosshair,
  Film,
  Loader2,
  RotateCcw,
  Scissors,
  ShieldCheck,
  Sparkles,
  Video,
} from 'lucide-react';
import {
  tS3Tracking,
  type S3TrackingLanguage,
} from '../../i18n/studio_fragments/s3_tracking_stabilize';

export type TrackingPanelTab = 'scene' | 'stabilize' | 'motion';
export type MotionTrackMode = 'point' | 'region' | 'planar';
export type StabilizeCropMode = 'keep' | 'black';

export interface SceneSegmentDto {
  index: number;
  startUs: number;
  endUs: number;
  durationUs: number;
  score?: number;
}

export interface SceneDetectResponseDto {
  cutsUs: number[];
  sceneCutsUs: number[];
  scenes: SceneSegmentDto[];
  threshold: number;
  durationUs: number;
}

export interface StabilizeResponseDto {
  stabId: string;
  trfPath: string;
  previewPath: string | null;
  previewUrl: string;
  filterExpr: string;
  options: {
    shakiness: number;
    accuracy: number;
    stepsize: number;
    smoothing: number;
    zoom: number;
    optzoom: number;
    crop: StabilizeCropMode;
    tripod: boolean;
    unsharp: boolean;
    previewMaxHeight: number;
  };
}

export interface TrackKeyframeDto {
  timeUs: number;
  x: number;
  y: number;
  width: number;
  height: number;
  rotationDeg: number;
  scale: number;
  confidence: number;
  corners?: [number, number][];
}

export interface MotionTrackResponseDto {
  trackId: string;
  mode: MotionTrackMode;
  backend: string;
  fps: number;
  frameCount: number;
  oneEuro: {
    minCutoff: number;
    beta: number;
    dCutoff: number;
    defaultDt: number;
  };
  keyframes: TrackKeyframeDto[];
}

export interface TrackingStabilizePanelProps {
  lang?: S3TrackingLanguage;
  assetId?: string | null;
  mediaPath?: string | null;
  apiBaseUrl?: string;
  authQuerySuffix?: string;
  initialTab?: TrackingPanelTab;
  onApplySceneCuts?: (cutsUs: number[], result: SceneDetectResponseDto) => void;
  onSeekToUs?: (timeUs: number) => void;
  onApplyStabilization?: (result: StabilizeResponseDto) => void;
  onApplyMotionTrack?: (result: MotionTrackResponseDto) => void;
  className?: string;
}

function formatTimeUs(us: number): string {
  const totalSec = Math.max(0, us / 1_000_000);
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  const tenths = Math.floor((totalSec - Math.floor(totalSec)) * 10);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

export const TrackingStabilizePanel: React.FC<TrackingStabilizePanelProps> = ({
  lang = 'pt-BR',
  assetId = null,
  mediaPath = null,
  apiBaseUrl = '/api/studio',
  authQuerySuffix = '',
  initialTab = 'scene',
  onApplySceneCuts,
  onSeekToUs,
  onApplyStabilization,
  onApplyMotionTrack,
  className = '',
}) => {
  const [activeTab, setActiveTab] = useState<TrackingPanelTab>(initialTab);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Scene Split state
  const [sceneThreshold, setSceneThreshold] = useState(10);
  const [minSceneMs, setMinSceneMs] = useState(250);
  const [sceneResult, setSceneResult] = useState<SceneDetectResponseDto | null>(null);

  // Vidstab 2-Pass state
  const [shakiness, setShakiness] = useState(5);
  const [accuracy, setAccuracy] = useState(15);
  const [smoothing, setSmoothing] = useState(10);
  const [zoom, setZoom] = useState(0);
  const [optzoom, setOptzoom] = useState<0 | 1 | 2>(1);
  const [crop, setCrop] = useState<StabilizeCropMode>('keep');
  const [tripod, setTripod] = useState(false);
  const [unsharp, setUnsharp] = useState(true);
  const [stabResult, setStabResult] = useState<StabilizeResponseDto | null>(null);

  // Motion Tracking + 1-Euro state
  const [trackMode, setTrackMode] = useState<MotionTrackMode>('point');
  const [boxX, setBoxX] = useState(0.4);
  const [boxY, setBoxY] = useState(0.4);
  const [boxW, setBoxW] = useState(0.2);
  const [boxH, setBoxH] = useState(0.2);
  const [minCutoff, setMinCutoff] = useState(1.0);
  const [beta, setBeta] = useState(0.007);
  const [dCutoff, setDCutoff] = useState(1.0);
  const [sampleFps, setSampleFps] = useState(15);
  const [trackResult, setTrackResult] = useState<MotionTrackResponseDto | null>(null);

  const hasTarget = Boolean(assetId || mediaPath);

  const buildMediaPayload = () => ({
    ...(assetId ? { assetId } : {}),
    ...(mediaPath ? { mediaPath } : {}),
  });

  const handleSceneDetect = async () => {
    if (!hasTarget || busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const resp = await fetch(`${apiBaseUrl}/ai/scene-detect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...buildMediaPayload(),
          threshold: sceneThreshold,
          minSceneDurationUs: minSceneMs * 1000,
        }),
      });
      if (!resp.ok) {
        const detail = await resp.text();
        throw new Error(detail || `HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as SceneDetectResponseDto;
      setSceneResult(data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(tS3Tracking(lang, 'studio.tracking.errorGeneric', { message: msg }));
    } finally {
      setBusy(false);
    }
  };

  const handleStabilize = async () => {
    if (!hasTarget || busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const resp = await fetch(`${apiBaseUrl}/ai/stabilize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...buildMediaPayload(),
          shakiness,
          accuracy,
          smoothing,
          zoom,
          optzoom,
          crop,
          tripod,
          unsharp,
          generatePreview: true,
        }),
      });
      if (!resp.ok) {
        const detail = await resp.text();
        throw new Error(detail || `HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as StabilizeResponseDto;
      setStabResult(data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(tS3Tracking(lang, 'studio.tracking.errorGeneric', { message: msg }));
    } finally {
      setBusy(false);
    }
  };

  const handleTrackMotion = async () => {
    if (!hasTarget || busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const resp = await fetch(`${apiBaseUrl}/ai/track-motion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...buildMediaPayload(),
          mode: trackMode,
          initBox: [boxX, boxY, boxW, boxH],
          sampleFps,
          minCutoff,
          beta,
          dCutoff,
        }),
      });
      if (!resp.ok) {
        const detail = await resp.text();
        throw new Error(detail || `HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as MotionTrackResponseDto;
      setTrackResult(data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(tS3Tracking(lang, 'studio.tracking.errorGeneric', { message: msg }));
    } finally {
      setBusy(false);
    }
  };

  const resetOneEuroDefaults = () => {
    setMinCutoff(1.0);
    setBeta(0.007);
    setDCutoff(1.0);
  };

  const previewSrc = stabResult?.previewUrl
    ? `${stabResult.previewUrl}${authQuerySuffix}`
    : null;

  return (
    <section
      className={`flex flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-950/90 p-3.5 text-zinc-100 ${className}`}
      aria-label={tS3Tracking(lang, 'studio.tracking.panelTitle')}
    >
      {/* Header */}
      <header className="flex items-start justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
            <Sparkles className="h-4 w-4 text-sky-400" />
            {tS3Tracking(lang, 'studio.tracking.panelTitle')}
          </h3>
          <p className="mt-0.5 text-xs text-zinc-400">
            {tS3Tracking(lang, 'studio.tracking.panelSubtitle')}
          </p>
        </div>
      </header>

      {/* Tabs */}
      <div className="grid grid-cols-3 gap-1 rounded-lg bg-zinc-900 p-1" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'scene'}
          onClick={() => setActiveTab('scene')}
          className={`flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition ${
            activeTab === 'scene'
              ? 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40'
              : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200'
          }`}
        >
          <Scissors className="h-3.5 w-3.5" />
          <span>{tS3Tracking(lang, 'studio.tracking.tabSceneSplit')}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'stabilize'}
          onClick={() => setActiveTab('stabilize')}
          className={`flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition ${
            activeTab === 'stabilize'
              ? 'bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40'
              : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200'
          }`}
        >
          <Video className="h-3.5 w-3.5" />
          <span>{tS3Tracking(lang, 'studio.tracking.tabStabilize')}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'motion'}
          onClick={() => setActiveTab('motion')}
          className={`flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition ${
            activeTab === 'motion'
              ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40'
              : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200'
          }`}
        >
          <Crosshair className="h-3.5 w-3.5" />
          <span>{tS3Tracking(lang, 'studio.tracking.tabMotionTrack')}</span>
        </button>
      </div>

      {!hasTarget && (
        <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2.5 text-xs text-zinc-400">
          {tS3Tracking(lang, 'studio.tracking.noClipSelected')}
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="rounded-lg border border-red-500/40 bg-red-950/40 px-3 py-2 text-xs text-red-200"
        >
          {errorMsg}
        </div>
      )}

      {/* TAB 1: Scene Split */}
      {activeTab === 'scene' && (
        <div className="flex flex-col gap-3">
          <div className="text-xs font-medium text-zinc-200">
            {tS3Tracking(lang, 'studio.tracking.scene.title')}
          </div>

          <label className="flex flex-col gap-1 text-xs">
            <div className="flex justify-between text-zinc-300">
              <span>{tS3Tracking(lang, 'studio.tracking.scene.threshold')}</span>
              <span className="font-mono text-sky-300">{sceneThreshold}</span>
            </div>
            <input
              type="range"
              min={2}
              max={60}
              step={1}
              value={sceneThreshold}
              onChange={(e) => setSceneThreshold(Number(e.target.value))}
              className="accent-sky-400"
            />
            <span className="text-[11px] text-zinc-500">
              {tS3Tracking(lang, 'studio.tracking.scene.thresholdHint', { value: 10 })}
            </span>
          </label>

          <label className="flex flex-col gap-1 text-xs">
            <div className="flex justify-between text-zinc-300">
              <span>{tS3Tracking(lang, 'studio.tracking.scene.minDuration', { ms: minSceneMs })}</span>
            </div>
            <input
              type="range"
              min={0}
              max={2000}
              step={50}
              value={minSceneMs}
              onChange={(e) => setMinSceneMs(Number(e.target.value))}
              className="accent-sky-400"
            />
          </label>

          <button
            type="button"
            disabled={!hasTarget || busy}
            onClick={handleSceneDetect}
            className="flex items-center justify-center gap-2 rounded-lg bg-sky-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {tS3Tracking(lang, 'studio.tracking.scene.running')}
              </>
            ) : (
              <>
                <Film className="h-3.5 w-3.5" />
                {tS3Tracking(lang, 'studio.tracking.scene.runButton')}
              </>
            )}
          </button>

          {sceneResult && (
            <div className="flex flex-col gap-2 rounded-lg border border-zinc-800 bg-zinc-900/70 p-2.5">
              <div className="text-xs font-medium text-sky-300">
                {tS3Tracking(lang, 'studio.tracking.scene.foundSummary', {
                  cuts: sceneResult.cutsUs.length,
                  scenes: sceneResult.scenes.length,
                })}
              </div>

              {sceneResult.cutsUs.length === 0 ? (
                <p className="text-xs text-zinc-400">
                  {tS3Tracking(lang, 'studio.tracking.scene.emptyResult')}
                </p>
              ) : (
                <>
                  <ul className="max-h-40 space-y-1 overflow-y-auto pr-1">
                    {sceneResult.scenes.map((seg) => (
                      <li
                        key={seg.index}
                        className="flex items-center justify-between rounded bg-zinc-950/70 px-2 py-1 text-[11px]"
                      >
                        <button
                          type="button"
                          onClick={() => onSeekToUs?.(seg.startUs)}
                          className="text-left text-zinc-200 hover:text-sky-300"
                          title={tS3Tracking(lang, 'studio.tracking.scene.seekToCut', {
                            time: formatTimeUs(seg.startUs),
                          })}
                        >
                          <span className="font-medium">
                            {tS3Tracking(lang, 'studio.tracking.scene.segmentLabel', {
                              index: seg.index + 1,
                            })}
                          </span>{' '}
                          <span className="font-mono text-zinc-400">
                            {formatTimeUs(seg.startUs)} - {formatTimeUs(seg.endUs)}
                          </span>
                        </button>
                        {typeof seg.score === 'number' && (
                          <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                            {tS3Tracking(lang, 'studio.tracking.scene.scoreBadge', {
                              score: seg.score.toFixed(1),
                            })}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>

                  {onApplySceneCuts && (
                    <button
                      type="button"
                      onClick={() => onApplySceneCuts(sceneResult.cutsUs, sceneResult)}
                      className="rounded-lg bg-zinc-800 px-3 py-1.5 text-xs font-medium text-sky-300 transition hover:bg-zinc-700"
                    >
                      {tS3Tracking(lang, 'studio.tracking.scene.applyCuts', {
                        count: sceneResult.cutsUs.length,
                      })}
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: Vidstab 2-Pass Stabilization */}
      {activeTab === 'stabilize' && (
        <div className="flex flex-col gap-3">
          <div className="text-xs font-medium text-zinc-200">
            {tS3Tracking(lang, 'studio.tracking.stab.title')}
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <label className="flex flex-col gap-1 text-xs">
              <div className="flex justify-between text-zinc-300">
                <span>{tS3Tracking(lang, 'studio.tracking.stab.shakiness')}</span>
                <span className="font-mono text-emerald-300">{shakiness}</span>
              </div>
              <input
                type="range"
                min={1}
                max={10}
                value={shakiness}
                onChange={(e) => setShakiness(Number(e.target.value))}
                className="accent-emerald-400"
              />
            </label>

            <label className="flex flex-col gap-1 text-xs">
              <div className="flex justify-between text-zinc-300">
                <span>{tS3Tracking(lang, 'studio.tracking.stab.accuracy')}</span>
                <span className="font-mono text-emerald-300">{accuracy}</span>
              </div>
              <input
                type="range"
                min={1}
                max={15}
                value={accuracy}
                onChange={(e) => setAccuracy(Number(e.target.value))}
                className="accent-emerald-400"
              />
            </label>

            <label className="flex flex-col gap-1 text-xs">
              <div className="flex justify-between text-zinc-300">
                <span>{tS3Tracking(lang, 'studio.tracking.stab.smoothing')}</span>
                <span className="font-mono text-emerald-300">{smoothing}</span>
              </div>
              <input
                type="range"
                min={0}
                max={60}
                value={smoothing}
                onChange={(e) => setSmoothing(Number(e.target.value))}
                className="accent-emerald-400"
              />
            </label>

            <label className="flex flex-col gap-1 text-xs">
              <div className="flex justify-between text-zinc-300">
                <span>{tS3Tracking(lang, 'studio.tracking.stab.zoom', { percent: zoom })}</span>
              </div>
              <input
                type="range"
                min={-15}
                max={25}
                step={1}
                value={zoom}
                onChange={(e) => setZoom(Number(e.target.value))}
                className="accent-emerald-400"
              />
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2.5 text-xs">
            <label className="flex flex-col gap-1">
              <span className="text-zinc-400">{tS3Tracking(lang, 'studio.tracking.stab.optzoom')}</span>
              <select
                value={optzoom}
                onChange={(e) => setOptzoom(Number(e.target.value) as 0 | 1 | 2)}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-100"
              >
                <option value={0}>{tS3Tracking(lang, 'studio.tracking.stab.optzoomOff')}</option>
                <option value={1}>{tS3Tracking(lang, 'studio.tracking.stab.optzoomStatic')}</option>
                <option value={2}>{tS3Tracking(lang, 'studio.tracking.stab.optzoomAdaptive')}</option>
              </select>
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-zinc-400">{tS3Tracking(lang, 'studio.tracking.stab.crop')}</span>
              <select
                value={crop}
                onChange={(e) => setCrop(e.target.value as StabilizeCropMode)}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-100"
              >
                <option value="keep">{tS3Tracking(lang, 'studio.tracking.stab.cropKeep')}</option>
                <option value="black">{tS3Tracking(lang, 'studio.tracking.stab.cropBlack')}</option>
              </select>
            </label>
          </div>

          <div className="flex flex-col gap-1.5 text-xs text-zinc-300">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={tripod}
                onChange={(e) => setTripod(e.target.checked)}
                className="accent-emerald-400"
              />
              <span>{tS3Tracking(lang, 'studio.tracking.stab.tripod')}</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={unsharp}
                onChange={(e) => setUnsharp(e.target.checked)}
                className="accent-emerald-400"
              />
              <span>{tS3Tracking(lang, 'studio.tracking.stab.unsharp')}</span>
            </label>
          </div>

          <button
            type="button"
            disabled={!hasTarget || busy}
            onClick={handleStabilize}
            className="flex items-center justify-center gap-2 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {tS3Tracking(lang, 'studio.tracking.stab.running')}
              </>
            ) : (
              <>
                <ShieldCheck className="h-3.5 w-3.5" />
                {tS3Tracking(lang, 'studio.tracking.stab.runButton')}
              </>
            )}
          </button>

          {stabResult && (
            <div className="flex flex-col gap-2 rounded-lg border border-zinc-800 bg-zinc-900/70 p-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-emerald-300">
                  {tS3Tracking(lang, 'studio.tracking.stab.previewTitle', {
                    stabId: stabResult.stabId,
                  })}
                </span>
                <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] text-emerald-300">
                  {tS3Tracking(lang, 'studio.tracking.stab.readyBadge')}
                </span>
              </div>

              {previewSrc && (
                <video
                  src={previewSrc}
                  controls
                  playsInline
                  className="aspect-video w-full rounded-md bg-black object-contain"
                />
              )}

              {onApplyStabilization && (
                <button
                  type="button"
                  onClick={() => onApplyStabilization(stabResult)}
                  className="rounded-lg bg-zinc-800 px-3 py-1.5 text-xs font-medium text-emerald-300 transition hover:bg-zinc-700"
                >
                  {tS3Tracking(lang, 'studio.tracking.stab.applyButton')}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: Motion Tracking + 1-Euro Filter */}
      {activeTab === 'motion' && (
        <div className="flex flex-col gap-3">
          <div className="text-xs font-medium text-zinc-200">
            {tS3Tracking(lang, 'studio.tracking.motion.title')}
          </div>

          <div className="flex flex-col gap-1 text-xs">
            <span className="text-zinc-400">{tS3Tracking(lang, 'studio.tracking.motion.mode')}</span>
            <div className="grid grid-cols-3 gap-1">
              {(['point', 'region', 'planar'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setTrackMode(m)}
                  className={`rounded-md border px-2 py-1 text-xs transition ${
                    trackMode === m
                      ? 'border-amber-500/60 bg-amber-500/20 text-amber-200'
                      : 'border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {m === 'point'
                    ? tS3Tracking(lang, 'studio.tracking.motion.modePoint')
                    : m === 'region'
                      ? tS3Tracking(lang, 'studio.tracking.motion.modeRegion')
                      : tS3Tracking(lang, 'studio.tracking.motion.modePlanar')}
                </button>
              ))}
            </div>
          </div>

          <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-2.5">
            <div className="mb-2 text-[11px] font-medium text-zinc-400">
              {tS3Tracking(lang, 'studio.tracking.motion.regionBox')}
            </div>
            <div className="grid grid-cols-2 gap-2 text-xs">
              <label className="flex flex-col gap-1">
                <span className="text-zinc-400">
                  {tS3Tracking(lang, 'studio.tracking.motion.boxX')}: {boxX.toFixed(2)}
                </span>
                <input
                  type="range"
                  min={0}
                  max={0.95}
                  step={0.01}
                  value={boxX}
                  onChange={(e) => setBoxX(Number(e.target.value))}
                  className="accent-amber-400"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-zinc-400">
                  {tS3Tracking(lang, 'studio.tracking.motion.boxY')}: {boxY.toFixed(2)}
                </span>
                <input
                  type="range"
                  min={0}
                  max={0.95}
                  step={0.01}
                  value={boxY}
                  onChange={(e) => setBoxY(Number(e.target.value))}
                  className="accent-amber-400"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-zinc-400">
                  {tS3Tracking(lang, 'studio.tracking.motion.boxW')}: {boxW.toFixed(2)}
                </span>
                <input
                  type="range"
                  min={0.05}
                  max={1}
                  step={0.01}
                  value={boxW}
                  onChange={(e) => setBoxW(Number(e.target.value))}
                  className="accent-amber-400"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-zinc-400">
                  {tS3Tracking(lang, 'studio.tracking.motion.boxH')}: {boxH.toFixed(2)}
                </span>
                <input
                  type="range"
                  min={0.05}
                  max={1}
                  step={0.01}
                  value={boxH}
                  onChange={(e) => setBoxH(Number(e.target.value))}
                  className="accent-amber-400"
                />
              </label>
            </div>
          </div>

          {/* 1-Euro Filter Controls */}
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-2.5">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[11px] font-medium text-amber-300">
                {tS3Tracking(lang, 'studio.tracking.motion.oneEuroSection')}
              </span>
              <button
                type="button"
                onClick={resetOneEuroDefaults}
                className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
              >
                <RotateCcw className="h-3 w-3" />
                {tS3Tracking(lang, 'studio.tracking.motion.resetOneEuro')}
              </button>
            </div>
            <div className="flex flex-col gap-2 text-xs">
              <label className="flex flex-col gap-1">
                <span className="text-zinc-300">
                  {tS3Tracking(lang, 'studio.tracking.motion.minCutoff', {
                    value: minCutoff.toFixed(2),
                  })}
                </span>
                <input
                  type="range"
                  min={0.05}
                  max={5.0}
                  step={0.05}
                  value={minCutoff}
                  onChange={(e) => setMinCutoff(Number(e.target.value))}
                  className="accent-amber-400"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-zinc-300">
                  {tS3Tracking(lang, 'studio.tracking.motion.beta', {
                    value: beta.toFixed(3),
                  })}
                </span>
                <input
                  type="range"
                  min={0}
                  max={0.2}
                  step={0.001}
                  value={beta}
                  onChange={(e) => setBeta(Number(e.target.value))}
                  className="accent-amber-400"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-zinc-300">
                  {tS3Tracking(lang, 'studio.tracking.motion.dCutoff', {
                    value: dCutoff.toFixed(2),
                  })}
                </span>
                <input
                  type="range"
                  min={0.1}
                  max={5.0}
                  step={0.1}
                  value={dCutoff}
                  onChange={(e) => setDCutoff(Number(e.target.value))}
                  className="accent-amber-400"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-zinc-300">
                  {tS3Tracking(lang, 'studio.tracking.motion.sampleFps', { fps: sampleFps })}
                </span>
                <input
                  type="range"
                  min={5}
                  max={30}
                  step={1}
                  value={sampleFps}
                  onChange={(e) => setSampleFps(Number(e.target.value))}
                  className="accent-amber-400"
                />
              </label>
            </div>
          </div>

          <button
            type="button"
            disabled={!hasTarget || busy}
            onClick={handleTrackMotion}
            className="flex items-center justify-center gap-2 rounded-lg bg-amber-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-amber-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {tS3Tracking(lang, 'studio.tracking.motion.running')}
              </>
            ) : (
              <>
                <Crosshair className="h-3.5 w-3.5" />
                {tS3Tracking(lang, 'studio.tracking.motion.runButton')}
              </>
            )}
          </button>

          {trackResult && (
            <div className="flex flex-col gap-2 rounded-lg border border-zinc-800 bg-zinc-900/70 p-2.5">
              <div className="text-xs font-medium text-amber-300">
                {tS3Tracking(lang, 'studio.tracking.motion.resultSummary', {
                  count: trackResult.keyframes.length,
                  backend: trackResult.backend,
                })}
              </div>
              {onApplyMotionTrack && (
                <button
                  type="button"
                  onClick={() => onApplyMotionTrack(trackResult)}
                  className="rounded-lg bg-zinc-800 px-3 py-1.5 text-xs font-medium text-amber-300 transition hover:bg-zinc-700"
                >
                  {tS3Tracking(lang, 'studio.tracking.motion.applyButton')}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
};

export default TrackingStabilizePanel;
