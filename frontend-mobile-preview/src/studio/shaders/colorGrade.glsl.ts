/**
 * GLSL ES 3.00 Shaders for IMAGEX Studio Sprint 3 — WS1 Color Grading Pro:
 * - Primary grading (Exposure, Contrast, Highlights/Shadows/Whites/Blacks, Temp/Tint, Sat/Vibrance, Vignette)
 * - Color Wheels (Lift / Gamma / Gain + Offset with RGB + Luma)
 * - 8-Channel Selective HSL (Red, Orange, Yellow, Green, Aqua, Blue, Purple, Magenta)
 * - RGB + Luma Curves via 256x1 RGBA8 lookup texture
 * - 3D LUT (.cube up to 65^3) via native WebGL2 `sampler3D`
 * - Cross-Camera Color Match in CIE Lab space (I-04)
 * - Before/After Wipe comparison (B-14: vertical, horizontal, split 50/50)
 * - Highlight Zebra overlay (B-12)
 */

export const COLOR_GRADE_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_position;
layout(location = 1) in vec2 a_texCoord;

out vec2 v_texCoord;

void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
  v_texCoord = a_texCoord;
}
`;

export const COLOR_GRADE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler3D;

in vec2 v_texCoord;
out vec4 outColor;

uniform sampler2D u_sourceTex;
uniform sampler2D u_curvesLut;   // 256x1 RGBA: R=red curve, G=green curve, B=blue curve, A=luma curve
uniform sampler3D u_lut3d;       // 3D LUT texture (RGBA8 normalized)

uniform int u_gradeEnabled;

// Primary uniforms
uniform float u_exposure;        // EV stops (-3..3)
uniform float u_contrast;        // -1..1
uniform float u_highlights;      // -1..1
uniform float u_shadows;         // -1..1
uniform float u_whites;          // -1..1
uniform float u_blacks;          // -1..1
uniform float u_temperature;     // -1..1
uniform float u_tint;            // -1..1
uniform float u_saturation;      // -1..1
uniform float u_vibrance;        // -1..1
uniform float u_vignette;        // -1..1

// Color Wheels (rgb = tint -1..1, a = luma -1..1)
uniform vec4 u_wheelLift;
uniform vec4 u_wheelGamma;
uniform vec4 u_wheelGain;
uniform vec4 u_wheelOffset;

// 8-channel HSL: vec3(hueDeg, satDelta -1..1, lumaDelta -1..1)
// Order: 0=red, 1=orange, 2=yellow, 3=green, 4=aqua, 5=blue, 6=purple, 7=magenta
uniform vec3 u_hslChannels[8];
uniform int u_hslActive;

// Curves
uniform int u_curvesActive;

// 3D LUT
uniform int u_lutEnabled;
uniform float u_lutIntensity;    // 0..1
uniform float u_lutSize;         // e.g. 33.0
uniform vec3 u_lutDomainMin;
uniform vec3 u_lutDomainMax;

// Color Match (CIE Lab Reinhard transfer I-04)
uniform int u_matchEnabled;
uniform float u_matchStrength;   // 0..1
uniform vec3 u_matchSrcMean;
uniform vec3 u_matchSrcStd;
uniform vec3 u_matchDstMean;
uniform vec3 u_matchDstStd;

// Before/After Wipe (B-14)
// 0 = off, 1 = vertical, 2 = horizontal, 3 = split_50_50
uniform int u_wipeMode;
uniform float u_wipePos;         // 0..1
uniform int u_wipeSwap;

// Zebra Overlay (B-12)
uniform int u_zebraEnabled;
uniform float u_zebraThreshold;  // 0.70..1.00
uniform float u_zebraTime;
uniform vec2 u_resolution;

const vec3 LUMA_BT709 = vec3(0.2126, 0.7152, 0.0722);

vec3 rgb2hsl(vec3 c) {
  float maxC = max(c.r, max(c.g, c.b));
  float minC = min(c.r, min(c.g, c.b));
  float l = 0.5 * (maxC + minC);
  float d = maxC - minC;
  if (d < 1e-5) {
    return vec3(0.0, 0.0, l);
  }
  float s = l > 0.5 ? d / (2.0 - maxC - minC) : d / max(1e-5, maxC + minC);
  float h = 0.0;
  if (maxC == c.r) {
    h = (c.g - c.b) / d + (c.g < c.b ? 6.0 : 0.0);
  } else if (maxC == c.g) {
    h = (c.b - c.r) / d + 2.0;
  } else {
    h = (c.r - c.g) / d + 4.0;
  }
  h /= 6.0;
  return vec3(h, s, l);
}

float hue2rgb(float p, float q, float t) {
  if (t < 0.0) t += 1.0;
  if (t > 1.0) t -= 1.0;
  if (t < 1.0 / 6.0) return p + (q - p) * 6.0 * t;
  if (t < 0.5) return q;
  if (t < 2.0 / 3.0) return p + (q - p) * (2.0 / 3.0 - t) * 6.0;
  return p;
}

vec3 hsl2rgb(vec3 hsl) {
  float h = fract(hsl.x);
  float s = clamp(hsl.y, 0.0, 1.0);
  float l = clamp(hsl.z, 0.0, 1.0);
  if (s < 1e-5) {
    return vec3(l);
  }
  float q = l < 0.5 ? l * (1.0 + s) : l + s - l * s;
  float p = 2.0 * l - q;
  return vec3(
    hue2rgb(p, q, h + 1.0 / 3.0),
    hue2rgb(p, q, h),
    hue2rgb(p, q, h - 1.0 / 3.0)
  );
}

float angularDistanceDeg(float a, float b) {
  float diff = abs(mod(a - b + 540.0, 360.0) - 180.0);
  return diff;
}

vec3 applyHsl8(vec3 color) {
  vec3 hsl = rgb2hsl(clamp(color, 0.0, 1.0));
  if (hsl.y < 0.01) {
    return color;
  }
  float hueDeg = hsl.x * 360.0;
  float centers[8] = float[8](0.0, 30.0, 60.0, 120.0, 180.0, 240.0, 280.0, 320.0);
  float widths[8]  = float[8](30.0, 30.0, 45.0, 60.0, 60.0, 50.0, 40.0, 40.0);

  float totalHueShift = 0.0;
  float totalSatShift = 0.0;
  float totalLumShift = 0.0;

  for (int i = 0; i < 8; i++) {
    float dist = angularDistanceDeg(hueDeg, centers[i]);
    float w = smoothstep(widths[i], 0.0, dist);
    totalHueShift += w * (u_hslChannels[i].x / 360.0);
    totalSatShift += w * u_hslChannels[i].y;
    totalLumShift += w * u_hslChannels[i].z;
  }

  hsl.x = fract(hsl.x + totalHueShift);
  hsl.y = clamp(hsl.y * (1.0 + totalSatShift), 0.0, 1.0);
  hsl.z = clamp(hsl.z + totalLumShift * 0.35 * hsl.y, 0.0, 1.0);
  return hsl2rgb(hsl);
}

// sRGB <-> CIE Lab (D65) for Cross-Camera Color Match I-04
vec3 srgbToLinear(vec3 c) {
  vec3 lo = c / 12.92;
  vec3 hi = pow((c + 0.055) / 1.055, vec3(2.4));
  return mix(lo, hi, step(vec3(0.04045), c));
}

vec3 linearToSrgb(vec3 c) {
  vec3 clamped = max(c, vec3(0.0));
  vec3 lo = clamped * 12.92;
  vec3 hi = 1.055 * pow(clamped, vec3(1.0 / 2.4)) - 0.055;
  return clamp(mix(lo, hi, step(vec3(0.0031308), clamped)), 0.0, 1.0);
}

vec3 labF(vec3 t) {
  const float delta = 6.0 / 29.0;
  const float delta3 = delta * delta * delta;
  vec3 hi = pow(max(t, vec3(1e-6)), vec3(1.0 / 3.0));
  vec3 lo = t / (3.0 * delta * delta) + (4.0 / 29.0);
  return mix(lo, hi, step(vec3(delta3), t));
}

vec3 labFInv(vec3 t) {
  const float delta = 6.0 / 29.0;
  vec3 hi = t * t * t;
  vec3 lo = 3.0 * delta * delta * (t - 4.0 / 29.0);
  return mix(lo, hi, step(vec3(delta), t));
}

vec3 srgbToLab(vec3 rgb) {
  vec3 lin = srgbToLinear(clamp(rgb, 0.0, 1.0));
  // sRGB -> XYZ (D65)
  vec3 xyz;
  xyz.x = dot(lin, vec3(0.4124564, 0.3575761, 0.1804375));
  xyz.y = dot(lin, vec3(0.2126729, 0.7151522, 0.0721750));
  xyz.z = dot(lin, vec3(0.0193339, 0.1191920, 0.9503041));
  vec3 norm = xyz / vec3(0.95047, 1.00000, 1.08883);
  vec3 f = labF(norm);
  return vec3(116.0 * f.y - 16.0, 500.0 * (f.x - f.y), 200.0 * (f.y - f.z));
}

vec3 labToSrgb(vec3 lab) {
  float fy = (lab.x + 16.0) / 116.0;
  float fx = lab.y / 500.0 + fy;
  float fz = fy - lab.z / 200.0;
  vec3 xyz = labFInv(vec3(fx, fy, fz)) * vec3(0.95047, 1.00000, 1.08883);
  vec3 lin;
  lin.r = dot(xyz, vec3( 3.2404542, -1.5371385, -0.4985314));
  lin.g = dot(xyz, vec3(-0.9692660,  1.8760108,  0.0415560));
  lin.b = dot(xyz, vec3( 0.0556434, -0.2040259,  1.0572252));
  return linearToSrgb(lin);
}

vec3 applyColorMatch(vec3 color) {
  vec3 lab = srgbToLab(color);
  vec3 safeSrcStd = max(u_matchSrcStd, vec3(1e-3));
  vec3 transferred = (lab - u_matchSrcMean) * (u_matchDstStd / safeSrcStd) + u_matchDstMean;
  transferred.x = clamp(transferred.x, 0.0, 100.0);
  vec3 matchedRgb = labToSrgb(transferred);
  return mix(color, matchedRgb, clamp(u_matchStrength, 0.0, 1.0));
}

vec3 applyPrimaryAndWheels(vec3 color, vec2 uv) {
  vec3 c = color;

  // 1. Exposure (EV)
  c *= exp2(u_exposure);

  // 2. Temperature & Tint
  c.r += u_temperature * 0.14;
  c.b -= u_temperature * 0.14;
  c.g += u_tint * 0.10;
  c.r -= u_tint * 0.05;
  c.b -= u_tint * 0.05;

  // 3. Contrast around 0.5 pivot
  float contrastFactor = 1.0 + u_contrast * 0.75;
  c = (c - 0.5) * contrastFactor + 0.5;

  // 4. Tonal zones (Blacks, Shadows, Highlights, Whites)
  float luma = dot(clamp(c, 0.0, 1.0), LUMA_BT709);
  float shadowWeight = 1.0 - smoothstep(0.0, 0.55, luma);
  float highlightWeight = smoothstep(0.45, 1.0, luma);
  float blackWeight = 1.0 - smoothstep(0.0, 0.25, luma);
  float whiteWeight = smoothstep(0.75, 1.0, luma);
  c += u_shadows * 0.25 * shadowWeight;
  c += u_highlights * 0.25 * highlightWeight;
  c += u_blacks * 0.20 * blackWeight;
  c += u_whites * 0.20 * whiteWeight;

  // 5. Color Wheels (ASC-CDL / Lift-Gamma-Gain + Offset)
  vec3 lift = (u_wheelLift.rgb + vec3(u_wheelLift.a)) * 0.35;
  vec3 gain = vec3(1.0) + (u_wheelGain.rgb + vec3(u_wheelGain.a)) * 0.65;
  vec3 gammaCtrl = (u_wheelGamma.rgb + vec3(u_wheelGamma.a)) * 0.65;
  vec3 gammaExp = vec3(1.0) / max(vec3(0.2), vec3(1.0) + gammaCtrl);
  vec3 offset = (u_wheelOffset.rgb + vec3(u_wheelOffset.a)) * 0.25;

  c = clamp(c * gain + lift * (1.0 - c) + offset, 0.0, 1.0);
  c = pow(max(c, vec3(0.0)), gammaExp);

  // 6. Saturation & Vibrance
  float lumaPost = dot(c, LUMA_BT709);
  float satMax = max(c.r, max(c.g, c.b));
  float satMin = min(c.r, min(c.g, c.b));
  float pixelSat = satMax - satMin;
  float vibranceBoost = u_vibrance * (1.0 - pixelSat);
  float totalSat = max(0.0, 1.0 + u_saturation + vibranceBoost);
  c = mix(vec3(lumaPost), c, totalSat);

  // 7. Vignette
  if (abs(u_vignette) > 0.001) {
    vec2 centered = uv - 0.5;
    float dist = length(centered) * 1.41421356;
    float vig = smoothstep(0.35, 1.05, dist);
    c *= clamp(1.0 - vig * u_vignette * 0.75, 0.0, 2.0);
  }

  return clamp(c, 0.0, 1.0);
}

vec3 applyCurves(vec3 color) {
  vec3 c = clamp(color, 0.0, 1.0);
  // Apply master Luma curve first via alpha channel, then per-channel R, G, B
  float lR = texture(u_curvesLut, vec2(c.r, 0.5)).a;
  float lG = texture(u_curvesLut, vec2(c.g, 0.5)).a;
  float lB = texture(u_curvesLut, vec2(c.b, 0.5)).a;
  float outR = texture(u_curvesLut, vec2(lR, 0.5)).r;
  float outG = texture(u_curvesLut, vec2(lG, 0.5)).g;
  float outB = texture(u_curvesLut, vec2(lB, 0.5)).b;
  return vec3(outR, outG, outB);
}

vec3 applyLut3d(vec3 color) {
  vec3 domainSpan = max(u_lutDomainMax - u_lutDomainMin, vec3(1e-5));
  vec3 normalized = clamp((color - u_lutDomainMin) / domainSpan, 0.0, 1.0);
  float scale = (u_lutSize - 1.0) / max(u_lutSize, 2.0);
  float bias = 0.5 / max(u_lutSize, 2.0);
  vec3 lutCoord = normalized * scale + bias;
  vec3 lutColor = texture(u_lut3d, lutCoord).rgb;
  return mix(color, lutColor, clamp(u_lutIntensity, 0.0, 1.0));
}

bool isOriginalSide(vec2 uv) {
  if (u_wipeMode == 0) return false;
  float pos = (u_wipeMode == 3) ? 0.5 : clamp(u_wipePos, 0.0, 1.0);
  bool leftOrTop = (u_wipeMode == 2) ? (uv.y < pos) : (uv.x < pos);
  return (u_wipeSwap == 1) ? !leftOrTop : leftOrTop;
}

void main() {
  vec4 src = texture(u_sourceTex, v_texCoord);
  vec3 original = src.rgb;
  vec3 graded = original;

  if (u_gradeEnabled == 1) {
    graded = applyPrimaryAndWheels(graded, v_texCoord);
    if (u_hslActive == 1) {
      graded = applyHsl8(graded);
    }
    if (u_curvesActive == 1) {
      graded = applyCurves(graded);
    }
    if (u_lutEnabled == 1 && u_lutIntensity > 0.001 && u_lutSize >= 2.0) {
      graded = applyLut3d(graded);
    }
    if (u_matchEnabled == 1 && u_matchStrength > 0.001) {
      graded = applyColorMatch(graded);
    }
  }

  vec3 finalRgb = isOriginalSide(v_texCoord) ? original : graded;

  // Zebra overexposure overlay (B-12)
  if (u_zebraEnabled == 1) {
    float luma = dot(finalRgb, LUMA_BT709);
    if (luma >= u_zebraThreshold) {
      vec2 px = v_texCoord * max(u_resolution, vec2(1.0));
      float stripe = step(0.5, fract((px.x + px.y) / 10.0 + u_zebraTime * 0.75));
      vec3 zebraColor = mix(vec3(0.05), vec3(1.0, 0.92, 0.25), stripe);
      finalRgb = mix(finalRgb, zebraColor, 0.72);
    }
  }

  outColor = vec4(finalRgb, src.a);
}
`;
