/**
 * IMAGEX Studio — Multi-Track Timeline Panel (100% Google Stitch Edition)
 *
 * Clean, zero-clutter Stitch timeline:
 * - 5 action pills: Mover | Dividir (B) | Remover | Snap | + Faixa
 * - Center Mini Overview Timeline Map with interactive seek
 * - Right Zoom slider (- / +)
 * - Minimalist 132px sticky track headers (name + 1 discrete toggle icon)
 * - Video/Photo clips with real `/api/studio/assets/{id}/thumbnail` filmstrip,
 *   Audio clips with high-density SVG waveform, Text clips in warm terracotta,
 *   and Crimson `#E21E49` playhead with click/drag scrub, clip move & trim.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Eye,
  EyeOff,
  Lock,
  Magnet,
  MousePointer2,
  Music,
  Plus,
  Scissors,
  Trash2,
  Type,
  Video,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  tStudio,
  type StudioLanguage,
} from '../../i18n/studioTranslations';
import type { StudioMediaAsset } from '../services/studioMediaApi';
import {
  computeMagneticSnap,
  formatTimecode,
  generateStudioId,
  getActiveSequence,
  getSequenceDurationUs,
  MIN_CLIP_DURATION_US,
  US_PER_SEC,
  useTimelineStore,
  type TimelineStore,
} from '../store/timelineStore';
import type {
  StudioClipSpec,
  StudioTrackKind,
  StudioTrackSpec,
} from '../types/StudioProjectSpec';

export interface TimelinePanelProps {
  store: TimelineStore;
  assetsById?: Record<string, StudioMediaAsset>;
  lang?: StudioLanguage;
  compact?: boolean;
  onRequestAddMedia?: () => void;
  className?: string;
}

function formatClipDuration(us: number): string {
  const totalSec = Math.max(0, Math.round(us / US_PER_SEC));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function gainToDbShort(vol: number): string {
  if (!Number.isFinite(vol) || vol <= 0.001) return '-∞ dB';
  const db = 20 * Math.log10(vol);
  return `${db >= 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

function formatRulerSec(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const TimelinePanel: React.FC<TimelinePanelProps> = ({
  store,
  assetsById = {},
  lang = 'pt-BR',
  compact = false,
  onRequestAddMedia,
  className = '',
}) => {
  const state = useTimelineStore(store);
  const sequence = useMemo(() => getActiveSequence(state.spec), [state.spec]);
  const seqDurationUs = useMemo(() => getSequenceDurationUs(sequence), [sequence]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const lanesRef = useRef<HTMLDivElement | null>(null);
  const [addTrackOpen, setAddTrackOpen] = useState(false);

  // Drag state for scrubbing, moving clips, or trimming edges
  const dragRef = useRef<{
    mode: 'scrub' | 'move' | 'trim_left' | 'trim_right';
    startX: number;
    trackId?: string;
    clip?: StudioClipSpec;
  } | null>(null);

  const pxPerSec = Math.max(24, Math.min(220, state.zoomPxPerSec));
  const totalDisplaySec = Math.max(30, Math.ceil(seqDurationUs / US_PER_SEC) + 12);
  const timelineWidthPx = Math.max(680, Math.round(totalDisplaySec * pxPerSec));

  const usToPx = useCallback((us: number) => (us / US_PER_SEC) * pxPerSec, [pxPerSec]);
  const pxToUs = useCallback((px: number) => Math.max(0, Math.round((px / pxPerSec) * US_PER_SEC)), [pxPerSec]);

  // Split selected clip (or active clip under playhead) at playheadUs
  const handleSplitAtPlayhead = useCallback(() => {
    const playheadUs = store.getState().playheadUs;
    const selectedId = store.getState().selectedClipIds[0];
    const seq = getActiveSequence(store.getState().spec);

    let targetTrack: StudioTrackSpec | null = null;
    let targetClip: StudioClipSpec | null = null;

    // 1. Try currently selected clip if playhead is strictly inside it
    if (selectedId) {
      for (const tr of seq.tracks) {
        if (tr.locked) continue;
        const found = tr.clips.find((c) => c.id === selectedId);
        if (
          found &&
          playheadUs > found.timelineStartUs + MIN_CLIP_DURATION_US &&
          playheadUs < found.timelineStartUs + found.durationUs - MIN_CLIP_DURATION_US
        ) {
          targetTrack = tr;
          targetClip = found;
          break;
        }
      }
    }

    // 2. Otherwise find the topmost unlocked clip under playhead
    if (!targetClip) {
      for (const tr of seq.tracks) {
        if (tr.locked) continue;
        const found = tr.clips.find(
          (c) =>
            playheadUs > c.timelineStartUs + MIN_CLIP_DURATION_US &&
            playheadUs < c.timelineStartUs + c.durationUs - MIN_CLIP_DURATION_US,
        );
        if (found) {
          targetTrack = tr;
          targetClip = found;
          break;
        }
      }
    }

    if (!targetTrack || !targetClip) return;

    const newClipId = generateStudioId('clip');
    const ok = store.dispatchOps(
      [
        {
          op: 'clip_split',
          sequenceId: seq.id,
          trackId: targetTrack.id,
          clipId: targetClip.id,
          splitTimeUs: playheadUs,
          newClipId,
        },
      ],
      'Split clip',
    );
    if (ok) {
      store.selectClips([newClipId], targetTrack.id);
    }
  }, [store]);

  // Remove selected clip
  const handleRemoveSelected = useCallback(() => {
    const selectedId = store.getState().selectedClipIds[0];
    if (!selectedId) return;
    const seq = getActiveSequence(store.getState().spec);
    for (const tr of seq.tracks) {
      if (tr.locked) continue;
      if (tr.clips.some((c) => c.id === selectedId)) {
        store.dispatchOps(
          [
            {
              op: 'clip_ripple_delete',
              sequenceId: seq.id,
              trackId: tr.id,
              clipId: selectedId,
              syncLockedTracks: false,
            },
          ],
          'Remove clip',
        );
        store.selectClips([], tr.id);
        break;
      }
    }
  }, [store]);

  // Keyboard shortcuts: B / C -> Split, Delete/Backspace -> Remove, Space -> Play/Pause, Ctrl+Z / Ctrl+Shift+Z -> Undo/Redo
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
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
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) store.redo();
        else store.undo();
        return;
      }
      if (e.key === ' ') {
        e.preventDefault();
        store.togglePlay();
        return;
      }
      const lower = e.key.toLowerCase();
      if (lower === 'b' || lower === 'c') {
        e.preventDefault();
        handleSplitAtPlayhead();
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (store.getState().selectedClipIds.length > 0) {
          e.preventDefault();
          handleRemoveSelected();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [store, handleSplitAtPlayhead, handleRemoveSelected]);

  // Pointer scrubbing & clip move/trim
  const seekFromClientX = useCallback(
    (clientX: number) => {
      const container = lanesRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const x = Math.max(0, clientX - rect.left);
      const rawUs = pxToUs(x);
      store.setPlayheadUs(rawUs);
    },
    [pxToUs, store],
  );

  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;

      if (drag.mode === 'scrub') {
        seekFromClientX(e.clientX);
        return;
      }

      if (!drag.clip || !drag.trackId) return;
      const dx = e.clientX - drag.startX;
      const deltaUs = Math.round((dx / pxPerSec) * US_PER_SEC);
      const seq = getActiveSequence(store.getState().spec);

      if (drag.mode === 'move') {
        let nextStart = Math.max(0, drag.clip.timelineStartUs + deltaUs);
        if (store.getState().snapEnabled) {
          const snap = computeMagneticSnap(
            seq,
            nextStart,
            pxToUs(8),
            { playheadUs: store.getState().playheadUs, excludeClipId: drag.clip.id },
          );
          if (snap.snappedUs !== null) nextStart = snap.snappedUs;
        }
        store.dispatchOps(
          [
            {
              op: 'clip_move',
              sequenceId: seq.id,
              fromTrackId: drag.trackId,
              toTrackId: drag.trackId,
              clipId: drag.clip.id,
              newTimelineStartUs: nextStart,
            },
          ],
          'Move clip',
        );
      } else if (drag.mode === 'trim_right') {
        const nextDur = Math.max(MIN_CLIP_DURATION_US, drag.clip.durationUs + deltaUs);
        const maxSourceDur = drag.clip.sourceDurationUs
          ? Math.max(MIN_CLIP_DURATION_US, drag.clip.sourceDurationUs - drag.clip.sourceInUs)
          : nextDur;
        const clampedDur = Math.min(nextDur, maxSourceDur);
        store.dispatchOps(
          [
            {
              op: 'clip_update',
              sequenceId: seq.id,
              trackId: drag.trackId,
              clipId: drag.clip.id,
              patch: {
                durationUs: clampedDur,
                sourceOutUs: drag.clip.sourceInUs + clampedDur,
              },
            },
          ],
          'Trim clip end',
        );
      } else if (drag.mode === 'trim_left') {
        const maxDelta = drag.clip.durationUs - MIN_CLIP_DURATION_US;
        const clampedDelta = Math.max(-drag.clip.sourceInUs, Math.min(maxDelta, deltaUs));
        const nextStart = Math.max(0, drag.clip.timelineStartUs + clampedDelta);
        const appliedDelta = nextStart - drag.clip.timelineStartUs;
        const nextDur = Math.max(MIN_CLIP_DURATION_US, drag.clip.durationUs - appliedDelta);
        store.dispatchOps(
          [
            {
              op: 'clip_update',
              sequenceId: seq.id,
              trackId: drag.trackId,
              clipId: drag.clip.id,
              patch: {
                timelineStartUs: nextStart,
                durationUs: nextDur,
                sourceInUs: Math.max(0, drag.clip.sourceInUs + appliedDelta),
              },
            },
          ],
          'Trim clip start',
        );
      }
    };

    const onPointerUp = () => {
      dragRef.current = null;
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    };
  }, [pxPerSec, pxToUs, seekFromClientX, store]);

  const handleToggleTrackHeaderIcon = useCallback(
    (track: StudioTrackSpec) => {
      if (track.kind === 'audio') {
        store.dispatchOps(
          [
            {
              op: 'track_update',
              sequenceId: sequence.id,
              trackId: track.id,
              patch: { muted: !track.muted },
            },
          ],
          track.muted ? 'Unmute track' : 'Mute track',
        );
      } else {
        store.dispatchOps(
          [
            {
              op: 'track_update',
              sequenceId: sequence.id,
              trackId: track.id,
              patch: { hidden: !track.hidden },
            },
          ],
          track.hidden ? 'Show track' : 'Hide track',
        );
      }
    },
    [sequence.id, store],
  );

  const handleAddTrackKind = useCallback(
    (kind: StudioTrackKind) => {
      const countOfKind = sequence.tracks.filter((tr) => tr.kind === kind).length + 1;
      const prefix = kind === 'video' ? `V${countOfKind} Vídeo` : kind === 'audio' ? `A${countOfKind} Áudio` : `T${countOfKind} Texto`;
      store.addTrack(kind, prefix);
      setAddTrackOpen(false);
    },
    [sequence.tracks, store],
  );

  // Ruler ticks every 5s or 10s depending on zoom
  const rulerStepSec = pxPerSec >= 90 ? 5 : 10;
  const rulerTicks = useMemo(() => {
    const ticks: number[] = [];
    for (let s = 0; s <= totalDisplaySec; s += rulerStepSec) {
      ticks.push(s);
    }
    return ticks;
  }, [totalDisplaySec, rulerStepSec]);

  // Mini overview bars
  const overviewTotalUs = Math.max(seqDurationUs, 10 * US_PER_SEC);
  const overviewClips = useMemo(() => {
    const list: Array<{ id: string; leftPct: number; widthPct: number; isAudio: boolean }> = [];
    for (const tr of sequence.tracks) {
      for (const c of tr.clips) {
        list.push({
          id: c.id,
          leftPct: Math.min(98, (c.timelineStartUs / overviewTotalUs) * 100),
          widthPct: Math.max(2, Math.min(100, (c.durationUs / overviewTotalUs) * 100)),
          isAudio: tr.kind === 'audio',
        });
      }
    }
    return list;
  }, [sequence.tracks, overviewTotalUs]);

  const playheadPx = usToPx(state.playheadUs);
  const playheadOverviewPct = Math.min(100, (state.playheadUs / overviewTotalUs) * 100);

  const renderClip = (track: StudioTrackSpec, clip: StudioClipSpec) => {
    const isSelected = state.selectedClipIds.includes(clip.id);
    const leftPx = usToPx(clip.timelineStartUs);
    const widthPx = Math.max(44, usToPx(clip.durationUs));
    const asset = clip.assetId ? assetsById[clip.assetId] : undefined;
    const isAudio = track.kind === 'audio' || asset?.mediaType === 'audio';
    const isText = clip.clipKind === 'text' || track.kind === 'text';
    const thumbUrl =
      !isAudio && !isText && clip.assetId
        ? asset?.thumbnailUrl || `/api/studio/assets/${encodeURIComponent(clip.assetId)}/thumbnail`
        : null;

    if (isText) {
      return (
        <div
          key={clip.id}
          onPointerDown={(e) => {
            e.stopPropagation();
            store.selectClips([clip.id], track.id);
            if (!track.locked) {
              dragRef.current = { mode: 'move', startX: e.clientX, trackId: track.id, clip };
            }
          }}
          className="absolute top-1.5 bottom-1.5 rounded-[8px] px-2.5 flex items-center gap-1.5 cursor-grab active:cursor-grabbing select-none overflow-hidden"
          style={{
            left: `${leftPx}px`,
            width: `${widthPx}px`,
            backgroundColor: 'var(--studio-tertiary-bg)',
            border: isSelected ? '2px solid var(--studio-primary)' : '1px solid var(--studio-tertiary-border)',
            color: 'var(--studio-tertiary)',
          }}
        >
          <Type className="w-3.5 h-3.5 shrink-0" />
          <span className="text-[11px] font-semibold truncate">
            {clip.textStyle?.content || clip.name}
          </span>
        </div>
      );
    }

    if (isAudio) {
      return (
        <div
          key={clip.id}
          onPointerDown={(e) => {
            e.stopPropagation();
            store.selectClips([clip.id], track.id);
            if (!track.locked) {
              dragRef.current = { mode: 'move', startX: e.clientX, trackId: track.id, clip };
            }
          }}
          className="absolute top-1.5 bottom-1.5 rounded-[8px] px-2 flex items-center justify-between gap-2 cursor-grab active:cursor-grabbing select-none overflow-hidden"
          style={{
            left: `${leftPx}px`,
            width: `${widthPx}px`,
            backgroundColor: 'var(--studio-surface-variant)',
            border: isSelected ? '2px solid var(--studio-primary)' : '1px solid var(--studio-outline-variant)',
          }}
        >
          {/* High-density SVG audio waveform */}
          <svg
            viewBox="0 0 240 28"
            preserveAspectRatio="none"
            aria-hidden="true"
            className="flex-1 h-6 min-w-[24px]"
            style={{ color: 'var(--studio-primary)' }}
          >
            <path
              fill="currentColor"
              opacity="0.82"
              d="M0,14 L4,10 L8,18 L12,6 L16,22 L20,11 L24,17 L28,5 L32,23 L36,9 L40,19 L44,12 L48,16 L52,7 L56,21 L60,10 L64,18 L68,4 L72,24 L76,9 L80,19 L84,12 L88,16 L92,8 L96,20 L100,11 L104,17 L108,6 L112,22 L116,10 L120,18 L124,13 L128,15 L132,7 L136,21 L140,10 L144,18 L148,5 L152,23 L156,9 L160,19 L164,11 L168,17 L172,6 L176,22 L180,10 L184,18 L188,12 L192,16 L196,8 L200,20 L204,11 L208,17 L212,5 L216,23 L220,9 L224,19 L228,12 L232,16 L236,10 L240,14 Z"
            />
          </svg>
          <span
            className="studio-font-mono text-[10px] font-bold shrink-0"
            style={{ color: 'var(--studio-primary)' }}
          >
            {gainToDbShort(clip.volume)}
          </span>
        </div>
      );
    }

    // Video / Photo Filmstrip Clip
    return (
      <div
        key={clip.id}
        onPointerDown={(e) => {
          e.stopPropagation();
          store.selectClips([clip.id], track.id);
          if (!track.locked) {
            dragRef.current = { mode: 'move', startX: e.clientX, trackId: track.id, clip };
          }
        }}
        className="absolute top-1.5 bottom-1.5 rounded-[8px] flex items-stretch overflow-hidden cursor-grab active:cursor-grabbing select-none bg-[#181C1F]"
        style={{
          left: `${leftPx}px`,
          width: `${widthPx}px`,
          border: isSelected ? '2px solid var(--studio-primary)' : '1px solid var(--studio-outline-variant)',
        }}
      >
        {/* Left Trim Handle */}
        {isSelected && !track.locked && (
          <div
            onPointerDown={(e) => {
              e.stopPropagation();
              dragRef.current = { mode: 'trim_left', startX: e.clientX, trackId: track.id, clip };
            }}
            className="w-2 shrink-0 cursor-ew-resize z-10 flex items-center justify-center"
            style={{ backgroundColor: 'var(--studio-primary)' }}
          >
            <span className="w-0.5 h-4 rounded-full bg-white/80" />
          </div>
        )}

        {/* Real Thumbnail Filmstrip Background */}
        <div className="relative flex-1 h-full overflow-hidden">
          {thumbUrl ? (
            <div
              className="w-full h-full bg-repeat-x bg-center"
              style={{
                backgroundImage: `url("${thumbUrl}")`,
                backgroundSize: 'auto 100%',
              }}
            />
          ) : (
            <div className="w-full h-full bg-gradient-to-r from-[#1D2023] to-[#272A2D]" />
          )}

          {/* Crisp Name + Duration Badge */}
          <div className="absolute top-1 left-1.5 right-1.5 flex items-center justify-between gap-1 pointer-events-none">
            <span className="px-1.5 py-0.5 rounded bg-[#181C1F]/85 text-[#EFF1F5] text-[11px] font-semibold truncate max-w-[75%]">
              {clip.name}
            </span>
            <span className="px-1 py-0.5 rounded bg-[#181C1F]/85 text-[#EFF1F5] studio-font-mono text-[10px] font-bold shrink-0">
              {formatClipDuration(clip.durationUs)}
            </span>
          </div>
        </div>

        {/* Right Trim Handle */}
        {isSelected && !track.locked && (
          <div
            onPointerDown={(e) => {
              e.stopPropagation();
              dragRef.current = { mode: 'trim_right', startX: e.clientX, trackId: track.id, clip };
            }}
            className="w-2 shrink-0 cursor-ew-resize z-10 flex items-center justify-center"
            style={{ backgroundColor: 'var(--studio-primary)' }}
          >
            <span className="w-0.5 h-4 rounded-full bg-white/80" />
          </div>
        )}
      </div>
    );
  };

  // Compact Mobile Timeline (matches `imagex_studio_editor_de_v_deo/code.html`)
  if (compact) {
    return (
      <section
        aria-label="Linha do tempo"
        className={`rounded-[20px] p-2.5 shadow-sm border flex flex-col gap-1.5 shrink-0 ${className}`}
        style={{
          backgroundColor: 'var(--studio-surface-lowest)',
          borderColor: 'var(--studio-outline-variant)',
        }}
      >
        <div
          ref={scrollRef}
          className="overflow-x-auto no-scrollbar relative"
        >
          <div
            ref={lanesRef}
            className="relative min-w-full"
            style={{ width: `${Math.max(320, timelineWidthPx)}px` }}
            onPointerDown={(e) => {
              dragRef.current = { mode: 'scrub', startX: e.clientX };
              seekFromClientX(e.clientX);
            }}
          >
            {/* Mobile Ruler */}
            <div
              className="h-5 flex items-center pl-12 border-b relative"
              style={{ borderColor: 'var(--studio-outline-variant)' }}
            >
              {rulerTicks.slice(0, 8).map((sec) => (
                <span
                  key={sec}
                  className="absolute studio-font-mono text-[10px] font-bold select-none"
                  style={{
                    left: `${48 + sec * pxPerSec}px`,
                    color: 'var(--studio-on-surface-variant)',
                  }}
                >
                  {formatRulerSec(sec)}
                </span>
              ))}
            </div>

            {/* Crimson Playhead */}
            <div
              className="absolute top-0 bottom-0 z-30 pointer-events-none flex flex-col items-center"
              style={{ left: `${48 + playheadPx}px` }}
            >
              <span
                className="w-2.5 h-2.5 -mt-0.5 rounded-full"
                style={{ backgroundColor: 'var(--studio-playhead)' }}
              />
              <div
                className="w-0.5 flex-1"
                style={{ backgroundColor: 'var(--studio-playhead)' }}
              />
            </div>

            {/* Mobile Track Rows */}
            <div className="flex flex-col divide-y" style={{ borderColor: 'var(--studio-outline-variant)' }}>
              {sequence.tracks.map((track) => {
                const rowH = track.kind === 'video' ? 'h-14' : 'h-11';
                const shortCode = track.name.split(' ')[0] || (track.kind === 'audio' ? 'A1' : 'V1');
                return (
                  <div key={track.id} className={`flex items-center ${rowH}`}>
                    <div
                      className="sticky left-0 z-40 w-12 h-full shrink-0 flex items-center justify-between px-1.5 border-r"
                      style={{
                        backgroundColor: 'var(--studio-surface-lowest)',
                        borderColor: 'var(--studio-outline-variant)',
                      }}
                    >
                      <span
                        className="studio-font-mono text-[10px] font-bold"
                        style={{ color: 'var(--studio-on-surface)' }}
                      >
                        {shortCode}
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleToggleTrackHeaderIcon(track);
                        }}
                        className="p-0.5 rounded"
                        style={{ color: 'var(--studio-on-surface-variant)' }}
                      >
                        {track.kind === 'audio' ? (
                          track.muted ? <VolumeX className="w-3 h-3" /> : <Volume2 className="w-3 h-3" />
                        ) : track.hidden ? (
                          <EyeOff className="w-3 h-3" />
                        ) : (
                          <Eye className="w-3 h-3" />
                        )}
                      </button>
                    </div>
                    <div className="relative flex-1 h-full">
                      {track.clips.map((c) => renderClip(track, c))}
                      {track.kind === 'video' && track.clips.length === 0 && onRequestAddMedia && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onRequestAddMedia();
                          }}
                          className="absolute left-2 top-2 bottom-2 px-3 rounded-[8px] border border-dashed inline-flex items-center gap-1 text-[11px] font-semibold"
                          style={{
                            borderColor: 'var(--studio-primary)',
                            color: 'var(--studio-primary)',
                            backgroundColor: 'var(--studio-surface-low)',
                          }}
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>{tStudio(lang, 'studio.rail.media')}</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}

              {/* + Adicionar faixa de áudio slot */}
              <div className="flex items-center h-9 pt-1">
                <div className="sticky left-0 z-40 w-12 shrink-0 px-1.5 flex items-center">
                  <Music className="w-3.5 h-3.5" style={{ color: 'var(--studio-on-surface-variant)' }} />
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleAddTrackKind('audio');
                  }}
                  className="px-3 h-7 rounded-[8px] border border-dashed inline-flex items-center gap-1.5 text-[11px] font-semibold"
                  style={{
                    borderColor: 'var(--studio-outline-variant)',
                    color: 'var(--studio-on-surface-variant)',
                    backgroundColor: 'var(--studio-surface-low)',
                  }}
                >
                  <Plus className="w-3.5 h-3.5" style={{ color: 'var(--studio-primary)' }} />
                  <span>{lang === 'pt-BR' ? 'Adicionar faixa de áudio' : 'Add audio track'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </section>
    );
  }

  // Desktop Stitch Multi-Track Timeline (`imagex_studio_editor_desktop/code.html`)
  return (
    <section
      aria-label="Linha do tempo"
      className={`border-t flex flex-col min-h-0 select-none ${className}`}
      style={{
        backgroundColor: 'var(--studio-surface-lowest)',
        borderColor: 'var(--studio-outline-variant)',
      }}
    >
      {/* 1-Line Stitch Action Bar: 5 Pills | Mini Overview Map | Zoom */}
      <div
        className="px-3 py-1.5 border-b flex items-center justify-between gap-4 shrink-0"
        style={{
          backgroundColor: 'var(--studio-surface-low)',
          borderColor: 'var(--studio-outline-variant)',
        }}
      >
        {/* Left: 5 Clean Pills */}
        <div className="flex items-center gap-1.5 shrink-0 relative">
          <button
            type="button"
            onClick={() => store.setActiveTool('select')}
            className="studio-pebble-btn inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-semibold"
            style={{
              backgroundColor:
                state.activeTool === 'select' ? 'var(--studio-primary)' : 'var(--studio-surface-lowest)',
              color:
                state.activeTool === 'select' ? 'var(--studio-on-primary)' : 'var(--studio-on-surface)',
            }}
          >
            <MousePointer2 className="w-3.5 h-3.5" />
            <span>{tStudio(lang, 'studio.timeline.move')}</span>
          </button>

          <button
            type="button"
            onClick={handleSplitAtPlayhead}
            className="studio-pebble-btn inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-semibold"
            style={{
              backgroundColor: 'var(--studio-surface-lowest)',
              color: 'var(--studio-on-surface)',
            }}
          >
            <Scissors className="w-3.5 h-3.5" />
            <span>{tStudio(lang, 'studio.timeline.split')}</span>
          </button>

          <button
            type="button"
            onClick={handleRemoveSelected}
            disabled={state.selectedClipIds.length === 0}
            className="studio-pebble-btn inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-semibold disabled:opacity-45"
            style={{
              backgroundColor: 'var(--studio-surface-lowest)',
              color: 'var(--studio-on-surface-variant)',
            }}
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>{tStudio(lang, 'studio.timeline.remove')}</span>
          </button>

          <button
            type="button"
            onClick={() => store.toggleSnap()}
            aria-pressed={state.snapEnabled}
            className="studio-pebble-btn inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-semibold"
            style={{
              backgroundColor: state.snapEnabled ? 'var(--studio-surface-variant)' : 'var(--studio-surface-lowest)',
              color: state.snapEnabled ? 'var(--studio-primary)' : 'var(--studio-on-surface-variant)',
            }}
          >
            <Magnet className="w-3.5 h-3.5" />
            <span>{tStudio(lang, 'studio.timeline.snap')}</span>
          </button>

          <div className="relative">
            <button
              type="button"
              onClick={() => setAddTrackOpen((o) => !o)}
              className="studio-pebble-btn inline-flex items-center gap-1 px-3 py-1 rounded-full text-[11px] font-semibold"
              style={{
                backgroundColor: 'var(--studio-surface-lowest)',
                color: 'var(--studio-primary)',
              }}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{tStudio(lang, 'studio.timeline.addTrack')}</span>
            </button>
            {addTrackOpen && (
              <div
                className="absolute bottom-full left-0 mb-1.5 w-36 rounded-[12px] p-1 shadow-lg border z-50 flex flex-col gap-0.5"
                style={{
                  backgroundColor: 'var(--studio-surface-lowest)',
                  borderColor: 'var(--studio-outline-variant)',
                }}
              >
                <button
                  type="button"
                  onClick={() => handleAddTrackKind('video')}
                  className="flex items-center gap-2 px-2.5 py-1.5 rounded-[8px] text-xs font-semibold text-left hover:opacity-80"
                  style={{ color: 'var(--studio-on-surface)' }}
                >
                  <Video className="w-3.5 h-3.5" style={{ color: 'var(--studio-primary)' }} />
                  <span>{lang === 'pt-BR' ? 'Faixa Vídeo' : 'Video Track'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleAddTrackKind('audio')}
                  className="flex items-center gap-2 px-2.5 py-1.5 rounded-[8px] text-xs font-semibold text-left hover:opacity-80"
                  style={{ color: 'var(--studio-on-surface)' }}
                >
                  <Music className="w-3.5 h-3.5" style={{ color: 'var(--studio-primary)' }} />
                  <span>{lang === 'pt-BR' ? 'Faixa Áudio' : 'Audio Track'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleAddTrackKind('text')}
                  className="flex items-center gap-2 px-2.5 py-1.5 rounded-[8px] text-xs font-semibold text-left hover:opacity-80"
                  style={{ color: 'var(--studio-on-surface)' }}
                >
                  <Type className="w-3.5 h-3.5" style={{ color: 'var(--studio-tertiary)' }} />
                  <span>{lang === 'pt-BR' ? 'Faixa Texto' : 'Text Track'}</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Center: Mini Overview Timeline Map */}
        <div
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
            store.setPlayheadUs(Math.round(ratio * overviewTotalUs));
          }}
          title={lang === 'pt-BR' ? 'Mapa geral da timeline' : 'Timeline overview'}
          className="hidden md:flex flex-1 max-w-md h-6 rounded-full px-2 items-center relative overflow-hidden cursor-pointer"
          style={{ backgroundColor: 'var(--studio-surface-high)' }}
        >
          {overviewClips.map((c) => (
            <div
              key={c.id}
              className="absolute h-2.5 rounded-full"
              style={{
                left: `${c.leftPct}%`,
                width: `${c.widthPct}%`,
                backgroundColor: 'var(--studio-primary)',
                opacity: c.isAudio ? 0.35 : 0.72,
              }}
            />
          ))}
          <div
            className="absolute inset-y-0 w-0.5 pointer-events-none"
            style={{
              left: `${playheadOverviewPct}%`,
              backgroundColor: 'var(--studio-playhead)',
            }}
          />
        </div>

        {/* Right: Zoom Slider (- / +) */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => store.setZoomPxPerSec(Math.max(24, pxPerSec - 20))}
            aria-label="Zoom out"
            style={{ color: 'var(--studio-on-surface-variant)' }}
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <input
            type="range"
            min={24}
            max={200}
            value={pxPerSec}
            onChange={(e) => store.setZoomPxPerSec(Number(e.target.value))}
            aria-label="Zoom da linha do tempo"
            className="studio-slider w-24"
          />
          <button
            type="button"
            onClick={() => store.setZoomPxPerSec(Math.min(200, pxPerSec + 20))}
            aria-label="Zoom in"
            style={{ color: 'var(--studio-on-surface-variant)' }}
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Multi-Track Body: 132px Sticky Headers + Scrollable Lanes */}
      <div className="grid grid-cols-[132px_1fr] flex-1 min-h-0 overflow-hidden">
        {/* Left Sticky Track Headers Column */}
        <div
          className="border-r flex flex-col overflow-y-auto z-40"
          style={{
            backgroundColor: 'var(--studio-surface-low)',
            borderColor: 'var(--studio-outline-variant)',
          }}
        >
          {/* Ruler corner showing live playhead timecode */}
          <div
            className="h-7 px-3 border-b flex items-center shrink-0"
            style={{ borderColor: 'var(--studio-outline-variant)' }}
          >
            <span
              className="studio-font-mono text-[11px] font-bold"
              style={{ color: 'var(--studio-on-surface-variant)' }}
            >
              {formatTimecode(state.playheadUs, sequence.fps)}
            </span>
          </div>

          {sequence.tracks.map((track) => {
            const isPrimaryVideo = track.kind === 'video' && track.id === 'track_v1';
            const rowHeight =
              track.kind === 'video' ? 'h-16' : track.kind === 'audio' ? 'h-12' : 'h-10';
            return (
              <div
                key={track.id}
                className={`${rowHeight} px-3 border-b flex items-center justify-between shrink-0`}
                style={{
                  borderColor: 'var(--studio-outline-variant)',
                  backgroundColor: isPrimaryVideo ? 'var(--studio-surface-variant)' : 'transparent',
                }}
              >
                <span
                  className="text-[11px] font-semibold truncate"
                  style={{
                    color: isPrimaryVideo ? 'var(--studio-primary)' : 'var(--studio-on-surface)',
                  }}
                >
                  {track.name}
                </span>
                <button
                  type="button"
                  onClick={() => handleToggleTrackHeaderIcon(track)}
                  title={
                    track.locked
                      ? 'Bloqueada'
                      : track.kind === 'audio'
                        ? track.muted
                          ? 'Ativar som'
                          : 'Silenciar'
                        : track.hidden
                          ? 'Mostrar'
                          : 'Ocultar'
                  }
                  className="p-1 rounded hover:opacity-80 shrink-0"
                  style={{
                    color:
                      track.muted || track.hidden
                        ? 'var(--studio-secondary)'
                        : isPrimaryVideo
                          ? 'var(--studio-primary)'
                          : 'var(--studio-on-surface-variant)',
                  }}
                >
                  {track.locked ? (
                    <Lock className="w-3.5 h-3.5" />
                  ) : track.kind === 'audio' ? (
                    track.muted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />
                  ) : track.hidden ? (
                    <EyeOff className="w-3.5 h-3.5" />
                  ) : (
                    <Eye className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>
            );
          })}
        </div>

        {/* Right Scrollable Lanes + Ruler + Crimson Playhead */}
        <div ref={scrollRef} className="overflow-auto relative studio-timeline-grid">
          <div
            ref={lanesRef}
            className="relative min-h-full"
            style={{ width: `${timelineWidthPx}px` }}
            onPointerDown={(e) => {
              dragRef.current = { mode: 'scrub', startX: e.clientX };
              seekFromClientX(e.clientX);
            }}
          >
            {/* Time Ruler */}
            <div
              className="h-7 border-b relative cursor-ew-resize"
              style={{
                borderColor: 'var(--studio-outline-variant)',
                backgroundColor: 'var(--studio-surface-lowest)',
              }}
            >
              {rulerTicks.map((sec) => (
                <div
                  key={sec}
                  className="absolute top-0 bottom-0 flex items-center pl-1.5 border-l"
                  style={{
                    left: `${sec * pxPerSec}px`,
                    borderColor: 'var(--studio-outline-variant)',
                  }}
                >
                  <span
                    className="studio-font-mono text-[10px] font-bold"
                    style={{ color: 'var(--studio-on-surface-variant)' }}
                  >
                    {formatRulerSec(sec)}
                  </span>
                </div>
              ))}
            </div>

            {/* Playhead with Crimson Cap (#E21E49) */}
            <div
              className="absolute top-0 bottom-0 z-30 pointer-events-none flex flex-col items-center -translate-x-1/2"
              style={{ left: `${playheadPx}px` }}
            >
              <div
                className="w-3 h-3 rounded-[2px] rotate-45 -mt-1 shadow-sm"
                style={{ backgroundColor: 'var(--studio-playhead)' }}
              />
              <div
                className="w-0.5 flex-1"
                style={{ backgroundColor: 'var(--studio-playhead)' }}
              />
            </div>

            {/* Track Lanes */}
            {sequence.tracks.map((track) => {
              const rowHeight =
                track.kind === 'video' ? 'h-16' : track.kind === 'audio' ? 'h-12' : 'h-10';
              return (
                <div
                  key={track.id}
                  className={`${rowHeight} border-b relative`}
                  style={{
                    borderColor: 'var(--studio-outline-variant)',
                    opacity: track.hidden || track.muted ? 0.45 : 1,
                  }}
                >
                  {track.clips.map((clip) => renderClip(track, clip))}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
};

export default TimelinePanel;
