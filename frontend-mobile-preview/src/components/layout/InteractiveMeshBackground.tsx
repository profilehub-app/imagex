import React, { useEffect, useRef, useState } from 'react';
import { ThemeMode } from '../../types';

export type FluidBackgroundStyle = 'mesh-v1' | 'fluid-hd' | 'fluid-classic';

interface InteractiveMeshBackgroundProps {
  enabled: boolean;
  theme?: ThemeMode;
  style?: FluidBackgroundStyle;
  brightness?: number;
  mouseStrength?: number;
}

interface ThemeFluidPalette {
  base: [number, number, number];
  colors: Array<[number, number, number]>;
  lightMode: boolean;
  exposure: number;
}

const THEME_PALETTES: Record<string, ThemeFluidPalette> = {
  'dark-slate': {
    base: [0.035, 0.051, 0.090], // #090d17
    colors: [
      [0.23, 0.51, 0.96], // Electric Blue
      [0.06, 0.72, 0.83], // Neon Cyan
      [0.49, 0.23, 0.93], // Vivid Violet
      [0.39, 0.40, 0.95], // Electric Indigo
      [0.18, 0.83, 0.65], // Mint Glow
    ],
    lightMode: false,
    exposure: 1.15,
  },
  'deep-oled': {
    base: [0.008, 0.008, 0.016], // Deep OLED Obsidian
    colors: [
      [0.48, 0.22, 0.96], // Neon Violet
      [0.04, 0.76, 0.92], // Electric Cyan
      [0.92, 0.26, 0.62], // Neon Magenta
      [0.34, 0.38, 0.98], // Deep Indigo
      [0.14, 0.84, 0.60], // Emerald Neon
    ],
    lightMode: false,
    exposure: 1.2,
  },
  'cyber-studio': {
    base: [0.031, 0.024, 0.078], // #080614
    colors: [
      [0.66, 0.33, 0.97], // Cyber Purple
      [0.93, 0.28, 0.60], // Hot Magenta
      [0.39, 0.40, 0.95], // Indigo
      [0.14, 0.83, 0.72], // Cyber Teal
      [0.49, 0.23, 0.93], // Royal Violet
    ],
    lightMode: false,
    exposure: 1.2,
  },
  'hub-violet': {
    base: [0.043, 0.035, 0.078], // #0B0914 (Stitch Violet Dark)
    colors: [
      [0.49, 0.23, 0.93], // #7C3AED
      [0.65, 0.55, 0.98], // #A78BFA
      [0.39, 0.40, 0.95], // #6366F1
      [0.20, 0.83, 0.60], // #34D399
      [0.93, 0.28, 0.60], // #EC4899
    ],
    lightMode: false,
    exposure: 1.18,
  },
  'clean-light': {
    base: [0.945, 0.960, 0.992], // Soft Pearl Light
    colors: [
      [0.42, 0.52, 0.98], // Soft Periwinkle
      [0.65, 0.45, 0.96], // Luminous Lavender
      [0.20, 0.78, 0.92], // Sky Cyan
      [0.95, 0.50, 0.74], // Soft Rose
      [0.26, 0.84, 0.68], // Fresh Mint
    ],
    lightMode: true,
    exposure: 0.78,
  },
};

// =============================================================================
// SHARED VERTEX SHADER
// =============================================================================
const BASE_VERTEX_SHADER = `
precision highp float;
attribute vec2 aPosition;
varying vec2 vUv;
varying vec2 vL;
varying vec2 vR;
varying vec2 vT;
varying vec2 vB;
uniform vec2 texelSize;
void main() {
  vUv = aPosition * 0.5 + 0.5;
  vL = vUv - vec2(texelSize.x, 0.0);
  vR = vUv + vec2(texelSize.x, 0.0);
  vT = vUv + vec2(0.0, texelSize.y);
  vB = vUv - vec2(0.0, texelSize.y);
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`;

