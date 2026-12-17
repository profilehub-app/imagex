/**
 * IMAGEX Studio — Real-Time Video/Photo/Text/Audio Preview Stage (Google Stitch Edition)
 *
 * Renders active timeline clips at `playheadUs` in real time using native HTML5
 * `<video>`, `<img>`, `<audio>`, and text overlays fed by `/api/studio/assets/{id}/media`
 * (HTTP Range 206). Applies live Inspector transform, opacity, speed, and color grading
 * adjustments with instant before/after comparison and Fullscreen support.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Columns2,
  Film,
  Magnet,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  tStudio,
  type StudioLanguage,
} from '../../i18n/studioTranslations';
import type { StudioMediaAsset } from '../services/studioMediaApi';
import {
  formatTimecode,
  US_PER_SEC,
} from '../store/timelineStore';
import type {
  StudioClipSpec,
  StudioSequenceSpec,
  StudioTrackSpec,
} from '../types/StudioProjectSpec';

export interface StudioViewportProps {
  sequence: StudioSequenceSpec;
  assetsById: Record<string, StudioMediaAsset>;
  playheadUs: number;
  durationUs: number;
  isPlaying: boolean;
  shuttleRate?: number;
  aspectRatio: '16:9' | '9:16' | '1:1';
  proxyLabel?: string;
  compactMobile?: boolean;
  snapEnabled?: boolean;
  lang?: StudioLanguage;
  onTogglePlay: () => void;
  onSeekUs: (timeUs: number) => void;
  onStepFrame: (deltaFrames: number) => void;
  onToggleSnap?: () => void;
  className?: string;
}

interface ActiveClipEntry {
  clip: StudioClipSpec;
  track: StudioTrackSpec;
  asset?: StudioMediaAsset;
  sourceOffsetSec: number;
}

function buildClipFilterCss(clip: StudioClipSpec, bypass: boolean): string {
  if (bypass) return 'none';
  const adj = clip.adjustment;
  const cg = clip.colorGrade;
  let brightness = 1;
  let contrast = 1;
  let saturate = 1;
  let sepia = 0;
  let hueRotate = 0;

  if (adj) {
    // exposure: -2..2 -> brightness multiplier; brightness: -1..1
    brightness *= Math.max(0.2, Math.min(2.4, 1 + (adj.exposure ?? 0) * 0.35 + (adj.brightness ?? 0) * 0.5));
    // contrast: -100..100 or -1..1
    const rawContrast = adj.contrast ?? 0;
    const normContrast = Math.abs(rawContrast) > 2 ? rawContrast / 100 : rawContrast;
    contrast *= Math.max(0.2, Math.min(2.2, 1 + normContrast * 0.8));
    // saturation: -100..100 or -1..1
    const rawSat = adj.saturation ?? 0;
    const normSat = Math.abs(rawSat) > 2 ? rawSat / 100 : rawSat;
    saturate *= Math.max(0, Math.min(2.5, 1 + normSat));
    // temperature: -100..100
    const rawTemp = adj.temperature ?? 0;
    if (rawTemp > 0) {
      sepia = Math.min(0.45, (rawTemp / 100) * 0.35);
    } else if (rawTemp < 0) {
      hueRotate = Math.max(-28, (rawTemp / 100) * 22);
    }

    // LUT preset look preview
    const lut = (adj.lutId || '').toLowerCase();
    if (lut.includes('cine')) {
      contrast *= 1.12;
      saturate *= 1.14;
      sepia = Math.min(0.5, sepia + 0.08);
    } else if (lut.includes('kodak')) {
      contrast *= 1.15;
      saturate *= 1.08;
      sepia = Math.min(0.5, sepia + 0.14);
    } else if (lut.includes('daylight')) {
      brightness *= 1.05;
      saturate *= 1.06;
    } else if (lut.includes('bw') || lut.includes('mono')) {
      saturate = 0;
      contrast *= 1.18;
    } else if (lut.includes('sunset') || lut.includes('warm')) {
      sepia = Math.min(0.5, sepia + 0.2);
      saturate *= 1.18;
    }
  }

  if (cg?.enabled && cg.primary) {
    brightness *= Math.max(0.3, Math.min(2.2, 1 + (cg.primary.exposure ?? 0) * 0.25));
    contrast *= Math.max(0.3, Math.min(2.2, 1 + (cg.primary.contrast ?? 0) * 0.7));
    saturate *= Math.max(0, Math.min(2.5, 1 + (cg.primary.saturation ?? 0)));
  }

  const parts: string[] = [];
  if (Math.abs(brightness - 1) > 0.005) parts.push(`brightness(${brightness.toFixed(3)})`);
  if (Math.abs(contrast - 1) > 0.005) parts.push(`contrast(${contrast.toFixed(3)})`);
  if (Math.abs(saturate - 1) > 0.005) parts.push(`saturate(${saturate.toFixed(3)})`);
  if (sepia > 0.005) parts.push(`sepia(${sepia.toFixed(3)})`);
  if (Math.abs(hueRotate) > 0.5) parts.push(`hue-rotate(${hueRotate.toFixed(1)}deg)`);
  return parts.length > 0 ? parts.join(' ') : 'none';
}

function buildClipTransformCss(clip: StudioClipSpec, bypass: boolean): string {
  if (bypass) return 'none';
  const tr = clip.transform;
  if (!tr) return 'none';
  const parts: string[] = [];
  if (tr.x !== 0 || tr.y !== 0) parts.push(`translate(${tr.x}px, ${tr.y}px)`);
  if (tr.scaleX !== 1 || tr.scaleY !== 1) parts.push(`scale(${tr.scaleX}, ${tr.scaleY})`);
  if (tr.rotationDeg !== 0) parts.push(`rotate(${tr.rotationDeg}deg)`);
  return parts.length > 0 ? parts.join(' ') : 'none';
}

function gainToDbLabel(vol: number, muted: boolean): string {
  if (muted || vol <= 0.001) return '-∞ dB';
  const db = 20 * Math.log10(vol);
  return `${db >= 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

/** Synced HTML5 Video Layer for a single active video clip */
const SyncedVideoLayer: React.FC<{
  entry: ActiveClipEntry;
  isPlaying: boolean;
  shuttleRate: number;
  previewVolume: number;
  previewMuted: boolean;
  compareOriginal: boolean;
  zIndex: number;
}> = ({
  entry,
  isPlaying,
  shuttleRate,
  previewVolume,
  previewMuted,
  compareOriginal,
  zIndex,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const { clip, track, asset, sourceOffsetSec } = entry;
  const mediaSrc = asset?.mediaUrl || (clip.assetId ? `/api/studio/assets/${encodeURIComponent(clip.assetId)}/media` : '');

  const effectiveSpeed = Math.max(0.25, Math.min(4, (clip.speed || 1) * Math.abs(shuttleRate || 1)));
  const effectiveVolume = Math.max(
    0,
    Math.min(1, previewVolume * (clip.volume ?? 1) * (track.volume ?? 1)),
  );
  const effectiveMuted = previewMuted || Boolean(clip.muted) || Boolean(track.muted);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !mediaSrc) return;

    el.muted = effectiveMuted;
    el.volume = effectiveVolume;
    try {
      el.playbackRate = effectiveSpeed;
    } catch {
      // ignore unsupported playbackRate on some browsers
    }

    const drift = Math.abs((el.currentTime || 0) - sourceOffsetSec);
    if (isPlaying) {
      if (drift > 0.35 && el.readyState >= 1) {
        try {
          el.currentTime = sourceOffsetSec;
        } catch {
          // ignore seek before metadata
        }
      }
      if (el.paused) {
        const p = el.play();
        if (p && typeof p.catch === 'function') {
          p.catch(() => {
            // Autoplay fallback: mute and play so video visually advances
            el.muted = true;
            el.play().catch(() => {});
          });
        }
      }
    } else {
      if (!el.paused) {
        el.pause();
      }
      if (drift > 0.04 && el.readyState >= 1) {
        try {
          el.currentTime = sourceOffsetSec;
        } catch {
          // ignore
        }
      }
    }
  }, [mediaSrc, isPlaying, sourceOffsetSec, effectiveSpeed, effectiveVolume, effectiveMuted]);

  const handleLoadedMetadata = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    try {
      el.currentTime = sourceOffsetSec;
      el.muted = effectiveMuted;
      el.volume = effectiveVolume;
      el.playbackRate = effectiveSpeed;
      if (isPlaying) {
        el.play().catch(() => {});
      }
    } catch {
      // ignore
    }
  }, [sourceOffsetSec, effectiveMuted, effectiveVolume, effectiveSpeed, isPlaying]);

  if (!mediaSrc) return null;

  return (
    <video
      ref={videoRef}
      key={clip.assetId || clip.id}
      src={mediaSrc}
      playsInline
      preload="auto"
      onLoadedMetadata={handleLoadedMetadata}
      className="absolute inset-0 w-full h-full object-contain pointer-events-none select-none"
      style={{
        zIndex,
        opacity: compareOriginal ? 1 : clip.opacity,
        transform: buildClipTransformCss(clip, compareOriginal),
        filter: buildClipFilterCss(clip, compareOriginal),
      }}
    />
  );
};

