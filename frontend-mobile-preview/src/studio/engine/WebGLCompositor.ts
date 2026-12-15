/**
 * WebGL2 Real-Time Compositor with Graceful Canvas2D Fallback for IMAGEX Studio (Sprint 2 - WS2).
 *
 * Implements:
 * - Real `webglcontextlost` / `webglcontextrestored` handling (`RT-09`) with automatic shader/texture
 *   reconstruction and status callback notifications.
 * - Precise frame synchronization via `requestVideoFrameCallback` (`RT-10`) with automatic
 *   fallback to `requestAnimationFrame` when unavailable.
 * - **Stacked Alpha** support via GLSL ES 3.00 fragment shader (top half RGB + bottom half Alpha).
 * - SDR `BT.601` / `BT.709` color space matrix handling (`RT-15`), 2D transforms (position,
 *   scale, rotation), opacity, normalized crop, and VRAM budget accounting (enforced in Mobile
 *   Adaptive Mode <= 96 MB / <= 3 `<video>` elements; uncapped on Desktop Full-Power).
 * - Graceful Canvas2D fallback when WebGL2 is unavailable.
 */

import {
  detectMobileAdaptiveMode,
  previewResolutionToFactor,
  type MobileAdaptiveMode,
  type PreviewResolutionScale,
} from '../services/performanceProfiles';
import { ColorGradePass } from '../passes/colorGradePass';
import type {
  BeforeAfterWipeConfig,
  ColorGradeSpec,
  ParsedCubeLut,
  ZebraOverlayConfig,
} from '../types/colorGradingTypes';

export type ColorMatrixStandard = 'bt709' | 'bt601';
export type CompositorRendererMode = 'webgl2' | 'canvas2d';
export type CompositorContextState =
  | 'ready'
  | 'lost'
  | 'restoring'
  | 'restored'
  | 'fallback_canvas2d';