// =============================================================================
// SYSTEM 1 (mesh-v1): APPROVED VELVETY FLUID MESH (ZERO MOUSE INTERFERENCE)
// =============================================================================
const SYSTEM1_MESH_SHADER = `
precision highp float;
varying vec2 vUv;
uniform vec2 uRes;
uniform float uTime;
uniform float uBrightness;
uniform float uLightMode;
uniform vec3 uBase;
uniform vec3 uC0;
uniform vec3 uC1;
uniform vec3 uC2;
uniform vec3 uC3;
uniform vec3 uC4;

vec2 hash2(vec2 p) {
  p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
  return -1.0 + 2.0 * fract(sin(p) * 43758.5453123);
}

float snoise(vec2 p) {
  const float K1 = 0.366025404;
  const float K2 = 0.211324865;
  vec2 i = floor(p + (p.x + p.y) * K1);
  vec2 a = p - i + (i.x + i.y) * K2;
  vec2 o = (a.x > a.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
  vec2 b = a - o + K2;
  vec2 c = a - 1.0 + 2.0 * K2;
  vec3 h = max(0.5 - vec3(dot(a,a), dot(b,b), dot(c,c)), 0.0);
  vec3 n = h*h*h*h * vec3(dot(a, hash2(i)), dot(b, hash2(i+o)), dot(c, hash2(i+1.0)));
  return dot(n, vec3(70.0));
}

float fbm(vec2 p) {
  float v = 0.0; float amp = 0.5;
  mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 4; i++) {
    v += amp * snoise(p);
    p = rot * p * 1.88 + vec2(1.7, 9.2);
    amp *= 0.5;
  }
  return v;
}

void main() {
  float aspect = uRes.x / max(uRes.y, 1.0);
  vec2 wp = vec2((vUv.x - 0.5) * aspect, vUv.y - 0.5);
  float t = uTime * 0.19;

  vec2 q = vec2(
    fbm(wp * 1.10 + vec2(t * 0.72, -t * 0.42)),
    fbm(wp * 1.10 + vec2(-t * 0.52 + 4.3, t * 0.62 + 1.9))
  );
  vec2 r = vec2(
    fbm(wp * 1.28 + 1.40 * q + vec2(1.7 + t * 0.38, 9.2 - t * 0.32)),
    fbm(wp * 1.28 + 1.40 * q + vec2(8.3 - t * 0.42, 2.8 + t * 0.48))
  );
  float f = fbm(wp * 1.05 + 1.25 * r + vec2(t * 0.24, -t * 0.20));

  vec2 o1 = vec2(0.56 * aspect * sin(t * 0.65), 0.42 * cos(t * 0.48));
  vec2 o2 = vec2(0.52 * aspect * cos(t * 0.54 + 1.8), 0.40 * sin(t * 0.72 + 1.0));
  vec2 o3 = vec2(0.58 * aspect * sin(t * 0.46 + 3.4), 0.44 * sin(t * 0.60 + 2.5));
  vec2 o4 = vec2(0.48 * aspect * cos(t * 0.70 + 4.8), 0.38 * cos(t * 0.56 + 1.4));

  float d1 = exp(-dot(wp - o1 + q * 0.22, wp - o1 + q * 0.22) * 1.35);
  float d2 = exp(-dot(wp - o2 + r * 0.22, wp - o2 + r * 0.22) * 1.50);
  float d3 = exp(-dot(wp - o3 - q * 0.20, wp - o3 - q * 0.20) * 1.30);
  float d4 = exp(-dot(wp - o4 + r * 0.18, wp - o4 + r * 0.18) * 1.65);

  vec3 col = uBase;
  float b = uBrightness;
  col = mix(col, uC0, clamp((d1 * 0.42 + smoothstep(-0.35, 0.75, f) * 0.16) * b, 0.0, 0.54));
  col = mix(col, uC2, clamp((d3 * 0.36 + smoothstep(-0.20, 0.80, q.x) * 0.13) * b, 0.0, 0.46));
  col = mix(col, uC3, clamp((d2 * 0.26 + smoothstep(0.10, 0.90, r.x) * 0.08) * b, 0.0, 0.32));
  col = mix(col, uC4, clamp((d4 * 0.26 + smoothstep(0.20, 0.90, f * q.y + 0.3) * 0.10) * b, 0.0, 0.32));

  if (uLightMode > 0.5) {
    col = mix(uBase, col, 0.48);
  } else {
    float vig = smoothstep(1.50, 0.22, length(wp * vec2(0.75, 0.92)));
    col = mix(uBase, col, 0.74 + 0.26 * vig);
  }
  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

// =============================================================================
// SHARED NAVIER-STOKES PASSES (SYSTEM 2 HD & SYSTEM 3 CLASSIC ORIGINAL)
// =============================================================================
const SPLAT_SHADER_CLASSIC = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uTarget;
uniform float aspectRatio;
uniform vec3 color;
uniform vec2 point;
uniform float radius;
void main() {
  vec2 p = vUv - point;
  p.x *= aspectRatio;
  vec3 splat = exp(-dot(p, p) / max(radius, 0.0001)) * color;
  vec3 base = texture2D(uTarget, vUv).xyz;
  gl_FragColor = vec4(base + splat, 1.0);
}
`;

const SPLAT_SHADER_HD = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uTarget;
uniform float aspectRatio;
uniform vec3 color;
uniform vec2 point;
uniform float radius;
uniform float isDye;
void main() {
  vec2 p = vUv - point;
  p.x *= aspectRatio;
  vec3 splat = exp(-dot(p, p) / max(radius, 0.0001)) * color;
  vec3 base = texture2D(uTarget, vUv).xyz;
  if (isDye > 0.5) {
    vec3 next = base + splat * max(0.25, 1.0 - max(base.r, max(base.g, base.b)) * 0.42);
    gl_FragColor = vec4(min(next, vec3(1.85)), 1.0);
  } else {
    gl_FragColor = vec4(base + splat, 1.0);
  }
}
`;

const FORCE_FIELD_SHADER = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uVelocity;
uniform float aspectRatio;
uniform float uTime;
uniform vec2 uMouse;
uniform float uMouseActive;
uniform float uMouseStrength;
uniform float dt;

void main() {
  vec2 vel = texture2D(uVelocity, vUv).xy;
  vec2 p = vUv * 2.0 - 1.0;
  p.x *= aspectRatio;
  float t = uTime * 0.28;
  vec2 globalFlow = vec2(
    sin(p.y * 2.1 + t) * 0.42 + cos((p.x - p.y) * 1.4 - t * 0.75) * 0.28,
    cos(p.x * 1.8 - t * 0.9) * 0.42 + sin((p.x + p.y) * 1.3 + t * 0.65) * 0.28
  );
  vec2 centerPull = -p * 0.08 * smoothstep(0.55, 1.35, length(p));
  vel += (globalFlow + centerPull) * dt * 1.35;

  if (uMouseActive > 0.01 && uMouseStrength > 0.001) {
    vec2 toMouse = uMouse - vUv;
    toMouse.x *= aspectRatio;
    float dist = length(toMouse);
    float attractRadius = 0.42;
    float falloff = exp(-(dist * dist) / (2.0 * attractRadius * attractRadius));
    vec2 dir = toMouse / max(dist, 0.025);
    float radialFactor = smoothstep(0.015, 0.14, dist) * falloff;
    vec2 tangent = vec2(-dir.y, dir.x);
    vec2 attractForce = (dir * 2.4 + tangent * 0.65 * sin(t * 1.6)) * radialFactor * uMouseActive * uMouseStrength;
    vel += attractForce * dt * 1.85;
  }

  float speed = length(vel);
  if (speed > 18.0) {
    vel = (vel / speed) * 18.0;
  }
  gl_FragColor = vec4(vel, 0.0, 1.0);
}
`;

const ADVECTION_SHADER_CLASSIC = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uVelocity;
uniform sampler2D uSource;
uniform vec2 texelSize;
uniform float dt;
uniform float dissipation;
void main() {
  vec2 coord = vUv - dt * texture2D(uVelocity, vUv).xy * texelSize;
  vec4 result = texture2D(uSource, clamp(coord, vec2(0.001), vec2(0.999)));
  float decay = 1.0 + dissipation * dt;
  gl_FragColor = result / decay;
}
`;

const ADVECTION_SHADER_HD = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uVelocity;
uniform sampler2D uSource;
uniform vec2 texelSize;
uniform vec2 srcTexelSize;
uniform float dt;
uniform float dissipation;

vec4 bilerp(sampler2D sam, vec2 uv, vec2 tsize) {
  vec2 st = uv / tsize - 0.5;
  vec2 iuv = floor(st);
  vec2 fuv = fract(st);
  vec4 a = texture2D(sam, (iuv + vec2(0.5, 0.5)) * tsize);
  vec4 b = texture2D(sam, (iuv + vec2(1.5, 0.5)) * tsize);
  vec4 c = texture2D(sam, (iuv + vec2(0.5, 1.5)) * tsize);
  vec4 d = texture2D(sam, (iuv + vec2(1.5, 1.5)) * tsize);
  return mix(mix(a, b, fuv.x), mix(c, d, fuv.x), fuv.y);
}

void main() {
  vec2 vel = bilerp(uVelocity, vUv, texelSize).xy;
  vec2 coord = clamp(vUv - dt * vel * texelSize * 1.75, vec2(0.002), vec2(0.998));
  vec4 result = bilerp(uSource, coord, srcTexelSize);
  gl_FragColor = result / (1.0 + dissipation * dt);
}
`;

