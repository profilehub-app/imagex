/**
 * Canonical TypeScript contracts & math helpers for IMAGEX Studio Sprint 3 — WS1:
 * - Color Grading Pro (Primary, Color Wheels, 8-Channel HSL, RGB/Luma Curves, .cube 3D LUTs, Color Match I-04)
 * - Video Scopes (B-12: Waveform, RGB Parade, Vectorscope, Histogram, Quad 2x2, Zebra)
 * - Viewport Overlays (B-13: Rulers, Guides, Safe Zones, Social UI Zones; B-14: Before/After Wipe)
 */

export const MAX_CUBE_LUT_SIZE = 65 as const;

export const HSL_CHANNELS = [
  'red',
  'orange',
  'yellow',
  'green',
  'aqua',
  'blue',
  'purple',
  'magenta',
] as const;

export type HSLChannelName = (typeof HSL_CHANNELS)[number];

/** Center hue angle (in degrees, 0..360) for each of the 8 HSL channels. */
export const HSL_CHANNEL_CENTER_DEG: Record<HSLChannelName, number> = {
  red: 0,
  orange: 30,
  yellow: 60,
  green: 120,
  aqua: 180,
  blue: 240,
  purple: 280,
  magenta: 320,
};

export interface HSLChannelAdjustment {
  /** Hue shift in degrees (-180..180, typical fine range -30..30). */
  hue: number;
  /** Saturation adjustment (-100..100). */
  saturation: number;
  /** Luminance adjustment (-100..100). */
  luminance: number;
}

export type HSLAdjustments = Record<HSLChannelName, HSLChannelAdjustment>;

export interface ColorWheelValue {
  /** Normalized red balance offset (-1..1). */
  r: number;
  /** Normalized green balance offset (-1..1). */
  g: number;
  /** Normalized blue balance offset (-1..1). */
  b: number;
  /** Normalized luminance offset (-1..1). */
  luma: number;
}

export type ColorWheelName = 'lift' | 'gamma' | 'gain' | 'offset';

export interface ColorWheelsSpec {
  lift: ColorWheelValue;
  gamma: ColorWheelValue;
  gain: ColorWheelValue;
  offset: ColorWheelValue;
}

export type CurveChannelName = 'luma' | 'r' | 'g' | 'b';

export interface CurveControlPoint {
  /** Normalized input value (0..1). */
  x: number;
  /** Normalized output value (0..1). */
  y: number;
}

export type RGBCurvesSpec = Record<CurveChannelName, CurveControlPoint[]>;

export interface PrimaryColorGradeSpec {
  /** Exposure in EV stops (-3..3, default 0). */
  exposure: number;
  /** Contrast (-100..100, default 0). */
  contrast: number;
  /** Highlights (-100..100, default 0). */
  highlights: number;
  /** Shadows (-100..100, default 0). */
  shadows: number;
  /** Whites (-100..100, default 0). */
  whites: number;
  /** Blacks (-100..100, default 0). */
  blacks: number;
  /** White balance temperature (-100..100, default 0). */
  temperature: number;
  /** Green/Magenta tint (-100..100, default 0). */
  tint: number;
  /** Global saturation (-100..100, default 0). */
  saturation: number;
  /** Adaptive vibrance (-100..100, default 0). */
  vibrance: number;
  /** Edge vignette (-100..100, default 0). */
  vignette: number;
}

export interface ParsedCubeLut {
  title: string;
  size: number;
  domainMin: [number, number, number];
  domainMax: [number, number, number];
  /** Flattened RGB float32 array of length `size * size * size * 3` in R-fastest order (cube standard). */
  data: Float32Array;
  isValid: boolean;
  warnings: string[];
}

export interface LutLibraryEntry {
  id: string;
  filename: string;
  title: string;
  size: number;
  domainMin: [number, number, number];
  domainMax: [number, number, number];
  fileSizeBytes: number;
  updatedAt?: string;
}

export interface LutReferenceSpec {
  id: string;
  name: string;
  filename?: string;
  /** Blend intensity (0..1). */
  intensity: number;
  enabled: boolean;
  size?: number;
}

export interface LabChannelStats {
  /** Mean [L, a, b] in CIE Lab (L: 0..100, a/b: -128..127). */
  mean: [number, number, number];
  /** Std [L, a, b] in CIE Lab. */
  std: [number, number, number];
}

export type ColorMatchMethod = 'reinhard_lab' | 'moment_lab';

export interface ColorMatchSpec {
  enabled: boolean;
  referenceAssetId?: string | null;
  referenceLabel?: string;
  /** Transfer strength (0..1). */
  strength: number;
  method: ColorMatchMethod;
  sourceStats?: LabChannelStats | null;
  targetStats?: LabChannelStats | null;
  /** Optional baked .cube LUT filename saved by backend. */
  bakedLutFilename?: string | null;
}

