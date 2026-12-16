import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Maximize2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  tStudio as tS2Studio,
  type StudioLanguage as S2StudioLanguage,
} from '../../i18n/studioTranslations';
import {
  WebGLCompositor,
  type CompositorLayer,
  type CompositorStatusSnapshot,
} from '../engine/WebGLCompositor';
import {
  detectMobileAdaptiveMode,
  type MobileAdaptiveMode,
  type PreviewResolutionScale,
} from '../services/performanceProfiles';

export interface StudioViewportProps {
  lang?: S2StudioLanguage;
  layers?: CompositorLayer[];
  primaryVideo?: HTMLVideoElement | null;
  currentTimeSec: number;
  durationSec: number;
  fps?: number;
  isPlaying: boolean;
  /** J-K-L playback shuttle speed (-4, -2, -1, 0, 1, 2, 4). */
  playbackRate?: number;
  previewResolution: PreviewResolutionScale;
  targetFps?: 60 | 30;
  audioScrubEnabled?: boolean;
  mobileAdaptive?: MobileAdaptiveMode;
  onTogglePlay: () => void;
  onSeek: (timeSec: number, isScrubbing?: boolean) => void;
  onStepFrame: (deltaFrames: number) => void;
  onPlaybackRateChange?: (rate: number) => void;
  onResolutionChange: (scale: PreviewResolutionScale) => void;
  onToggleAudioScrub?: () => void;
  onOpenPerformanceModal?: () => void;
  onCompositorStatusChange?: (status: CompositorStatusSnapshot) => void;
  /** Disable Space/J-K-L/Arrow global keydown listeners when hosted beside TimelinePanel. */
  enableGlobalHotkeys?: boolean;
  className?: string;
}

const JKL_FORWARD_STEPS = [1, 2, 4];
const JKL_REVERSE_STEPS = [-1, -2, -4];