const DIVERGENCE_SHADER = `
precision highp float;
varying vec2 vUv;
varying vec2 vL;
varying vec2 vR;
varying vec2 vT;
varying vec2 vB;
uniform sampler2D uVelocity;
void main() {
  float L = texture2D(uVelocity, vL).x;
  float R = texture2D(uVelocity, vR).x;
  float T = texture2D(uVelocity, vT).y;
  float B = texture2D(uVelocity, vB).y;
  vec2 C = texture2D(uVelocity, vUv).xy;
  if (vL.x < 0.0) { L = -C.x; }
  if (vR.x > 1.0) { R = -C.x; }
  if (vT.y > 1.0) { T = -C.y; }
  if (vB.y < 0.0) { B = -C.y; }
  float div = 0.5 * (R - L + T - B);
  gl_FragColor = vec4(div, 0.0, 0.0, 1.0);
}
`;

const CURL_SHADER = `
precision highp float;
varying vec2 vUv;
varying vec2 vL;
varying vec2 vR;
varying vec2 vT;
varying vec2 vB;
uniform sampler2D uVelocity;
void main() {
  float L = texture2D(uVelocity, vL).y;
  float R = texture2D(uVelocity, vR).y;
  float T = texture2D(uVelocity, vT).x;
  float B = texture2D(uVelocity, vB).x;
  float vorticity = R - L - T + B;
  gl_FragColor = vec4(0.5 * vorticity, 0.0, 0.0, 1.0);
}
`;

const VORTICITY_SHADER = `
precision highp float;
varying vec2 vUv;
varying vec2 vL;
varying vec2 vR;
varying vec2 vT;
varying vec2 vB;
uniform sampler2D uVelocity;
uniform sampler2D uCurl;
uniform float curl;
uniform float dt;
void main() {
  float L = texture2D(uCurl, vL).x;
  float R = texture2D(uCurl, vR).x;
  float T = texture2D(uCurl, vT).x;
  float B = texture2D(uCurl, vB).x;
  float C = texture2D(uCurl, vUv).x;
  vec2 force = 0.5 * vec2(abs(T) - abs(B), abs(R) - abs(L));
  force /= length(force) + 0.0001;
  force *= curl * C;
  force.y *= -1.0;
  vec2 vel = texture2D(uVelocity, vUv).xy;
  gl_FragColor = vec4(vel + force * dt, 0.0, 1.0);
}
`;

const CLEAR_SHADER = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uTexture;
uniform float value;
void main() {
  gl_FragColor = value * texture2D(uTexture, vUv);
}
`;

const PRESSURE_SHADER = `
precision highp float;
varying vec2 vUv;
varying vec2 vL;
varying vec2 vR;
varying vec2 vT;
varying vec2 vB;
uniform sampler2D uPressure;
uniform sampler2D uDivergence;
void main() {
  float L = texture2D(uPressure, vL).x;
  float R = texture2D(uPressure, vR).x;
  float T = texture2D(uPressure, vT).x;
  float B = texture2D(uPressure, vB).x;
  float divergence = texture2D(uDivergence, vUv).x;
  float pressure = (L + R + B + T - divergence) * 0.25;
  gl_FragColor = vec4(pressure, 0.0, 0.0, 1.0);
}
`;

const GRADIENT_SUBTRACT_SHADER = `
precision highp float;
varying vec2 vUv;
varying vec2 vL;
varying vec2 vR;
varying vec2 vT;
varying vec2 vB;
uniform sampler2D uPressure;
uniform sampler2D uVelocity;
void main() {
  float L = texture2D(uPressure, vL).x;
  float R = texture2D(uPressure, vR).x;
  float T = texture2D(uPressure, vT).x;
  float B = texture2D(uPressure, vB).x;
  vec2 vel = texture2D(uVelocity, vUv).xy;
  vel.xy -= vec2(R - L, T - B);
  gl_FragColor = vec4(vel, 0.0, 1.0);
}
`;

// SYSTEM 2 DISPLAY (HD smoothed + chroma-preserving anti-whiteout)
const DISPLAY_SHADER_HD = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uDye;
uniform vec2 dyeTexel;
uniform vec3 uBaseColor;
uniform float uLightMode;
uniform float uBrightness;

void main() {
  vec3 c0 = texture2D(uDye, vUv).rgb;
  vec3 c1 = texture2D(uDye, vUv + vec2(dyeTexel.x, 0.0)).rgb;
  vec3 c2 = texture2D(uDye, vUv - vec2(dyeTexel.x, 0.0)).rgb;
  vec3 c3 = texture2D(uDye, vUv + vec2(0.0, dyeTexel.y)).rgb;
  vec3 c4 = texture2D(uDye, vUv - vec2(0.0, dyeTexel.y)).rgb;
  vec3 dye = max(c0 * 0.72 + (c1 + c2 + c3 + c4) * 0.07, vec3(0.0));

  vec3 mapped = 1.0 - exp(-dye * 1.18);
  float minCh = min(mapped.r, min(mapped.g, mapped.b));
  mapped = max(mapped - vec3(minCh * 0.48), vec3(0.0));
  float peak = max(mapped.r, max(mapped.g, mapped.b));
  float maxPeak = 0.64 * uBrightness;
  if (peak > maxPeak) {
    mapped *= (maxPeak / peak);
  }

  vec3 col;
  if (uLightMode > 0.5) {
    col = mix(uBaseColor, mapped * 0.85 + vec3(0.20), clamp(length(mapped) * 0.55, 0.0, 0.42));
    gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
  } else {
    col = uBaseColor + mapped * 0.95;
    vec2 vigP = (vUv - 0.5) * vec2(1.15, 1.25);
    float vig = smoothstep(1.22, 0.18, length(vigP));
    col = mix(uBaseColor, col, 0.74 + 0.26 * vig);
    gl_FragColor = vec4(clamp(col, 0.0, 0.88), 1.0);
  }
}
`;

