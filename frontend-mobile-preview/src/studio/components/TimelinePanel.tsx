/**
 * IMAGEX Studio Multi-Track Timeline Panel (Sprint 2 — Workstream 1)
 *
 * Features:
 * - Track Headers: S/M/L height, Mute, Solo, Lock, Hide, Auto-Sync Lock, Inline Rename
 * - Toolbar: Select (V), Razor (C), Ripple, Roll, Slip, Slide (U), Rate Stretch (R),
 *   Magnetic Snap (N), Markers (M), In/Out (I/O), Adjustment Layer (B-18), Undo/Redo
 * - Time Ruler with Markers & In/Out highlight range
 * - Dual-Frame HUD indicator for Roll & Slip edits
 * - Multi-Timeline / Nested Sequence tabs (`F17b`)
 * - Offline Media badges on clips
 * - Keyboard shortcuts: V, C, U, R, N, I, O, M, J, K, L, Space, Ctrl+Z, Ctrl+Shift+Z
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  ChevronLeft,
  Eye,
  EyeOff,
  Film,
  Flag,
  Gauge,
  Headphones,
  Layers,
  Link2,
  Lock,
  Magnet,
  MousePointer2,
  MoveHorizontal,
  Music,
  Pencil,
  Plus,
  Redo2,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Type,
  Undo2,
  Unlock,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  tStudio as tStudioS2,
  type StudioLanguage as S2StudioLanguage,
  type StudioTranslationKey as S2StudioTranslationKey,
} from '../../i18n/studioTranslations';
import {
  computeMagneticSnap,
  formatTimecode,
  generateStudioId,
  getActiveSequence,
  getSequenceDurationUs,
  US_PER_SEC,
  useTimelineStore,
  type TimelineStore,
  type TimelineTool,
} from '../store/timelineStore';
import type {
  StudioClipSpec,
  StudioTrackHeight,
  StudioTrackKind,
  StudioTrackSpec,
} from '../types/StudioProjectSpec';

export interface TimelinePanelProps {
  store: TimelineStore;
  lang?: S2StudioLanguage;
  compact?: boolean;
  className?: string;
}

const TRACK_HEIGHT_PX: Record<StudioTrackHeight, number> = {
  S: 44,
  M: 64,
  L: 88,
};

const NEXT_TRACK_HEIGHT: Record<StudioTrackHeight, StudioTrackHeight> = {
  S: 'M',
  M: 'L',
  L: 'S',
};

const HEADER_WIDTH_PX = 216;
const COMPACT_HEADER_WIDTH_PX = 148;

interface ClipDragState {
  mode: 'move' | 'roll' | 'slip' | 'slide' | 'rate_stretch';
  trackId: string;
  clipId: string;
  rightClipId?: string;
  startClientX: number;
  initialStartUs: number;
  initialDurationUs: number;
  initialSourceInUs: number;
  initialSourceOutUs: number;
}

function getClipTheme(clip: StudioClipSpec, trackKind: StudioTrackKind): string {
  if (clip.isOffline) {
    return 'bg-rose-950/85 border-rose-500/80 text-rose-100';
  }
  if (clip.clipKind === 'compound') {
    return 'bg-cyan-950/85 border-cyan-400/75 text-cyan-100';
  }
  if (clip.clipKind === 'adjustment' || trackKind === 'adjustment') {
    return 'bg-amber-950/80 border-amber-400/75 text-amber-100';
  }
  if (clip.clipKind === 'text' || trackKind === 'text') {
    return 'bg-violet-950/85 border-violet-400/75 text-violet-100';
  }
  if (trackKind === 'audio') {
    return 'bg-emerald-950/85 border-emerald-400/70 text-emerald-100';
  }
  return 'bg-indigo-950/85 border-indigo-400/75 text-indigo-100';
}

function TrackKindIcon({ kind }: { kind: StudioTrackKind }) {
  switch (kind) {
    case 'video':
      return <Film className="h-3.5 w-3.5 text-indigo-400 shrink-0" />;
    case 'audio':
      return <Music className="h-3.5 w-3.5 text-emerald-400 shrink-0" />;
    case 'text':
      return <Type className="h-3.5 w-3.5 text-violet-400 shrink-0" />;
    case 'adjustment':
      return <Sparkles className="h-3.5 w-3.5 text-amber-400 shrink-0" />;
  }
}

export const TimelinePanel: React.FC<TimelinePanelProps> = ({
  store,
  lang = 'pt-BR',
  compact = false,
  className = '',
}) => {
  const state = useTimelineStore(store);
  const sequence = getActiveSequence(state.spec);
  const fps = sequence.fps || 30;
  const headerWidthPx = compact ? COMPACT_HEADER_WIDTH_PX : HEADER_WIDTH_PX;

  const [renamingTrackId, setRenamingTrackId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [snapGuideUs, setSnapGuideUs] = useState<number | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<ClipDragState | null>(null);

  const t = useCallback(
    (key: S2StudioTranslationKey, params?: Record<string, string | number>) =>
      tStudioS2(lang, key, params),
    [lang],
  );

  const totalDurationUs = useMemo(
    () => Math.max(getSequenceDurationUs(sequence) + 6 * US_PER_SEC, 20 * US_PER_SEC),
    [sequence],
  );

  const pxPerUs = state.zoomPxPerSec / US_PER_SEC;
  const timelineWidthPx = Math.max(640, Math.ceil(totalDurationUs * pxPerUs));

  // Playback / J-K-L Shuttle RAF loop
  useEffect(() => {
    if (!state.isPlaying && state.shuttleRate === 0) return;
    const rate = state.shuttleRate !== 0 ? state.shuttleRate : 1;
    let lastTs = performance.now();
    let rafId = 0;

    const tick = (now: number) => {
      const dtSec = Math.min(0.1, (now - lastTs) / 1000);
      lastTs = now;
      const curr = store.getState().playheadUs;
      const next = Math.max(0, curr + Math.round(dtSec * US_PER_SEC * rate));
      if (rate < 0 && next === 0) {
        store.setPlayheadUs(0);
        store.setPlaying(false);
        return;
      }
      store.setPlayheadUs(next);
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [state.isPlaying, state.shuttleRate, store]);

  // Global keyboard shortcuts (V, C, U, R, N, I, O, M, J, K, L, Space, Ctrl+Z, Ctrl+Shift+Z)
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

      const key = e.key.toLowerCase();
      const mod = e.ctrlKey || e.metaKey;

      if (mod && key === 'z') {
        e.preventDefault();
        if (e.shiftKey) {
          store.redo();
        } else {
          store.undo();
        }
        return;
      }
      if (mod && key === 'y') {
        e.preventDefault();
        store.redo();
        return;
      }
      if (mod || e.altKey) return;

      switch (key) {
        case 'v':
          e.preventDefault();
          store.setActiveTool('select');
          break;
        case 'c':
          e.preventDefault();
          store.setActiveTool('razor');
          break;
        case 'u':
          e.preventDefault();
          store.setActiveTool('slide');
          break;
        case 'r':
          e.preventDefault();
          store.setActiveTool('rate_stretch');
          break;
        case 'n':
          e.preventDefault();
          store.toggleSnap();
          break;
        case 'i':
          e.preventDefault();
          store.setInPoint();
          break;
        case 'o':
          e.preventDefault();
          store.setOutPoint();
          break;
        case 'm':
          e.preventDefault();
          store.addMarkerAtPlayhead();
          break;
        case 'j':
          e.preventDefault();
          store.handleShuttleKey('j');
          break;
        case 'k':
          e.preventDefault();
          store.handleShuttleKey('k');
          break;
        case 'l':
          e.preventDefault();
          store.handleShuttleKey('l');
          break;
        case ' ':
          e.preventDefault();
          store.togglePlay();
          break;
        case 'delete':
        case 'backspace': {
          const cur = store.getState();
          if (cur.selectedTrackId && cur.selectedClipIds.length > 0) {
            e.preventDefault();
            store.dispatchOps(
              cur.selectedClipIds.map((clipId) => ({
                op: 'clip_ripple_delete',
                trackId: cur.selectedTrackId!,
                clipId,
                syncLockedTracks: true,
              })),
              'Ripple Delete',
            );
            store.selectClips([], cur.selectedTrackId);
          }
          break;
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [store]);

  // Ruler scrub handler
  const clientXToTimeUs = useCallback(
    (clientX: number): number => {
      const container = scrollContainerRef.current;
      if (!container) return 0;
      const rect = container.getBoundingClientRect();
      const xInTimeline =
        clientX - rect.left + container.scrollLeft - headerWidthPx;
      return Math.max(0, Math.round(xInTimeline / pxPerUs));
    },
    [headerWidthPx, pxPerUs],
  );

  const handleRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const rawUs = clientXToTimeUs(e.clientX);
    store.setPlayheadUs(rawUs);

    const onMove = (ev: PointerEvent) => {
      store.setPlayheadUs(clientXToTimeUs(ev.clientX));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // Clip interactions (Select/Move, Razor Split, Ripple Delete, Roll, Slip, Slide, Rate Stretch)
  const handleClipPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    track: StudioTrackSpec,
    clip: StudioClipSpec,
  ) => {
    e.stopPropagation();

    if (state.activeTool === 'razor') {
      const splitTimeUs = clientXToTimeUs(e.clientX);
      store.dispatchOps(
        [
          {
            op: 'clip_split',
            trackId: track.id,
            clipId: clip.id,
            splitTimeUs,
          },
        ],
        'Razor Split',
      );
      return;
    }

    if (state.activeTool === 'ripple') {
      store.dispatchOps(
        [
          {
            op: 'clip_ripple_delete',
            trackId: track.id,
            clipId: clip.id,
            syncLockedTracks: true,
          },
        ],
        'Ripple Delete',
      );
      store.selectClips([], track.id);
      return;
    }

    store.selectClips([clip.id], track.id);
    if (track.locked) return;

    const clipIdx = track.clips.findIndex((c) => c.id === clip.id);
    const rightClip = clipIdx >= 0 ? track.clips[clipIdx + 1] : undefined;

    const dragMode: ClipDragState['mode'] =
      state.activeTool === 'roll' && rightClip
        ? 'roll'
        : state.activeTool === 'slip'
          ? 'slip'
          : state.activeTool === 'slide'
            ? 'slide'
            : state.activeTool === 'rate_stretch'
              ? 'rate_stretch'
              : 'move';

    dragRef.current = {
      mode: dragMode,
      trackId: track.id,
      clipId: clip.id,
      rightClipId: rightClip?.id,
      startClientX: e.clientX,
      initialStartUs: clip.timelineStartUs,
      initialDurationUs: clip.durationUs,
      initialSourceInUs: clip.sourceInUs,
      initialSourceOutUs: clip.sourceOutUs,
    };

    if (dragMode === 'roll' && rightClip) {
      store.setDualFramePreview({
        mode: 'roll',
        trackId: track.id,
        leftClipId: clip.id,
        rightClipId: rightClip.id,
        frameAUs: clip.sourceOutUs,
        frameBUs: rightClip.sourceInUs,
        deltaUs: 0,
      });
    } else if (dragMode === 'slip') {
      store.setDualFramePreview({
        mode: 'slip',
        trackId: track.id,
        leftClipId: clip.id,
        frameAUs: clip.sourceInUs,
        frameBUs: clip.sourceOutUs,
        deltaUs: 0,
      });
    }

    const onPointerMove = (ev: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      const dxPx = ev.clientX - drag.startClientX;
      const deltaUs = Math.round(dxPx / pxPerUs);

      if (drag.mode === 'move') {
        const rawStart = Math.max(0, drag.initialStartUs + deltaUs);
        const curState = store.getState();
        const curSeq = getActiveSequence(curState.spec);
        let finalStart = rawStart;
        if (curState.snapEnabled) {
          const thresholdUs = Math.round(12 / pxPerUs);
          const snap = computeMagneticSnap(curSeq, rawStart, thresholdUs, {
            playheadUs: curState.playheadUs,
            excludeClipId: drag.clipId,
          });
          finalStart = snap.snappedUs;
          setSnapGuideUs(snap.didSnap ? snap.snapTargetUs : null);
        } else {
          setSnapGuideUs(null);
        }
        store.dispatchOps(
          [
            {
              op: 'clip_move',
              fromTrackId: drag.trackId,
              toTrackId: drag.trackId,
              clipId: drag.clipId,
              newTimelineStartUs: finalStart,
            },
          ],
          'Move Clip',
        );
        drag.startClientX = ev.clientX;
        drag.initialStartUs = finalStart;
      } else if (drag.mode === 'roll' && drag.rightClipId && Math.abs(deltaUs) > 15_000) {
        store.dispatchOps(
          [
            {
              op: 'clip_roll_edit',
              trackId: drag.trackId,
              leftClipId: drag.clipId,
              rightClipId: drag.rightClipId,
              deltaUs,
            },
          ],
          'Roll Edit',
        );
        store.setDualFramePreview({
          mode: 'roll',
          trackId: drag.trackId,
          leftClipId: drag.clipId,
          rightClipId: drag.rightClipId,
          frameAUs: Math.max(0, drag.initialSourceOutUs + deltaUs),
          frameBUs: Math.max(0, drag.initialSourceInUs + deltaUs),
          deltaUs,
        });
        drag.startClientX = ev.clientX;
      } else if (drag.mode === 'slip' && Math.abs(deltaUs) > 15_000) {
        store.dispatchOps(
          [
            {
              op: 'clip_slip_edit',
              trackId: drag.trackId,
              clipId: drag.clipId,
              deltaSourceUs: deltaUs,
            },
          ],
          'Slip Edit',
        );
        store.setDualFramePreview({
          mode: 'slip',
          trackId: drag.trackId,
          leftClipId: drag.clipId,
          frameAUs: Math.max(0, drag.initialSourceInUs + deltaUs),
          frameBUs: Math.max(0, drag.initialSourceOutUs + deltaUs),
          deltaUs,
        });
        drag.startClientX = ev.clientX;
      } else if (drag.mode === 'slide' && Math.abs(deltaUs) > 15_000) {
        store.dispatchOps(
          [
            {
              op: 'clip_slide_edit',
              trackId: drag.trackId,
              clipId: drag.clipId,
              deltaUs,
            },
          ],
          'Slide Edit',
        );
        drag.startClientX = ev.clientX;
      } else if (drag.mode === 'rate_stretch' && Math.abs(deltaUs) > 15_000) {
        const nextDur = Math.max(100_000, drag.initialDurationUs + deltaUs);
        store.dispatchOps(
          [
            {
              op: 'clip_rate_stretch',
              trackId: drag.trackId,
              clipId: drag.clipId,
              newDurationUs: nextDur,
              anchor: 'start',
            },
          ],
          'Rate Stretch',
        );
        drag.initialDurationUs = nextDur;
        drag.startClientX = ev.clientX;
      }
    };

    const onPointerUp = () => {
      dragRef.current = null;
      setSnapGuideUs(null);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
  };

  // Dual-Frame nudge buttons for Roll/Slip accessibility & touch precision
  const handleDualFrameNudge = (deltaUs: number) => {
    const df = state.dualFramePreview;
    if (!df) return;
    if (df.mode === 'roll' && df.rightClipId) {
      store.dispatchOps(
        [
          {
            op: 'clip_roll_edit',
            trackId: df.trackId,
            leftClipId: df.leftClipId,
            rightClipId: df.rightClipId,
            deltaUs,
          },
        ],
        'Roll Edit Nudge',
      );
      store.setDualFramePreview({
        ...df,
        frameAUs: Math.max(0, df.frameAUs + deltaUs),
        frameBUs: Math.max(0, df.frameBUs + deltaUs),
        deltaUs: df.deltaUs + deltaUs,
      });
    } else if (df.mode === 'slip') {
      store.dispatchOps(
        [
          {
            op: 'clip_slip_edit',
            trackId: df.trackId,
            clipId: df.leftClipId,
            deltaSourceUs: deltaUs,
          },
        ],
        'Slip Edit Nudge',
      );
      store.setDualFramePreview({
        ...df,
        frameAUs: Math.max(0, df.frameAUs + deltaUs),
        frameBUs: Math.max(0, df.frameBUs + deltaUs),
        deltaUs: df.deltaUs + deltaUs,
      });
    }
  };

  const commitTrackRename = (trackId: string) => {
    const trimmed = renameDraft.trim();
    if (trimmed) {
      store.dispatchOps(
        [{ op: 'track_update', trackId, patch: { name: trimmed } }],
        'Rename Track',
      );
    }
    setRenamingTrackId(null);
  };

  const handleCreateSequence = () => {
    const nowIso = new Date().toISOString();
    const nextIdx = state.spec.sequences.length + 1;
    store.dispatchOps(
      [
        {
          op: 'sequence_upsert',
          setActive: true,
          sequence: {
            id: generateStudioId('seq'),
            name: `Seq ${nextIdx}`,
            isMain: false,
            width: sequence.width,
            height: sequence.height,
            fps: sequence.fps,
            sampleRate: sequence.sampleRate,
            tracks: [
              {
                id: generateStudioId('trk_v'),
                name: 'V1',
                kind: 'video',
                height: 'M',
                locked: false,
                muted: false,
                solo: false,
                hidden: false,
                autoSyncLock: true,
                order: 0,
                clips: [],
              },
            ],
            markers: [],
            inOutRange: { inUs: null, outUs: null, enabled: false },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        },
      ],
      'Create Sequence',
    );
  };

  const toolButtons: Array<{
    id: TimelineTool;
    icon: React.ReactNode;
    title: string;
    badge?: string;
  }> = [
    {
      id: 'select',
      icon: <MousePointer2 className="h-3.5 w-3.5" />,
      title: t('studio.s2.timeline.tool.select'),
      badge: 'V',
    },
    {
      id: 'razor',
      icon: <Scissors className="h-3.5 w-3.5" />,
      title: t('studio.s2.timeline.tool.razor'),
      badge: 'C',
    },
    {
      id: 'ripple',
      icon: <Trash2 className="h-3.5 w-3.5" />,
      title: t('studio.s2.timeline.tool.ripple'),
    },
    {
      id: 'roll',
      icon: <ArrowLeftRight className="h-3.5 w-3.5" />,
      title: t('studio.s2.timeline.tool.roll'),
    },
    {
      id: 'slip',
      icon: <SlidersHorizontal className="h-3.5 w-3.5" />,
      title: t('studio.s2.timeline.tool.slip'),
    },
    {
      id: 'slide',
      icon: <MoveHorizontal className="h-3.5 w-3.5" />,
      title: t('studio.s2.timeline.tool.slide'),
      badge: 'U',
    },
    {
      id: 'rate_stretch',
      icon: <Gauge className="h-3.5 w-3.5" />,
      title: t('studio.s2.timeline.tool.rateStretch'),
      badge: 'R',
    },
  ];

  // Ruler tick marks (every 1s or 2s depending on zoom)
  const tickStepSec = state.zoomPxPerSec >= 60 ? 1 : 2;
  const totalSec = Math.ceil(totalDurationUs / US_PER_SEC);
  const ticks: number[] = [];
  for (let s = 0; s <= totalSec; s += tickStepSec) {
    ticks.push(s);
  }

  return (
    <div
      className={`flex flex-col bg-slate-950 border-t border-slate-800 text-slate-100 select-none ${className}`}
    >
      {/* Sequence Tabs Bar (Multi-Timeline / Nested Sequences F17b) */}
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 bg-slate-900/90 border-b border-slate-800 overflow-x-auto">
        <div className="flex items-center gap-1.5 min-w-0">
          {state.scopeCompoundId && (
            <button
              type="button"
              onClick={() => store.exitNestedSequence()}
              className="flex items-center gap-1 px-2 py-1 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 text-xs font-medium hover:bg-cyan-500/25 shrink-0"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              {t('studio.s2.sequence.backToMain')}
            </button>
          )}
          {state.spec.sequences.map((seq) => {
            const active = seq.id === sequence.id;
            return (
              <button
                key={seq.id}
                type="button"
                onClick={() =>
                  store.dispatchOps(
                    [{ op: 'sequence_set_active', sequenceId: seq.id }],
                    'Switch Sequence',
                  )
                }
                className={`flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium transition shrink-0 ${
                  active
                    ? 'bg-indigo-600/30 text-indigo-200 border border-indigo-500/50'
                    : 'bg-slate-800/70 text-slate-400 border border-transparent hover:text-slate-200 hover:bg-slate-800'
                }`}
              >
                <Layers className="h-3 w-3" />
                <span>
                  {!seq.isMain ? `${t('studio.s2.sequence.nestedPrefix')} ` : ''}
                  {seq.name}
                </span>
              </button>
            );
          })}
          <button
            type="button"
            onClick={handleCreateSequence}
            className="flex items-center gap-1 px-2 py-1 rounded text-xs text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition shrink-0"
            title={t('studio.s2.sequence.add')}
          >
            <Plus className="h-3.5 w-3.5" />
            {!compact && <span>{t('studio.s2.sequence.add')}</span>}
          </button>
        </div>

        {/* Timecode & Shuttle Indicator */}
        <div className="flex items-center gap-2 shrink-0">
          {state.shuttleRate !== 0 && (
            <span className="px-2 py-0.5 rounded bg-cyan-500/20 border border-cyan-400/40 text-cyan-300 text-[11px] font-mono">
              {t('studio.s2.timeline.shuttle', { rate: state.shuttleRate })}
            </span>
          )}
          <span className="font-mono text-xs px-2 py-0.5 rounded bg-slate-950 border border-slate-800 text-cyan-300">
            {formatTimecode(state.playheadUs, fps)}
          </span>
        </div>
      </div>

      {/* Main NLE Editing Toolbar */}
      <div
        className={`flex items-center justify-between gap-2 px-2.5 py-1.5 bg-slate-900/60 border-b border-slate-800 ${
          compact ? 'flex-nowrap overflow-x-auto' : 'flex-wrap'
        }`}
      >
        <div className={`flex items-center gap-1 ${compact ? 'flex-nowrap shrink-0' : 'flex-wrap'}`}>
          {toolButtons.map((tool) => {
            const active = state.activeTool === tool.id;
            return (
              <button
                key={tool.id}
                type="button"
                onClick={() => store.setActiveTool(tool.id)}
                title={tool.title}
                className={`flex items-center justify-center gap-1 ${compact ? 'min-w-[34px] min-h-[34px] px-2' : 'px-2 py-1'} rounded text-xs font-medium transition shrink-0 ${
                  active
                    ? 'bg-cyan-500/25 text-cyan-200 border border-cyan-400/60'
                    : 'bg-slate-800/70 text-slate-300 border border-slate-700/60 hover:bg-slate-800'
                }`}
              >
                {tool.icon}
                {!compact && tool.badge && (
                  <span className="text-[10px] opacity-75 font-mono">
                    {tool.badge}
                  </span>
                )}
              </button>
            );
          })}

          <div className="w-px h-5 bg-slate-800 mx-1" />

          {/* Magnetic Snap (N) */}
          <button
            type="button"
            onClick={() => store.toggleSnap()}
            title={
              state.snapEnabled
                ? t('studio.s2.timeline.snapOn')
                : t('studio.s2.timeline.snapOff')
            }
            className={`flex items-center gap-1 px-2 py-1 rounded text-xs transition ${
              state.snapEnabled
                ? 'bg-amber-500/20 text-amber-300 border border-amber-400/50'
                : 'bg-slate-800/70 text-slate-400 border border-slate-700/60 hover:text-slate-200'
            }`}
          >
            <Magnet className="h-3.5 w-3.5" />
            {!compact && <span className="text-[10px] font-mono">N</span>}
          </button>

          {/* Add Marker (M) */}
          <button
            type="button"
            onClick={() => store.addMarkerAtPlayhead()}
            title={t('studio.s2.timeline.addMarker')}
            className="flex items-center gap-1 px-2 py-1 rounded text-xs bg-slate-800/70 text-slate-300 border border-slate-700/60 hover:bg-slate-800"
          >
            <Flag className="h-3.5 w-3.5 text-cyan-400" />
            {!compact && <span className="text-[10px] font-mono">M</span>}
          </button>

          {/* In / Out Range (I / O) */}
          <button
            type="button"
            onClick={() => store.setInPoint()}
            title={t('studio.s2.timeline.setIn')}
            className="px-2 py-1 rounded text-xs font-mono bg-slate-800/70 text-slate-300 border border-slate-700/60 hover:bg-slate-800"
          >
            I
          </button>
          <button
            type="button"
            onClick={() => store.setOutPoint()}
            title={t('studio.s2.timeline.setOut')}
            className="px-2 py-1 rounded text-xs font-mono bg-slate-800/70 text-slate-300 border border-slate-700/60 hover:bg-slate-800"
          >
            O
          </button>
          {sequence.inOutRange.enabled && (
            <button
              type="button"
              onClick={() => store.clearInOutRange()}
              className="px-2 py-1 rounded text-[11px] bg-slate-800/70 text-slate-400 hover:text-slate-100 border border-slate-700/60"
            >
              {t('studio.s2.timeline.clearInOut')}
            </button>
          )}

          {/* Adjustment Layer (B-18) */}
          <button
            type="button"
            onClick={() => store.addAdjustmentLayerAtPlayhead()}
            title={t('studio.s2.timeline.addAdjustment')}
            className="flex items-center gap-1 px-2 py-1 rounded text-xs bg-amber-500/15 text-amber-300 border border-amber-500/40 hover:bg-amber-500/25"
          >
            <Sparkles className="h-3.5 w-3.5" />
            {!compact && <span>{t('studio.s2.timeline.addAdjustment')}</span>}
          </button>
        </div>

        {/* Right Toolbar: Undo/Redo + Zoom */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => store.undo()}
            disabled={!store.canUndo()}
            title={t('studio.s2.timeline.undo')}
            className="p-1.5 rounded bg-slate-800/70 text-slate-300 border border-slate-700/60 hover:bg-slate-800 disabled:opacity-35"
          >
            <Undo2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => store.redo()}
            disabled={!store.canRedo()}
            title={t('studio.s2.timeline.redo')}
            className="p-1.5 rounded bg-slate-800/70 text-slate-300 border border-slate-700/60 hover:bg-slate-800 disabled:opacity-35"
          >
            <Redo2 className="h-3.5 w-3.5" />
          </button>

          <div className="w-px h-5 bg-slate-800 mx-0.5" />

          <button
            type="button"
            onClick={() => store.setZoomPxPerSec(state.zoomPxPerSec - 20)}
            title={t('studio.s2.timeline.zoomOut')}
            className="p-1.5 rounded bg-slate-800/70 text-slate-300 border border-slate-700/60 hover:bg-slate-800"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <span className="text-[11px] font-mono text-slate-400 w-14 text-center">
            {t('studio.s2.timeline.zoomLabel', { px: state.zoomPxPerSec })}
          </span>
          <button
            type="button"
            onClick={() => store.setZoomPxPerSec(state.zoomPxPerSec + 20)}
            title={t('studio.s2.timeline.zoomIn')}
            className="p-1.5 rounded bg-slate-800/70 text-slate-300 border border-slate-700/60 hover:bg-slate-800"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Dual-Frame HUD Indicator (Roll / Slip Edit) */}
      {state.dualFramePreview && (
        <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-1.5 bg-cyan-950/50 border-b border-cyan-500/30 text-xs">
          <div className="flex items-center gap-2 font-medium text-cyan-200">
            <ArrowLeftRight className="h-3.5 w-3.5 text-cyan-400" />
            <span>
              {state.dualFramePreview.mode === 'roll'
                ? t('studio.s2.timeline.dualFrame.rollTitle')
                : t('studio.s2.timeline.dualFrame.slipTitle')}
            </span>
          </div>
          <div className="flex items-center gap-4 font-mono text-[11px]">
            <span className="text-slate-300">
              {t('studio.s2.timeline.dualFrame.frameA')}:{' '}
              <strong className="text-cyan-300">
                {formatTimecode(state.dualFramePreview.frameAUs, fps)}
              </strong>
            </span>
            <span className="text-slate-300">
              {t('studio.s2.timeline.dualFrame.frameB')}:{' '}
              <strong className="text-amber-300">
                {formatTimecode(state.dualFramePreview.frameBUs, fps)}
              </strong>
            </span>
            <span className="text-slate-400">
              {t('studio.s2.timeline.dualFrame.delta', {
                ms: Math.round(state.dualFramePreview.deltaUs / 1000),
              })}
            </span>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => handleDualFrameNudge(-250_000)}
              className="px-2 py-0.5 rounded bg-slate-800 text-slate-200 hover:bg-slate-700 font-mono text-[11px]"
            >
              {t('studio.s2.timeline.dualFrame.nudgeLeft')}
            </button>
            <button
              type="button"
              onClick={() => handleDualFrameNudge(250_000)}
              className="px-2 py-0.5 rounded bg-slate-800 text-slate-200 hover:bg-slate-700 font-mono text-[11px]"
            >
              {t('studio.s2.timeline.dualFrame.nudgeRight')}
            </button>
          </div>
        </div>
      )}

      {/* Error Banner (e.g. Sequence Cycle Error) */}
      {state.lastError && (
        <div className="flex items-center justify-between gap-2 px-3 py-1.5 bg-rose-950/70 border-b border-rose-500/40 text-xs text-rose-200">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 text-rose-400 shrink-0" />
            <span>{state.lastError}</span>
          </div>
          <button
            type="button"
            onClick={() => store.clearError()}
            className="text-rose-300 hover:text-white text-xs underline"
          >
            OK
          </button>
        </div>
      )}

      {/* Scrollable Timeline Canvas (Ruler + Tracks) */}
      <div
        ref={scrollContainerRef}
        className="relative flex-1 overflow-auto min-h-[200px]"
      >
        <div
          className="relative"
          style={{ width: `${headerWidthPx + timelineWidthPx}px` }}
        >
          {/* Sticky Ruler Row */}
          <div className="sticky top-0 z-40 flex bg-slate-900 border-b border-slate-800">
            {/* Corner Add-Track Controls */}
            <div
              style={{ width: `${headerWidthPx}px` }}
              className="sticky left-0 z-50 flex items-center gap-1 px-2 py-1.5 bg-slate-900 border-r border-slate-800 shrink-0 shadow-[4px_0_12px_rgba(0,0,0,0.4)]"
            >
              <button
                type="button"
                onClick={() => store.addTrack('video')}
                className="px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300 hover:bg-indigo-500/25 text-[10px] font-medium"
              >
                {t('studio.s2.track.addVideo')}
              </button>
              <button
                type="button"
                onClick={() => store.addTrack('audio')}
                className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25 text-[10px] font-medium"
              >
                {t('studio.s2.track.addAudio')}
              </button>
              {!compact && (
                <button
                  type="button"
                  onClick={() => store.addTrack('text')}
                  className="px-1.5 py-0.5 rounded bg-violet-500/15 text-violet-300 hover:bg-violet-500/25 text-[10px] font-medium"
                >
                  {t('studio.s2.track.addText')}
                </button>
              )}
            </div>

            {/* Time Ruler */}
            <div
              onPointerDown={handleRulerPointerDown}
              style={{ width: `${timelineWidthPx}px` }}
              className="relative h-8 cursor-ew-resize bg-slate-900/95"
            >
              {/* In/Out Highlight Band */}
              {sequence.inOutRange.enabled &&
                sequence.inOutRange.inUs !== null &&
                sequence.inOutRange.outUs !== null && (
                  <div
                    className="absolute top-0 bottom-0 bg-cyan-500/20 border-x-2 border-cyan-400 pointer-events-none"
                    style={{
                      left: `${sequence.inOutRange.inUs * pxPerUs}px`,
                      width: `${Math.max(
                        4,
                        (sequence.inOutRange.outUs - sequence.inOutRange.inUs) *
                          pxPerUs,
                      )}px`,
                    }}
                  />
                )}

              {/* Second Tick Marks */}
              {ticks.map((sec) => (
                <div
                  key={sec}
                  className="absolute top-0 bottom-0 border-l border-slate-700/70 pl-1 text-[10px] font-mono text-slate-400 pointer-events-none"
                  style={{ left: `${sec * state.zoomPxPerSec}px` }}
                >
                  {sec}s
                </div>
              ))}

              {/* Timeline Markers (M) */}
              {sequence.markers.map((marker) => (
                <button
                  key={marker.id}
                  type="button"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    store.setPlayheadUs(marker.timeUs);
                  }}
                  onDoubleClick={(ev) => {
                    ev.stopPropagation();
                    store.dispatchOps(
                      [{ op: 'marker_remove', markerId: marker.id }],
                      'Remove Marker',
                    );
                  }}
                  title={`${marker.label} (${formatTimecode(marker.timeUs, fps)})`}
                  style={{
                    left: `${marker.timeUs * pxPerUs}px`,
                    backgroundColor: marker.color,
                  }}
                  className="absolute bottom-0.5 -translate-x-1/2 px-1 py-0.5 rounded-t text-[9px] font-bold text-slate-950 shadow hover:brightness-110"
                >
                  {marker.label}
                </button>
              ))}
            </div>
          </div>

          {/* Tracks List */}
          <div className="relative">
            {sequence.tracks.map((track) => {
              const rowHeightPx = TRACK_HEIGHT_PX[track.height];
              return (
                <div
                  key={track.id}
                  style={{ height: `${rowHeightPx}px` }}
                  className={`flex border-b border-slate-800/90 ${
                    track.hidden ? 'opacity-45' : ''
                  }`}
                >
                  {/* Sticky Track Header */}
                  <div
                    style={{ width: `${headerWidthPx}px` }}
                    className="sticky left-0 z-30 flex flex-col justify-center gap-1 px-2 py-1 bg-slate-900 border-r border-slate-800 shrink-0 shadow-[4px_0_12px_rgba(0,0,0,0.45)]"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <TrackKindIcon kind={track.kind} />
                        {renamingTrackId === track.id ? (
                          <input
                            type="text"
                            value={renameDraft}
                            autoFocus
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onBlur={() => commitTrackRename(track.id)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') commitTrackRename(track.id);
                              if (e.key === 'Escape') setRenamingTrackId(null);
                            }}
                            className="w-24 px-1 py-0.5 text-xs bg-slate-950 border border-cyan-500 rounded text-slate-100 outline-none"
                          />
                        ) : (
                          <span
                            onDoubleClick={() => {
                              setRenamingTrackId(track.id);
                              setRenameDraft(track.name);
                            }}
                            className="text-xs font-medium text-slate-200 truncate cursor-text"
                            title={track.name}
                          >
                            {track.name}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            setRenamingTrackId(track.id);
                            setRenameDraft(track.name);
                          }}
                          title={t('studio.s2.track.rename')}
                          className="p-0.5 rounded text-slate-500 hover:text-slate-200"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            store.dispatchOps(
                              [
                                {
                                  op: 'track_update',
                                  trackId: track.id,
                                  patch: {
                                    height: NEXT_TRACK_HEIGHT[track.height],
                                  },
                                },
                              ],
                              'Resize Track',
                            )
                          }
                          title={t('studio.s2.track.height', {
                            size: track.height,
                          })}
                          className="px-1 py-0.5 rounded bg-slate-800 text-[10px] font-mono text-slate-300 hover:bg-slate-700"
                        >
                          {track.height}
                        </button>
                      </div>
                    </div>

                    {/* Track Controls: Mute, Solo, Lock, Hide, Auto-Sync Lock */}
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() =>
                          store.dispatchOps(
                            [
                              {
                                op: 'track_update',
                                trackId: track.id,
                                patch: { muted: !track.muted },
                              },
                            ],
                            'Toggle Mute',
                          )
                        }
                        title={t('studio.s2.track.mute')}
                        className={`p-1 rounded text-[10px] ${
                          track.muted
                            ? 'bg-rose-500/25 text-rose-300'
                            : 'bg-slate-800/70 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {track.muted ? (
                          <VolumeX className="h-3 w-3" />
                        ) : (
                          <Volume2 className="h-3 w-3" />
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          store.dispatchOps(
                            [
                              {
                                op: 'track_update',
                                trackId: track.id,
                                patch: { solo: !track.solo },
                              },
                            ],
                            'Toggle Solo',
                          )
                        }
                        title={t('studio.s2.track.solo')}
                        className={`p-1 rounded text-[10px] ${
                          track.solo
                            ? 'bg-amber-500/25 text-amber-300'
                            : 'bg-slate-800/70 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        <Headphones className="h-3 w-3" />
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          store.dispatchOps(
                            [
                              {
                                op: 'track_update',
                                trackId: track.id,
                                patch: { locked: !track.locked },
                              },
                            ],
                            'Toggle Lock',
                          )
                        }
                        title={t('studio.s2.track.lock')}
                        className={`p-1 rounded text-[10px] ${
                          track.locked
                            ? 'bg-amber-500/25 text-amber-300'
                            : 'bg-slate-800/70 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {track.locked ? (
                          <Lock className="h-3 w-3" />
                        ) : (
                          <Unlock className="h-3 w-3" />
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          store.dispatchOps(
                            [
                              {
                                op: 'track_update',
                                trackId: track.id,
                                patch: { hidden: !track.hidden },
                              },
                            ],
                            'Toggle Hide',
                          )
                        }
                        title={t('studio.s2.track.hide')}
                        className={`p-1 rounded text-[10px] ${
                          track.hidden
                            ? 'bg-slate-700 text-slate-200'
                            : 'bg-slate-800/70 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {track.hidden ? (
                          <EyeOff className="h-3 w-3" />
                        ) : (
                          <Eye className="h-3 w-3" />
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          store.dispatchOps(
                            [
                              {
                                op: 'track_update',
                                trackId: track.id,
                                patch: { autoSyncLock: !track.autoSyncLock },
                              },
                            ],
                            'Toggle Auto-Sync Lock',
                          )
                        }
                        title={t('studio.s2.track.syncLock')}
                        className={`p-1 rounded text-[10px] ${
                          track.autoSyncLock
                            ? 'bg-cyan-500/25 text-cyan-300'
                            : 'bg-slate-800/70 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        <Link2 className="h-3 w-3" />
                      </button>

                      {sequence.tracks.length > 1 && (
                        <button
                          type="button"
                          onClick={() =>
                            store.dispatchOps(
                              [{ op: 'track_remove', trackId: track.id }],
                              'Remove Track',
                            )
                          }
                          title={t('studio.s2.track.delete')}
                          className="ml-auto p-1 rounded text-slate-500 hover:text-rose-400"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Track Lane */}
                  <div
                    style={{ width: `${timelineWidthPx}px` }}
                    className="relative z-0 overflow-hidden bg-slate-950/90"
                    onClick={() => store.selectClips([], track.id)}
                  >
                    {track.clips.map((clip) => {
                      const leftPx = clip.timelineStartUs * pxPerUs;
                      const widthPx = Math.max(24, clip.durationUs * pxPerUs);
                      const isSelected = state.selectedClipIds.includes(clip.id);

                      return (
                        <div
                          key={clip.id}
                          onPointerDown={(ev) =>
                            handleClipPointerDown(ev, track, clip)
                          }
                          onDoubleClick={(ev) => {
                            ev.stopPropagation();
                            if (
                              clip.clipKind === 'compound' &&
                              clip.nestedSequenceId
                            ) {
                              store.enterNestedSequence(clip.nestedSequenceId);
                            }
                          }}
                          style={{
                            left: `${leftPx}px`,
                            width: `${widthPx}px`,
                          }}
                          className={`absolute top-1 bottom-1 rounded-md border px-2 py-1 overflow-hidden transition-shadow ${getClipTheme(
                            clip,
                            track.kind,
                          )} ${
                            isSelected
                              ? 'ring-2 ring-cyan-400 shadow-lg shadow-cyan-500/20 z-[5]'
                              : 'hover:brightness-110 z-[1]'
                          } ${
                            state.activeTool === 'razor'
                              ? 'cursor-crosshair'
                              : track.locked
                                ? 'cursor-not-allowed opacity-70'
                                : 'cursor-grab active:cursor-grabbing'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1 text-[11px] font-medium truncate">
                            <span className="truncate">{clip.name}</span>
                            <div className="flex items-center gap-1 shrink-0">
                              {clip.speed !== 1 && (
                                <span className="px-1 py-0.2 rounded bg-black/40 text-[9px] font-mono">
                                  {t('studio.s2.clip.speedBadge', {
                                    speed: Number(clip.speed.toFixed(2)),
                                  })}
                                </span>
                              )}
                              {clip.clipKind === 'compound' && (
                                <span className="px-1 rounded bg-cyan-500/30 text-cyan-200 text-[9px] font-bold">
                                  {t('studio.s2.clip.nestedBadge')}
                                </span>
                              )}
                              {clip.clipKind === 'adjustment' && (
                                <span className="px-1 rounded bg-amber-500/30 text-amber-200 text-[9px] font-bold">
                                  {t('studio.s2.clip.adjustmentBadge')}
                                </span>
                              )}
                              {clip.isOffline && (
                                <span className="flex items-center gap-0.5 px-1 rounded bg-rose-600 text-white text-[9px] font-bold">
                                  <AlertTriangle className="h-2.5 w-2.5" />
                                  {t('studio.s2.clip.offlineBadge')}
                                </span>
                              )}
                            </div>
                          </div>
                          {rowHeightPx >= 64 && (
                            <div className="mt-1 text-[10px] opacity-70 font-mono truncate">
                              {formatTimecode(clip.timelineStartUs, fps)} ·{' '}
                              {(clip.durationUs / US_PER_SEC).toFixed(2)}s
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}

            {/* Magnetic Snap Vertical Guide */}
            {snapGuideUs !== null && (
              <div
                className="absolute top-0 bottom-0 w-px bg-amber-400 pointer-events-none z-20"
                style={{ left: `${headerWidthPx + snapGuideUs * pxPerUs}px` }}
              />
            )}

            {/* Playhead Needle */}
            <div
              className="absolute top-0 bottom-0 w-0.5 bg-cyan-400 pointer-events-none z-30 shadow-[0_0_8px_rgba(34,211,238,0.8)]"
              style={{
                left: `${headerWidthPx + state.playheadUs * pxPerUs}px`,
              }}
            />
          </div>
        </div>
      </div>
    </div>
  );
};
