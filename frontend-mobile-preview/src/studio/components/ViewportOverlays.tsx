import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  Columns2,
  Grid,
  Plus,
  Ruler,
  SlidersHorizontal,
  X,
  Shield,
  SplitSquareHorizontal,
  Trash2,
} from 'lucide-react';
import {
  tS3ColorScopes,
  type S3ColorScopesLanguage,
  type S3ColorScopesTranslationKey,
} from '../../i18n/studio_fragments/s3_color_scopes';
import {
  type SafeZoneAspectPreset,
  type SocialSafeOverlayPreset,
  type ViewportGuide,
  type ViewportOverlaysConfig,
  type WipeComparisonMode,
} from '../types/colorGradingTypes';

export interface ViewportOverlaysProps {
  lang?: S3ColorScopesLanguage;
  config: ViewportOverlaysConfig;
  onChange: (next: ViewportOverlaysConfig) => void;
  /** Viewport content dimensions in pixels (used for px ruler ticks). */
  contentWidth?: number;
  contentHeight?: number;
  /** Optional toggle to render the compact overlay control bar. */
  showToolbar?: boolean;
  className?: string;
}

const ASPECT_RATIO_VALUE: Record<Exclude<SafeZoneAspectPreset, 'none'>, number> = {
  '16:9': 16 / 9,
  '1:1': 1,
  '4:5': 4 / 5,
  '9:16': 9 / 16,
};

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export const ViewportOverlays: React.FC<ViewportOverlaysProps> = ({
  lang = 'pt-BR',
  config,
  onChange,
  contentWidth = 1920,
  contentHeight = 1080,
  showToolbar = true,
  className = '',
}) => {
  const t = useCallback(
    (key: S3ColorScopesTranslationKey, params?: Record<string, string | number>) =>
      tS3ColorScopes(lang, key, params),
    [lang]
  );

  const stageRef = useRef<HTMLDivElement | null>(null);
  const [draggingGuideId, setDraggingGuideId] = useState<string | null>(null);
  const [draggingWipe, setDraggingWipe] = useState(false);
  const [toolbarOpen, setToolbarOpen] = useState(false);
  const hasActiveOverlay =
    config.showRulers ||
    config.guides.length > 0 ||
    config.safeZonePreset !== 'none' ||
    config.socialOverlay !== 'none' ||
    config.wipe.mode !== 'off' ||
    config.zebra.enabled;

  const addGuide = useCallback(
    (orientation: 'horizontal' | 'vertical', positionPct = 50) => {
      const id = `g_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const nextGuide: ViewportGuide = {
        id,
        orientation,
        positionPct: clamp(positionPct, 1, 99),
      };
      onChange({
        ...config,
        showGuides: true,
        guides: [...config.guides, nextGuide],
      });
      return id;
    },
    [config, onChange]
  );

  const removeGuide = useCallback(
    (id: string) => {
      onChange({
        ...config,
        guides: config.guides.filter((g) => g.id !== id),
      });
    },
    [config, onChange]
  );

  const updateGuidePosition = useCallback(
    (id: string, clientX: number, clientY: number) => {
      const stage = stageRef.current;
      if (!stage) return;
      const rect = stage.getBoundingClientRect();
      const target = config.guides.find((g) => g.id === id);
      if (!target || target.locked) return;
      const rawPct =
        target.orientation === 'horizontal'
          ? ((clientY - rect.top) / Math.max(1, rect.height)) * 100
          : ((clientX - rect.left) / Math.max(1, rect.width)) * 100;

      // Snap near 50% center if snapToGuides enabled
      let snapped = clamp(rawPct, 0, 100);
      if (config.snapToGuides && Math.abs(snapped - 50) < 1.2) {
        snapped = 50;
      }
      onChange({
        ...config,
        guides: config.guides.map((g) =>
          g.id === id ? { ...g, positionPct: Number(snapped.toFixed(2)) } : g
        ),
      });
    },
    [config, onChange]
  );

  const updateWipeFromPointer = useCallback(
    (clientX: number, clientY: number) => {
      const stage = stageRef.current;
      if (!stage) return;
      const rect = stage.getBoundingClientRect();
      const pos =
        config.wipe.mode === 'horizontal'
          ? clamp((clientY - rect.top) / Math.max(1, rect.height), 0.02, 0.98)
          : clamp((clientX - rect.left) / Math.max(1, rect.width), 0.02, 0.98);
      onChange({
        ...config,
        wipe: {
          ...config.wipe,
          position: Number(pos.toFixed(4)),
        },
      });
    },
    [config, onChange]
  );

  // Compute aspect-fit safe zone box in percentages of container
  const safeBoxStyle = useMemo<React.CSSProperties | null>(() => {
    if (config.safeZonePreset === 'none') return null;
    const containerAspect = contentWidth / Math.max(1, contentHeight);
    const targetAspect = ASPECT_RATIO_VALUE[config.safeZonePreset];
    let boxW = 100;
    let boxH = 100;
    if (targetAspect > containerAspect) {
      boxH = (containerAspect / targetAspect) * 100;
    } else if (targetAspect < containerAspect) {
      boxW = (targetAspect / containerAspect) * 100;
    }
    return {
      width: `${boxW.toFixed(2)}%`,
      height: `${boxH.toFixed(2)}%`,
      left: `${((100 - boxW) / 2).toFixed(2)}%`,
      top: `${((100 - boxH) / 2).toFixed(2)}%`,
    };
  }, [config.safeZonePreset, contentHeight, contentWidth]);

  const effectiveWipePos =
    config.wipe.mode === 'split_50_50' ? 0.5 : clamp(config.wipe.position, 0, 1);

  const rulerTicks = useMemo(() => [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100], []);

  const leftLabel = config.wipe.swapSides
    ? t('studio.overlays.wipeGraded')
    : t('studio.overlays.wipeOriginal');
  const rightLabel = config.wipe.swapSides
    ? t('studio.overlays.wipeOriginal')
    : t('studio.overlays.wipeGraded');

  return (
    <div
      className={`pointer-events-none absolute inset-0 overflow-hidden select-none ${className}`}
      aria-label={t('studio.overlays.toolbarLabel')}
    >
      {/* Interactive Stage Container */}
      <div ref={stageRef} className="relative w-full h-full">
        {/* Safe Zones (B-13) */}
        {safeBoxStyle && (
          <div
            className="absolute border border-amber-400/75 pointer-events-none"
            style={safeBoxStyle}
          >
            {/* Action Safe 90% */}
            {config.showActionSafe && (
              <div
                className="absolute border border-dashed border-cyan-400/75"
                style={{ inset: '5%' }}
              >
                <span className="absolute top-1 left-1.5 px-1 py-0.5 rounded bg-black/65 text-[9px] font-mono text-cyan-300">
                  {t('studio.overlays.actionSafe')}
                </span>
              </div>
            )}
            {/* Title Safe 80% */}
            {config.showTitleSafe && (
              <div
                className="absolute border border-dashed border-emerald-400/80"
                style={{ inset: '10%' }}
              >
                <span className="absolute bottom-1 left-1.5 px-1 py-0.5 rounded bg-black/65 text-[9px] font-mono text-emerald-300">
                  {t('studio.overlays.titleSafe')}
                </span>
              </div>
            )}
          </div>
        )}

        {/* Social UI Safe Zones (Reels / TikTok / Shorts) */}
        {config.socialOverlay !== 'none' && (
          <div className="absolute inset-0 pointer-events-none">
            {/* Top header danger zone */}
            <div className="absolute top-0 left-0 right-0 h-[12%] bg-rose-500/15 border-b border-dashed border-rose-400/60 flex items-center justify-center">
              <span className="text-[10px] font-medium text-rose-200 bg-black/60 px-1.5 py-0.5 rounded">
                {t('studio.overlays.socialDangerTop')}
              </span>
            </div>
            {/* Right action rail (like/comment/share) */}
            <div className="absolute top-[38%] bottom-[22%] right-0 w-[15%] bg-rose-500/15 border-l border-dashed border-rose-400/60 flex items-center justify-center">
              <span className="text-[9px] font-medium text-rose-200 bg-black/60 px-1 py-0.5 rounded -rotate-90 whitespace-nowrap">
                {t('studio.overlays.socialDangerRight')}
              </span>
            </div>
            {/* Bottom caption & audio bar */}
            <div className="absolute bottom-0 left-0 right-0 h-[22%] bg-rose-500/18 border-t border-dashed border-rose-400/60 flex items-center justify-center">
              <span className="text-[10px] font-medium text-rose-200 bg-black/65 px-2 py-0.5 rounded">
                {t('studio.overlays.socialDangerBottom', {
                  platform:
                    config.socialOverlay === 'reels'
                      ? t('studio.overlays.socialReels')
                      : config.socialOverlay === 'tiktok'
                        ? t('studio.overlays.socialTikTok')
                        : t('studio.overlays.socialShorts'),
                })}
              </span>
            </div>
          </div>
        )}

        {/* Rulers (B-13) — drag from ruler to spawn a guide */}
        {config.showRulers && (
          <>
            {/* Top horizontal ruler */}
            <div
              onPointerDown={(e) => {
                const stage = stageRef.current;
                if (!stage) return;
                const rect = stage.getBoundingClientRect();
                const pct = clamp(((e.clientY - rect.top) / Math.max(1, rect.height)) * 100, 2, 98);
                const newId = addGuide('horizontal', pct);
                setDraggingGuideId(newId);
              }}
              title={t('studio.overlays.guideDragHint')}
              className="pointer-events-auto absolute top-0 left-5 right-0 h-5 bg-zinc-950/90 border-b border-zinc-700/80 cursor-ns-resize flex items-end"
            >
              {rulerTicks.map((pct) => (
                <div
                  key={pct}
                  className="absolute bottom-0 border-l border-zinc-500/70 h-2.5"
                  style={{ left: `${pct}%` }}
                >
                  <span className="absolute -top-2.5 left-0.5 text-[8px] font-mono text-zinc-400">
                    {config.rulerUnit === 'px'
                      ? Math.round((pct / 100) * contentWidth)
                      : `${pct}%`}
                  </span>
                </div>
              ))}
            </div>

            {/* Left vertical ruler */}
            <div
              onPointerDown={(e) => {
                const stage = stageRef.current;
                if (!stage) return;
                const rect = stage.getBoundingClientRect();
                const pct = clamp(((e.clientX - rect.left) / Math.max(1, rect.width)) * 100, 2, 98);
                const newId = addGuide('vertical', pct);
                setDraggingGuideId(newId);
              }}
              title={t('studio.overlays.guideDragHint')}
              className="pointer-events-auto absolute top-5 left-0 bottom-0 w-5 bg-zinc-950/90 border-r border-zinc-700/80 cursor-ew-resize"
            >
              {rulerTicks.map((pct) => (
                <div
                  key={pct}
                  className="absolute right-0 border-t border-zinc-500/70 w-2.5"
                  style={{ top: `${pct}%` }}
                >
                  <span className="absolute left-0.5 top-0.5 text-[8px] font-mono text-zinc-400">
                    {config.rulerUnit === 'px'
                      ? Math.round((pct / 100) * contentHeight)
                      : `${pct}`}
                  </span>
                </div>
              ))}
            </div>
            <div className="absolute top-0 left-0 w-5 h-5 bg-zinc-900 border-r border-b border-zinc-700/80" />
          </>
        )}

        {/* Draggable Guides (B-13) */}
        {config.showGuides &&
          config.guides.map((guide) => {
            const isHorizontal = guide.orientation === 'horizontal';
            const isActive = draggingGuideId === guide.id;
            return (
              <div
                key={guide.id}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  setDraggingGuideId(guide.id);
                  e.currentTarget.setPointerCapture(e.pointerId);
                }}
                onPointerMove={(e) => {
                  if (draggingGuideId !== guide.id) return;
                  updateGuidePosition(guide.id, e.clientX, e.clientY);
                }}
                onPointerUp={(e) => {
                  if (draggingGuideId === guide.id) {
                    setDraggingGuideId(null);
                  }
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                }}
                onDoubleClick={() => removeGuide(guide.id)}
                style={
                  isHorizontal
                    ? { top: `${guide.positionPct}%`, left: 0, right: 0 }
                    : { left: `${guide.positionPct}%`, top: 0, bottom: 0 }
                }
                className={`pointer-events-auto absolute z-20 ${
                  isHorizontal
                    ? 'h-3 -mt-1.5 cursor-ns-resize flex items-center'
                    : 'w-3 -ml-1.5 cursor-ew-resize flex justify-center'
                }`}
              >
                <div
                  className={`${
                    isHorizontal ? 'w-full h-px' : 'h-full w-px'
                  } ${isActive ? 'bg-amber-300 shadow-[0_0_6px_rgba(251,191,36,0.9)]' : 'bg-cyan-400/90'}`}
                />
                {isActive && (
                  <span className="absolute left-2 top-2 px-1.5 py-0.5 rounded bg-zinc-950/90 border border-amber-400/60 text-[10px] font-mono text-amber-200 pointer-events-none">
                    {guide.positionPct.toFixed(1)}%
                  </span>
                )}
              </div>
            );
          })}

        {/* Before / After Wipe Divider (B-14) */}
        {config.wipe.mode !== 'off' && (
          <>
            {config.wipe.showLabels !== false && (
              <>
                <span className="absolute top-7 left-7 z-20 px-2 py-0.5 rounded bg-black/70 border border-zinc-700/80 text-[10px] font-semibold text-zinc-200">
                  {leftLabel}
                </span>
                <span className="absolute top-7 right-3 z-20 px-2 py-0.5 rounded bg-cyan-950/80 border border-cyan-500/40 text-[10px] font-semibold text-cyan-200">
                  {rightLabel}
                </span>
              </>
            )}

            <div
              role="slider"
              aria-label={t('studio.overlays.wipeHandleAria', {
                percent: Math.round(effectiveWipePos * 100),
              })}
              aria-valuemin={2}
              aria-valuemax={98}
              aria-valuenow={Math.round(effectiveWipePos * 100)}
              tabIndex={config.wipe.mode === 'split_50_50' ? -1 : 0}
              onPointerDown={(e) => {
                if (config.wipe.mode === 'split_50_50') return;
                e.stopPropagation();
                setDraggingWipe(true);
                e.currentTarget.setPointerCapture(e.pointerId);
                updateWipeFromPointer(e.clientX, e.clientY);
              }}
              onPointerMove={(e) => {
                if (!draggingWipe) return;
                updateWipeFromPointer(e.clientX, e.clientY);
              }}
              onPointerUp={(e) => {
                setDraggingWipe(false);
                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                }
              }}
              style={
                config.wipe.mode === 'horizontal'
                  ? { top: `${effectiveWipePos * 100}%`, left: 0, right: 0 }
                  : { left: `${effectiveWipePos * 100}%`, top: 0, bottom: 0 }
              }
              className={`pointer-events-auto absolute z-30 flex items-center justify-center ${
                config.wipe.mode === 'horizontal'
                  ? 'h-5 -mt-2.5 cursor-ns-resize'
                  : config.wipe.mode === 'split_50_50'
                    ? 'w-1 -ml-0.5 cursor-default'
                    : 'w-5 -ml-2.5 cursor-ew-resize'
              }`}
            >
              <div
                className={`${
                  config.wipe.mode === 'horizontal' ? 'w-full h-0.5' : 'h-full w-0.5'
                } bg-white shadow-[0_0_8px_rgba(0,0,0,0.85)]`}
              />
              {config.wipe.mode !== 'split_50_50' && (
                <div className="absolute w-7 h-7 rounded-full bg-zinc-950/90 border-2 border-white text-white flex items-center justify-center shadow-lg">
                  <ArrowLeftRight
                    className={`w-3.5 h-3.5 ${
                      config.wipe.mode === 'horizontal' ? 'rotate-90' : ''
                    }`}
                  />
                </div>
              )}
            </div>
          </>
        )}

        {/* Active Zebra Badge */}
        {config.zebra.enabled && (
          <div className="absolute bottom-12 right-3 z-20 px-2 py-0.5 rounded bg-amber-500/20 border border-amber-400/60 text-[10px] font-mono text-amber-200">
            {t('studio.overlays.zebraBadge', {
              percent: Math.round(config.zebra.thresholdPct),
            })}
          </div>
        )}
      </div>

      {/* Progressive-Disclosure Overlays Toggle & Popover (never obstructs preview/transport) */}
      {showToolbar && (
        <div className="pointer-events-auto absolute top-12 right-3 z-30 flex flex-col items-end gap-1.5">
          <button
            type="button"
            onClick={() => setToolbarOpen((v) => !v)}
            aria-expanded={toolbarOpen}
            aria-label={t('studio.overlays.rulers')}
            title={t('studio.overlays.rulers')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border backdrop-blur-md text-[11px] font-medium shadow-md transition ${
              toolbarOpen || hasActiveOverlay
                ? 'bg-cyan-950/90 border-cyan-500/50 text-cyan-200'
                : 'bg-zinc-950/80 border-zinc-700/80 text-zinc-200 hover:bg-zinc-900'
            }`}
          >
            {toolbarOpen ? (
              <X className="w-3.5 h-3.5" />
            ) : (
              <SlidersHorizontal className="w-3.5 h-3.5" />
            )}
            <span>Overlays</span>
            {hasActiveOverlay && (
              <span className="w-1.5 h-1.5 rounded-full bg-cyan-400" />
            )}
          </button>

          {toolbarOpen && (
            <div className="flex flex-wrap items-center gap-1.5 p-2 rounded-xl bg-zinc-950/95 border border-zinc-800 backdrop-blur-md shadow-2xl text-[11px] max-w-[min(340px,calc(100vw-2rem))]">
          <button
            type="button"
            onClick={() => onChange({ ...config, showRulers: !config.showRulers })}
            className={`px-2 py-1 rounded-lg flex items-center gap-1 transition-colors ${
              config.showRulers
                ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/40'
                : 'text-zinc-300 hover:bg-zinc-800 border border-transparent'
            }`}
          >
            <Ruler className="w-3 h-3" />
            <span>{t('studio.overlays.rulers')}</span>
          </button>

          <button
            type="button"
            onClick={() => addGuide('horizontal', 50)}
            className="px-2 py-1 rounded-lg text-zinc-300 hover:bg-zinc-800 flex items-center gap-0.5"
          >
            <span>{t('studio.overlays.addGuideH')}</span>
          </button>

          <button
            type="button"
            onClick={() => addGuide('vertical', 50)}
            className="px-2 py-1 rounded-lg text-zinc-300 hover:bg-zinc-800 flex items-center gap-0.5"
          >
            <span>{t('studio.overlays.addGuideV')}</span>
          </button>

          {config.guides.length > 0 && (
            <button
              type="button"
              onClick={() => onChange({ ...config, guides: [] })}
              className="px-2 py-1 rounded-lg text-rose-300 hover:bg-rose-500/15 flex items-center gap-1"
            >
              <Trash2 className="w-3 h-3" />
              <span>{t('studio.overlays.clearGuides', { count: config.guides.length })}</span>
            </button>
          )}

          {/* Safe Zone Aspect Select */}
          <div className="flex items-center gap-1 pl-1 border-l border-zinc-800">
            <Shield className="w-3 h-3 text-amber-400" />
            <select
              aria-label={t('studio.overlays.safeZones')}
              value={config.safeZonePreset}
              onChange={(e) =>
                onChange({
                  ...config,
                  safeZonePreset: e.target.value as SafeZoneAspectPreset,
                })
              }
              className="bg-zinc-900 border border-zinc-700 rounded px-1.5 py-0.5 text-[11px] text-zinc-200"
            >
              <option value="none">{t('studio.overlays.safeZoneNone')}</option>
              <option value="16:9">16:9</option>
              <option value="1:1">1:1</option>
              <option value="4:5">4:5</option>
              <option value="9:16">9:16</option>
            </select>
          </div>

          {/* Social UI Safe Zone */}
          <div className="flex items-center gap-1">
            <Grid className="w-3 h-3 text-rose-400" />
            <select
              aria-label={t('studio.overlays.socialOverlay')}
              value={config.socialOverlay}
              onChange={(e) =>
                onChange({
                  ...config,
                  socialOverlay: e.target.value as SocialSafeOverlayPreset,
                })
              }
              className="bg-zinc-900 border border-zinc-700 rounded px-1.5 py-0.5 text-[11px] text-zinc-200"
            >
              <option value="none">{t('studio.overlays.socialNone')}</option>
              <option value="reels">{t('studio.overlays.socialReels')}</option>
              <option value="tiktok">{t('studio.overlays.socialTikTok')}</option>
              <option value="shorts">{t('studio.overlays.socialShorts')}</option>
            </select>
          </div>

          {/* Before/After Wipe Mode (B-14) */}
          <div className="flex items-center gap-1 pl-1 border-l border-zinc-800">
            {config.wipe.mode === 'horizontal' ? (
              <SplitSquareHorizontal className="w-3 h-3 text-cyan-400" />
            ) : (
              <Columns2 className="w-3 h-3 text-cyan-400" />
            )}
            <select
              aria-label={t('studio.overlays.wipeVertical')}
              value={config.wipe.mode}
              onChange={(e) =>
                onChange({
                  ...config,
                  wipe: {
                    ...config.wipe,
                    mode: e.target.value as WipeComparisonMode,
                  },
                })
              }
              className="bg-zinc-900 border border-zinc-700 rounded px-1.5 py-0.5 text-[11px] text-zinc-200"
            >
              <option value="off">{t('studio.overlays.wipeOff')}</option>
              <option value="vertical">{t('studio.overlays.wipeVertical')}</option>
              <option value="horizontal">{t('studio.overlays.wipeHorizontal')}</option>
              <option value="split_50_50">{t('studio.overlays.wipeSplit50')}</option>
            </select>

            {config.wipe.mode !== 'off' && (
              <button
                type="button"
                onClick={() =>
                  onChange({
                    ...config,
                    wipe: { ...config.wipe, swapSides: !config.wipe.swapSides },
                  })
                }
                title={t('studio.overlays.wipeSwap')}
                className="p-1 rounded hover:bg-zinc-800 text-zinc-300"
              >
                <ArrowLeftRight className="w-3 h-3" />
              </button>
            )}
          </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default ViewportOverlays;
