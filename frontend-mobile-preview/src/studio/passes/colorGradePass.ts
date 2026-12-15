/**
 * WebGL2 Color Grading Post-Processing Pass for IMAGEX Studio (Sprint 3 — WS1).
 *
 * Designed to plug cleanly into `WebGLCompositor.ts` in Phase B or run standalone
 * against any `WebGL2RenderingContext`. Includes:
 * - Full ColorGradeSpec uniform upload (Primary, Wheels, 8-ch HSL, Curves 256x1 RGBA8, 3D LUT, Lab Color Match)
 * - Before/After Wipe (B-14) and Highlight Zebra (B-12) uniforms
 * - WebGL context loss/restore lifecycle (`RT-09`)
 * - Graceful Canvas2D fallback (`applyColorGradeCanvas2D`)
 */

import {
  COLOR_GRADE_FRAGMENT_SHADER,
  COLOR_GRADE_VERTEX_SHADER,
} from '../shaders/colorGrade.glsl';
import {
  HSL_CHANNELS,
  bakeRGBCurvesRGBA256,
  createDefaultColorGradeSpec,
  type BeforeAfterWipeConfig,
  type ColorGradeSpec,
  type ParsedCubeLut,
  type ZebraOverlayConfig,
} from '../types/colorGradingTypes';

interface UniformLocations {
  u_sourceTex: WebGLUniformLocation | null;
  u_curvesLut: WebGLUniformLocation | null;
  u_lut3d: WebGLUniformLocation | null;
  u_gradeEnabled: WebGLUniformLocation | null;
  u_exposure: WebGLUniformLocation | null;
  u_contrast: WebGLUniformLocation | null;
  u_highlights: WebGLUniformLocation | null;
  u_shadows: WebGLUniformLocation | null;
  u_whites: WebGLUniformLocation | null;
  u_blacks: WebGLUniformLocation | null;
  u_temperature: WebGLUniformLocation | null;
  u_tint: WebGLUniformLocation | null;
  u_saturation: WebGLUniformLocation | null;
  u_vibrance: WebGLUniformLocation | null;
  u_vignette: WebGLUniformLocation | null;
  u_wheelLift: WebGLUniformLocation | null;
  u_wheelGamma: WebGLUniformLocation | null;
  u_wheelGain: WebGLUniformLocation | null;
  u_wheelOffset: WebGLUniformLocation | null;
  u_hslChannels: WebGLUniformLocation | null;
  u_hslActive: WebGLUniformLocation | null;
  u_curvesActive: WebGLUniformLocation | null;
  u_lutEnabled: WebGLUniformLocation | null;
  u_lutIntensity: WebGLUniformLocation | null;
  u_lutSize: WebGLUniformLocation | null;
  u_lutDomainMin: WebGLUniformLocation | null;
  u_lutDomainMax: WebGLUniformLocation | null;
  u_matchEnabled: WebGLUniformLocation | null;
  u_matchStrength: WebGLUniformLocation | null;
  u_matchSrcMean: WebGLUniformLocation | null;
  u_matchSrcStd: WebGLUniformLocation | null;
  u_matchDstMean: WebGLUniformLocation | null;
  u_matchDstStd: WebGLUniformLocation | null;
  u_wipeMode: WebGLUniformLocation | null;
  u_wipePos: WebGLUniformLocation | null;
  u_wipeSwap: WebGLUniformLocation | null;
  u_zebraEnabled: WebGLUniformLocation | null;
  u_zebraThreshold: WebGLUniformLocation | null;
  u_zebraTime: WebGLUniformLocation | null;
  u_resolution: WebGLUniformLocation | null;
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) {
    throw new Error('Failed to allocate WebGL2 shader.');
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? 'Unknown shader compile error';
    gl.deleteShader(shader);
    throw new Error(`ColorGradePass shader compile failed: ${log}`);
  }
  return shader;
}

function linkProgram(
  gl: WebGL2RenderingContext,
  vsSource: string,
  fsSource: string
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSource);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSource);
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error('Failed to allocate WebGL2 program.');
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? 'Unknown link error';
    gl.deleteProgram(program);
    throw new Error(`ColorGradePass program link failed: ${log}`);
  }
  return program;
}