// SYSTEM 3 DISPLAY (EXACT ORIGINAL MAIN-BRANCH DISPLAY SHADER)
const DISPLAY_SHADER_CLASSIC = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uDye;
uniform vec3 uBaseColor;
uniform float uLightMode;
uniform float uExposure;
uniform vec2 uMouse;
uniform float uMouseActive;
uniform float aspectRatio;

void main() {
  vec3 dye = max(texture2D(uDye, vUv).rgb, vec3(0.0));
  vec3 mapped = 1.0 - exp(-dye * uExposure);

  vec2 d = vUv - uMouse;
  d.x *= aspectRatio;
  float cursorHalo = exp(-dot(d, d) / 0.16) * 0.10 * uMouseActive;

  vec3 col;
  if (uLightMode > 0.5) {
    col = mix(uBaseColor, mapped * 0.85 + vec3(0.18), clamp(length(mapped) * 0.52, 0.0, 0.42));
    col = mix(col, vec3(0.75, 0.68, 0.99), cursorHalo * 0.65);
  } else {
    col = uBaseColor + mapped * 0.72 + vec3(0.55, 0.42, 0.96) * cursorHalo;
    vec2 vigP = (vUv - 0.5) * vec2(1.15, 1.25);
    float vig = smoothstep(1.15, 0.18, length(vigP));
    col = mix(uBaseColor, col, 0.72 + 0.28 * vig);
  }

  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

interface FBO {
  texture: WebGLTexture;
  fbo: WebGLFramebuffer;
  width: number;
  height: number;
  texelSizeX: number;
  texelSizeY: number;
}

interface DoubleFBO {
  width: number;
  height: number;
  texelSizeX: number;
  texelSizeY: number;
  read: FBO;
  write: FBO;
  swap: () => void;
}

interface ShaderProgram {
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
}

function createProgram(
  gl: WebGLRenderingContext | WebGL2RenderingContext,
  vsSource: string,
  fsSource: string
): ShaderProgram | null {
  const vs = gl.createShader(gl.VERTEX_SHADER);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  if (!vs || !fs) return null;
  gl.shaderSource(vs, vsSource);
  gl.compileShader(vs);
  if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.shaderSource(fs, fsSource);
  gl.compileShader(fs);
  if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  const uniforms: Record<string, WebGLUniformLocation | null> = {};
  const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < count; i++) {
    const info = gl.getActiveUniform(program, i);
    if (info) uniforms[info.name] = gl.getUniformLocation(program, info.name);
  }
  return { program, uniforms };
}