export interface CompositorCrop {
  /** Normalized 0..0.49 */
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface CompositorLayerTransform {
  /** Normalized canvas offset (-1..1, where 0 is center) */
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotationDeg: number;
}

export type CompositorMediaSource =
  | HTMLVideoElement
  | HTMLImageElement
  | HTMLCanvasElement
  | ImageBitmap;

export interface CompositorLayer {
  id: string;
  source: CompositorMediaSource;
  opacity?: number;
  visible?: boolean;
  zIndex?: number;
  /** Top half RGB + bottom half Alpha luma matte. */
  stackedAlpha?: boolean;
  /** Source SDR color matrix (`bt601` converted to timeline `bt709` in shader). */
  colorSpace?: ColorMatrixStandard;
  transform?: Partial<CompositorLayerTransform>;
  crop?: Partial<CompositorCrop>;
}

export interface CompositorStatusSnapshot {
  mode: CompositorRendererMode;
  contextState: CompositorContextState;
  vramBytesUsed: number;
  vramBudgetBytes: number;
  activeVideoLayers: number;
  maxVideoLayers: number;
  fps: number;
  resolutionScale: PreviewResolutionScale;
  contextLossCount: number;
  usingVideoFrameCallback: boolean;
}

export interface WebGLCompositorOptions {
  canvas: HTMLCanvasElement;
  mobileAdaptive?: MobileAdaptiveMode;
  resolutionScale?: PreviewResolutionScale;
  targetFps?: 60 | 30;
  preferCanvas2D?: boolean;
  onStatusChange?: (status: CompositorStatusSnapshot) => void;
}

type VideoWithRvfc = Omit<
  HTMLVideoElement,
  'requestVideoFrameCallback' | 'cancelVideoFrameCallback'
> & {
  requestVideoFrameCallback?: (
    callback: (now: DOMHighResTimeStamp, metadata: { mediaTime: number; presentedFrames: number }) => void
  ) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

interface CachedTexture {
  texture: WebGLTexture;
  width: number;
  height: number;
  bytes: number;
  lastUsedFrame: number;
}

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_position;
layout(location = 1) in vec2 a_texCoord;

uniform vec2 u_translation;
uniform vec2 u_scale;
uniform float u_rotation;
uniform float u_canvasAspect;
uniform float u_sourceAspect;

out vec2 v_texCoord;

void main() {
  // Fit source aspect into normalized quad before applying user transform
  vec2 fitted = a_position;
  float aspectRatio = u_sourceAspect / max(u_canvasAspect, 0.0001);
  if (aspectRatio > 1.0) {
    fitted.y /= aspectRatio;
  } else {
    fitted.x *= aspectRatio;
  }

  vec2 scaled = fitted * u_scale;
  float c = cos(u_rotation);
  float s = sin(u_rotation);
  vec2 rotated = vec2(
    scaled.x * c - scaled.y * s,
    scaled.x * s + scaled.y * c
  );

  // Convert back to NDC compensating aspect ratio for uniform rotation
  vec2 pos = rotated + vec2(u_translation.x * 2.0, -u_translation.y * 2.0);
  gl_Position = vec4(pos, 0.0, 1.0);
  v_texCoord = a_texCoord;
}
`;

const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;

in vec2 v_texCoord;

uniform sampler2D u_texture;
uniform float u_opacity;
uniform int u_stackedAlpha;
uniform int u_colorSpace; // 0 = BT.709 (native SDR timeline), 1 = BT.601 -> BT.709
uniform vec4 u_crop; // x=left, y=top, z=right, w=bottom

out vec4 outColor;

// Linearized BT.601 (SMPTE-C / EBU) -> BT.709 gamut/matrix compensation (RT-15)
const mat3 BT601_TO_BT709 = mat3(
  1.0440, -0.0440,  0.0000,
 -0.0258,  1.0432, -0.0174,
  0.0046, -0.0188,  1.0142
);

void main() {
  if (
    v_texCoord.x < u_crop.x ||
    v_texCoord.x > (1.0 - u_crop.z) ||
    v_texCoord.y < u_crop.y ||
    v_texCoord.y > (1.0 - u_crop.w)
  ) {
    discard;
  }

  vec3 rgb;
  float alpha;

  if (u_stackedAlpha == 1) {
    // Top half [0.0 .. 0.5] holds RGB, bottom half [0.5 .. 1.0] holds Alpha matte
    vec2 rgbUv = vec2(v_texCoord.x, v_texCoord.y * 0.5);
    vec2 alphaUv = vec2(v_texCoord.x, 0.5 + v_texCoord.y * 0.5);
    vec4 rgbSample = texture(u_texture, rgbUv);
    vec4 alphaSample = texture(u_texture, alphaUv);
    rgb = rgbSample.rgb;
    alpha = dot(alphaSample.rgb, vec3(0.2126, 0.7152, 0.0722));
  } else {
    vec4 texel = texture(u_texture, v_texCoord);
    rgb = texel.rgb;
    alpha = texel.a;
  }

  if (u_colorSpace == 1) {
    rgb = clamp(BT601_TO_BT709 * rgb, 0.0, 1.0);
  }

  outColor = vec4(rgb, clamp(alpha * u_opacity, 0.0, 1.0));
}
`;

function getSourceDimensions(source: CompositorMediaSource): { width: number; height: number } {
  if (typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement) {
    return { width: source.videoWidth || 0, height: source.videoHeight || 0 };
  }
  if (typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement) {
    return { width: source.naturalWidth || source.width || 0, height: source.naturalHeight || source.height || 0 };
  }
  return { width: source.width || 0, height: source.height || 0 };
}

function isSourceReady(source: CompositorMediaSource): boolean {
  if (typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement) {
    return source.readyState >= 2 && source.videoWidth > 0 && source.videoHeight > 0;
  }
  if (typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement) {
    return source.complete && source.naturalWidth > 0;
  }
  const dims = getSourceDimensions(source);
  return dims.width > 0 && dims.height > 0;
}

function isVideoSource(source: CompositorMediaSource): source is HTMLVideoElement {
  return typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement;
}

export class WebGLCompositor {
  private readonly canvas: HTMLCanvasElement;
  private readonly mobileAdaptive: MobileAdaptiveMode;
  private readonly onStatusChange?: (status: CompositorStatusSnapshot) => void;

  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private scratchCanvas: HTMLCanvasElement | null = null;
  private scratchCtx: CanvasRenderingContext2D | null = null;
  private colorGradePass: ColorGradePass | null = null;
  private activeColorGrade: ColorGradeSpec | null = null;
  private activeWipe: BeforeAfterWipeConfig | null = null;
  private activeZebra: ZebraOverlayConfig | null = null;
  private activeCubeLut: ParsedCubeLut | null = null;
  private postFbo: WebGLFramebuffer | null = null;
  private postTex: WebGLTexture | null = null;
  private postFboW = 0;
  private postFboH = 0;

  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private vbo: WebGLBuffer | null = null;
  private uniforms: Record<string, WebGLUniformLocation | null> = {};

  private readonly textures = new Map<string, CachedTexture>();
  private mode: CompositorRendererMode = 'webgl2';
  private contextState: CompositorContextState = 'ready';
  private contextLossCount = 0;

  private resolutionScale: PreviewResolutionScale;
  private targetFps: 60 | 30;
  private frameCounter = 0;
  private vramBytesUsed = 0;
  private activeVideoLayers = 0;
  private measuredFps = 0;
  private lastFpsSampleTime = 0;
  private fpsFrameAccumulator = 0;

  // Render loop & RT-10 synchronization
  private layersProvider: (() => CompositorLayer[]) | null = null;
  private primaryVideo: VideoWithRvfc | null = null;
  private rvfcHandle: number | null = null;
  private rafHandle: number | null = null;
  private running = false;
  private lastRenderTimeMs = 0;
  private usingVideoFrameCallback = false;
  private destroyed = false;

  private readonly handleContextLostBound: (e: Event) => void;
  private readonly handleContextRestoredBound: () => void;

  constructor(options: WebGLCompositorOptions) {
    this.canvas = options.canvas;
    this.mobileAdaptive = options.mobileAdaptive ?? detectMobileAdaptiveMode();
    this.resolutionScale = options.resolutionScale ?? '1/1';
    this.targetFps = options.targetFps ?? 60;
    this.onStatusChange = options.onStatusChange;

    this.handleContextLostBound = (event: Event) => this.onWebGLContextLost(event);
    this.handleContextRestoredBound = () => this.onWebGLContextRestored();

    this.canvas.addEventListener('webglcontextlost', this.handleContextLostBound, false);
    this.canvas.addEventListener('webglcontextrestored', this.handleContextRestoredBound, false);

    if (!options.preferCanvas2D) {
      this.initWebGL2();
    } else {
      this.initCanvas2DFallback();
    }

    this.emitStatus();
  }

  private initWebGL2(): boolean {
    const gl = this.canvas.getContext('webgl2', {
      alpha: true,
      antialias: !this.mobileAdaptive.isMobileAdaptive,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
      powerPreference: this.mobileAdaptive.isMobileAdaptive ? 'default' : 'high-performance',
    });

    if (!gl) {
      this.initCanvas2DFallback();
      return false;
    }

    this.gl = gl;
    this.ctx2d = null;
    this.mode = 'webgl2';

    if (!this.buildShadersAndBuffers(gl)) {
      this.initCanvas2DFallback();
      return false;
    }

    this.contextState = this.contextLossCount > 0 ? 'restored' : 'ready';
    return true;
  }

  private initCanvas2DFallback(): void {
    this.gl = null;
    this.program = null;
    this.vao = null;
    this.vbo = null;
    this.textures.clear();
    this.vramBytesUsed = 0;

    this.ctx2d = this.canvas.getContext('2d', { alpha: true });
    this.mode = 'canvas2d';
    this.contextState = 'fallback_canvas2d';
  }

  private compileShader(
    gl: WebGL2RenderingContext,
    type: number,
    source: string
  ): WebGLShader | null {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  private buildShadersAndBuffers(gl: WebGL2RenderingContext): boolean {
    const vert = this.compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
    const frag = this.compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
    if (!vert || !frag) return false;

    const program = gl.createProgram();
    if (!program) return false;
    gl.attachShader(program, vert);
    gl.attachShader(program, frag);
    gl.linkProgram(program);
    gl.deleteShader(vert);
    gl.deleteShader(frag);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      return false;
    }

    this.program = program;
    this.uniforms = {
      u_texture: gl.getUniformLocation(program, 'u_texture'),
      u_translation: gl.getUniformLocation(program, 'u_translation'),
      u_scale: gl.getUniformLocation(program, 'u_scale'),
      u_rotation: gl.getUniformLocation(program, 'u_rotation'),
      u_canvasAspect: gl.getUniformLocation(program, 'u_canvasAspect'),
      u_sourceAspect: gl.getUniformLocation(program, 'u_sourceAspect'),
      u_opacity: gl.getUniformLocation(program, 'u_opacity'),
      u_stackedAlpha: gl.getUniformLocation(program, 'u_stackedAlpha'),
      u_colorSpace: gl.getUniformLocation(program, 'u_colorSpace'),
      u_crop: gl.getUniformLocation(program, 'u_crop'),
    };

    // Full-screen quad: [posX, posY, u, v]
    const quadVertices = new Float32Array([
      -1, -1, 0, 1,
       1, -1, 1, 1,
      -1,  1, 0, 0,
       1,  1, 1, 0,
    ]);

    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (!vao || !vbo) return false;

    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, quadVertices, gl.STATIC_DRAW);

    const stride = 4 * Float32Array.BYTES_PER_ELEMENT;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 2 * Float32Array.BYTES_PER_ELEMENT);

    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    this.vao = vao;
    this.vbo = vbo;
    return true;
  }