export interface ColorGradeSpec {
  enabled: boolean;
  primary: PrimaryColorGradeSpec;
  wheels: ColorWheelsSpec;
  hsl: HSLAdjustments;
  curves: RGBCurvesSpec;
  lut?: LutReferenceSpec | null;
  colorMatch?: ColorMatchSpec | null;
}

// === Video Scopes (B-12) ===

export type ScopeViewMode =
  | 'waveform_luma'
  | 'waveform_rgb'
  | 'parade'
  | 'vectorscope'
  | 'histogram'
  | 'quad';

export interface ZebraOverlayConfig {
  enabled: boolean;
  /** Luma threshold percentage (70..100, default 95). */
  thresholdPct: number;
  stripeOpacity?: number;
}

export interface VideoScopeConfig {
  mode: ScopeViewMode;
  showSkinToneLine: boolean;
  showGraticule: boolean;
  /** Trace gain/brightness multiplier (0.5..3.0, default 1.4). */
  brightness: number;
  zebra: ZebraOverlayConfig;
  paused: boolean;
}

// === Viewport Overlays (B-13 & B-14) ===

export type SafeZoneAspectPreset = 'none' | '16:9' | '1:1' | '4:5' | '9:16';
export type SocialSafeOverlayPreset = 'none' | 'reels' | 'tiktok' | 'shorts';
export type WipeComparisonMode = 'off' | 'vertical' | 'horizontal' | 'split_50_50';

export interface ViewportGuide {
  id: string;
  orientation: 'horizontal' | 'vertical';
  /** Percentage along the axis (0..100). */
  positionPct: number;
  locked?: boolean;
  color?: string;
}

export interface BeforeAfterWipeConfig {
  mode: WipeComparisonMode;
  /** Normalized divider position (0..1, default 0.5). */
  position: number;
  swapSides?: boolean;
  showLabels?: boolean;
}

export interface ViewportOverlaysConfig {
  showRulers: boolean;
  rulerUnit: 'px' | '%';
  showGuides: boolean;
  snapToGuides: boolean;
  guides: ViewportGuide[];
  safeZonePreset: SafeZoneAspectPreset;
  showTitleSafe: boolean;
  showActionSafe: boolean;
  socialOverlay: SocialSafeOverlayPreset;
  zebra: ZebraOverlayConfig;
  wipe: BeforeAfterWipeConfig;
}

// === Defaults & Factories ===

export function createDefaultPrimaryGrade(): PrimaryColorGradeSpec {
  return {
    exposure: 0,
    contrast: 0,
    highlights: 0,
    shadows: 0,
    whites: 0,
    blacks: 0,
    temperature: 0,
    tint: 0,
    saturation: 0,
    vibrance: 0,
    vignette: 0,
  };
}

export function createDefaultWheelValue(): ColorWheelValue {
  return { r: 0, g: 0, b: 0, luma: 0 };
}

export function createDefaultColorWheels(): ColorWheelsSpec {
  return {
    lift: createDefaultWheelValue(),
    gamma: createDefaultWheelValue(),
    gain: createDefaultWheelValue(),
    offset: createDefaultWheelValue(),
  };
}

export function createDefaultHSL(): HSLAdjustments {
  return {
    red: { hue: 0, saturation: 0, luminance: 0 },
    orange: { hue: 0, saturation: 0, luminance: 0 },
    yellow: { hue: 0, saturation: 0, luminance: 0 },
    green: { hue: 0, saturation: 0, luminance: 0 },
    aqua: { hue: 0, saturation: 0, luminance: 0 },
    blue: { hue: 0, saturation: 0, luminance: 0 },
    purple: { hue: 0, saturation: 0, luminance: 0 },
    magenta: { hue: 0, saturation: 0, luminance: 0 },
  };
}

export function createDefaultCurvePoints(): CurveControlPoint[] {
  return [
    { x: 0, y: 0 },
    { x: 1, y: 1 },
  ];
}

export function createDefaultRGBCurves(): RGBCurvesSpec {
  return {
    luma: createDefaultCurvePoints(),
    r: createDefaultCurvePoints(),
    g: createDefaultCurvePoints(),
    b: createDefaultCurvePoints(),
  };
}

export function createDefaultColorGradeSpec(): ColorGradeSpec {
  return {
    enabled: true,
    primary: createDefaultPrimaryGrade(),
    wheels: createDefaultColorWheels(),
    hsl: createDefaultHSL(),
    curves: createDefaultRGBCurves(),
    lut: null,
    colorMatch: null,
  };
}

