import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  Check,
  Eye,
  EyeOff,
  FileUp,
  Palette,
  RotateCcw,
  Sliders,
  Sparkles,
  SunMedium,
  Wand2,
} from 'lucide-react';
import {
  tS3ColorScopes,
  type S3ColorScopesLanguage,
  type S3ColorScopesTranslationKey,
} from '../../i18n/studio_fragments/s3_color_scopes';
import {
  HSL_CHANNELS,
  createDefaultColorGradeSpec,
  createDefaultColorWheels,
  createDefaultCurvePoints,
  createDefaultHSL,
  createDefaultPrimaryGrade,
  createDefaultRGBCurves,
  createDefaultWheelValue,
  evaluateMonotonicCurve,
  normalizeCurvePoints,
  parseCubeLutText,
  type ColorGradeSpec,
  type ColorMatchMethod,
  type ColorWheelName,
  type ColorWheelValue,
  type CurveChannelName,
  type CurveControlPoint,
  type HSLChannelName,
  type LutLibraryEntry,
  type ParsedCubeLut,
  type PrimaryColorGradeSpec,
} from '../types/colorGradingTypes';

export interface ColorMatchRequestPayload {
  method: ColorMatchMethod;
  strength: number;
  referenceFile?: File | null;
  referenceImageBase64?: string | null;
}

export interface ColorGradingPanelProps {
  lang?: S3ColorScopesLanguage;
  grade: ColorGradeSpec;
  onChange: (nextGrade: ColorGradeSpec) => void;
  availableLuts?: LutLibraryEntry[];
  onImportCubeLut?: (file: File, parsed: ParsedCubeLut) => Promise<LutLibraryEntry | void> | void;
  onSelectLut?: (lut: LutLibraryEntry | null, parsed?: ParsedCubeLut | null) => void;
  onRequestColorMatch?: (payload: ColorMatchRequestPayload) => Promise<void> | void;
  className?: string;
}

type ColorTab = 'primary' | 'wheels' | 'hsl' | 'curves' | 'lut' | 'match';

const HSL_SWATCH: Record<HSLChannelName, string> = {
  red: '#ef4444',
  orange: '#f97316',
  yellow: '#eab308',
  green: '#22c55e',
  aqua: '#06b6d4',
  blue: '#3b82f6',
  purple: '#a855f7',
  magenta: '#ec4899',
};

const HSL_LABEL_KEY: Record<HSLChannelName, S3ColorScopesTranslationKey> = {
  red: 'studio.color.hslRed',
  orange: 'studio.color.hslOrange',
  yellow: 'studio.color.hslYellow',
  green: 'studio.color.hslGreen',
  aqua: 'studio.color.hslAqua',
  blue: 'studio.color.hslBlue',
  purple: 'studio.color.hslPurple',
  magenta: 'studio.color.hslMagenta',
};

const CURVE_STROKE: Record<CurveChannelName, string> = {
  luma: '#e4e4e7',
  r: '#f87171',
  g: '#4ade80',
  b: '#60a5fa',
};

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/** Convert wheel (x, y) in unit circle to RGB balance (-1..1). */
function wheelXYToRGB(x: number, y: number): { r: number; g: number; b: number } {
  const angle = Math.atan2(-y, x);
  const mag = Math.min(1, Math.hypot(x, y));
  const r = mag * Math.cos(angle);
  const g = mag * Math.cos(angle - (2 * Math.PI) / 3);
  const b = mag * Math.cos(angle + (2 * Math.PI) / 3);
  return {
    r: Number(clamp(r, -1, 1).toFixed(3)),
    g: Number(clamp(g, -1, 1).toFixed(3)),
    b: Number(clamp(b, -1, 1).toFixed(3)),
  };
}

/** Inverse mapping from RGB balance to wheel (x, y) inside unit circle. */
function wheelRGBToXY(val: ColorWheelValue): { x: number; y: number } {
  const x = (2 / 3) * (val.r - 0.5 * val.g - 0.5 * val.b);
  const y = -((Math.sqrt(3) / 3) * (val.g - val.b));
  const mag = Math.hypot(x, y);
  if (mag > 1) {
    return { x: x / mag, y: y / mag };
  }
  return { x, y };
}

interface SliderRowProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  defaultValue?: number;
  onChange: (val: number) => void;
}