  /** RT-09: Handle GPU/WebGL context loss gracefully without crashing the timeline. */
  private onWebGLContextLost(event: Event): void {
    event.preventDefault();
    this.contextLossCount += 1;
    this.contextState = 'lost';
    // All previous GPU handles are invalid after context loss
    this.program = null;
    this.vao = null;
    this.vbo = null;
    this.uniforms = {};
    this.textures.clear();
    this.vramBytesUsed = 0;
    this.emitStatus();
  }

  /** RT-09: Rebuild shaders, VAO/VBO, and textures automatically on restoration. */
  private onWebGLContextRestored(): void {
    if (this.destroyed) return;
    this.contextState = 'restoring';
    this.emitStatus();

    const restored = this.initWebGL2();
    if (restored) {
      this.contextState = 'restored';
      this.emitStatus();
      if (this.layersProvider) {
        this.renderFrame(this.layersProvider());
      }
    } else {
      this.emitStatus();
    }
  }

  public resize(cssWidth: number, cssHeight: number, dpr?: number): void {
    const safeDpr = Math.max(1, Math.min(dpr ?? (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1), 2));
    const factor = previewResolutionToFactor(this.resolutionScale);
    const targetW = Math.max(2, Math.round(cssWidth * safeDpr * factor));
    const targetH = Math.max(2, Math.round(cssHeight * safeDpr * factor));

    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
      if (this.gl) {
        this.gl.viewport(0, 0, targetW, targetH);
      }
    }
  }

  public setResolutionScale(scale: PreviewResolutionScale): void {
    this.resolutionScale = scale;
    this.emitStatus();
  }

  public setTargetFps(fps: 60 | 30): void {
    this.targetFps = fps;
  }

  public getStatus(): CompositorStatusSnapshot {
    return {
      mode: this.mode,
      contextState: this.contextState,
      vramBytesUsed: this.vramBytesUsed,
      vramBudgetBytes: this.mobileAdaptive.maxVramBytes,
      activeVideoLayers: this.activeVideoLayers,
      maxVideoLayers: this.mobileAdaptive.maxActiveVideoElements,
      fps: this.measuredFps,
      resolutionScale: this.resolutionScale,
      contextLossCount: this.contextLossCount,
      usingVideoFrameCallback: this.usingVideoFrameCallback,
    };
  }

  /**
   * RT-10: Bind a primary `<video>` element to synchronize render ticks via
   * `requestVideoFrameCallback`, falling back to `requestAnimationFrame` automatically.
   */
  public bindPrimaryVideo(video: HTMLVideoElement | null): void {
    this.cancelScheduledTick();
    this.primaryVideo = video as VideoWithRvfc | null;
    this.usingVideoFrameCallback = Boolean(
      this.primaryVideo && typeof this.primaryVideo.requestVideoFrameCallback === 'function'
    );
    if (this.running) {
      this.scheduleNextTick();
    }
    this.emitStatus();
  }

  public startLoop(layersProvider: () => CompositorLayer[]): void {
    this.layersProvider = layersProvider;
    if (this.running) return;
    this.running = true;
    this.lastFpsSampleTime = performance.now();
    this.fpsFrameAccumulator = 0;
    this.scheduleNextTick();
  }

  public stopLoop(): void {
    this.running = false;
    this.cancelScheduledTick();
  }

  private cancelScheduledTick(): void {
    if (
      this.rvfcHandle !== null &&
      this.primaryVideo &&
      typeof this.primaryVideo.cancelVideoFrameCallback === 'function'
    ) {
      try {
        this.primaryVideo.cancelVideoFrameCallback(this.rvfcHandle);
      } catch {
        // Ignore if element detached
      }
    }
    this.rvfcHandle = null;

    if (this.rafHandle !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafHandle);
    }
    this.rafHandle = null;
  }

  private scheduleNextTick(): void {
    if (!this.running || this.destroyed) return;

    const video = this.primaryVideo;
    if (
      video &&
      !video.paused &&
      !video.ended &&
      typeof video.requestVideoFrameCallback === 'function'
    ) {
      this.usingVideoFrameCallback = true;
      this.rvfcHandle = video.requestVideoFrameCallback((now) => {
        this.rvfcHandle = null;
        this.onTick(now);
      });
      return;
    }

    this.usingVideoFrameCallback = false;
    if (typeof requestAnimationFrame === 'function') {
      this.rafHandle = requestAnimationFrame((now) => {
        this.rafHandle = null;
        this.onTick(now);
      });
    }
  }

  private onTick(now: number): void {
    if (!this.running || this.destroyed) return;

    const minFrameIntervalMs = 1000 / this.targetFps;
    if (now - this.lastRenderTimeMs >= minFrameIntervalMs - 1) {
      this.lastRenderTimeMs = now;
      if (this.layersProvider) {
        this.renderFrame(this.layersProvider());
      }
      this.updateFpsCounter(now);
    }

    this.scheduleNextTick();
  }

  private updateFpsCounter(now: number): void {
    this.fpsFrameAccumulator += 1;
    const elapsed = now - this.lastFpsSampleTime;
    if (elapsed >= 1000) {
      this.measuredFps = Math.round((this.fpsFrameAccumulator * 1000) / elapsed);
      this.fpsFrameAccumulator = 0;
      this.lastFpsSampleTime = now;
      this.emitStatus();
    }
  }

  public renderFrame(layers: CompositorLayer[]): void {
    if (this.destroyed || this.contextState === 'lost' || this.contextState === 'restoring') {
      return;
    }

    this.frameCounter += 1;

    // Sort by zIndex ascending
    const sorted = [...layers]
      .filter((layer) => layer.visible !== false && (layer.opacity ?? 1) > 0.001)
      .sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0));

    // Enforce Mobile Adaptive max active `<video>` ceiling without ever capping Desktop
    let videoCount = 0;
    const eligible: CompositorLayer[] = [];
    for (const layer of sorted) {
      if (!isSourceReady(layer.source)) continue;
      if (isVideoSource(layer.source)) {
        if (
          this.mobileAdaptive.isMobileAdaptive &&
          videoCount >= this.mobileAdaptive.maxActiveVideoElements
        ) {
          continue;
        }
        videoCount += 1;
      }
      eligible.push(layer);
    }
    this.activeVideoLayers = videoCount;

    if (this.mode === 'webgl2' && this.gl && this.program && this.vao) {
      this.renderWebGL2(this.gl, eligible);
      if (this.contextState === 'restored') {
        this.contextState = 'ready';
        this.emitStatus();
      }
    } else if (this.ctx2d) {
      this.renderCanvas2D(this.ctx2d, eligible);
    }
  }

  private uploadLayerTexture(
    gl: WebGL2RenderingContext,
    layer: CompositorLayer
  ): CachedTexture | null {
    const dims = getSourceDimensions(layer.source);
    if (dims.width <= 0 || dims.height <= 0) return null;

    const estimatedBytes = dims.width * dims.height * 4;
    let entry = this.textures.get(layer.id);

    // Mobile Adaptive VRAM budget enforcement (evict least-recently-used textures if needed)
    if (this.mobileAdaptive.isMobileAdaptive) {
      const projectedBytes = this.vramBytesUsed - (entry?.bytes ?? 0) + estimatedBytes;
      if (projectedBytes > this.mobileAdaptive.maxVramBytes) {
        this.evictOldTextures(gl, projectedBytes - this.mobileAdaptive.maxVramBytes, layer.id);
      }
    }

    if (!entry) {
      const texture = gl.createTexture();
      if (!texture) return null;
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      entry = {
        texture,
        width: dims.width,
        height: dims.height,
        bytes: estimatedBytes,
        lastUsedFrame: this.frameCounter,
      };
      this.textures.set(layer.id, entry);
      this.vramBytesUsed += estimatedBytes;
    } else {
      gl.bindTexture(gl.TEXTURE_2D, entry.texture);
      if (entry.bytes !== estimatedBytes) {
        this.vramBytesUsed = Math.max(0, this.vramBytesUsed - entry.bytes + estimatedBytes);
        entry.width = dims.width;
        entry.height = dims.height;
        entry.bytes = estimatedBytes;
      }
      entry.lastUsedFrame = this.frameCounter;
    }

    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      layer.source as TexImageSource
    );
    return entry;
  }

  private evictOldTextures(
    gl: WebGL2RenderingContext,
    bytesToFree: number,
    protectedId: string
  ): void {
    const candidates = Array.from(this.textures.entries())
      .filter(([id]) => id !== protectedId)
      .sort((a, b) => a[1].lastUsedFrame - b[1].lastUsedFrame);

    let freed = 0;
    for (const [id, entry] of candidates) {
      if (freed >= bytesToFree) break;
      gl.deleteTexture(entry.texture);
      this.textures.delete(id);
      this.vramBytesUsed = Math.max(0, this.vramBytesUsed - entry.bytes);
      freed += entry.bytes;
    }
  }

  private ensurePostFbo(gl: WebGL2RenderingContext, width: number, height: number): boolean {
    if (width <= 0 || height <= 0) return false;
    if (this.postFbo && this.postTex && this.postFboW === width && this.postFboH === height) {
      return true;
    }
    if (this.postTex) gl.deleteTexture(this.postTex);
    if (this.postFbo) gl.deleteFramebuffer(this.postFbo);

    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) return false;

    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    if (!ok) {
      gl.deleteTexture(tex);
      gl.deleteFramebuffer(fbo);
      return false;
    }
    this.postTex = tex;
    this.postFbo = fbo;
    this.postFboW = width;
    this.postFboH = height;
    return true;
  }

  private renderWebGL2(gl: WebGL2RenderingContext, layers: CompositorLayer[]): void {
    const useColorPass = Boolean(
      this.colorGradePass &&
        (this.activeColorGrade?.enabled || this.activeZebra?.enabled || (this.activeWipe && this.activeWipe.mode !== 'off')) &&
        this.ensurePostFbo(gl, this.canvas.width, this.canvas.height)
    );
    gl.bindFramebuffer(gl.FRAMEBUFFER, useColorPass ? this.postFbo : null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);

    const canvasAspect = this.canvas.width / Math.max(1, this.canvas.height);

    for (const layer of layers) {
      const tex = this.uploadLayerTexture(gl, layer);
      if (!tex) continue;

      const effectiveHeight = layer.stackedAlpha ? tex.height * 0.5 : tex.height;
      const sourceAspect = tex.width / Math.max(1, effectiveHeight);
      const transform = layer.transform ?? {};
      const crop = layer.crop ?? {};

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex.texture);

      gl.uniform1i(this.uniforms.u_texture, 0);
      gl.uniform2f(this.uniforms.u_translation, transform.x ?? 0, transform.y ?? 0);
      gl.uniform2f(this.uniforms.u_scale, transform.scaleX ?? 1, transform.scaleY ?? 1);
      gl.uniform1f(
        this.uniforms.u_rotation,
        ((transform.rotationDeg ?? 0) * Math.PI) / 180
      );
      gl.uniform1f(this.uniforms.u_canvasAspect, canvasAspect);
      gl.uniform1f(this.uniforms.u_sourceAspect, sourceAspect);
      gl.uniform1f(this.uniforms.u_opacity, layer.opacity ?? 1);
      gl.uniform1i(this.uniforms.u_stackedAlpha, layer.stackedAlpha ? 1 : 0);
      gl.uniform1i(this.uniforms.u_colorSpace, layer.colorSpace === 'bt601' ? 1 : 0);
      gl.uniform4f(
        this.uniforms.u_crop,
        Math.max(0, Math.min(0.49, crop.left ?? 0)),
        Math.max(0, Math.min(0.49, crop.top ?? 0)),
        Math.max(0, Math.min(0.49, crop.right ?? 0)),
        Math.max(0, Math.min(0.49, crop.bottom ?? 0))
      );

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    gl.bindVertexArray(null);

    if (useColorPass && this.colorGradePass && this.postTex) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.disable(gl.BLEND);
      this.colorGradePass.render(this.postTex, this.canvas.width, this.canvas.height);
    }
  }

  private renderCanvas2D(ctx: CanvasRenderingContext2D, layers: CompositorLayer[]): void {
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    ctx.clearRect(0, 0, cw, ch);
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, cw, ch);

    for (const layer of layers) {
      const dims = getSourceDimensions(layer.source);
      if (dims.width <= 0 || dims.height <= 0) continue;

      const srcH = layer.stackedAlpha ? Math.floor(dims.height / 2) : dims.height;
      const srcW = dims.width;
      const crop = layer.crop ?? {};
      const cLeft = Math.max(0, Math.min(0.49, crop.left ?? 0));
      const cTop = Math.max(0, Math.min(0.49, crop.top ?? 0));
      const cRight = Math.max(0, Math.min(0.49, crop.right ?? 0));
      const cBottom = Math.max(0, Math.min(0.49, crop.bottom ?? 0));

      const sx = srcW * cLeft;
      const sy = srcH * cTop;
      const sw = Math.max(1, srcW * (1 - cLeft - cRight));
      const sh = Math.max(1, srcH * (1 - cTop - cBottom));

      const aspect = srcW / Math.max(1, srcH);
      const canvasAspect = cw / Math.max(1, ch);
      let drawW = cw;
      let drawH = ch;
      if (aspect > canvasAspect) {
        drawH = cw / aspect;
      } else {
        drawW = ch * aspect;
      }

      const transform = layer.transform ?? {};
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, layer.opacity ?? 1));
      ctx.translate(cw / 2 + (transform.x ?? 0) * cw, ch / 2 + (transform.y ?? 0) * ch);
      ctx.rotate(((transform.rotationDeg ?? 0) * Math.PI) / 180);
      ctx.scale(transform.scaleX ?? 1, transform.scaleY ?? 1);

      const dx = -drawW / 2 + drawW * cLeft;
      const dy = -drawH / 2 + drawH * cTop;
      const dw = drawW * (1 - cLeft - cRight);
      const dh = drawH * (1 - cTop - cBottom);

      if (layer.stackedAlpha) {
        const composited = this.composeStackedAlphaCanvas2D(layer.source, srcW, srcH);
        if (composited) {
          ctx.drawImage(composited, sx, sy, sw, sh, dx, dy, dw, dh);
        }
      } else {
        ctx.drawImage(layer.source as CanvasImageSource, sx, sy, sw, sh, dx, dy, dw, dh);
      }

      ctx.restore();
    }
  }

  private composeStackedAlphaCanvas2D(
    source: CompositorMediaSource,
    width: number,
    halfHeight: number
  ): HTMLCanvasElement | null {
    if (typeof document === 'undefined') return null;
    if (!this.scratchCanvas) {
      this.scratchCanvas = document.createElement('canvas');
      this.scratchCtx = this.scratchCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (!this.scratchCanvas || !this.scratchCtx) return null;

    if (this.scratchCanvas.width !== width || this.scratchCanvas.height !== halfHeight) {
      this.scratchCanvas.width = width;
      this.scratchCanvas.height = halfHeight;
    }

    const sctx = this.scratchCtx;
    sctx.clearRect(0, 0, width, halfHeight);
    sctx.drawImage(source as CanvasImageSource, 0, 0, width, halfHeight, 0, 0, width, halfHeight);
    const rgbData = sctx.getImageData(0, 0, width, halfHeight);

    sctx.clearRect(0, 0, width, halfHeight);
    sctx.drawImage(
      source as CanvasImageSource,
      0,
      halfHeight,
      width,
      halfHeight,
      0,
      0,
      width,
      halfHeight
    );
    const alphaData = sctx.getImageData(0, 0, width, halfHeight);

    const out = rgbData.data;
    const matte = alphaData.data;
    for (let i = 0; i < out.length; i += 4) {
      // Luma of bottom half drives alpha channel
      out[i + 3] = Math.round(matte[i] * 0.2126 + matte[i + 1] * 0.7152 + matte[i + 2] * 0.0722);
    }
    sctx.putImageData(rgbData, 0, 0);
    return this.scratchCanvas;
  }

  /** Sprint 3: Configure real-time WebGL2 Color Grading Pro pass (HSL/Wheels/Curves/LUT). */
  public setColorGrade(grade: ColorGradeSpec | null): void {
    this.activeColorGrade = grade;
    if (!grade) return;
    if (!this.colorGradePass && this.gl) {
      this.colorGradePass = new ColorGradePass(this.gl);
    }
    this.colorGradePass?.updateGrade(grade);
  }

  /** Sprint 3: Upload a parsed `.cube` 3D LUT to the WebGL2 color grading pass. */
  public uploadCubeLut(lut: ParsedCubeLut | null): void {
    this.activeCubeLut = lut;
    if (!this.colorGradePass && this.gl && lut) {
      this.colorGradePass = new ColorGradePass(this.gl);
    }
    this.colorGradePass?.uploadCubeLut(lut);
  }

  /** Sprint 3: Configure Before/After Wipe (`B-14`) on the grading pass. */
  public setBeforeAfterWipe(wipe: BeforeAfterWipeConfig): void {
    this.activeWipe = wipe;
    if (!this.colorGradePass && this.gl) {
      this.colorGradePass = new ColorGradePass(this.gl);
    }
    this.colorGradePass?.setWipe(wipe);
  }

  /** Sprint 3: Configure Zebra overexposure overlay (`B-12`) on the grading pass. */
  public setZebraOverlay(zebra: ZebraOverlayConfig): void {
    this.activeZebra = zebra;
    if (!this.colorGradePass && this.gl) {
      this.colorGradePass = new ColorGradePass(this.gl);
    }
    this.colorGradePass?.setZebra(zebra);
  }

  public getColorGradePass(): ColorGradePass | null {
    return this.colorGradePass;
  }

  public releaseLayerTexture(layerId: string): void {
    const entry = this.textures.get(layerId);
    if (!entry) return;
    if (this.gl) {
      this.gl.deleteTexture(entry.texture);
    }
    this.vramBytesUsed = Math.max(0, this.vramBytesUsed - entry.bytes);
    this.textures.delete(layerId);
  }

  private emitStatus(): void {
    this.onStatusChange?.(this.getStatus());
  }

  public dispose(): void {
    this.destroyed = true;
    this.stopLoop();
    this.canvas.removeEventListener('webglcontextlost', this.handleContextLostBound, false);
    this.canvas.removeEventListener('webglcontextrestored', this.handleContextRestoredBound, false);

    if (this.colorGradePass) {
      this.colorGradePass.dispose();
      this.colorGradePass = null;
    }
    if (this.gl) {
      if (this.postTex) this.gl.deleteTexture(this.postTex);
      if (this.postFbo) this.gl.deleteFramebuffer(this.postFbo);
    }
    this.postTex = null;
    this.postFbo = null;
    this.postFboW = 0;
    this.postFboH = 0;
    if (this.gl) {
      for (const entry of this.textures.values()) {
        this.gl.deleteTexture(entry.texture);
      }
      if (this.vbo) this.gl.deleteBuffer(this.vbo);
      if (this.vao) this.gl.deleteVertexArray(this.vao);
      if (this.program) this.gl.deleteProgram(this.program);
    }
    this.textures.clear();
    this.vramBytesUsed = 0;
    this.gl = null;
    this.ctx2d = null;
    this.scratchCanvas = null;
    this.scratchCtx = null;
    this.primaryVideo = null;
    this.layersProvider = null;
  }
}