/** Synced HTML5 Audio Layer for an active audio track clip */
const SyncedAudioLayer: React.FC<{
  entry: ActiveClipEntry;
  isPlaying: boolean;
  shuttleRate: number;
  previewVolume: number;
  previewMuted: boolean;
}> = ({ entry, isPlaying, shuttleRate, previewVolume, previewMuted }) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const { clip, track, asset, sourceOffsetSec } = entry;
  const mediaSrc = asset?.mediaUrl || (clip.assetId ? `/api/studio/assets/${encodeURIComponent(clip.assetId)}/media` : '');

  const effectiveSpeed = Math.max(0.25, Math.min(4, (clip.speed || 1) * Math.abs(shuttleRate || 1)));
  const effectiveVolume = Math.max(
    0,
    Math.min(1, previewVolume * (clip.volume ?? 1) * (track.volume ?? 1)),
  );
  const effectiveMuted = previewMuted || Boolean(clip.muted) || Boolean(track.muted);

  useEffect(() => {
    const el = audioRef.current;
    if (!el || !mediaSrc) return;
    el.muted = effectiveMuted;
    el.volume = effectiveVolume;
    try {
      el.playbackRate = effectiveSpeed;
    } catch {
      // ignore
    }
    const drift = Math.abs((el.currentTime || 0) - sourceOffsetSec);
    if (isPlaying) {
      if (drift > 0.35 && el.readyState >= 1) {
        try {
          el.currentTime = sourceOffsetSec;
        } catch {
          // ignore
        }
      }
      if (el.paused) {
        el.play().catch(() => {});
      }
    } else {
      if (!el.paused) el.pause();
      if (drift > 0.05 && el.readyState >= 1) {
        try {
          el.currentTime = sourceOffsetSec;
        } catch {
          // ignore
        }
      }
    }
  }, [mediaSrc, isPlaying, sourceOffsetSec, effectiveSpeed, effectiveVolume, effectiveMuted]);

  if (!mediaSrc) return null;
  return <audio ref={audioRef} key={clip.assetId || clip.id} src={mediaSrc} preload="auto" />;
};