const SliderRow: React.FC<SliderRowProps> = ({
  label,
  value,
  min,
  max,
  step = 1,
  unit = '',
  defaultValue = 0,
  onChange,
}) => {
  const formatted =
    step < 1 ? value.toFixed(2) : `${value > 0 ? '+' : ''}${Math.round(value)}`;
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-zinc-300 font-medium">{label}</span>
        <button
          type="button"
          onDoubleClick={() => onChange(defaultValue)}
          title="Double-click to reset"
          className="font-mono text-[11px] text-zinc-400 hover:text-cyan-300 tabular-nums"
        >
          {formatted}
          {unit}
        </button>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        onDoubleClick={() => onChange(defaultValue)}
        className="w-full h-1.5 rounded-lg appearance-none bg-zinc-800 accent-cyan-400 cursor-pointer"
      />
    </div>
  );
};

interface InteractiveColorWheelProps {
  title: string;
  value: ColorWheelValue;
  lumaLabel: string;
  resetTitle: string;
  onChange: (next: ColorWheelValue) => void;
}

const InteractiveColorWheel: React.FC<InteractiveColorWheelProps> = ({
  title,
  value,
  lumaLabel,
  resetTitle,
  onChange,
}) => {
  const wheelRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const pos = useMemo(() => wheelRGBToXY(value), [value]);

  const updateFromPointer = useCallback(
    (clientX: number, clientY: number) => {
      const el = wheelRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const radius = Math.max(1, rect.width / 2 - 6);
      let nx = (clientX - cx) / radius;
      let ny = (clientY - cy) / radius;
      const dist = Math.hypot(nx, ny);
      if (dist > 1) {
        nx /= dist;
        ny /= dist;
      }
      const rgb = wheelXYToRGB(nx, ny);
      onChange({ ...value, ...rgb });
    },
    [onChange, value]
  );

  return (
    <div className="rounded-xl bg-zinc-900/90 border border-zinc-800 p-2.5 flex flex-col items-center gap-2">
      <div className="w-full flex items-center justify-between text-[11px]">
        <span className="font-semibold text-zinc-200 truncate">{title}</span>
        <button
          type="button"
          onClick={() => onChange(createDefaultWheelValue())}
          title={resetTitle}
          className="p-1 rounded text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors"
        >
          <RotateCcw className="w-3 h-3" />
        </button>
      </div>

      <div
        ref={wheelRef}
        role="slider"
        aria-label={title}
        aria-valuetext={`R ${value.r.toFixed(2)} G ${value.g.toFixed(2)} B ${value.b.toFixed(2)}`}
        tabIndex={0}
        onDoubleClick={() => onChange(createDefaultWheelValue())}
        onPointerDown={(e) => {
          draggingRef.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          updateFromPointer(e.clientX, e.clientY);
        }}
        onPointerMove={(e) => {
          if (!draggingRef.current) return;
          updateFromPointer(e.clientX, e.clientY);
        }}
        onPointerUp={(e) => {
          draggingRef.current = false;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        }}
        className="relative w-28 h-28 rounded-full cursor-crosshair select-none touch-none border border-zinc-700/80 shadow-inner"
        style={{
          background:
            'radial-gradient(circle, rgba(24,24,27,0.85) 0%, rgba(24,24,27,0.12) 68%, rgba(24,24,27,0.0) 100%), conic-gradient(from 90deg, #ff3b30, #ffcc00, #34c759, #00c7be, #007aff, #af52de, #ff2d55, #ff3b30)',
        }}
      >
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <div className="w-full h-px bg-white/15" />
        </div>
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <div className="h-full w-px bg-white/15" />
        </div>
        <div
          className="absolute w-3.5 h-3.5 -ml-[7px] -mt-[7px] rounded-full border-2 border-white bg-zinc-950/70 shadow pointer-events-none"
          style={{
            left: `${50 + pos.x * 44}%`,
            top: `${50 + pos.y * 44}%`,
          }}
        />
      </div>

      <div className="w-full space-y-1">
        <div className="flex items-center justify-between text-[10px] text-zinc-400 font-mono">
          <span>{lumaLabel}</span>
          <span>{value.luma >= 0 ? `+${value.luma.toFixed(2)}` : value.luma.toFixed(2)}</span>
        </div>
        <input
          type="range"
          min={-1}
          max={1}
          step={0.01}
          value={value.luma}
          onChange={(e) => onChange({ ...value, luma: Number(e.target.value) })}
          onDoubleClick={() => onChange({ ...value, luma: 0 })}
          className="w-full h-1.5 rounded-lg appearance-none bg-zinc-800 accent-amber-400 cursor-pointer"
        />
      </div>
    </div>
  );
};