export function createDefaultVideoScopeConfig(): VideoScopeConfig {
  return {
    mode: 'waveform_luma',
    showSkinToneLine: true,
    showGraticule: true,
    brightness: 1.4,
    zebra: {
      enabled: false,
      thresholdPct: 95,
      stripeOpacity: 0.72,
    },
    paused: false,
  };
}

export function createDefaultViewportOverlaysConfig(): ViewportOverlaysConfig {
  return {
    showRulers: false,
    rulerUnit: '%',
    showGuides: true,
    snapToGuides: true,
    guides: [],
    safeZonePreset: 'none',
    showTitleSafe: true,
    showActionSafe: true,
    socialOverlay: 'none',
    zebra: {
      enabled: false,
      thresholdPct: 95,
      stripeOpacity: 0.72,
    },
    wipe: {
      mode: 'off',
      position: 0.5,
      swapSides: false,
      showLabels: true,
    },
  };
}

// === Monotonic Cubic Hermite Interpolation (Fritsch-Carlson) for Curves ===

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function normalizeCurvePoints(
  rawPoints: readonly CurveControlPoint[]
): CurveControlPoint[] {
  if (!rawPoints || rawPoints.length === 0) {
    return createDefaultCurvePoints();
  }
  const sorted = rawPoints
    .filter((pt) => Number.isFinite(pt.x) && Number.isFinite(pt.y))
    .map((pt) => ({ x: clamp01(pt.x), y: clamp01(pt.y) }))
    .sort((a, b) => a.x - b.x);

  const deduped: CurveControlPoint[] = [];
  for (const pt of sorted) {
    if (deduped.length > 0 && Math.abs(pt.x - deduped[deduped.length - 1].x) < 1e-4) {
      deduped[deduped.length - 1] = pt;
    } else {
      deduped.push(pt);
    }
  }
  if (deduped.length === 0) {
    return createDefaultCurvePoints();
  }
  if (deduped.length === 1) {
    return [
      { x: 0, y: deduped[0].y },
      { x: 1, y: deduped[0].y },
    ];
  }
  return deduped;
}

/**
 * Evaluate a Fritsch-Carlson monotonic cubic spline at `x` in `[0, 1]`.
 * Prevents overshoot ringing common with naive Catmull-Rom splines.
 */
export function evaluateMonotonicCurve(
  rawPoints: readonly CurveControlPoint[],
  x: number
): number {
  const pts = normalizeCurvePoints(rawPoints);
  const n = pts.length;
  const cx = clamp01(x);

  if (cx <= pts[0].x) return pts[0].y;
  if (cx >= pts[n - 1].x) return pts[n - 1].y;
  if (n === 2) {
    const t = (cx - pts[0].x) / Math.max(1e-6, pts[1].x - pts[0].x);
    return clamp01(pts[0].y + t * (pts[1].y - pts[0].y));
  }

  const dx = new Float64Array(n - 1);
  const dy = new Float64Array(n - 1);
  const secant = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    dx[i] = Math.max(1e-6, pts[i + 1].x - pts[i].x);
    dy[i] = pts[i + 1].y - pts[i].y;
    secant[i] = dy[i] / dx[i];
  }

  const tangents = new Float64Array(n);
  tangents[0] = secant[0];
  tangents[n - 1] = secant[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (secant[i - 1] * secant[i] <= 0) {
      tangents[i] = 0;
    } else {
      const w1 = 2 * dx[i] + dx[i - 1];
      const w2 = dx[i] + 2 * dx[i - 1];
      tangents[i] = (w1 + w2) / (w1 / secant[i - 1] + w2 / secant[i]);
    }
  }

  // Fritsch-Carlson monotonicity constraint
  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(secant[i]) < 1e-8) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const alpha = tangents[i] / secant[i];
      const beta = tangents[i + 1] / secant[i];
      const sq = alpha * alpha + beta * beta;
      if (sq > 9) {
        const tau = 3 / Math.sqrt(sq);
        tangents[i] = tau * alpha * secant[i];
        tangents[i + 1] = tau * beta * secant[i];
      }
    }
  }

  // Locate segment
  let idx = 0;
  for (let i = 0; i < n - 1; i++) {
    if (cx >= pts[i].x && cx <= pts[i + 1].x) {
      idx = i;
      break;
    }
  }

  const h = dx[idx];
  const t = (cx - pts[idx].x) / h;
  const t2 = t * t;
  const t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + t;
  const h01 = -2 * t3 + 3 * t2;
  const h11 = t3 - t2;

  return clamp01(
    h00 * pts[idx].y +
      h10 * h * tangents[idx] +
      h01 * pts[idx + 1].y +
      h11 * h * tangents[idx + 1]
  );
}