export const StudioViewport: React.FC<StudioViewportProps> = ({
  sequence,
  assetsById,
  playheadUs,
  durationUs,
  isPlaying,
  shuttleRate = 1,
  aspectRatio,
  proxyLabel = 'Proxy 1080p',
  compactMobile = false,
  snapEnabled = true,
  lang = 'pt-BR',
  onTogglePlay,
  onSeekUs,
  onStepFrame,
  onToggleSnap,
  className = '',
}) => {
  const stageContainerRef = useRef<HTMLDivElement | null>(null);
  const [compareOriginal, setCompareOriginal] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [previewVolume, setPreviewVolume] = useState(0.85);
  const [previewMuted, setPreviewMuted] = useState(false);

  useEffect(() => {
    const handleFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, []);

  const handleToggleFullscreen = useCallback(() => {
    const el = stageContainerRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else if (el.requestFullscreen) {
      el.requestFullscreen().catch(() => {});
    }
  }, []);

  // Resolve active visual, text, and audio clips at current playheadUs
  const { activeVisualClips, activeTextClips, activeAudioClips, hasAnyTimelineClip } = useMemo(() => {
    const visual: ActiveClipEntry[] = [];
    const text: ActiveClipEntry[] = [];
    const audio: ActiveClipEntry[] = [];
    let anyClip = false;

    const anySoloAudio = sequence.tracks.some((tr) => tr.kind === 'audio' && tr.solo);

    // Process tracks so V1 is bottom and higher video tracks overlay cleanly
    const orderedTracks = [...sequence.tracks].sort((a, b) => a.order - b.order);

    for (const track of orderedTracks) {
      if (track.clips.length > 0) anyClip = true;
      if (track.hidden && (track.kind === 'video' || track.kind === 'text')) continue;
      if (track.kind === 'audio' && (track.muted || (anySoloAudio && !track.solo))) continue;

      for (const clip of track.clips) {
        const start = clip.timelineStartUs;
        const end = start + clip.durationUs;
        if (playheadUs >= start && playheadUs < end) {
          const elapsedUs = Math.max(0, playheadUs - start);
          const sourceOffsetSec = ((elapsedUs * (clip.speed || 1)) + (clip.sourceInUs || 0)) / US_PER_SEC;
          const asset = clip.assetId ? assetsById[clip.assetId] : undefined;
          const entry: ActiveClipEntry = { clip, track, asset, sourceOffsetSec };

          if (clip.clipKind === 'text' || track.kind === 'text') {
            text.push(entry);
          } else if (track.kind === 'audio' || asset?.mediaType === 'audio') {
            audio.push(entry);
          } else if (clip.clipKind === 'media' && clip.assetId) {
            visual.push(entry);
          }
        }
      }
    }

    // Reverse visual so V1 (lower order / bottom lane) is at lower z-index and V2 overlays it
    visual.reverse();

    return {
      activeVisualClips: visual,
      activeTextClips: text,
      activeAudioClips: audio,
      hasAnyTimelineClip: anyClip,
    };
  }, [sequence.tracks, assetsById, playheadUs]);

  const activeSpeed = useMemo(() => {
    const primary = activeVisualClips[activeVisualClips.length - 1]?.clip;
    const rate = (primary?.speed ?? 1) * (shuttleRate === 0 ? 1 : Math.abs(shuttleRate));
    return `${rate.toFixed(1)}x`;
  }, [activeVisualClips, shuttleRate]);

  const stageAspectStyle = useMemo<React.CSSProperties>(() => {
    if (aspectRatio === '9:16') return { aspectRatio: '9 / 16' };
    if (aspectRatio === '1:1') return { aspectRatio: '1 / 1' };
    return { aspectRatio: '16 / 9' };
  }, [aspectRatio]);

  return (
    <div className={`flex flex-col justify-center gap-2.5 min-w-0 min-h-0 h-full ${className}`}>
      {/* Neutral Dark Video Stage (Google Stitch rounded-[20px]) */}
      <div
        ref={stageContainerRef}
        data-studio-canvas-stage="true"
        className="relative flex-1 min-h-[180px] w-full rounded-[20px] overflow-hidden shadow-lg flex items-center justify-center"
        style={{ backgroundColor: 'var(--studio-stage-bg)' }}
      >
        {/* Aspect-ratio bounded composition frame */}
        <div
          className="relative max-w-full max-h-full w-full h-full flex items-center justify-center overflow-hidden bg-[#0B0F11]"
          style={stageAspectStyle}
        >
          {/* Active Video & Image Layers */}
          {activeVisualClips.map((entry, idx) => {
            const { clip, asset } = entry;
            const isImage =
              asset?.mediaType === 'image' ||
              /\.(png|jpe?g|webp|gif|avif|heic)$/i.test(clip.name || '');

            if (isImage) {
              const imgSrc =
                asset?.mediaUrl ||
                (clip.assetId ? `/api/studio/assets/${encodeURIComponent(clip.assetId)}/media` : '');
              return (
                <img
                  key={clip.id}
                  src={imgSrc}
                  alt={clip.name}
                  className="absolute inset-0 w-full h-full object-contain pointer-events-none select-none"
                  style={{
                    zIndex: 2 + idx,
                    opacity: compareOriginal ? 1 : clip.opacity,
                    transform: buildClipTransformCss(clip, compareOriginal),
                    filter: buildClipFilterCss(clip, compareOriginal),
                  }}
                />
              );
            }

            return (
              <SyncedVideoLayer
                key={clip.id}
                entry={entry}
                isPlaying={isPlaying}
                shuttleRate={shuttleRate}
                previewVolume={previewVolume}
                previewMuted={previewMuted}
                compareOriginal={compareOriginal}
                zIndex={2 + idx}
              />
            );
          })}

          {/* Active Text Overlays */}
          {activeTextClips.map((entry, idx) => {
            const st = entry.clip.textStyle;
            const label = st?.content || entry.clip.name;
            const alignClass =
              st?.align === 'left'
                ? 'justify-start pl-6'
                : st?.align === 'right'
                  ? 'justify-end pr-6'
                  : 'justify-center';
            return (
              <div
                key={entry.clip.id}
                className={`absolute bottom-4 inset-x-0 flex ${alignClass} pointer-events-none px-4`}
                style={{ zIndex: 20 + idx, opacity: entry.clip.opacity }}
              >
                <span
                  className="px-3.5 py-1.5 rounded-[8px] font-semibold shadow-md max-w-[90%] text-center break-words"
                  style={{
                    backgroundColor: st?.backgroundColor || 'rgba(24, 28, 31, 0.85)',
                    color: st?.color || '#EFF1F5',
                    fontSize: `${Math.max(12, Math.min(48, st?.fontSize ?? 16))}px`,
                    fontWeight: st?.bold === false ? 400 : 600,
                    fontStyle: st?.italic ? 'italic' : 'normal',
                  }}
                >
                  {label}
                </span>
              </div>
            );
          })}

          {/* Clean Inviting Empty Stage (when no visual/text clip is under playhead) */}
          {activeVisualClips.length === 0 && activeTextClips.length === 0 && (
            <div className="flex flex-col items-center justify-center text-center px-6 py-4 max-w-sm select-none">
              <div className="w-11 h-11 rounded-full bg-white/10 flex items-center justify-center mb-2.5 text-[#B7C4FF]">
                <Film className="w-5 h-5" />
              </div>
              <p className="text-sm font-semibold text-[#EFF1F5]">
                {tStudio(lang, 'studio.stage.emptyTitle')}
              </p>
              <p className="text-xs text-[#9AA0B4] mt-1 leading-relaxed">
                {hasAnyTimelineClip
                  ? `${formatTimecode(playheadUs, sequence.fps)} / ${formatTimecode(durationUs, sequence.fps)}`
                  : tStudio(lang, 'studio.stage.emptySubtitle')}
              </p>
            </div>
          )}
        </div>

        {/* Hidden Synced Audio Layers */}
        {activeAudioClips.map((entry) => (
          <SyncedAudioLayer
            key={entry.clip.id}
            entry={entry}
            isPlaying={isPlaying}
            shuttleRate={shuttleRate}
            previewVolume={previewVolume}
            previewMuted={previewMuted}
          />
        ))}

        {/* Top-Left Discrete Pill: Proxy 1080p / Original */}
        <div className="absolute top-3 left-3 z-30 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#1D2023]/90 text-[#E0E3E6] backdrop-blur-sm">
          <span className="w-1.5 h-1.5 rounded-full bg-[#B7C4FF]" />
          <span className="studio-font-mono text-[11px] font-bold leading-none">
            {compareOriginal ? tStudio(lang, 'studio.stage.originalBtn') : proxyLabel}
          </span>
        </div>

        {/* Top-Right Discrete Tools: Original (Compare) & Fullscreen */}
        <div className="absolute top-3 right-3 z-30 flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setCompareOriginal((v) => !v)}
            aria-pressed={compareOriginal}
            title={tStudio(lang, 'studio.stage.originalBtn')}
            className={`studio-pebble-btn inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold backdrop-blur-sm ${
              compareOriginal
                ? 'bg-[#B7C4FF] text-[#002682]'
                : 'bg-[#1D2023]/90 text-[#E0E3E6] hover:bg-[#272A2D]'
            }`}
          >
            <Columns2 className="w-3.5 h-3.5" />
            {!compactMobile && <span>{tStudio(lang, 'studio.stage.originalBtn')}</span>}
          </button>

          <button
            type="button"
            onClick={handleToggleFullscreen}
            aria-label={tStudio(lang, 'studio.stage.fullscreenBtn')}
            title={tStudio(lang, 'studio.stage.fullscreenBtn')}
            className="studio-pebble-btn inline-flex items-center justify-center w-8 h-8 rounded-full bg-[#1D2023]/90 text-[#E0E3E6] hover:bg-[#272A2D] backdrop-blur-sm"
          >
            {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {/* Stitch Minimalist Transport Bar */}
      {compactMobile ? (
        <div className="flex items-center justify-between gap-2 px-1 shrink-0">
          <div className="flex items-center gap-1.5">
            <span
              className="studio-font-mono text-xs font-bold"
              style={{ color: 'var(--studio-on-surface)' }}
            >
              {formatTimecode(playheadUs, sequence.fps)}
            </span>
            <span
              className="studio-font-mono text-[11px]"
              style={{ color: 'var(--studio-on-surface-variant)' }}
            >
              / {formatTimecode(durationUs, sequence.fps)}
            </span>
          </div>

          <button
            type="button"
            onClick={onTogglePlay}
            aria-label={isPlaying ? 'Pause' : 'Play'}
            className="studio-pebble-btn inline-flex items-center justify-center w-10 h-10 rounded-full shadow-md"
            style={{
              backgroundColor: 'var(--studio-primary)',
              color: 'var(--studio-on-primary)',
            }}
          >
            {isPlaying ? <Pause className="w-4 h-4 fill-current" /> : <Play className="w-4 h-4 fill-current ml-0.5" />}
          </button>

          <button
            type="button"
            onClick={onToggleSnap}
            aria-pressed={snapEnabled}
            className="studio-pebble-btn inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-[11px] font-semibold"
            style={{
              backgroundColor: snapEnabled ? 'var(--studio-surface-variant)' : 'var(--studio-surface-low)',
              color: snapEnabled ? 'var(--studio-primary)' : 'var(--studio-on-surface-variant)',
            }}
          >
            <Magnet className="w-3.5 h-3.5" />
            <span>{tStudio(lang, 'studio.timeline.snap')}</span>
          </button>
        </div>
      ) : (
        <div
          className="h-10 px-2.5 rounded-full shadow-sm flex items-center justify-between gap-2 shrink-0 border"
          style={{
            backgroundColor: 'var(--studio-surface-lowest)',
            borderColor: 'var(--studio-outline-variant)',
          }}
        >
          {/* Left: Timecode Space Mono */}
          <div className="flex items-center gap-1.5 shrink-0">
            <span
              className="studio-font-mono text-xs font-bold"
              style={{ color: 'var(--studio-primary)' }}
            >
              {formatTimecode(playheadUs, sequence.fps)}
            </span>
            <span
              className="studio-font-mono text-[11px]"
              style={{ color: 'var(--studio-on-surface-variant)' }}
            >
              / {formatTimecode(durationUs, sequence.fps)}
            </span>
          </div>

          {/* Center: |<  <  (Play/Pause)  >  >| */}
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => onSeekUs(0)}
              aria-label="Início"
              className="studio-pebble-btn inline-flex items-center justify-center w-7 h-7 rounded-full hover:opacity-80"
              style={{ color: 'var(--studio-on-surface-variant)' }}
            >
              <SkipBack className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => onStepFrame(-1)}
              aria-label="Quadro anterior"
              className="studio-pebble-btn inline-flex items-center justify-center w-7 h-7 rounded-full hover:opacity-80"
              style={{ color: 'var(--studio-on-surface-variant)' }}
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={onTogglePlay}
              aria-label={isPlaying ? 'Pausar' : 'Reproduzir'}
              className="studio-pebble-btn inline-flex items-center justify-center w-8 h-8 rounded-full shadow-sm"
              style={{
                backgroundColor: 'var(--studio-primary)',
                color: 'var(--studio-on-primary)',
              }}
            >
              {isPlaying ? <Pause className="w-4 h-4 fill-current" /> : <Play className="w-4 h-4 fill-current ml-0.5" />}
            </button>
            <button
              type="button"
              onClick={() => onStepFrame(1)}
              aria-label="Próximo quadro"
              className="studio-pebble-btn inline-flex items-center justify-center w-7 h-7 rounded-full hover:opacity-80"
              style={{ color: 'var(--studio-on-surface-variant)' }}
            >
              <ChevronRight className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => onSeekUs(durationUs)}
              aria-label="Fim"
              className="studio-pebble-btn inline-flex items-center justify-center w-7 h-7 rounded-full hover:opacity-80"
              style={{ color: 'var(--studio-on-surface-variant)' }}
            >
              <SkipForward className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Right: Speed + Sound Icon + Preview Volume Slider + dB */}
          <div className="flex items-center gap-1.5 shrink-0">
            <span
              className="studio-font-mono text-[11px] font-bold shrink-0 whitespace-nowrap"
              style={{ color: 'var(--studio-on-surface-variant)' }}
            >
              {activeSpeed}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setPreviewMuted((m) => !m)}
                aria-label={previewMuted ? 'Ativar som' : 'Silenciar preview'}
                className="inline-flex items-center justify-center w-6 h-6 rounded-full shrink-0"
                style={{ color: 'var(--studio-on-surface-variant)' }}
              >
                {previewMuted || previewVolume === 0 ? (
                  <VolumeX className="w-3.5 h-3.5" />
                ) : (
                  <Volume2 className="w-3.5 h-3.5" />
                )}
              </button>
              <input
                type="range"
                min={0}
                max={100}
                value={previewMuted ? 0 : Math.round(previewVolume * 100)}
                onChange={(e) => {
                  const next = Number(e.target.value) / 100;
                  setPreviewVolume(next);
                  if (next > 0 && previewMuted) setPreviewMuted(false);
                }}
                aria-label="Volume do preview"
                className="studio-slider w-14 xl:w-16 shrink-0"
              />
              <span
                className="studio-font-mono text-[11px] shrink-0 whitespace-nowrap text-right min-w-[50px] hidden xl:inline"
                style={{ color: 'var(--studio-on-surface-variant)' }}
              >
                {gainToDbLabel(previewVolume, previewMuted)}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default StudioViewport;