export class ColorGradePass {
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private vbo: WebGLBuffer | null = null;
  private curvesTexture: WebGLTexture | null = null;
  private lut3dTexture: WebGLTexture | null = null;
  private uniforms: UniformLocations | null = null;

  private grade: ColorGradeSpec = createDefaultColorGradeSpec();
  private wipe: BeforeAfterWipeConfig = { mode: 'off', position: 0.5, swapSides: false };
  private zebra: ZebraOverlayConfig = { enabled: false, thresholdPct: 95 };
  private activeLut: ParsedCubeLut | null = null;
  private curvesDirty = true;
  private lutDirty = true;
  private hslFlatBuffer = new Float32Array(24);

  constructor(gl?: WebGL2RenderingContext | null) {
    if (gl) {
      this.initialize(gl);
    }
  }

  public initialize(gl: WebGL2RenderingContext): void {
    this.dispose();
    this.gl = gl;
    this.program = linkProgram(
      gl,
      COLOR_GRADE_VERTEX_SHADER,
      COLOR_GRADE_FRAGMENT_SHADER
    );

    const p = this.program;
    this.uniforms = {
      u_sourceTex: gl.getUniformLocation(p, 'u_sourceTex'),
      u_curvesLut: gl.getUniformLocation(p, 'u_curvesLut'),
      u_lut3d: gl.getUniformLocation(p, 'u_lut3d'),
      u_gradeEnabled: gl.getUniformLocation(p, 'u_gradeEnabled'),
      u_exposure: gl.getUniformLocation(p, 'u_exposure'),
      u_contrast: gl.getUniformLocation(p, 'u_contrast'),
      u_highlights: gl.getUniformLocation(p, 'u_highlights'),
      u_shadows: gl.getUniformLocation(p, 'u_shadows'),
      u_whites: gl.getUniformLocation(p, 'u_whites'),
      u_blacks: gl.getUniformLocation(p, 'u_blacks'),
      u_temperature: gl.getUniformLocation(p, 'u_temperature'),
      u_tint: gl.getUniformLocation(p, 'u_tint'),
      u_saturation: gl.getUniformLocation(p, 'u_saturation'),
      u_vibrance: gl.getUniformLocation(p, 'u_vibrance'),
      u_vignette: gl.getUniformLocation(p, 'u_vignette'),
      u_wheelLift: gl.getUniformLocation(p, 'u_wheelLift'),
      u_wheelGamma: gl.getUniformLocation(p, 'u_wheelGamma'),
      u_wheelGain: gl.getUniformLocation(p, 'u_wheelGain'),
      u_wheelOffset: gl.getUniformLocation(p, 'u_wheelOffset'),
      u_hslChannels: gl.getUniformLocation(p, 'u_hslChannels'),
      u_hslActive: gl.getUniformLocation(p, 'u_hslActive'),
      u_curvesActive: gl.getUniformLocation(p, 'u_curvesActive'),
      u_lutEnabled: gl.getUniformLocation(p, 'u_lutEnabled'),
      u_lutIntensity: gl.getUniformLocation(p, 'u_lutIntensity'),
      u_lutSize: gl.getUniformLocation(p, 'u_lutSize'),
      u_lutDomainMin: gl.getUniformLocation(p, 'u_lutDomainMin'),
      u_lutDomainMax: gl.getUniformLocation(p, 'u_lutDomainMax'),
      u_matchEnabled: gl.getUniformLocation(p, 'u_matchEnabled'),
      u_matchStrength: gl.getUniformLocation(p, 'u_matchStrength'),
      u_matchSrcMean: gl.getUniformLocation(p, 'u_matchSrcMean'),
      u_matchSrcStd: gl.getUniformLocation(p, 'u_matchSrcStd'),
      u_matchDstMean: gl.getUniformLocation(p, 'u_matchDstMean'),
      u_matchDstStd: gl.getUniformLocation(p, 'u_matchDstStd'),
      u_wipeMode: gl.getUniformLocation(p, 'u_wipeMode'),
      u_wipePos: gl.getUniformLocation(p, 'u_wipePos'),
      u_wipeSwap: gl.getUniformLocation(p, 'u_wipeSwap'),
      u_zebraEnabled: gl.getUniformLocation(p, 'u_zebraEnabled'),
      u_zebraThreshold: gl.getUniformLocation(p, 'u_zebraThreshold'),
      u_zebraTime: gl.getUniformLocation(p, 'u_zebraTime'),
      u_resolution: gl.getUniformLocation(p, 'u_resolution'),
    };

    // Full-screen quad (x, y, u, v)
    this.vao = gl.createVertexArray();
    this.vbo = gl.createBuffer();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    const quad = new Float32Array([
      -1, -1, 0, 0,
       1, -1, 1, 0,
      -1,  1, 0, 1,
       1,  1, 1, 1,
    ]);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    gl.bindVertexArray(null);

    // 256x1 RGBA8 Curves LUT texture
    this.curvesTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.curvesTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    // 3D LUT texture (initialized with 2x2x2 identity so sampler3D is always valid)
    this.lut3dTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, this.lut3dTexture);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);

    this.curvesDirty = true;
    this.lutDirty = true;
    this.syncCurvesTexture();
    this.syncLut3dTexture();
  }

  public updateGrade(grade: ColorGradeSpec): void {
    this.grade = grade;
    this.curvesDirty = true;
  }

  public uploadCubeLut(lut: ParsedCubeLut | null): void {
    this.activeLut = lut;
    this.lutDirty = true;
    if (this.gl) {
      this.syncLut3dTexture();
    }
  }

  public setWipe(wipe: BeforeAfterWipeConfig): void {
    this.wipe = wipe;
  }

  public setZebra(zebra: ZebraOverlayConfig): void {
    this.zebra = zebra;
  }

  public handleContextLost(): void {
    this.gl = null;
    this.program = null;
    this.vao = null;
    this.vbo = null;
    this.curvesTexture = null;
    this.lut3dTexture = null;
    this.uniforms = null;
  }

  public handleContextRestored(gl: WebGL2RenderingContext): void {
    this.initialize(gl);
  }

  private syncCurvesTexture(): void {
    if (!this.gl || !this.curvesTexture || !this.curvesDirty) return;
    const gl = this.gl;
    const rgba = bakeRGBCurvesRGBA256(this.grade.curves);
    gl.bindTexture(gl.TEXTURE_2D, this.curvesTexture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8,
      256,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      rgba
    );
    this.curvesDirty = false;
  }

  private syncLut3dTexture(): void {
    if (!this.gl || !this.lut3dTexture || !this.lutDirty) return;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_3D, this.lut3dTexture);

    if (this.activeLut && this.activeLut.isValid && this.activeLut.size >= 2) {
      const { size, data } = this.activeLut;
      const totalTexels = size * size * size;
      const rgba8 = new Uint8Array(totalTexels * 4);
      for (let i = 0; i < totalTexels; i++) {
        const r = Math.max(0, Math.min(1, data[i * 3] ?? 0));
        const g = Math.max(0, Math.min(1, data[i * 3 + 1] ?? 0));
        const b = Math.max(0, Math.min(1, data[i * 3 + 2] ?? 0));
        rgba8[i * 4] = Math.round(r * 255);
        rgba8[i * 4 + 1] = Math.round(g * 255);
        rgba8[i * 4 + 2] = Math.round(b * 255);
        rgba8[i * 4 + 3] = 255;
      }
      gl.texImage3D(
        gl.TEXTURE_3D,
        0,
        gl.RGBA8,
        size,
        size,
        size,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        rgba8
      );
    } else {
      // Identity 2x2x2 fallback
      const identity = new Uint8Array([
        0, 0, 0, 255,       255, 0, 0, 255,
        0, 255, 0, 255,     255, 255, 0, 255,
        0, 0, 255, 255,     255, 0, 255, 255,
        0, 255, 255, 255,   255, 255, 255, 255,
      ]);
      gl.texImage3D(
        gl.TEXTURE_3D,
        0,
        gl.RGBA8,
        2,
        2,
        2,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        identity
      );
    }
    this.lutDirty = false;
  }

  private isHslModified(): boolean {
    for (const ch of HSL_CHANNELS) {
      const adj = this.grade.hsl[ch];
      if (
        Math.abs(adj.hue) > 1e-3 ||
        Math.abs(adj.saturation) > 1e-3 ||
        Math.abs(adj.luminance) > 1e-3
      ) {
        return true;
      }
    }
    return false;
  }

  private areCurvesModified(): boolean {
    const channels = [
      this.grade.curves.luma,
      this.grade.curves.r,
      this.grade.curves.g,
      this.grade.curves.b,
    ];
    for (const pts of channels) {
      if (pts.length !== 2) return true;
      if (
        Math.abs(pts[0].x) > 1e-4 ||
        Math.abs(pts[0].y) > 1e-4 ||
        Math.abs(pts[1].x - 1) > 1e-4 ||
        Math.abs(pts[1].y - 1) > 1e-4
      ) {
        return true;
      }
    }
    return false;
  }

  public render(
    sourceTexture: WebGLTexture,
    width: number,
    height: number,
    targetFramebuffer: WebGLFramebuffer | null = null,
    timeSec = 0
  ): void {
    const gl = this.gl;
    const u = this.uniforms;
    if (!gl || !this.program || !this.vao || !u) return;

    this.syncCurvesTexture();
    this.syncLut3dTexture();

    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFramebuffer);
    gl.viewport(0, 0, Math.max(1, width), Math.max(1, height));
    gl.useProgram(this.program);

    // Bind textures
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
    gl.uniform1i(u.u_sourceTex, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.curvesTexture);
    gl.uniform1i(u.u_curvesLut, 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_3D, this.lut3dTexture);
    gl.uniform1i(u.u_lut3d, 2);

    const g = this.grade;
    const p = g.primary;
    gl.uniform1i(u.u_gradeEnabled, g.enabled ? 1 : 0);
    gl.uniform1f(u.u_exposure, p.exposure);
    gl.uniform1f(u.u_contrast, p.contrast / 100);
    gl.uniform1f(u.u_highlights, p.highlights / 100);
    gl.uniform1f(u.u_shadows, p.shadows / 100);
    gl.uniform1f(u.u_whites, p.whites / 100);
    gl.uniform1f(u.u_blacks, p.blacks / 100);
    gl.uniform1f(u.u_temperature, p.temperature / 100);
    gl.uniform1f(u.u_tint, p.tint / 100);
    gl.uniform1f(u.u_saturation, p.saturation / 100);
    gl.uniform1f(u.u_vibrance, p.vibrance / 100);
    gl.uniform1f(u.u_vignette, p.vignette / 100);

    gl.uniform4f(
      u.u_wheelLift,
      g.wheels.lift.r,
      g.wheels.lift.g,
      g.wheels.lift.b,
      g.wheels.lift.luma
    );
    gl.uniform4f(
      u.u_wheelGamma,
      g.wheels.gamma.r,
      g.wheels.gamma.g,
      g.wheels.gamma.b,
      g.wheels.gamma.luma
    );
    gl.uniform4f(
      u.u_wheelGain,
      g.wheels.gain.r,
      g.wheels.gain.g,
      g.wheels.gain.b,
      g.wheels.gain.luma
    );
    gl.uniform4f(
      u.u_wheelOffset,
      g.wheels.offset.r,
      g.wheels.offset.g,
      g.wheels.offset.b,
      g.wheels.offset.luma
    );

    const hslActive = this.isHslModified();
    gl.uniform1i(u.u_hslActive, hslActive ? 1 : 0);
    for (let i = 0; i < HSL_CHANNELS.length; i++) {
      const ch = g.hsl[HSL_CHANNELS[i]];
      this.hslFlatBuffer[i * 3] = ch.hue;
      this.hslFlatBuffer[i * 3 + 1] = ch.saturation / 100;
      this.hslFlatBuffer[i * 3 + 2] = ch.luminance / 100;
    }
    gl.uniform3fv(u.u_hslChannels, this.hslFlatBuffer);

    gl.uniform1i(u.u_curvesActive, this.areCurvesModified() ? 1 : 0);

    const lutOn =
      Boolean(g.lut?.enabled) &&
      Boolean(this.activeLut?.isValid) &&
      (g.lut?.intensity ?? 0) > 0.001;
    gl.uniform1i(u.u_lutEnabled, lutOn ? 1 : 0);
    gl.uniform1f(u.u_lutIntensity, g.lut?.intensity ?? 0);
    gl.uniform1f(u.u_lutSize, this.activeLut?.size ?? 2);
    const dMin = this.activeLut?.domainMin ?? [0, 0, 0];
    const dMax = this.activeLut?.domainMax ?? [1, 1, 1];
    gl.uniform3f(u.u_lutDomainMin, dMin[0], dMin[1], dMin[2]);
    gl.uniform3f(u.u_lutDomainMax, dMax[0], dMax[1], dMax[2]);

    const cm = g.colorMatch;
    const matchOn =
      Boolean(cm?.enabled) &&
      Boolean(cm?.sourceStats) &&
      Boolean(cm?.targetStats) &&
      (cm?.strength ?? 0) > 0.001;
    gl.uniform1i(u.u_matchEnabled, matchOn ? 1 : 0);
    gl.uniform1f(u.u_matchStrength, cm?.strength ?? 0);
    const sm = cm?.sourceStats?.mean ?? [50, 0, 0];
    const ss = cm?.sourceStats?.std ?? [1, 1, 1];
    const dm = cm?.targetStats?.mean ?? [50, 0, 0];
    const ds = cm?.targetStats?.std ?? [1, 1, 1];
    gl.uniform3f(u.u_matchSrcMean, sm[0], sm[1], sm[2]);
    gl.uniform3f(u.u_matchSrcStd, ss[0], ss[1], ss[2]);
    gl.uniform3f(u.u_matchDstMean, dm[0], dm[1], dm[2]);
    gl.uniform3f(u.u_matchDstStd, ds[0], ds[1], ds[2]);

    const wipeModeInt =
      this.wipe.mode === 'vertical'
        ? 1
        : this.wipe.mode === 'horizontal'
          ? 2
          : this.wipe.mode === 'split_50_50'
            ? 3
            : 0;
    gl.uniform1i(u.u_wipeMode, wipeModeInt);
    gl.uniform1f(u.u_wipePos, this.wipe.position);
    gl.uniform1i(u.u_wipeSwap, this.wipe.swapSides ? 1 : 0);

    gl.uniform1i(u.u_zebraEnabled, this.zebra.enabled ? 1 : 0);
    gl.uniform1f(u.u_zebraThreshold, Math.max(0.5, Math.min(1, this.zebra.thresholdPct / 100)));
    gl.uniform1f(u.u_zebraTime, timeSec);
    gl.uniform2f(u.u_resolution, Math.max(1, width), Math.max(1, height));

    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
  }

  public dispose(): void {
    const gl = this.gl;
    if (gl) {
      if (this.program) gl.deleteProgram(this.program);
      if (this.vao) gl.deleteVertexArray(this.vao);
      if (this.vbo) gl.deleteBuffer(this.vbo);
      if (this.curvesTexture) gl.deleteTexture(this.curvesTexture);
      if (this.lut3dTexture) gl.deleteTexture(this.lut3dTexture);
    }
    this.handleContextLost();
  }
}

/**
 * Lightweight Canvas2D fallback for primary color grading + wipe when WebGL2 is unavailable.
 */
export function buildCanvas2DFilterString(grade: ColorGradeSpec): string {
  if (!grade.enabled) return 'none';
  const brightness = Math.max(0.1, Math.pow(2, grade.primary.exposure) + grade.wheels.offset.luma * 0.25);
  const contrast = Math.max(0.1, 1 + grade.primary.contrast / 100);
  const saturate = Math.max(0, 1 + grade.primary.saturation / 100);
  const hueRotateDeg = Math.round(grade.primary.tint * 0.35);
  return `brightness(${brightness.toFixed(3)}) contrast(${contrast.toFixed(3)}) saturate(${saturate.toFixed(3)}) hue-rotate(${hueRotateDeg}deg)`;
}