function formatTimecode(seconds: number, fps: number): string {
  const safeSec = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const safeFps = Math.max(1, Math.round(fps || 30));
  const totalFrames = Math.floor(safeSec * safeFps);
  const frames = totalFrames % safeFps;
  const totalWholeSec = Math.floor(totalFrames / safeFps);
  const secs = totalWholeSec % 60;
  const mins = Math.floor(totalWholeSec / 60) % 60;
  const hours = Math.floor(totalWholeSec / 3600);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(hours)}:${pad(mins)}:${pad(secs)}:${pad(frames)}`;
}

export const StudioViewport: React.FC<StudioViewportProps> = ({
  lang = 'pt-BR',
  layers = [],
  primaryVideo = null,
  currentTimeSec,
  durationSec,
  fps = 30,
  isPlaying,
  playbackRate = 1,
  previewResolution,
  targetFps = 60,
  audioScrubEnabled = true,
  mobileAdaptive: mobileAdaptiveProp,
  onTogglePlay,
  onSeek,
  onStepFrame,
  onPlaybackRateChange,
  onResolutionChange,
  onToggleAudioScrub,
  onOpenPerformanceModal,
  onCompositorStatusChange,
  enableGlobalHotkeys = true,
  className = '',
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const compositorRef = useRef<WebGLCompositor | null>(null);
  const layersRef = useRef<CompositorLayer[]>(layers);
  layersRef.current = layers;

  const mobileAdaptive = useMemo(
    () => mobileAdaptiveProp ?? detectMobileAdaptiveMode(),
    [mobileAdaptiveProp]
  );

  const [status, setStatus] = useState<CompositorStatusSnapshot>({
    mode: 'webgl2',
    contextState: 'ready',
    vramBytesUsed: 0,
    vramBudgetBytes: mobileAdaptive.maxVramBytes,
    activeVideoLayers: 0,
    maxVideoLayers: mobileAdaptive.maxActiveVideoElements,
    fps: 0,
    resolutionScale: previewResolution,
    contextLossCount: 0,
    usingVideoFrameCallback: false,
  });

  const [showRecoveredBanner, setShowRecoveredBanner] = useState(false);
  const [zoomLevel, setZoomLevel] = useState(1);
  const [scrubDeltaSec, setScrubDeltaSec] = useState<number | null>(null);

  // Touch gesture refs (B-20: single-finger drag = scrub, 2-finger pinch = zoom, tap = play/pause)
  const touchStateRef = useRef<{
    mode: 'none' | 'scrub' | 'pinch';
    startX: number;
    startY: number;
    startTimeSec: number;
    moved: boolean;
    initialPinchDist: number;
    initialZoom: number;
    lastTapAt: number;
  }>({
    mode: 'none',
    startX: 0,
    startY: 0,
    startTimeSec: 0,
    moved: false,
    initialPinchDist: 0,
    initialZoom: 1,
    lastTapAt: 0,
  });

  // Initialize WebGLCompositor
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const compositor = new WebGLCompositor({
      canvas,
      mobileAdaptive,
      resolutionScale: previewResolution,
      targetFps,
      onStatusChange: (nextStatus) => {
        setStatus(nextStatus);
        if (nextStatus.contextState === 'restored') {
          setShowRecoveredBanner(true);
        }
        onCompositorStatusChange?.(nextStatus);
      },
    });

    compositorRef.current = compositor;
    compositor.startLoop(() => layersRef.current);

    return () => {
      compositor.dispose();
      compositorRef.current = null;
    };
    // Re-init only if mobileAdaptive instance changes
  }, [mobileAdaptive]);

  // Sync resolution & targetFps
  useEffect(() => {
    const compositor = compositorRef.current;
    const container = containerRef.current;
    if (!compositor) return;
    compositor.setResolutionScale(previewResolution);
    compositor.setTargetFps(targetFps);
    if (container) {
      const rect = container.getBoundingClientRect();
      compositor.resize(rect.width, rect.height);
    }
  }, [previewResolution, targetFps]);

  // Sync RT-10 primaryVideo for requestVideoFrameCallback
  useEffect(() => {
    compositorRef.current?.bindPrimaryVideo(primaryVideo);
  }, [primaryVideo]);

  // ResizeObserver for crisp viewport sizing
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const syncSize = () => {
      const rect = container.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        compositorRef.current?.resize(rect.width, rect.height);
      }
    };

    syncSize();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(syncSize);
    ro.observe(container);
    return () => ro.disconnect();
  }, []);

  // Keyboard shortcuts: J-K-L shuttle, Space play/pause, Left/Right frame step, Shift+S audio scrub
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      const key = e.key.toLowerCase();

      if (e.shiftKey && key === 's') {
        e.preventDefault();
        onToggleAudioScrub?.();
        return;
      }

      if (!enableGlobalHotkeys) return;

      if (key === ' ') {
        e.preventDefault();
        onTogglePlay();
        return;
      }

      if (key === 'k') {
        e.preventDefault();
        if (isPlaying) onTogglePlay();
        onPlaybackRateChange?.(0);
        return;
      }

      if (key === 'l') {
        e.preventDefault();
        const nextIdx = JKL_FORWARD_STEPS.findIndex((s) => s > playbackRate);
        const nextSpeed =
          nextIdx >= 0 ? JKL_FORWARD_STEPS[nextIdx] : JKL_FORWARD_STEPS[JKL_FORWARD_STEPS.length - 1];
        onPlaybackRateChange?.(nextSpeed);
        if (!isPlaying) onTogglePlay();
        return;
      }

      if (key === 'j') {
        e.preventDefault();
        const nextIdx = JKL_REVERSE_STEPS.findIndex((s) => s < playbackRate);
        const nextSpeed =
          nextIdx >= 0 ? JKL_REVERSE_STEPS[nextIdx] : JKL_REVERSE_STEPS[JKL_REVERSE_STEPS.length - 1];
        onPlaybackRateChange?.(nextSpeed);
        if (!isPlaying) onTogglePlay();
        return;
      }

      if (key === 'arrowleft') {
        e.preventDefault();
        onStepFrame(-1);
        return;
      }

      if (key === 'arrowright') {
        e.preventDefault();
        onStepFrame(1);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    isPlaying,
    playbackRate,
    onTogglePlay,
    onPlaybackRateChange,
    onStepFrame,
    onToggleAudioScrub,
    enableGlobalHotkeys,
  ]);

  // Mobile Touch Gestures (B-20)
  const handleTouchStart = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const ts = touchStateRef.current;
      if (e.touches.length === 2) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        ts.mode = 'pinch';
        ts.initialPinchDist = Math.hypot(dx, dy);
        ts.initialZoom = zoomLevel;
        ts.moved = true;
      } else if (e.touches.length === 1) {
        ts.mode = 'scrub';
        ts.startX = e.touches[0].clientX;
        ts.startY = e.touches[0].clientY;
        ts.startTimeSec = currentTimeSec;
        ts.moved = false;
      }
    },
    [currentTimeSec, zoomLevel]
  );

  const handleTouchMove = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const ts = touchStateRef.current;
      if (ts.mode === 'pinch' && e.touches.length === 2 && ts.initialPinchDist > 0) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.hypot(dx, dy);
        const nextZoom = Math.max(0.5, Math.min(4, ts.initialZoom * (dist / ts.initialPinchDist)));
        setZoomLevel(Math.round(nextZoom * 100) / 100);
        return;
      }

      if (ts.mode === 'scrub' && e.touches.length === 1) {
        const dx = e.touches[0].clientX - ts.startX;
        if (Math.abs(dx) > 8) {
          ts.moved = true;
          const width = Math.max(120, containerRef.current?.clientWidth ?? 360);
          const spanSec = Math.min(Math.max(durationSec, 10), 60);
          const deltaSec = (dx / width) * spanSec;
          const targetSec = Math.max(0, Math.min(durationSec, ts.startTimeSec + deltaSec));
          setScrubDeltaSec(Math.round(deltaSec * 10) / 10);
          onSeek(targetSec, true);
        }
      }
    },
    [durationSec, onSeek]
  );

  const handleTouchEnd = useCallback(() => {
    const ts = touchStateRef.current;
    if (ts.mode === 'scrub' && !ts.moved) {
      const now = Date.now();
      if (now - ts.lastTapAt < 280) {
        setZoomLevel(1);
        ts.lastTapAt = 0;
      } else {
        ts.lastTapAt = now;
        onTogglePlay();
      }
    }
    ts.mode = 'none';
    setScrubDeltaSec(null);
  }, [onTogglePlay]);

  const resolutionOptions: Array<{ value: PreviewResolutionScale; label: string }> = [
    { value: '1/1', label: '1/1' },
    { value: '1/2', label: '1/2' },
    { value: '1/4', label: '1/4' },
  ];

  const usedMb = Math.round(status.vramBytesUsed / (1024 * 1024));
  const maxMb = Number.isFinite(status.vramBudgetBytes)
    ? Math.round(status.vramBudgetBytes / (1024 * 1024))
    : 0;

  return (
    <section
      className={`flex flex-col rounded-2xl border border-zinc-800 bg-zinc-950/95 text-zinc-100 shadow-2xl overflow-hidden ${className}`}
      aria-label={tS2Studio(lang, 'studio.viewport.title')}
    >
      {/* Top Telemetry & Resolution Bar */}
      <div
        data-studio-viewport-telemetry="true"
        className={`flex items-center justify-between gap-1.5 border-b border-zinc-800 bg-zinc-900/80 text-xs shrink-0 ${
          mobileAdaptive.isMobileAdaptive ? 'flex-nowrap px-2.5 py-1' : 'flex-wrap px-3 py-2'
        }`}
      >
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-medium ${
              status.mode === 'webgl2'
                ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
            }`}
          >
            <Cpu className="h-3.5 w-3.5" />
            {status.mode === 'webgl2'
              ? tS2Studio(lang, 'studio.viewport.rendererWebgl2')
              : tS2Studio(lang, 'studio.viewport.rendererCanvas2d')}
          </span>

          <span className="rounded-full bg-zinc-800 px-2 py-0.5 font-mono text-zinc-300">
            {tS2Studio(lang, 'studio.viewport.fpsBadge', { fps: status.fps || targetFps })}
          </span>

          {mobileAdaptive.isMobileAdaptive && maxMb > 0 && (
            <span className="hidden sm:inline-flex items-center gap-1.5 rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 font-mono text-sky-300">
              {tS2Studio(lang, 'studio.viewport.mobileVramBadge', { usedMb, maxMb })}
              <span className="text-sky-500">·</span>
              {tS2Studio(lang, 'studio.viewport.mobileVideosBadge', {
                active: status.activeVideoLayers,
                max: status.maxVideoLayers,
              })}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {/* Preview Resolution 1/1 | 1/2 | 1/4 */}
          <div
            className="inline-flex items-center rounded-lg border border-zinc-800 bg-zinc-950 p-0.5"
            role="group"
            aria-label={tS2Studio(lang, 'studio.viewport.resolutionLabel')}
          >
            {resolutionOptions.map((opt) => {
              const active = previewResolution === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onResolutionChange(opt.value)}
                  className={`rounded-md px-2 py-0.5 font-mono text-[11px] font-semibold transition ${
                    active
                      ? 'bg-sky-500 text-zinc-950 shadow-sm'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {zoomLevel !== 1 && (
            <button
              type="button"
              onClick={() => setZoomLevel(1)}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-800/80 px-2 py-1 text-[11px] text-zinc-200 hover:bg-zinc-700"
            >
              <Maximize2 className="h-3 w-3" />
              {tS2Studio(lang, 'studio.viewport.zoomReset', {
                percent: Math.round(zoomLevel * 100),
              })}
            </button>
          )}

          {onOpenPerformanceModal && (
            <button
              type="button"
              onClick={onOpenPerformanceModal}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800/80 px-2.5 py-1 text-xs font-medium text-zinc-200 transition hover:border-sky-500/50 hover:bg-zinc-800"
            >
              <SlidersHorizontal className="h-3.5 w-3.5 text-sky-400" />
              <span className="hidden sm:inline">
                {tS2Studio(lang, 'studio.viewport.openPerformance')}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* RT-09 WebGL Context Lost / Restored Banner */}
      {(status.contextState === 'lost' || status.contextState === 'restoring') && (
        <div
          role="alert"
          className="flex items-start gap-2.5 border-b border-amber-500/30 bg-amber-500/15 px-3.5 py-2.5 text-xs text-amber-200"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div>
            <p className="font-semibold">
              {tS2Studio(lang, 'studio.viewport.contextLostTitle')}
            </p>
            <p className="text-amber-200/80">
              {tS2Studio(lang, 'studio.viewport.contextLostBody')}
            </p>
          </div>
        </div>
      )}

      {showRecoveredBanner && status.contextState !== 'lost' && status.contextState !== 'restoring' && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 border-b border-emerald-500/30 bg-emerald-500/15 px-3.5 py-2 text-xs text-emerald-200"
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            <span>
              <strong className="font-semibold">
                {tS2Studio(lang, 'studio.viewport.contextRestoredTitle')}
              </strong>{' '}
              — {tS2Studio(lang, 'studio.viewport.contextRestoredBody')}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setShowRecoveredBanner(false)}
            aria-label={tS2Studio(lang, 'studio.viewport.dismissBanner')}
            className="rounded p-1 text-emerald-200/80 hover:bg-emerald-500/20 hover:text-emerald-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Main Canvas Stage (Touch Gestures B-20) */}
      <div
        ref={containerRef}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        data-studio-canvas-stage="true"
        className="relative flex min-h-0 flex-1 items-center justify-center bg-black overflow-hidden touch-none select-none"
      >
        <canvas
          ref={canvasRef}
          style={{ transform: `scale(${zoomLevel})` }}
          className="h-full w-full object-contain transition-transform duration-75"
        />

        {layers.length === 0 && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <span className="rounded-lg bg-zinc-900/80 px-3 py-1.5 text-xs text-zinc-400 border border-zinc-800">
              {tS2Studio(lang, 'studio.viewport.emptyCanvas')}
            </span>
          </div>
        )}

        {/* Touch Scrub Delta Overlay */}
        {scrubDeltaSec !== null && (
          <div className="pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 rounded-full border border-sky-400/40 bg-zinc-950/90 px-3 py-1 font-mono text-xs font-semibold text-sky-300 shadow-lg">
            {tS2Studio(lang, 'studio.viewport.scrubDelta', {
              delta: scrubDeltaSec >= 0 ? `+${scrubDeltaSec.toFixed(1)}` : scrubDeltaSec.toFixed(1),
            })}
          </div>
        )}

        {/* Mobile Touch Gesture Hint (only when media is loaded — never collides with empty state) */}
        {mobileAdaptive.isMobileAdaptive && layers.length > 0 && (
          <div className="pointer-events-none absolute bottom-2 left-1/2 -translate-x-1/2 rounded-full bg-zinc-950/75 px-2.5 py-0.5 text-[10px] text-zinc-400 backdrop-blur-sm">
            {tS2Studio(lang, 'studio.viewport.touchHint')}
          </div>
        )}
      </div>

      {/* Transport Controls Bar */}
      <div
        data-studio-viewport-transport="true"
        className={`flex items-center justify-between gap-2 border-t border-zinc-800 bg-zinc-900/90 shrink-0 ${
          mobileAdaptive.isMobileAdaptive ? 'flex-nowrap px-2.5 py-1.5' : 'flex-wrap px-3 py-2'
        }`}
      >
        {/* Timecode */}
        <div className="flex items-center gap-2 font-mono text-xs">
          <span className="font-semibold text-sky-400">
            {formatTimecode(currentTimeSec, fps)}
          </span>
          <span className="text-zinc-600">/</span>
          <span className="text-zinc-400">{formatTimecode(durationSec, fps)}</span>
        </div>

        {/* Center Transport Buttons */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => onStepFrame(-1)}
            title={tS2Studio(lang, 'studio.viewport.stepBack')}
            aria-label={tS2Studio(lang, 'studio.viewport.stepBack')}
            className="flex h-9 w-9 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-950 text-zinc-200 transition hover:border-zinc-700 hover:bg-zinc-800 active:scale-95"
          >
            <SkipBack className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={onTogglePlay}
            title={
              isPlaying
                ? tS2Studio(lang, 'studio.viewport.pause')
                : tS2Studio(lang, 'studio.viewport.play')
            }
            aria-label={
              isPlaying
                ? tS2Studio(lang, 'studio.viewport.pause')
                : tS2Studio(lang, 'studio.viewport.play')
            }
            className="flex h-10 w-12 items-center justify-center rounded-xl bg-sky-500 text-zinc-950 shadow-md transition hover:bg-sky-400 active:scale-95"
          >
            {isPlaying ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5 ml-0.5" />}
          </button>

          <button
            type="button"
            onClick={() => onStepFrame(1)}
            title={tS2Studio(lang, 'studio.viewport.stepForward')}
            aria-label={tS2Studio(lang, 'studio.viewport.stepForward')}
            className="flex h-9 w-9 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-950 text-zinc-200 transition hover:border-zinc-700 hover:bg-zinc-800 active:scale-95"
          >
            <SkipForward className="h-4 w-4" />
          </button>
        </div>

        {/* Right Telemetry: J-K-L Speed Badge (desktop only) + Shift+S Audio Scrub */}
        <div className="flex items-center gap-1.5 shrink-0">
          {!mobileAdaptive.isMobileAdaptive && (
          <span
            className={`rounded-lg border px-2 py-1 font-mono text-[11px] font-semibold ${
              isPlaying && playbackRate !== 0
                ? playbackRate < 0
                  ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                  : 'border-sky-500/40 bg-sky-500/15 text-sky-300'
                : 'border-zinc-800 bg-zinc-950 text-zinc-400'
            }`}
          >
            {isPlaying && playbackRate !== 0
              ? tS2Studio(lang, 'studio.viewport.jklBadge', { speed: playbackRate })
              : tS2Studio(lang, 'studio.viewport.jklStopped')}
          </span>
          )}

          {onToggleAudioScrub && (
            <button
              type="button"
              onClick={onToggleAudioScrub}
              title={
                audioScrubEnabled
                  ? tS2Studio(lang, 'studio.viewport.audioScrubOn')
                  : tS2Studio(lang, 'studio.viewport.audioScrubOff')
              }
              aria-pressed={audioScrubEnabled}
              className={`inline-flex h-9 items-center gap-1 rounded-lg border px-2.5 text-xs font-medium transition ${
                audioScrubEnabled
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : 'border-zinc-800 bg-zinc-950 text-zinc-400 hover:text-zinc-200'
              }`}
            >
              {audioScrubEnabled ? (
                <Volume2 className="h-4 w-4" />
              ) : (
                <VolumeX className="h-4 w-4" />
              )}
              <span className="hidden md:inline font-mono text-[11px]">Shift+S</span>
            </button>
          )}
        </div>
      </div>
    </section>
  );
};

export default StudioViewport;