export const ColorGradingPanel: React.FC<ColorGradingPanelProps> = ({
  lang = 'pt-BR',
  grade,
  onChange,
  availableLuts = [],
  onImportCubeLut,
  onSelectLut,
  onRequestColorMatch,
  className = '',
}) => {
  const t = useCallback(
    (key: S3ColorScopesTranslationKey, params?: Record<string, string | number>) =>
      tS3ColorScopes(lang, key, params),
    [lang]
  );

  const [activeTab, setActiveTab] = useState<ColorTab>('primary');
  const [selectedHsl, setSelectedHsl] = useState<HSLChannelName>('red');
  const [selectedCurve, setSelectedCurve] = useState<CurveChannelName>('luma');
  const [draggingPointIdx, setDraggingPointIdx] = useState<number | null>(null);

  const [lutError, setLutError] = useState<string | null>(null);
  const [isImportingLut, setIsImportingLut] = useState(false);

  const [matchMethod, setMatchMethod] = useState<ColorMatchMethod>(
    grade.colorMatch?.method ?? 'reinhard_lab'
  );
  const [matchStrength, setMatchStrength] = useState<number>(
    grade.colorMatch?.strength ?? 0.85
  );
  const [referenceFile, setReferenceFile] = useState<File | null>(null);
  const [referenceName, setReferenceName] = useState<string>(
    grade.colorMatch?.referenceLabel ?? ''
  );
  const [isMatching, setIsMatching] = useState(false);
  const [matchError, setMatchError] = useState<string | null>(null);

  const curveSvgRef = useRef<SVGSVGElement | null>(null);
  const lutInputRef = useRef<HTMLInputElement | null>(null);
  const matchInputRef = useRef<HTMLInputElement | null>(null);

  const updatePrimary = useCallback(
    <K extends keyof PrimaryColorGradeSpec>(key: K, value: PrimaryColorGradeSpec[K]) => {
      onChange({
        ...grade,
        primary: { ...grade.primary, [key]: value },
      });
    },
    [grade, onChange]
  );

  const updateWheel = useCallback(
    (wheel: ColorWheelName, val: ColorWheelValue) => {
      onChange({
        ...grade,
        wheels: { ...grade.wheels, [wheel]: val },
      });
    },
    [grade, onChange]
  );

  const updateHsl = useCallback(
    (channel: HSLChannelName, patch: Partial<{ hue: number; saturation: number; luminance: number }>) => {
      onChange({
        ...grade,
        hsl: {
          ...grade.hsl,
          [channel]: { ...grade.hsl[channel], ...patch },
        },
      });
    },
    [grade, onChange]
  );

  const curvePoints = useMemo(
    () => normalizeCurvePoints(grade.curves[selectedCurve]),
    [grade.curves, selectedCurve]
  );

  const curveSvgPath = useMemo(() => {
    const steps = 64;
    const cmds: string[] = [];
    for (let i = 0; i <= steps; i++) {
      const x = i / steps;
      const y = evaluateMonotonicCurve(curvePoints, x);
      const sx = (x * 200).toFixed(2);
      const sy = ((1 - y) * 200).toFixed(2);
      cmds.push(`${i === 0 ? 'M' : 'L'} ${sx} ${sy}`);
    }
    return cmds.join(' ');
  }, [curvePoints]);

  const setCurvePoints = useCallback(
    (pts: CurveControlPoint[]) => {
      onChange({
        ...grade,
        curves: {
          ...grade.curves,
          [selectedCurve]: normalizeCurvePoints(pts),
        },
      });
    },
    [grade, onChange, selectedCurve]
  );

  const handleCurvePointerDown = useCallback(
    (e: React.PointerEvent<SVGSVGElement>) => {
      const svg = curveSvgRef.current;
      if (!svg) return;
      const rect = svg.getBoundingClientRect();
      const nx = clamp((e.clientX - rect.left) / rect.width, 0, 1);
      const ny = clamp(1 - (e.clientY - rect.top) / rect.height, 0, 1);

      // Check proximity to existing control point
      const hitIdx = curvePoints.findIndex(
        (pt) => Math.hypot(pt.x - nx, pt.y - ny) < 0.06
      );
      if (hitIdx >= 0) {
        setDraggingPointIdx(hitIdx);
        e.currentTarget.setPointerCapture(e.pointerId);
        return;
      }

      // Add new control point
      const next = normalizeCurvePoints([...curvePoints, { x: nx, y: ny }]);
      const newIdx = next.findIndex((pt) => Math.abs(pt.x - nx) < 0.01);
      setCurvePoints(next);
      setDraggingPointIdx(newIdx >= 0 ? newIdx : null);
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [curvePoints, setCurvePoints]
  );

  const handleCurvePointerMove = useCallback(
    (e: React.PointerEvent<SVGSVGElement>) => {
      if (draggingPointIdx === null) return;
      const svg = curveSvgRef.current;
      if (!svg) return;
      const rect = svg.getBoundingClientRect();
      const nx = clamp((e.clientX - rect.left) / rect.width, 0, 1);
      const ny = clamp(1 - (e.clientY - rect.top) / rect.height, 0, 1);
      const copy = [...curvePoints];
      const target = copy[draggingPointIdx];
      if (!target) return;
      const isFirst = draggingPointIdx === 0;
      const isLast = draggingPointIdx === copy.length - 1;
      copy[draggingPointIdx] = {
        x: isFirst ? 0 : isLast ? 1 : clamp(nx, 0.01, 0.99),
        y: ny,
      };
      setCurvePoints(copy);
    },
    [curvePoints, draggingPointIdx, setCurvePoints]
  );

  const handleCurvePointerUp = useCallback((e: React.PointerEvent<SVGSVGElement>) => {
    setDraggingPointIdx(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, []);

  const handleCubeFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      setLutError(null);
      setIsImportingLut(true);
      try {
        const text = await file.text();
        const parsed = parseCubeLutText(text);
        const imported = await onImportCubeLut?.(file, parsed);
        const lutId = imported?.id ?? file.name;
        const lutName = imported?.title ?? parsed.title;
        onChange({
          ...grade,
          lut: {
            id: lutId,
            name: lutName,
            filename: imported?.filename ?? file.name,
            intensity: grade.lut?.intensity ?? 1,
            enabled: true,
            size: parsed.size,
          },
        });
        onSelectLut?.(
          imported ?? {
            id: lutId,
            filename: file.name,
            title: parsed.title,
            size: parsed.size,
            domainMin: parsed.domainMin,
            domainMax: parsed.domainMax,
            fileSizeBytes: file.size,
          },
          parsed
        );
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        setLutError(t('studio.color.lutInvalid', { reason }));
      } finally {
        setIsImportingLut(false);
      }
    },
    [grade, onChange, onImportCubeLut, onSelectLut, t]
  );

  const handleApplyColorMatch = useCallback(async () => {
    setMatchError(null);
    if (!referenceFile && !grade.colorMatch?.targetStats) {
      setMatchError(t('studio.color.matchNoReference'));
      return;
    }
    setIsMatching(true);
    try {
      await onRequestColorMatch?.({
        method: matchMethod,
        strength: matchStrength,
        referenceFile,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      setMatchError(t('studio.color.matchError', { reason }));
    } finally {
      setIsMatching(false);
    }
  }, [grade.colorMatch?.targetStats, matchMethod, matchStrength, onRequestColorMatch, referenceFile, t]);

  const tabs: Array<{ id: ColorTab; label: string; icon: React.ReactNode }> = [
    { id: 'primary', label: t('studio.color.tabPrimary'), icon: <SunMedium className="w-3.5 h-3.5" /> },
    { id: 'wheels', label: t('studio.color.tabWheels'), icon: <Palette className="w-3.5 h-3.5" /> },
    { id: 'hsl', label: t('studio.color.tabHsl'), icon: <Sliders className="w-3.5 h-3.5" /> },
    { id: 'curves', label: t('studio.color.tabCurves'), icon: <Sparkles className="w-3.5 h-3.5" /> },
    { id: 'lut', label: t('studio.color.tabLut'), icon: <FileUp className="w-3.5 h-3.5" /> },
    { id: 'match', label: t('studio.color.tabMatch'), icon: <Wand2 className="w-3.5 h-3.5" /> },
  ];

  return (
    <section
      className={`flex flex-col bg-zinc-950 text-zinc-100 border border-zinc-800/90 rounded-2xl overflow-hidden select-none ${className}`}
      aria-label={t('studio.color.title')}
    >
      {/* Header */}
      <div className="px-3.5 py-2.5 border-b border-zinc-800/90 flex items-center justify-between gap-2 bg-zinc-900/70">
        <div className="min-w-0">
          <h3 className="text-xs font-semibold tracking-wide text-zinc-100 truncate">
            {t('studio.color.title')}
          </h3>
          <p className="text-[10px] text-zinc-400 truncate">
            {t('studio.color.subtitle')}
          </p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => onChange({ ...grade, enabled: !grade.enabled })}
            title={t('studio.color.toggleBypass')}
            className={`px-2 py-1 rounded-lg text-[11px] font-medium flex items-center gap-1 border transition-colors ${
              grade.enabled
                ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300'
                : 'bg-zinc-900 border-zinc-700 text-zinc-400'
            }`}
          >
            {grade.enabled ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
            <span>{grade.enabled ? t('studio.color.enabled') : t('studio.color.bypassed')}</span>
          </button>
          <button
            type="button"
            onClick={() => onChange(createDefaultColorGradeSpec())}
            title={t('studio.color.resetAll')}
            className="px-2 py-1 rounded-lg text-[11px] bg-zinc-900 hover:bg-zinc-800 border border-zinc-700/80 text-zinc-300 flex items-center gap-1 transition-colors"
          >
            <RotateCcw className="w-3 h-3" />
            <span className="hidden sm:inline">{t('studio.color.resetAll')}</span>
          </button>
        </div>
      </div>

      {/* Tab Bar */}
      <div className="flex items-center gap-1 px-2.5 py-2 border-b border-zinc-800/80 overflow-x-auto bg-zinc-950">
        {tabs.map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`px-2.5 py-1.5 rounded-lg text-[11px] font-medium flex items-center gap-1.5 whitespace-nowrap transition-colors ${
                active
                  ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/40'
                  : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 border border-transparent'
              }`}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab Body */}
      <div className="p-3.5 overflow-y-auto flex-1 space-y-3">
        {activeTab === 'primary' && (
          <div className="space-y-3">
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => onChange({ ...grade, primary: createDefaultPrimaryGrade() })}
                className="text-[11px] text-zinc-400 hover:text-cyan-300 flex items-center gap-1"
              >
                <RotateCcw className="w-3 h-3" />
                {t('studio.color.resetSection')}
              </button>
            </div>
            <SliderRow label={t('studio.color.exposure')} value={grade.primary.exposure} min={-3} max={3} step={0.05} unit=" EV" onChange={(v) => updatePrimary('exposure', v)} />
            <SliderRow label={t('studio.color.contrast')} value={grade.primary.contrast} min={-100} max={100} onChange={(v) => updatePrimary('contrast', v)} />
            <SliderRow label={t('studio.color.highlights')} value={grade.primary.highlights} min={-100} max={100} onChange={(v) => updatePrimary('highlights', v)} />
            <SliderRow label={t('studio.color.shadows')} value={grade.primary.shadows} min={-100} max={100} onChange={(v) => updatePrimary('shadows', v)} />
            <SliderRow label={t('studio.color.whites')} value={grade.primary.whites} min={-100} max={100} onChange={(v) => updatePrimary('whites', v)} />
            <SliderRow label={t('studio.color.blacks')} value={grade.primary.blacks} min={-100} max={100} onChange={(v) => updatePrimary('blacks', v)} />
            <SliderRow label={t('studio.color.temperature')} value={grade.primary.temperature} min={-100} max={100} onChange={(v) => updatePrimary('temperature', v)} />
            <SliderRow label={t('studio.color.tint')} value={grade.primary.tint} min={-100} max={100} onChange={(v) => updatePrimary('tint', v)} />
            <SliderRow label={t('studio.color.saturation')} value={grade.primary.saturation} min={-100} max={100} onChange={(v) => updatePrimary('saturation', v)} />
            <SliderRow label={t('studio.color.vibrance')} value={grade.primary.vibrance} min={-100} max={100} onChange={(v) => updatePrimary('vibrance', v)} />
            <SliderRow label={t('studio.color.vignette')} value={grade.primary.vignette} min={-100} max={100} onChange={(v) => updatePrimary('vignette', v)} />
          </div>
        )}

        {activeTab === 'wheels' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[10px] text-zinc-400">{t('studio.color.wheelHint')}</p>
              <button
                type="button"
                onClick={() => onChange({ ...grade, wheels: createDefaultColorWheels() })}
                className="text-[11px] text-zinc-400 hover:text-cyan-300 flex items-center gap-1 shrink-0"
              >
                <RotateCcw className="w-3 h-3" />
                {t('studio.color.resetSection')}
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              {(
                [
                  ['lift', t('studio.color.wheelLift')],
                  ['gamma', t('studio.color.wheelGamma')],
                  ['gain', t('studio.color.wheelGain')],
                  ['offset', t('studio.color.wheelOffset')],
                ] as Array<[ColorWheelName, string]>
              ).map(([wheelKey, wheelTitle]) => (
                <InteractiveColorWheel
                  key={wheelKey}
                  title={wheelTitle}
                  value={grade.wheels[wheelKey]}
                  lumaLabel={t('studio.color.wheelLuma')}
                  resetTitle={t('studio.color.wheelReset', { wheel: wheelTitle })}
                  onChange={(nextVal) => updateWheel(wheelKey, nextVal)}
                />
              ))}
            </div>
          </div>
        )}

        {activeTab === 'hsl' && (
          <div className="space-y-3">
            <div className="grid grid-cols-4 gap-1.5">
              {HSL_CHANNELS.map((ch) => {
                const isSelected = selectedHsl === ch;
                const adj = grade.hsl[ch];
                const isDirty =
                  Math.abs(adj.hue) > 0.1 ||
                  Math.abs(adj.saturation) > 0.1 ||
                  Math.abs(adj.luminance) > 0.1;
                return (
                  <button
                    key={ch}
                    type="button"
                    onClick={() => setSelectedHsl(ch)}
                    className={`px-2 py-1.5 rounded-lg border text-[11px] font-medium flex items-center justify-center gap-1.5 transition-colors ${
                      isSelected
                        ? 'bg-zinc-800 border-cyan-400/70 text-white'
                        : 'bg-zinc-900/70 border-zinc-800 text-zinc-300 hover:border-zinc-700'
                    }`}
                  >
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0"
                      style={{ backgroundColor: HSL_SWATCH[ch] }}
                    />
                    <span className="truncate">{t(HSL_LABEL_KEY[ch])}</span>
                    {isDirty && <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 shrink-0" />}
                  </button>
                );
              })}
            </div>

            <div className="rounded-xl bg-zinc-900/80 border border-zinc-800 p-3 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span
                    className="w-3 h-3 rounded-full"
                    style={{ backgroundColor: HSL_SWATCH[selectedHsl] }}
                  />
                  <span className="text-xs font-semibold text-zinc-100">
                    {t(HSL_LABEL_KEY[selectedHsl])}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      updateHsl(selectedHsl, { hue: 0, saturation: 0, luminance: 0 })
                    }
                    className="text-[11px] text-zinc-400 hover:text-cyan-300"
                  >
                    {t('studio.color.hslResetChannel', {
                      channel: t(HSL_LABEL_KEY[selectedHsl]),
                    })}
                  </button>
                  <button
                    type="button"
                    onClick={() => onChange({ ...grade, hsl: createDefaultHSL() })}
                    className="text-[11px] text-zinc-500 hover:text-zinc-200"
                  >
                    {t('studio.color.resetSection')}
                  </button>
                </div>
              </div>

              <SliderRow
                label={t('studio.color.hslHue')}
                value={grade.hsl[selectedHsl].hue}
                min={-180}
                max={180}
                unit="°"
                onChange={(v) => updateHsl(selectedHsl, { hue: v })}
              />
              <SliderRow
                label={t('studio.color.hslSaturation')}
                value={grade.hsl[selectedHsl].saturation}
                min={-100}
                max={100}
                onChange={(v) => updateHsl(selectedHsl, { saturation: v })}
              />
              <SliderRow
                label={t('studio.color.hslLuminance')}
                value={grade.hsl[selectedHsl].luminance}
                min={-100}
                max={100}
                onChange={(v) => updateHsl(selectedHsl, { luminance: v })}
              />
            </div>
          </div>
        )}

        {activeTab === 'curves' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1">
                {(
                  [
                    ['luma', t('studio.color.curveLuma')],
                    ['r', t('studio.color.curveRed')],
                    ['g', t('studio.color.curveGreen')],
                    ['b', t('studio.color.curveBlue')],
                  ] as Array<[CurveChannelName, string]>
                ).map(([ch, label]) => (
                  <button
                    key={ch}
                    type="button"
                    onClick={() => setSelectedCurve(ch)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-medium border transition-colors ${
                      selectedCurve === ch
                        ? 'bg-zinc-800 border-zinc-500 text-white'
                        : 'bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    <span
                      className="inline-block w-2 h-2 rounded-full mr-1.5"
                      style={{ backgroundColor: CURVE_STROKE[ch] }}
                    />
                    {label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() =>
                  onChange({
                    ...grade,
                    curves: { ...grade.curves, [selectedCurve]: createDefaultCurvePoints() },
                  })
                }
                className="text-[11px] text-zinc-400 hover:text-cyan-300"
              >
                {t('studio.color.resetSection')}
              </button>
            </div>

            <div className="rounded-xl bg-zinc-900 border border-zinc-800 p-2.5 flex flex-col items-center gap-2">
              <svg
                ref={curveSvgRef}
                viewBox="0 0 200 200"
                className="w-full max-w-[240px] aspect-square bg-zinc-950 rounded-lg border border-zinc-800 cursor-crosshair touch-none"
                onPointerDown={handleCurvePointerDown}
                onPointerMove={handleCurvePointerMove}
                onPointerUp={handleCurvePointerUp}
              >
                {/* 4x4 Grid */}
                {[50, 100, 150].map((gPos) => (
                  <g key={gPos}>
                    <line x1={gPos} y1={0} x2={gPos} y2={200} stroke="#27272a" strokeWidth={1} />
                    <line x1={0} y1={gPos} x2={200} y2={gPos} stroke="#27272a" strokeWidth={1} />
                  </g>
                ))}
                {/* Identity diagonal */}
                <line x1={0} y1={200} x2={200} y2={0} stroke="#3f3f46" strokeDasharray="4 4" strokeWidth={1} />
                {/* Monotonic cubic spline */}
                <path
                  d={curveSvgPath}
                  fill="none"
                  stroke={CURVE_STROKE[selectedCurve]}
                  strokeWidth={2}
                />
                {/* Control points */}
                {curvePoints.map((pt, idx) => (
                  <circle
                    key={`${pt.x}-${idx}`}
                    cx={pt.x * 200}
                    cy={(1 - pt.y) * 200}
                    r={5}
                    fill={CURVE_STROKE[selectedCurve]}
                    stroke="#09090b"
                    strokeWidth={1.5}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      if (idx === 0 || idx === curvePoints.length - 1) return;
                      const filtered = curvePoints.filter((_, i) => i !== idx);
                      setCurvePoints(filtered);
                    }}
                  />
                ))}
              </svg>
              <div className="w-full flex items-center justify-between text-[10px] text-zinc-400">
                <span>{t('studio.color.curveHint')}</span>
                <span className="font-mono">
                  {t('studio.color.curvePointsCount', { count: curvePoints.length })}
                </span>
              </div>
              <button
                type="button"
                onClick={() => onChange({ ...grade, curves: createDefaultRGBCurves() })}
                className="self-end text-[10px] text-zinc-500 hover:text-zinc-200"
              >
                {t('studio.color.resetAll')}
              </button>
            </div>
          </div>
        )}

        {activeTab === 'lut' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <label className="text-[11px] font-medium text-zinc-300">
                {t('studio.color.lutSelectLabel')}
              </label>
              <button
                type="button"
                disabled={isImportingLut}
                onClick={() => lutInputRef.current?.click()}
                className="px-2.5 py-1 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-200 text-[11px] font-medium flex items-center gap-1.5 disabled:opacity-50"
              >
                <FileUp className="w-3.5 h-3.5" />
                {isImportingLut ? t('studio.color.lutImporting') : t('studio.color.lutImport')}
              </button>
              <input
                ref={lutInputRef}
                type="file"
                accept=".cube"
                onChange={handleCubeFileChange}
                className="hidden"
              />
            </div>

            {lutError && (
              <div className="rounded-lg bg-red-500/10 border border-red-500/30 px-2.5 py-2 text-[11px] text-red-300">
                {lutError}
              </div>
            )}

            <select
              value={grade.lut?.id ?? ''}
              onChange={(e) => {
                const chosenId = e.target.value;
                if (!chosenId) {
                  onChange({ ...grade, lut: null });
                  onSelectLut?.(null, null);
                  return;
                }
                const entry = availableLuts.find((l) => l.id === chosenId) ?? null;
                if (entry) {
                  onChange({
                    ...grade,
                    lut: {
                      id: entry.id,
                      name: entry.title,
                      filename: entry.filename,
                      intensity: grade.lut?.intensity ?? 1,
                      enabled: true,
                      size: entry.size,
                    },
                  });
                  onSelectLut?.(entry);
                }
              }}
              className="w-full rounded-lg bg-zinc-900 border border-zinc-700 px-2.5 py-2 text-xs text-zinc-100 focus:outline-none focus:border-cyan-500"
            >
              <option value="">{t('studio.color.lutNone')}</option>
              {availableLuts.map((lut) => (
                <option key={lut.id} value={lut.id}>
                  {lut.title} ({lut.size}³)
                </option>
              ))}
            </select>

            {availableLuts.length === 0 && !grade.lut && (
              <p className="text-[11px] text-zinc-400">{t('studio.color.lutEmptyLibrary')}</p>
            )}

            {grade.lut && (
              <div className="rounded-xl bg-zinc-900/80 border border-zinc-800 p-3 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-zinc-100 truncate">
                      {grade.lut.name}
                    </div>
                    {grade.lut.size && (
                      <span className="inline-block mt-0.5 px-1.5 py-0.5 rounded bg-zinc-800 text-[10px] font-mono text-cyan-300">
                        {t('studio.color.lutSizeBadge', { size: grade.lut.size })}
                      </span>
                    )}
                  </div>
                  <label className="flex items-center gap-1.5 text-[11px] text-zinc-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={grade.lut.enabled}
                      onChange={(e) =>
                        onChange({
                          ...grade,
                          lut: grade.lut ? { ...grade.lut, enabled: e.target.checked } : null,
                        })
                      }
                      className="accent-cyan-400"
                    />
                    {t('studio.color.lutEnable')}
                  </label>
                </div>

                <SliderRow
                  label={t('studio.color.lutIntensity')}
                  value={Math.round(grade.lut.intensity * 100)}
                  min={0}
                  max={100}
                  unit="%"
                  defaultValue={100}
                  onChange={(pct) =>
                    onChange({
                      ...grade,
                      lut: grade.lut ? { ...grade.lut, intensity: pct / 100 } : null,
                    })
                  }
                />
              </div>
            )}
          </div>
        )}

        {activeTab === 'match' && (
          <div className="space-y-3">
            <div>
              <h4 className="text-xs font-semibold text-zinc-100">
                {t('studio.color.matchTitle')}
              </h4>
              <p className="text-[11px] text-zinc-400 mt-0.5">
                {t('studio.color.matchSubtitle')}
              </p>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-medium text-zinc-300">
                {t('studio.color.matchMethod')}
              </label>
              <select
                value={matchMethod}
                onChange={(e) => setMatchMethod(e.target.value as ColorMatchMethod)}
                className="w-full rounded-lg bg-zinc-900 border border-zinc-700 px-2.5 py-1.5 text-xs text-zinc-100"
              >
                <option value="reinhard_lab">{t('studio.color.matchMethodReinhard')}</option>
                <option value="moment_lab">{t('studio.color.matchMethodMoment')}</option>
              </select>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => matchInputRef.current?.click()}
                className="flex-1 px-3 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs text-zinc-200 flex items-center justify-center gap-1.5"
              >
                <FileUp className="w-3.5 h-3.5" />
                {t('studio.color.matchReferenceUpload')}
              </button>
              <input
                ref={matchInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                onChange={(e) => {
                  const file = e.target.files?.[0] ?? null;
                  setReferenceFile(file);
                  if (file) setReferenceName(file.name);
                  setMatchError(null);
                }}
                className="hidden"
              />
            </div>

            {referenceName && (
              <div className="text-[11px] text-cyan-300 flex items-center gap-1.5">
                <Check className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">
                  {t('studio.color.matchReferenceLabel', { name: referenceName })}
                </span>
              </div>
            )}

            <SliderRow
              label={t('studio.color.matchStrength')}
              value={Math.round(matchStrength * 100)}
              min={0}
              max={100}
              unit="%"
              defaultValue={85}
              onChange={(pct) => {
                const nextStrength = pct / 100;
                setMatchStrength(nextStrength);
                if (grade.colorMatch) {
                  onChange({
                    ...grade,
                    colorMatch: { ...grade.colorMatch, strength: nextStrength, method: matchMethod },
                  });
                }
              }}
            />

            {matchError && (
              <div className="rounded-lg bg-red-500/10 border border-red-500/30 px-2.5 py-2 text-[11px] text-red-300">
                {matchError}
              </div>
            )}

            {grade.colorMatch?.enabled && grade.colorMatch.targetStats && (
              <div className="rounded-lg bg-emerald-500/10 border border-emerald-500/30 px-2.5 py-2 text-[11px] text-emerald-300">
                {t('studio.color.matchStatsReady', {
                  percent: Math.round(grade.colorMatch.strength * 100),
                })}
              </div>
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={isMatching}
                onClick={handleApplyColorMatch}
                className="flex-1 px-3 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-zinc-950 font-semibold text-xs flex items-center justify-center gap-1.5 disabled:opacity-50 transition-colors"
              >
                <Wand2 className="w-3.5 h-3.5" />
                {isMatching ? t('studio.color.matchApplying') : t('studio.color.matchApply')}
              </button>
              {grade.colorMatch && (
                <button
                  type="button"
                  onClick={() => {
                    setReferenceFile(null);
                    setReferenceName('');
                    onChange({ ...grade, colorMatch: null });
                  }}
                  className="px-3 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs text-zinc-300"
                >
                  {t('studio.color.matchClear')}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
};

export default ColorGradingPanel;