/** Bake a curve channel into a 256-entry 8-bit LUT (0..255). */
export function bakeCurveLut256(
  points: readonly CurveControlPoint[]
): Uint8Array {
  const out = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    const val = evaluateMonotonicCurve(points, i / 255);
    out[i] = Math.max(0, Math.min(255, Math.round(val * 255)));
  }
  return out;
}

/** Bake RGB + Luma curves into a packed 256x1 RGBA8 buffer (R, G, B, Luma). */
export function bakeRGBCurvesRGBA256(curves: RGBCurvesSpec): Uint8Array {
  const rLut = bakeCurveLut256(curves.r);
  const gLut = bakeCurveLut256(curves.g);
  const bLut = bakeCurveLut256(curves.b);
  const lLut = bakeCurveLut256(curves.luma);
  const packed = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    packed[i * 4] = rLut[i];
    packed[i * 4 + 1] = gLut[i];
    packed[i * 4 + 2] = bLut[i];
    packed[i * 4 + 3] = lLut[i];
  }
  return packed;
}

// === Client-Side .cube 3D LUT Parser (up to 65^3) ===

export function parseCubeLutText(content: string): ParsedCubeLut {
  const warnings: string[] = [];
  let title = 'Untitled LUT';
  let size = 0;
  let domainMin: [number, number, number] = [0, 0, 0];
  let domainMax: [number, number, number] = [1, 1, 1];
  const rawValues: number[] = [];

  const lines = content.split(/\r?\n/);
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const trimmed = lines[lineIdx].trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const upper = trimmed.toUpperCase();
    if (upper.startsWith('TITLE')) {
      const match = trimmed.match(/^TITLE\s+"?([^"]*)"?$/i);
      if (match && match[1].trim()) {
        title = match[1].trim();
      }
      continue;
    }

    if (upper.startsWith('LUT_3D_SIZE')) {
      const parts = trimmed.split(/\s+/);
      const parsedSize = Number.parseInt(parts[1] ?? '', 10);
      if (!Number.isFinite(parsedSize) || parsedSize < 2 || parsedSize > MAX_CUBE_LUT_SIZE) {
        throw new Error(
          `Invalid LUT_3D_SIZE (${parts[1] ?? ''}). Expected integer between 2 and ${MAX_CUBE_LUT_SIZE}.`
        );
      }
      size = parsedSize;
      continue;
    }

    if (upper.startsWith('LUT_1D_SIZE')) {
      throw new Error('1D .cube LUTs are not supported; expected a 3D LUT (LUT_3D_SIZE).');
    }

    if (upper.startsWith('DOMAIN_MIN')) {
      const parts = trimmed.split(/\s+/).slice(1).map(Number);
      if (parts.length !== 3 || parts.some((v) => !Number.isFinite(v))) {
        throw new Error(`Invalid DOMAIN_MIN at line ${lineIdx + 1}.`);
      }
      domainMin = [parts[0], parts[1], parts[2]];
      continue;
    }

    if (upper.startsWith('DOMAIN_MAX')) {
      const parts = trimmed.split(/\s+/).slice(1).map(Number);
      if (parts.length !== 3 || parts.some((v) => !Number.isFinite(v))) {
        throw new Error(`Invalid DOMAIN_MAX at line ${lineIdx + 1}.`);
      }
      domainMax = [parts[0], parts[1], parts[2]];
      continue;
    }

    if (upper.startsWith('LUT_3D_INPUT_RANGE') || upper.startsWith('LUT_1D_INPUT_RANGE')) {
      warnings.push(`Ignored optional header directive at line ${lineIdx + 1}.`);
      continue;
    }

    const parts = trimmed.split(/\s+/);
    if (parts.length >= 3) {
      const r = Number(parts[0]);
      const g = Number(parts[1]);
      const b = Number(parts[2]);
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
        throw new Error(`Non-numeric RGB triplet at line ${lineIdx + 1}.`);
      }
      rawValues.push(r, g, b);
    }
  }

  if (size < 2) {
    throw new Error('Missing LUT_3D_SIZE header in .cube file.');
  }
  const expectedTriplets = size * size * size;
  const actualTriplets = rawValues.length / 3;
  if (actualTriplets !== expectedTriplets) {
    throw new Error(
      `Expected ${expectedTriplets} RGB entries for ${size}x${size}x${size} LUT, found ${actualTriplets}.`
    );
  }

  for (let i = 0; i < 3; i++) {
    if (domainMax[i] <= domainMin[i]) {
      throw new Error('DOMAIN_MAX must be strictly greater than DOMAIN_MIN.');
    }
  }

  return {
    title,
    size,
    domainMin,
    domainMax,
    data: new Float32Array(rawValues),
    isValid: true,
    warnings,
  };
}