export const InteractiveMeshBackground: React.FC<InteractiveMeshBackgroundProps> = ({
  enabled,
  theme = 'hub-violet',
  style = 'fluid-hd',
  brightness = 0.85,
  mouseStrength = 1.0,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const paletteRef = useRef<ThemeFluidPalette>(THEME_PALETTES[theme] || THEME_PALETTES['hub-violet']);
  const brightnessRef = useRef<number>(brightness);
  const mouseStrengthRef = useRef<number>(mouseStrength);
  const [fallbackMode, setFallbackMode] = useState(false);

  useEffect(() => {
    paletteRef.current = THEME_PALETTES[theme] || THEME_PALETTES['hub-violet'];
  }, [theme]);

  useEffect(() => {
    brightnessRef.current = Math.min(1.4, Math.max(0.35, brightness));
  }, [brightness]);

  useEffect(() => {
    mouseStrengthRef.current = Math.min(1.8, Math.max(0, mouseStrength));
  }, [mouseStrength]);

  useEffect(() => {
    if (!enabled) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    const params: WebGLContextAttributes = {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'default',
    };

    let gl: WebGL2RenderingContext | WebGLRenderingContext | null = null;
    let isWebGL2 = false;
    try {
      gl = canvas.getContext('webgl2', params) as WebGL2RenderingContext | null;
      if (gl) {
        isWebGL2 = true;
      } else {
        gl = (canvas.getContext('webgl', params) ||
          canvas.getContext('experimental-webgl', params)) as WebGLRenderingContext | null;
      }
    } catch {
      gl = null;
    }

    if (!gl) {
      setFallbackMode(true);
      return;
    }

    const quadBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, -1, 1, 1, 1, 1, -1]), gl.STATIC_DRAW);
    const indexBuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 0, 2, 3]), gl.STATIC_DRAW);

    const isCoarse = window.matchMedia?.('(pointer: coarse)').matches;
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    const resize = () => {
      if (!canvas) return;
      const dpr = Math.min(window.devicePixelRatio || 1, isCoarse ? 1.0 : 1.25);
      const w = Math.max(1, Math.floor(window.innerWidth * dpr));
      const h = Math.max(1, Math.floor(window.innerHeight * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
    };
    resize();

    const blit = (target: FBO | null, prog: ShaderProgram) => {
      if (!gl) return;
      if (target) {
        gl.viewport(0, 0, target.width, target.height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      } else {
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
      const posLoc = gl.getAttribLocation(prog.program, 'aPosition');
      gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
      gl.enableVertexAttribArray(posLoc);
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuf);
      gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    };

    // =========================================================================
    // PATH A: SYSTEM 1 (mesh-v1) — APPROVED VELVETY FLUID MESH (NO FBOs NEEDED)
    // =========================================================================
    if (style === 'mesh-v1') {
      const sys1Prog = createProgram(gl, BASE_VERTEX_SHADER, SYSTEM1_MESH_SHADER);
      if (!sys1Prog) {
        if (quadBuf) gl.deleteBuffer(quadBuf);
        if (indexBuf) gl.deleteBuffer(indexBuf);
        setFallbackMode(true);
        return;
      }
      setFallbackMode(false);

      let rafId = 0;
      let isHidden = document.hidden;
      let isResizing = false;
      let resizeTimer: number | null = null;
      const startTime = performance.now();

      const drawMeshFrame = (now: number) => {
        if (!gl) return;
        const elapsed = (now - startTime) * 0.001;
        const pal = paletteRef.current;

        gl.useProgram(sys1Prog.program);
        gl.uniform2f(sys1Prog.uniforms.texelSize, 0, 0);
        gl.uniform2f(sys1Prog.uniforms.uRes, canvas.width, canvas.height);
        gl.uniform1f(sys1Prog.uniforms.uTime, elapsed);
        gl.uniform1f(sys1Prog.uniforms.uBrightness, brightnessRef.current);
        gl.uniform1f(sys1Prog.uniforms.uLightMode, pal.lightMode ? 1.0 : 0.0);
        gl.uniform3fv(sys1Prog.uniforms.uBase, pal.base);
        gl.uniform3fv(sys1Prog.uniforms.uC0, pal.colors[0]);
        gl.uniform3fv(sys1Prog.uniforms.uC1, pal.colors[1]);
        gl.uniform3fv(sys1Prog.uniforms.uC2, pal.colors[2]);
        gl.uniform3fv(sys1Prog.uniforms.uC3, pal.colors[3]);
        gl.uniform3fv(sys1Prog.uniforms.uC4, pal.colors[4]);
        blit(null, sys1Prog);
      };

      const stepMesh = (now: number) => {
        if (isHidden || isResizing || !gl) return;
        drawMeshFrame(now);

        if (!prefersReducedMotion) {
          rafId = window.requestAnimationFrame(stepMesh);
        }
      };

      const handleMeshResize = () => {
        isResizing = true;
        window.cancelAnimationFrame(rafId);
        if (resizeTimer !== null) window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(() => {
          resizeTimer = null;
          isResizing = false;
          resize();
          if (!isHidden && gl) {
            drawMeshFrame(performance.now());
            if (!prefersReducedMotion) {
              rafId = window.requestAnimationFrame(stepMesh);
            }
          }
        }, 140);
      };

      const handleVisibility = () => {
        isHidden = document.hidden;
        if (!isHidden && !isResizing) {
          window.cancelAnimationFrame(rafId);
          rafId = window.requestAnimationFrame(stepMesh);
        } else {
          window.cancelAnimationFrame(rafId);
        }
      };
      const handleContextLost = (e: Event) => {
        e.preventDefault();
        window.cancelAnimationFrame(rafId);
        setFallbackMode(true);
      };

      window.addEventListener('resize', handleMeshResize, { passive: true });
      document.addEventListener('visibilitychange', handleVisibility);
      canvas.addEventListener('webglcontextlost', handleContextLost, false);
      rafId = window.requestAnimationFrame(stepMesh);

      return () => {
        window.cancelAnimationFrame(rafId);
        if (resizeTimer !== null) window.clearTimeout(resizeTimer);
        window.removeEventListener('resize', handleMeshResize);
        document.removeEventListener('visibilitychange', handleVisibility);
        canvas.removeEventListener('webglcontextlost', handleContextLost);
        if (gl) {
          gl.deleteProgram(sys1Prog.program);
          if (quadBuf) gl.deleteBuffer(quadBuf);
          if (indexBuf) gl.deleteBuffer(indexBuf);
        }
      };
    }

    // =========================================================================
    // PATH B: SYSTEM 2 (fluid-hd) & SYSTEM 3 (fluid-classic) NAVIER-STOKES FBO
    // =========================================================================
    const isHd = style === 'fluid-hd';

    let halfFloatTexType: number;
    let internalFormat: number;
    let format: number;
    let supportLinear = false;

    if (isWebGL2) {
      const gl2 = gl as WebGL2RenderingContext;
      const extFloat = gl2.getExtension('EXT_color_buffer_float');
      supportLinear = Boolean(gl2.getExtension('OES_texture_float_linear'));
      halfFloatTexType = gl2.HALF_FLOAT;
      internalFormat = extFloat ? gl2.RGBA16F : gl2.RGBA;
      format = gl2.RGBA;
      if (!extFloat) halfFloatTexType = gl2.UNSIGNED_BYTE;
    } else {
      const halfFloatExt = gl.getExtension('OES_texture_half_float');
      supportLinear = Boolean(gl.getExtension('OES_texture_half_float_linear'));
      halfFloatTexType = halfFloatExt ? halfFloatExt.HALF_FLOAT_OES : gl.UNSIGNED_BYTE;
      internalFormat = gl.RGBA;
      format = gl.RGBA;
    }

    const splatProg = createProgram(gl, BASE_VERTEX_SHADER, isHd ? SPLAT_SHADER_HD : SPLAT_SHADER_CLASSIC);
    const forceProg = createProgram(gl, BASE_VERTEX_SHADER, FORCE_FIELD_SHADER);
    const advectionProg = createProgram(gl, BASE_VERTEX_SHADER, isHd ? ADVECTION_SHADER_HD : ADVECTION_SHADER_CLASSIC);
    const divergenceProg = createProgram(gl, BASE_VERTEX_SHADER, DIVERGENCE_SHADER);
    const curlProg = createProgram(gl, BASE_VERTEX_SHADER, CURL_SHADER);
    const vorticityProg = createProgram(gl, BASE_VERTEX_SHADER, VORTICITY_SHADER);
    const clearProg = createProgram(gl, BASE_VERTEX_SHADER, CLEAR_SHADER);
    const pressureProg = createProgram(gl, BASE_VERTEX_SHADER, PRESSURE_SHADER);
    const gradSubProg = createProgram(gl, BASE_VERTEX_SHADER, GRADIENT_SUBTRACT_SHADER);
    const displayProg = createProgram(gl, BASE_VERTEX_SHADER, isHd ? DISPLAY_SHADER_HD : DISPLAY_SHADER_CLASSIC);

    const allPrograms = [
      splatProg, forceProg, advectionProg, divergenceProg, curlProg,
      vorticityProg, clearProg, pressureProg, gradSubProg, displayProg,
    ];

    if (allPrograms.some(p => !p)) {
      allPrograms.forEach(p => p && gl?.deleteProgram(p.program));
      if (quadBuf) gl.deleteBuffer(quadBuf);
      if (indexBuf) gl.deleteBuffer(indexBuf);
      setFallbackMode(true);
      return;
    }

    const createdTextures: WebGLTexture[] = [];
    const createdFBOs: WebGLFramebuffer[] = [];

    const createFBO = (w: number, h: number, filtering: number): FBO | null => {
      if (!gl) return null;
      gl.activeTexture(gl.TEXTURE0);
      const texture = gl.createTexture();
      const fbo = gl.createFramebuffer();
      if (!texture || !fbo) return null;
      createdTextures.push(texture);
      createdFBOs.push(fbo);

      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filtering);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filtering);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, format, halfFloatTexType, null);

      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return null;

      gl.viewport(0, 0, w, h);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);

      return { texture, fbo, width: w, height: h, texelSizeX: 1 / w, texelSizeY: 1 / h };
    };

    const createDoubleFBO = (w: number, h: number, filtering: number): DoubleFBO | null => {
      const fbo1 = createFBO(w, h, filtering);
      const fbo2 = createFBO(w, h, filtering);
      if (!fbo1 || !fbo2) return null;
      const obj: DoubleFBO = {
        width: w,
        height: h,
        texelSizeX: fbo1.texelSizeX,
        texelSizeY: fbo1.texelSizeY,
        read: fbo1,
        write: fbo2,
        swap() {
          const tmp = obj.read;
          obj.read = obj.write;
          obj.write = tmp;
        },
      };
      return obj;
    };

    const simBase = isHd ? (isCoarse ? 144 : 224) : (isCoarse ? 96 : 128);
    const dyeBase = isHd ? (isCoarse ? 384 : 640) : (isCoarse ? 320 : 512);

    const getRes = (baseRes: number) => {
      const aspect = Math.max(window.innerWidth, 1) / Math.max(window.innerHeight, 1);
      if (aspect > 1) return { w: Math.round(baseRes * aspect), h: baseRes };
      return { w: baseRes, h: Math.round(baseRes / Math.max(aspect, 0.35)) };
    };

    const simRes = getRes(simBase);
    const dyeRes = getRes(dyeBase);
    const filterMode = supportLinear ? gl.LINEAR : gl.NEAREST;

    const velocity = createDoubleFBO(simRes.w, simRes.h, filterMode);
    const dye = createDoubleFBO(dyeRes.w, dyeRes.h, filterMode);
    const pressure = createDoubleFBO(simRes.w, simRes.h, gl.NEAREST);
    const divergence = createFBO(simRes.w, simRes.h, gl.NEAREST);
    const curl = createFBO(simRes.w, simRes.h, gl.NEAREST);

    if (!velocity || !dye || !pressure || !divergence || !curl) {
      createdTextures.forEach(t => gl?.deleteTexture(t));
      createdFBOs.forEach(f => gl?.deleteFramebuffer(f));
      allPrograms.forEach(p => p && gl?.deleteProgram(p.program));
      if (quadBuf) gl.deleteBuffer(quadBuf);
      if (indexBuf) gl.deleteBuffer(indexBuf);
      setFallbackMode(true);
      return;
    }
    setFallbackMode(false);

    const bindTex = (unit: number, tex: WebGLTexture) => {
      if (!gl) return unit;
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      return unit;
    };

    const splat = (
      x: number,
      y: number,
      dx: number,
      dy: number,
      color: [number, number, number],
      radius: number
    ) => {
      if (!gl || !splatProg) return;
      const aspect = Math.max(canvas.width, 1) / Math.max(canvas.height, 1);

      gl.useProgram(splatProg.program);
      gl.uniform1f(splatProg.uniforms.aspectRatio, aspect);
      gl.uniform2f(splatProg.uniforms.point, x, y);

      if (isHd && splatProg.uniforms.isDye) gl.uniform1f(splatProg.uniforms.isDye, 0.0);
      gl.uniform1i(splatProg.uniforms.uTarget, bindTex(0, velocity.read.texture));
      gl.uniform3f(splatProg.uniforms.color, dx, dy, 0.0);
      gl.uniform1f(splatProg.uniforms.radius, radius);
      blit(velocity.write, splatProg);
      velocity.swap();

      if (isHd && splatProg.uniforms.isDye) gl.uniform1f(splatProg.uniforms.isDye, 1.0);
      gl.uniform1i(splatProg.uniforms.uTarget, bindTex(0, dye.read.texture));
      gl.uniform3f(splatProg.uniforms.color, color[0], color[1], color[2]);
      gl.uniform1f(splatProg.uniforms.radius, radius * 1.15);
      blit(dye.write, splatProg);
      dye.swap();
    };

    // Seed initial swirling plumes across all 4 quadrants
    const initColors = paletteRef.current.colors;
    const seeds: Array<[number, number, number, number, number]> = [
      [0.20, 0.72, 2.4, -1.6, 0],
      [0.78, 0.75, -2.2, -1.8, 1],
      [0.25, 0.24, 2.6, 1.5, 2],
      [0.76, 0.28, -2.5, 1.9, 3],
      [0.50, 0.50, 1.8, 2.0, 4],
    ];
    const seedGain = isHd ? 0.65 : 0.9;
    const seedRadius = isHd ? 0.085 : 0.09;
    for (const [sx, sy, sdx, sdy, idx] of seeds) {
      const c = initColors[idx % initColors.length];
      splat(sx, sy, sdx * 6.5, sdy * 6.5, [c[0] * seedGain, c[1] * seedGain, c[2] * seedGain], seedRadius);
    }

    const pointer = {
      x: 0.5,
      y: 0.5,
      targetX: 0.5,
      targetY: 0.5,
      prevX: 0.5,
      prevY: 0.5,
      active: 0,
      targetActive: 0,
      lastMoveTime: 0,
    };

    const handlePointerMove = (e: PointerEvent) => {
      const w = Math.max(window.innerWidth, 1);
      const h = Math.max(window.innerHeight, 1);
      pointer.targetX = Math.min(1, Math.max(0, e.clientX / w));
      pointer.targetY = Math.min(1, Math.max(0, 1 - e.clientY / h));
      pointer.targetActive = 1.0;
      pointer.lastMoveTime = performance.now();
    };

    const handlePointerLeave = () => {
      pointer.targetActive = 0.0;
    };

    let rafId = 0;
    let isHidden = document.hidden;
    let lastTime = performance.now();
    const startTime = lastTime;

    const step = (now: number) => {
      if (isHidden || !gl) return;
      const dt = Math.max(0.001, Math.min((now - lastTime) * 0.001, 1 / 30));
      lastTime = now;
      const elapsed = (now - startTime) * 0.001;
      const pal = paletteRef.current;
      const mStr = mouseStrengthRef.current;
      const bright = brightnessRef.current;

      pointer.prevX = pointer.x;
      pointer.prevY = pointer.y;
      pointer.x += (pointer.targetX - pointer.x) * 0.14;
      pointer.y += (pointer.targetY - pointer.y) * 0.14;
      const idleFactor = now - pointer.lastMoveTime > 4000 ? 0.35 : 1.0;
      pointer.active += (pointer.targetActive * idleFactor - pointer.active) * 0.06;

      if (!prefersReducedMotion) {
        // 1. 3 Continuous traveling orbital emitter jets
        for (let i = 0; i < 3; i++) {
          const phase = elapsed * (0.24 + i * 0.07) + i * 2.094;
          const ex = 0.5 + 0.38 * Math.sin(phase) * Math.cos(phase * 0.53);
          const ey = 0.5 + 0.38 * Math.cos(phase * 0.87 + i * 1.1);
          const edx = Math.cos(phase) * 9.5;
          const edy = -Math.sin(phase * 0.87 + i * 1.1) * 9.5;
          const c = pal.colors[(i + Math.floor(elapsed * 0.12)) % pal.colors.length];
          const dyeScale = (isHd ? 0.044 : 0.048) * dt * 60;
          splat(
            ex,
            ey,
            edx * dt * 14,
            edy * dt * 14,
            [c[0] * dyeScale, c[1] * dyeScale, c[2] * dyeScale],
            isHd ? 0.06 : 0.065
          );
        }

        // 2. Cursor wake momentum splat + dye ribbon
        const mdx = pointer.x - pointer.prevX;
        const mdy = pointer.y - pointer.prevY;
        const moveMag = Math.hypot(mdx, mdy);
        if (moveMag > 0.0005 && pointer.active > 0.05 && mStr > 0.001) {
          const c = pal.colors[Math.floor(elapsed * 0.45) % pal.colors.length];
          const forceGain = (isHd ? 340.0 : 360.0) * mStr;
          const dyeGain = Math.min(isHd ? 0.24 : 0.22, moveMag * 3.4) * mStr;
          splat(
            pointer.x,
            pointer.y,
            mdx * forceGain,
            mdy * forceGain,
            [c[0] * dyeGain, c[1] * dyeGain, c[2] * dyeGain],
            isHd ? 0.030 : 0.032
          );
        }

        // 3. Global circulation + broad-radius cursor attraction
        const aspect = Math.max(canvas.width, 1) / Math.max(canvas.height, 1);
        gl.useProgram(forceProg!.program);
        gl.uniform1i(forceProg!.uniforms.uVelocity, bindTex(0, velocity.read.texture));
        gl.uniform1f(forceProg!.uniforms.aspectRatio, aspect);
        gl.uniform1f(forceProg!.uniforms.uTime, elapsed);
        gl.uniform2f(forceProg!.uniforms.uMouse, pointer.x, pointer.y);
        gl.uniform1f(forceProg!.uniforms.uMouseActive, pointer.active);
        gl.uniform1f(forceProg!.uniforms.uMouseStrength, mStr);
        gl.uniform1f(forceProg!.uniforms.dt, dt);
        blit(velocity.write, forceProg!);
        velocity.swap();

        // 4. Curl + Vorticity Confinement
        gl.useProgram(curlProg!.program);
        gl.uniform2f(curlProg!.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
        gl.uniform1i(curlProg!.uniforms.uVelocity, bindTex(0, velocity.read.texture));
        blit(curl, curlProg!);

        gl.useProgram(vorticityProg!.program);
        gl.uniform2f(vorticityProg!.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
        gl.uniform1i(vorticityProg!.uniforms.uVelocity, bindTex(0, velocity.read.texture));
        gl.uniform1i(vorticityProg!.uniforms.uCurl, bindTex(1, curl.texture));
        gl.uniform1f(vorticityProg!.uniforms.curl, isHd ? 28.0 : 24.0);
        gl.uniform1f(vorticityProg!.uniforms.dt, dt);
        blit(velocity.write, vorticityProg!);
        velocity.swap();

        // 5. Divergence + Pressure Jacobi + Gradient Subtract
        gl.useProgram(divergenceProg!.program);
        gl.uniform2f(divergenceProg!.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
        gl.uniform1i(divergenceProg!.uniforms.uVelocity, bindTex(0, velocity.read.texture));
        blit(divergence, divergenceProg!);

        gl.useProgram(clearProg!.program);
        gl.uniform1i(clearProg!.uniforms.uTexture, bindTex(0, pressure.read.texture));
        gl.uniform1f(clearProg!.uniforms.value, 0.8);
        blit(pressure.write, clearProg!);
        pressure.swap();

        gl.useProgram(pressureProg!.program);
        gl.uniform2f(pressureProg!.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
        gl.uniform1i(pressureProg!.uniforms.uDivergence, bindTex(0, divergence.texture));
        const jacobiIters = isHd ? 18 : 16;
        for (let i = 0; i < jacobiIters; i++) {
          gl.uniform1i(pressureProg!.uniforms.uPressure, bindTex(1, pressure.read.texture));
          blit(pressure.write, pressureProg!);
          pressure.swap();
        }

        gl.useProgram(gradSubProg!.program);
        gl.uniform2f(gradSubProg!.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
        gl.uniform1i(gradSubProg!.uniforms.uPressure, bindTex(0, pressure.read.texture));
        gl.uniform1i(gradSubProg!.uniforms.uVelocity, bindTex(1, velocity.read.texture));
        blit(velocity.write, gradSubProg!);
        velocity.swap();

        // 6. Advect velocity & dye
        gl.useProgram(advectionProg!.program);
        gl.uniform2f(advectionProg!.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
        if (isHd && advectionProg!.uniforms.srcTexelSize) {
          gl.uniform2f(advectionProg!.uniforms.srcTexelSize, velocity.texelSizeX, velocity.texelSizeY);
        }
        gl.uniform1i(advectionProg!.uniforms.uVelocity, bindTex(0, velocity.read.texture));
        gl.uniform1i(advectionProg!.uniforms.uSource, bindTex(1, velocity.read.texture));
        gl.uniform1f(advectionProg!.uniforms.dt, dt);
        gl.uniform1f(advectionProg!.uniforms.dissipation, isHd ? 0.32 : 0.35);
        blit(velocity.write, advectionProg!);
        velocity.swap();

        if (isHd && advectionProg!.uniforms.srcTexelSize) {
          gl.uniform2f(advectionProg!.uniforms.srcTexelSize, dye.texelSizeX, dye.texelSizeY);
        }
        gl.uniform1i(advectionProg!.uniforms.uSource, bindTex(1, dye.read.texture));
        gl.uniform1f(advectionProg!.uniforms.dissipation, isHd ? 0.25 : 0.24);
        blit(dye.write, advectionProg!);
        dye.swap();
      }

      // 7. Display composite
      const aspect = Math.max(canvas.width, 1) / Math.max(canvas.height, 1);
      gl.useProgram(displayProg!.program);
      gl.uniform1i(displayProg!.uniforms.uDye, bindTex(0, dye.read.texture));
      gl.uniform3f(displayProg!.uniforms.uBaseColor, pal.base[0], pal.base[1], pal.base[2]);
      gl.uniform1f(displayProg!.uniforms.uLightMode, pal.lightMode ? 1.0 : 0.0);

      if (isHd) {
        gl.uniform2f(displayProg!.uniforms.dyeTexel, dye.texelSizeX, dye.texelSizeY);
        gl.uniform1f(displayProg!.uniforms.uBrightness, bright);
      } else {
        gl.uniform1f(displayProg!.uniforms.uExposure, pal.exposure * (bright / 0.85));
        gl.uniform2f(displayProg!.uniforms.uMouse, pointer.x, pointer.y);
        gl.uniform1f(displayProg!.uniforms.uMouseActive, pointer.active * Math.min(1.0, mStr));
        gl.uniform1f(displayProg!.uniforms.aspectRatio, aspect);
      }
      blit(null, displayProg!);

      if (!prefersReducedMotion && !isResizingFluid) {
        rafId = window.requestAnimationFrame(step);
      }
    };

    let isResizingFluid = false;
    let fluidResizeTimer: number | null = null;
    const handleFluidResize = () => {
      isResizingFluid = true;
      window.cancelAnimationFrame(rafId);
      if (fluidResizeTimer !== null) window.clearTimeout(fluidResizeTimer);
      fluidResizeTimer = window.setTimeout(() => {
        fluidResizeTimer = null;
        isResizingFluid = false;
        resize();
        if (!isHidden && gl) {
          lastTime = performance.now();
          // Synchronous single display blit so the resized backbuffer never flashes blank
          const pal = paletteRef.current;
          const bright = brightnessRef.current;
          const mStr = mouseStrengthRef.current;
          const aspect = Math.max(canvas.width, 1) / Math.max(canvas.height, 1);
          gl.useProgram(displayProg!.program);
          gl.uniform1i(displayProg!.uniforms.uDye, bindTex(0, dye.read.texture));
          gl.uniform3f(displayProg!.uniforms.uBaseColor, pal.base[0], pal.base[1], pal.base[2]);
          gl.uniform1f(displayProg!.uniforms.uLightMode, pal.lightMode ? 1.0 : 0.0);
          if (isHd) {
            gl.uniform2f(displayProg!.uniforms.dyeTexel, dye.texelSizeX, dye.texelSizeY);
            gl.uniform1f(displayProg!.uniforms.uBrightness, bright);
          } else {
            gl.uniform1f(displayProg!.uniforms.uExposure, pal.exposure * (bright / 0.85));
            gl.uniform2f(displayProg!.uniforms.uMouse, pointer.x, pointer.y);
            gl.uniform1f(displayProg!.uniforms.uMouseActive, pointer.active * Math.min(1.0, mStr));
            gl.uniform1f(displayProg!.uniforms.aspectRatio, aspect);
          }
          blit(null, displayProg!);
          if (!prefersReducedMotion) {
            rafId = window.requestAnimationFrame(step);
          }
        }
      }, 140);
    };

    const handleVisibility = () => {
      isHidden = document.hidden;
      if (!isHidden && !isResizingFluid) {
        lastTime = performance.now();
        window.cancelAnimationFrame(rafId);
        rafId = window.requestAnimationFrame(step);
      } else {
        window.cancelAnimationFrame(rafId);
      }
    };

    const handleContextLost = (e: Event) => {
      e.preventDefault();
      window.cancelAnimationFrame(rafId);
      setFallbackMode(true);
    };

    window.addEventListener('resize', handleFluidResize, { passive: true });
    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    window.addEventListener('pointerup', handlePointerLeave, { passive: true });
    window.addEventListener('pointercancel', handlePointerLeave, { passive: true });
    document.addEventListener('pointerleave', handlePointerLeave, { passive: true });
    document.addEventListener('visibilitychange', handleVisibility);
    canvas.addEventListener('webglcontextlost', handleContextLost, false);

    rafId = window.requestAnimationFrame(step);

    return () => {
      window.cancelAnimationFrame(rafId);
      if (fluidResizeTimer !== null) window.clearTimeout(fluidResizeTimer);
      window.removeEventListener('resize', handleFluidResize);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerLeave);
      window.removeEventListener('pointercancel', handlePointerLeave);
      document.removeEventListener('pointerleave', handlePointerLeave);
      document.removeEventListener('visibilitychange', handleVisibility);
      canvas.removeEventListener('webglcontextlost', handleContextLost);
      if (gl) {
        createdTextures.forEach(t => gl?.deleteTexture(t));
        createdFBOs.forEach(f => gl?.deleteFramebuffer(f));
        allPrograms.forEach(p => p && gl?.deleteProgram(p.program));
        if (quadBuf) gl.deleteBuffer(quadBuf);
        if (indexBuf) gl.deleteBuffer(indexBuf);
      }
    };
  }, [enabled, style]);

  if (!enabled) return null;

  return (
    <div
      id="ambient-webgl-stage"
      data-testid="interactive-mesh-background"
      data-fluid-engine={fallbackMode ? 'css-fallback' : style}
      aria-hidden="true"
      className="fixed inset-0 pointer-events-none overflow-hidden z-0"
    >
      {fallbackMode ? (
        <div
          className="w-full h-full"
          style={{
            background:
              theme === 'clean-light'
                ? 'radial-gradient(680px circle at 25% 30%, rgba(167, 139, 250, 0.26), transparent 60%), radial-gradient(760px circle at 75% 70%, rgba(56, 189, 248, 0.22), transparent 60%), #eef2ff'
                : 'radial-gradient(680px circle at 50% 45%, rgba(167, 139, 250, 0.18), transparent 65%), radial-gradient(900px circle at 14% 28%, rgba(109, 40, 217, 0.28), transparent 60%), radial-gradient(820px circle at 72% 24%, rgba(52, 211, 153, 0.14), transparent 58%), radial-gradient(960px circle at 48% 92%, rgba(99, 102, 241, 0.24), transparent 62%), #0B0D14',
          }}
        />
      ) : (
        <canvas
          ref={canvasRef}
          className="block w-full h-full"
          style={{ width: '100%', height: '100%' }}
        />
      )}
    </div>
  );
};
